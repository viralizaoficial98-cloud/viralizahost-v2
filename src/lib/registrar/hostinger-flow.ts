import 'server-only'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { getPool } from '@/lib/db/pool'
import { getDefaultNameservers } from '@/lib/commerce/nameserver-settings'
import { RegistrarTimeout } from './types'
import { hostingerForDomain, registrarDomain } from './settings'
import { selectDomainPrice } from './hostinger-catalog'
import { diagnosticLine, sanitizedSummary, type FieldMessage } from './whois-errors'
import { buildWhoisDetails, createWhoisAdaptive, entityTypeOf } from './whois-create'
import { HostingerError, hostingerAdapter, type DomainDetails, type HostingerClient, type PortfolioDomain } from './hostinger'

// Registo na Hostinger a partir de uma encomenda PAGA, sempre com autorização explícita de um
// administrador, item a item. Regras:
//   * Pré-visualização: domínio, período, titular, nameservers, custo e moeda do fornecedor, método de
//     pagamento predefinido. Sem custo confirmado no catálogo → revisão manual (não compra).
//   * Antes de comprar: disponibilidade e portefólio consultados de novo; se o domínio já está na conta
//     (encomenda antiga, compra anterior), NUNCA compra outra vez: associa ou conclui a configuração.
//   * Uma operação por serviço (registrar_operations), reserva com prazo contra duplo clique e pedidos
//     concorrentes. Timeout/resposta ambígua → «unknown»: a próxima acção consulta o portefólio e,
//     se continuar inconclusivo, fica em revisão manual (nunca nova compra automática).
//   * HTTP 202 → pagamento ao fornecedor pendente. Domínio pago a aguardar configuração → «setup»
//     (sem nova compra). «Registado» só com confirmação da Hostinger (detalhe do domínio).
//   * Nameservers aplicados depois do registo (a compra não os aceita); «DNS pendente» até a
//     delegação pública responder com os nameservers da encomenda.

/* eslint-disable @typescript-eslint/no-explicit-any */
const LOCK_SECONDS = 120
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
export const clean = (s: unknown) => String(s ?? '').replace(/Bearer\s+\S+/gi, 'Bearer [oculto]').replace(/https?:\/\/\S+/g, '[url]').slice(0, 480)

export class FlowError extends Error { constructor(message: string, public status = 400, public extra: Record<string, unknown> = {}) { super(message) } }

/* ───────────── Titular ───────────── */

export interface Owner { first_name: string; last_name: string; company_name: string; email: string; phone: string; address: string; city: string; state: string; zip: string; country: string; tax_id: string }
export const OWNER_LABEL: Record<keyof Owner, string> = { first_name: 'Nome', last_name: 'Apelido', company_name: 'Empresa', email: 'E-mail', phone: 'Telefone', address: 'Morada', city: 'Cidade', state: 'Província', zip: 'Código postal', country: 'País', tax_id: 'NIF' }
/** Campos que pedimos sempre antes de criar o perfil WHOIS. A Hostinger pode exigir outros por
 *  extensão/país: devolve-os num 422 (errors.whois_details), que mostramos para correcção. */
const OWNER_REQUIRED: (keyof Owner)[] = ['first_name', 'last_name', 'email', 'phone', 'address', 'city', 'country']

export async function loadOwner(profileId: string): Promise<Owner> {
  const [[r]] = await getPool().query(
    `SELECT p.email, p.full_name, p.phone, p.country, c.address, c.city, c.state, c.postal_code, c.company_name, c.tax_id
     FROM profiles p LEFT JOIN clients c ON c.profile_id = p.id WHERE p.id = ?`, [profileId]) as any
  const name = String(r?.full_name ?? '').trim().replace(/\s+/g, ' ')
  const i = name.lastIndexOf(' ')
  return {
    first_name: i > 0 ? name.slice(0, i) : name, last_name: i > 0 ? name.slice(i + 1) : '',
    company_name: String(r?.company_name ?? '').trim(), email: String(r?.email ?? '').trim(),
    phone: String(r?.phone ?? '').replace(/[^\d+]/g, ''), address: String(r?.address ?? '').trim(), city: String(r?.city ?? '').trim(),
    state: String(r?.state ?? '').trim(), zip: String(r?.postal_code ?? '').trim(), country: String(r?.country ?? '').trim().toUpperCase(), tax_id: String(r?.tax_id ?? '').trim(),
  }
}
export function ownerMissing(o: Owner): (keyof Owner)[] {
  const bad: (keyof Owner)[] = []
  for (const f of OWNER_REQUIRED) if (!o[f]) bad.push(f)
  if (o.phone && !/^\+?\d{9,15}$/.test(o.phone)) bad.push('phone')
  if (o.country && !/^[A-Z]{2}$/.test(o.country)) bad.push('country')
  if (o.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(o.email)) bad.push('email')
  return [...new Set(bad)]
}

/** Correcção dos dados do titular (pelo administrador, antes da compra). */
export async function saveOwner(serviceId: string, input: Partial<Record<keyof Owner, string>>, adminId: string) {
  const s = await loadService(serviceId)
  const cur = await loadOwner(s.profile_id)
  const v = (k: keyof Owner) => (k in input ? String(input[k] ?? '').trim() : cur[k])
  const full = `${v('first_name')} ${v('last_name')}`.trim().replace(/\s+/g, ' ')
  const db = getPool()
  await db.query('UPDATE profiles SET full_name = ?, phone = ?, country = ? WHERE id = ?', [full, v('phone'), v('country').toUpperCase(), s.profile_id])
  await db.query(`INSERT INTO clients (id, profile_id, address, city, state, postal_code, company_name, tax_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE address = VALUES(address), city = VALUES(city), state = VALUES(state), postal_code = VALUES(postal_code), company_name = VALUES(company_name), tax_id = VALUES(tax_id)`,
  [randomUUID(), s.profile_id, v('address'), v('city'), v('state') || null, v('zip') || null, v('company_name') || null, v('tax_id') || null])
  await db.query("INSERT INTO activity_logs (id, profile_id, action, entity_type, entity_id, description) VALUES (UUID(), ?, 'update', 'client', ?, ?)", [adminId, s.profile_id, `dados do titular corrigidos para o registo de ${s.domain}`]).catch(() => {})
}

/* ───────────── Serviço e operação ───────────── */

export async function loadService(serviceId: string) {
  const [[s]] = await getPool().query(
    `SELECT s.id, s.order_id, s.profile_id, s.service_type, s.domain, s.provisioning_status, s.renews_service_id,
       oi.years, oi.domain_operation, oi.domain_name AS item_domain, oi.nameservers AS item_ns, o.order_number, o.payment_status, o.ns1, o.ns2, o.ns3, o.ns4
     FROM services s JOIN orders o ON o.id = s.order_id LEFT JOIN order_items oi ON oi.id = s.order_item_id WHERE s.id = ?`, [serviceId]) as any
  if (!s) throw new FlowError('Serviço inexistente.', 404)
  // Encomendas antigas: domínio com maiúsculas/espaços ou só no item → forma normalizada
  s.domain = registrarDomain(s.domain || s.item_domain) ?? s.domain
  return s
}

export async function nameserversFor(s: any): Promise<{ ns: string[]; useDefault: boolean }> {
  try {
    const it = s.item_ns ? (typeof s.item_ns === 'string' ? JSON.parse(s.item_ns) : s.item_ns) : null
    if (Array.isArray(it?.ns) && it.ns.length >= 2) return { ns: it.ns, useDefault: it.useDefault !== false }
  } catch { /* JSON inválido → encomenda */ }
  const ns = [s.ns1, s.ns2, s.ns3, s.ns4].filter(Boolean)
  return ns.length >= 2 ? { ns, useDefault: false } : { ns: await getDefaultNameservers(), useDefault: true }
}

export async function getOperation(serviceId: string) {
  const [[op]] = await getPool().query("SELECT * FROM registrar_operations WHERE service_id = ? AND operation = 'register'", [serviceId]) as any
  return op ?? null
}

export async function ensureOperation(s: any, mode: string) {
  await getPool().query(
    `INSERT IGNORE INTO registrar_operations (id, service_id, operation, domain, provider, mode, client_ref, status) VALUES (?, ?, 'register', ?, 'hostinger', ?, ?, 'pending')`,
    [randomUUID(), s.id, s.domain, mode, `vh-register-${s.id}`.slice(0, 64)])
  const op = await getOperation(s.id)
  // Operação de outro fornecedor ainda não enviada: passa a ser da Hostinger
  if (op.provider !== 'hostinger' && ['pending', 'failed'].includes(op.status)) {
    await getPool().query("UPDATE registrar_operations SET provider = 'hostinger', mode = ? WHERE id = ?", [mode, op.id])
    op.provider = 'hostinger'
  }
  return op
}

export async function event(opId: string, kind: string, r: { http?: number | null; outcome?: string | null; message?: string | null; actor?: string | null }) {
  await getPool().query('INSERT INTO registrar_operation_events (id, operation_id, kind, http_status, outcome, message, actor_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [randomUUID(), opId, kind, r.http ?? null, r.outcome ?? null, r.message ? clean(r.message) : null, r.actor ?? null])
}

export async function setOp(opId: string, patch: Record<string, unknown>) {
  const keys = Object.keys(patch)
  if (!keys.length) return
  await getPool().query(`UPDATE registrar_operations SET ${keys.map(k => `\`${k}\` = ?`).join(', ')} WHERE id = ?`, [...keys.map(k => patch[k] ?? null), opId])
}

/** Escrita de quem esperava a resposta do fornecedor: se o bloqueio expirou e outra operação já confirmou/reconciliou, não repõe um estado antigo. */
async function setOpIfSubmitted(opId: string, patch: Record<string, unknown>) {
  const keys = Object.keys(patch)
  await getPool().query(`UPDATE registrar_operations SET ${keys.map(k => `\`${k}\` = ?`).join(', ')} WHERE id = ? AND status = 'submitted'`, [...keys.map(k => patch[k] ?? null), opId])
}

/** Reserva exclusiva da operação (duplo clique, dois administradores, dois separadores). */
export async function lock(opId: string): Promise<string> {
  const token = randomUUID()
  const [r] = await getPool().query(`UPDATE registrar_operations SET locked_until = CURRENT_TIMESTAMP(6) + INTERVAL ${LOCK_SECONDS} SECOND, lock_token = ?
    WHERE id = ? AND (locked_until IS NULL OR locked_until < CURRENT_TIMESTAMP(6))`, [token, opId]) as any
  if (!r.affectedRows) throw new FlowError('Já há um pedido em curso para este domínio. Aguarde e consulte o estado.', 409, { code: 'busy' })
  return token
}
/** Só liberta o bloqueio quem o detém: se expirou e outra operação o tomou, não o apaga. */
export const unlock = (opId: string, token?: string) => token
  ? getPool().query('UPDATE registrar_operations SET locked_until = NULL, lock_token = NULL WHERE id = ? AND lock_token = ?', [opId, token])
  : getPool().query('UPDATE registrar_operations SET locked_until = NULL, lock_token = NULL WHERE id = ?', [opId])

/* ───────────── Fornecedor: preço, portefólio, contactos ───────────── */

export const isRegistered = (d: DomainDetails | null) => !!d && (!!d.registered_at || /^(active|registered)$/i.test(String(d.status ?? '')))
export const VERIFY_MSG: Record<string, string> = {
  manual_review: 'A Hostinger está a rever a encomenda (verificação interna). Não há nada a fazer: consulte o estado mais tarde.',
  sms_code: 'A Hostinger enviou um código por SMS para o telefone do titular: introduza-o no hPanel (Domínios).',
  contact_verification: 'O registo aguarda a verificação do contacto do titular: conclua-a no hPanel (Domínios); o registo continua depois.',
}

const normName = (x: unknown) => String(x ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '')
export type WhoisOutcome =
  | { id: number; reused: boolean }
  | { rejected: true; fields: FieldMessage[]; general: string | null; summary: string; diag: Omit<Parameters<typeof diagnosticLine>[0], 'ref'> }
  | { temporary: true; message: string }


const STR = (x: unknown) => String(x ?? '').trim()
/** Titular guardado num perfil WHOIS da Hostinger (as chaves podem variar por país: country/country_code, company_name/organization). */
export function holderOf(w: { country?: string; entity_type?: string; whois_details?: Record<string, unknown> }): HolderView {
  const d = (w.whois_details ?? {}) as Record<string, unknown>
  return { first_name: STR(d.first_name), last_name: STR(d.last_name), company_name: STR(d.company_name ?? d.organization), email: STR(d.email),
    country: STR(w.country ?? d.country_code ?? d.country).toUpperCase(), entity_type: STR(w.entity_type) }
}
/** Campos em que o perfil WHOIS NÃO corresponde ao titular da encomenda (só rótulos, nunca valores). */
export function holderMismatches(w: { country?: string; entity_type?: string; whois_details?: Record<string, unknown> }, o: Owner): string[] {
  const h = holderOf(w), entity = entityTypeOf(o), bad: string[] = []
  if (normName(h.first_name) !== normName(o.first_name)) bad.push('Nome')
  if (normName(h.last_name) !== normName(o.last_name)) bad.push('Apelido')
  if (normName(h.email) !== normName(o.email)) bad.push('E-mail')
  if (h.country !== o.country) bad.push('País')
  if ((h.entity_type || entity) !== entity) bad.push('Tipo de titular')
  if (entity === 'organization' && normName(h.company_name) !== normName(o.company_name)) bad.push('Empresa')
  return bad
}
const sameTld = (w: { tld?: string }, tld: string) => (w.tld ?? tld).replace(/^\./, '').toLowerCase() === tld.toLowerCase()

/** Só leituras: perfil WHOIS que seria usado e se corresponde ao titular. `pinned` = perfil escolhido pelo administrador. */
async function resolveSetupProfile(client: HostingerClient, profileId: string, ext: string, o: Owner, pinned?: number | null): Promise<SetupInfo> {
  const tld = ext.replace(/^\./, ''), entity = entityTypeOf(o)
  const list = (await client.whoisProfiles(tld)).filter(w => sameTld(w, tld))
  const hash = sha(JSON.stringify({ tld, entity, details: buildWhoisDetails(o) }))
  let id: number | null = null, source: 'indicado' | 'cache' | 'conta' = 'conta'
  if (pinned) { id = Number(pinned); source = 'indicado' }
  else {
    const [[c]] = await getPool().query("SELECT provider_contact_id FROM registrar_contacts WHERE provider = 'hostinger' AND profile_id = ? AND tld = ? AND details_hash = ?", [profileId, tld, hash]) as any
    if (c && list.some(w => Number(w.id) === Number(c.provider_contact_id))) { id = Number(c.provider_contact_id); source = 'cache' }
    else {
      // Perfil em cache que já não existe na conta (apagado na Hostinger): esquece-o, para não o enviar nos contactos
      if (c) await getPool().query("DELETE FROM registrar_contacts WHERE provider = 'hostinger' AND profile_id = ? AND tld = ? AND details_hash = ?", [profileId, tld, hash]).catch(() => {})
      const hit = list.find(w => holderMismatches(w, o).length === 0); if (hit) id = Number(hit.id) }
  }
  if (!id) return { profile: null, contacts: null, problems: [] }
  const w = list.find(x => Number(x.id) === id)
  if (!w) return { profile: null, contacts: null, problems: [`O perfil WHOIS ${id} não existe na conta Hostinger para .${tld}.`] }
  const mismatches = holderMismatches(w, o)
  const profile = { id, source, entity_type: w.entity_type ?? null, country: STR(w.country) || null, holder: holderOf(w), matches: mismatches.length === 0, mismatches }
  return { profile, contacts: profile.matches ? { owner_id: id, admin_id: id, tech_id: id, billing_id: id } : null,
    problems: profile.matches ? [] : [`O perfil WHOIS ${id} não corresponde ao titular da encomenda (${mismatches.join(', ')}). Nada foi enviado.`] }
}

/** Perfil WHOIS do titular para a extensão: 1) o que já criámos (mesmos dados); 2) um perfil EXISTENTE da conta com o mesmo titular (GET /whois,
 *  sem criar nada); 3) cria um novo. Rejeições 422 → avisos por campo; falhas temporárias → mensagem própria. Nunca compra. */
async function ensureWhois(client: HostingerClient, profileId: string, ext: string, o: Owner, actor?: string | null, opId?: string): Promise<WhoisOutcome> {
  const tld = ext.replace(/^\./, '')
  const details = buildWhoisDetails(o), entity = entityTypeOf(o)
  const hash = sha(JSON.stringify({ tld, entity, details }))
  const db = getPool()
  const [[c]] = await db.query("SELECT provider_contact_id FROM registrar_contacts WHERE provider = 'hostinger' AND profile_id = ? AND tld = ? AND details_hash = ?", [profileId, tld, hash]) as any
  if (c) return { id: Number(c.provider_contact_id), reused: true }
  const remember = (id: number) => db.query("INSERT IGNORE INTO registrar_contacts (id, provider, profile_id, tld, details_hash, provider_contact_id) VALUES (?, 'hostinger', ?, ?, ?, ?)", [randomUUID(), profileId, tld, hash, String(id)])
  try {
    // Perfil já existente para este titular (evita criar duplicados e dados novos): mesma extensão, país, tipo, e-mail e nome
    const existing = await client.whoisProfiles(tld).catch(() => [])
    const hit = existing.find(w => sameTld(w, tld) && holderMismatches(w, o).length === 0)
    if (hit?.id) { await remember(Number(hit.id)); if (opId) await event(opId, 'whois', { outcome: 'reused', message: `perfil WHOIS existente ${hit.id} reutilizado`, actor }); return { id: Number(hit.id), reused: true } }
    const r = await createWhoisAdaptive(async body => {
      const w = await client.createWhois(body)
      if (!w?.id) throw { status: 599 }   // sem identificador: falha temporária
      return w
    }, o, tld)
    if (r.ok) {
      await remember(r.id)
      if (opId) await event(opId, 'whois', { outcome: r.adapted ? 'created_adapted' : 'created', message: `perfil WHOIS ${r.id} criado${r.adapted ? ` (campos ajustados ao formato indicado pela API; tentativa ${r.attempts})` : ''}`, actor })
      return { id: r.id, reused: false }
    }
    return { rejected: true, fields: r.fields, general: r.general, summary: sanitizedSummary(r.issues), diag: { http: 422, stage: 'criar_perfil_whois', attempt: r.attempts, adapted: r.adapted, errors: r.errors, issues: r.issues, sent: r.sent } }
  } catch (e) {
    if ((e as { status?: number })?.status === 599) return { temporary: true, message: 'A Hostinger não devolveu o identificador do perfil de contacto. Pode validar novamente.' }
    if (e instanceof RegistrarTimeout) return { temporary: true, message: 'A Hostinger não respondeu a tempo ao validar os dados do titular. Pode validar novamente.' }
    if (e instanceof HostingerError && (e.status === 0 || e.status >= 500 || e.status === 429)) return { temporary: true, message: `A Hostinger está indisponível neste momento (${e.status === 0 ? 'sem ligação' : `HTTP ${e.status}`}). Pode validar novamente dentro de instantes.` }
    if (e instanceof HostingerError && e.status === 401) throw new FlowError('Token da Hostinger recusado (401): verifique Integrações → Registrador.', 409)
    throw e
  }
}

/* ───────────── Pré-visualização ───────────── */

/** Contactos enviados EXPLICITAMENTE no setup/compra (contrato da API: domain_contacts com os quatro papéis). */
export interface DomainContacts { owner_id: number; admin_id: number; tech_id: number; billing_id: number }
export interface HolderView { first_name: string; last_name: string; company_name: string; email: string; country: string; entity_type: string }
export interface SetupInfo {
  /** Perfil WHOIS escolhido (existente na conta) e se corresponde ao titular da encomenda; null = ainda não existe (será criado, sem custo). */
  profile: { id: number; source: 'indicado' | 'cache' | 'conta'; entity_type: string | null; country: string | null; holder: HolderView; matches: boolean; mismatches: string[] } | null
  contacts: DomainContacts | null
  problems: string[]
}
export type NextStep = 'purchase' | 'setup' | 'reconcile' | 'link' | 'blocked' | 'done'
export interface Preview {
  serviceId: string; orderNumber: string; domain: string; years: number; extension: string | null
  owner: Owner; ownerMissing: (keyof Owner)[]
  nameservers: string[]; nsDefault: boolean
  /** Valores da API em unidades menores (cêntimos) e moeda tal como devolvida; amount/renewal = minor / 100 só para mostrar. */
  cost: { amountMinor: number; renewalMinor: number; amount: number; renewal: number; currency: string; itemId: string; label: string; product: string } | null
  paymentMethod: { id: number; label: string } | null
  availability: 'available' | 'unavailable' | 'unknown' | null
  portfolio: { status: string | null; registered: boolean; verification: string | null } | null
  operation: { provider: string; status: string; providerStatus: string | null; providerOrderId: string | null; providerRef: string | null; nsStatus: string | null; nsMessage: string | null; dnsStatus: string | null; attempts: number; message: string | null; authorizedAt: string | null } | null
  /** Só em «Concluir registo»: perfil WHOIS e contactos que serão enviados ao setup. */
  setup?: SetupInfo
  next: NextStep
  blockers: string[]
  notes: string[]
  confirmToken: string | null
}

const tokenKey = () => process.env.WHM_ENCRYPTION_KEY || process.env.STORAGE_SIGNING_SECRET || 'vh'
function confirmTokenFor(p: Omit<Preview, 'confirmToken'>) {
  const payload = JSON.stringify([p.serviceId, p.domain, p.years, p.cost?.itemId, p.cost?.amountMinor, p.cost?.currency, p.nameservers, sha(JSON.stringify(p.owner)), p.paymentMethod?.id, p.next, p.setup?.profile?.id ?? null, p.setup?.contacts ?? null])
  return createHmac('sha256', tokenKey()).update(payload).digest('hex').slice(0, 32)
}

export async function preview(serviceId: string, opts: { whoisId?: number | null } = {}): Promise<Preview> {
  const s = await loadService(serviceId)
  const years = Math.max(1, Number(s.years ?? 1))
  const owner = await loadOwner(s.profile_id)
  const { ns, useDefault } = await nameserversFor(s)
  const op = await getOperation(serviceId)
  const base: Omit<Preview, 'confirmToken'> = {
    serviceId, orderNumber: s.order_number, domain: s.domain, years, extension: null, owner, ownerMissing: ownerMissing(owner), nameservers: ns, nsDefault: useDefault,
    cost: null, paymentMethod: null, availability: null, portfolio: null, next: 'blocked', blockers: [], notes: [],
    operation: op ? { provider: op.provider, status: op.status, providerStatus: op.provider_status, providerOrderId: op.provider_order_id, providerRef: op.provider_ref, nsStatus: op.ns_status, nsMessage: op.ns_message, dnsStatus: op.dns_status, attempts: Number(op.attempts ?? 0), message: op.message, authorizedAt: op.authorized_at } : null,
  }
  const done = (p: Omit<Preview, 'confirmToken'>): Preview => ({ ...p, confirmToken: ['purchase', 'setup', 'link'].includes(p.next) ? confirmTokenFor(p) : null })
  if (s.service_type !== 'domain' || s.renews_service_id || (s.domain_operation && s.domain_operation !== 'register')) return done({ ...base, blockers: ['Só os registos de domínio novos podem ser feitos aqui.'] })
  if (s.payment_status !== 'paid') return done({ ...base, blockers: ['O pagamento do cliente ainda não foi validado: nada é comprado na Hostinger.'] })
  if (s.provisioning_status === 'active' || op?.status === 'succeeded') return done({ ...base, next: 'done', notes: ['Domínio já registado e confirmado.'] })
  const h = await hostingerForDomain(s.domain)
  if ('error' in h) return done({ ...base, blockers: [h.error] })
  base.extension = h.extension
  const c = h.client
  // Tentativa anterior noutro fornecedor ainda por resolver: nunca comprar por cima dela
  if (op && op.provider !== 'hostinger' && ['submitted', 'unknown'].includes(op.status)) {
    return done({ ...base, blockers: [`Há uma tentativa anterior no fornecedor «${op.provider}» por resolver (${op.status}). Confirme nesse fornecedor se houve registo: se houve, use «Marcar como registado…»; se não houve, use «Libertar nova tentativa…».`] })
  }
  const pendingOp = !!op && ['submitted', 'unknown'].includes(op.status)
  const setupSent = ['setup_requested', 'setup_unconfirmed'].includes(op?.provider_status ?? '')
  const reconcileNote = op?.provider_status === 'payment_pending' ? 'Pagamento à Hostinger em processamento (HTTP 202). Consulte o estado: nenhuma nova compra é feita.' : 'Já existe um pedido enviado à Hostinger. Consulte o estado antes de qualquer nova tentativa.'
  if (op?.provider_status === 'whois_review' && ['pending', 'failed'].includes(op.status)) base.notes.push(`${op.message ?? 'Pendente de revisão: a Hostinger rejeitou dados do titular.'} Nenhum pedido de compra foi enviado: ${/não indicou qual dado/.test(op.message ?? '') ? 'verifique os dados do titular e valide novamente.' : 'corrija os campos indicados e valide novamente.'}`)
  try {
    // O domínio já está na conta Hostinger? (encomendas antigas, compra feita no hPanel, 202 concluído, compra com resposta perdida)
    // Consulta SEMPRE antes de propor uma compra: se existe subscrição/domínio na conta, nunca se compra outra vez.
    const details = await c.domain(s.domain)
    if (isRegistered(details)) return done({ ...base, portfolio: { status: details?.status ?? null, registered: true, verification: null }, next: 'link', notes: ['O domínio já está registado na conta Hostinger: associe-o à encomenda (sem nova compra).'] })
    const entry = (await c.portfolio()).find(d => (d.domain ?? '').toLowerCase() === s.domain)
    if (entry) {
      const ver = entry.verification?.type ?? null
      base.portfolio = { status: entry.status ?? null, registered: false, verification: ver }
      if (ver) return done({ ...base, next: 'reconcile', notes: [VERIFY_MSG[ver] ?? `A aguardar verificação «${ver}» no hPanel.`] })
      if (/^(expired|deleted|suspended|failed|cancelled|canceled)$/i.test(String(entry.status ?? ''))) return done({ ...base, blockers: [`O domínio está na conta Hostinger com o estado «${entry.status}»: não pode ser concluído por aqui. Verifique no hPanel.`] })
      if (setupSent) return done({ ...base, next: 'reconcile', notes: ['O pedido de conclusão já foi enviado à Hostinger e ainda não está confirmado. Consulte o estado: o pedido não é repetido.'] })
      if (base.ownerMissing.length) return done({ ...base, blockers: ['Corrija os dados do titular antes de concluir o registo.'] })
      base.setup = await resolveSetupProfile(c, s.profile_id, h.extension, owner, opts.whoisId)
      if (base.setup.problems.length) return done({ ...base, blockers: base.setup.problems })
      base.notes.push('O domínio já está pago na conta Hostinger (assinatura existente, ainda não registado) e aguarda configuração: concluir o registo não cria nova compra.',
        base.setup.profile ? `Os contactos enviados (titular, administrativo, técnico e faturação) serão o perfil WHOIS ${base.setup.profile.id}, que corresponde ao titular da encomenda.` : 'Ainda não há um perfil WHOIS deste titular: será criado (sem custo) antes de concluir.')
      return done({ ...base, next: 'setup' })
    }
    // Pedido já enviado ou resposta perdida, e o domínio não aparece na conta: consultar antes de tudo
    if (pendingOp) {
      if (op!.status === 'unknown') base.blockers.push(UNCONFIRMED)
      return done({ ...base, next: 'reconcile', notes: [reconcileNote] })
    }
    // Disponibilidade, custo e método de pagamento (só leituras)
    const chk = await hostingerAdapter(c).check(s.domain)
    base.availability = chk.status
    const [cat, methods] = await Promise.all([
      c.catalog(`${h.extension.toUpperCase()}*`),
      c.paymentMethods().catch(() => []),
    ])
    const pr = selectDomainPrice(cat, h.extension, years)
    if (!pr.ok) base.blockers.push(`Custo não confirmado: ${pr.issue} Revisão manual: registe no hPanel e use «Marcar como registado…».`)
    else base.cost = { amountMinor: pr.amountMinor, renewalMinor: pr.renewalMinor, amount: pr.amountMinor / 100, renewal: pr.renewalMinor / 100, currency: pr.currency, itemId: pr.price.id, label: pr.price.name ?? pr.item.name, product: pr.item.name }
    const def = methods.find(m => m.is_default && !m.is_expired && !m.is_suspended)
    if (def) base.paymentMethod = { id: def.id, label: [def.name, def.identifier].filter(Boolean).join(' ') || `Método ${def.id}` }
    else base.blockers.push('A conta Hostinger não tem um método de pagamento predefinido válido (configure-o no hPanel).')
    if (chk.status === 'unavailable') base.blockers.push('O domínio já não está disponível: contactar o cliente (nenhuma compra feita).')
    else if (chk.status !== 'available') base.blockers.push(`Disponibilidade inconclusiva (${chk.message ?? 'sem resposta'}): revisão manual.`)
    if (base.ownerMissing.length) base.blockers.push(`Faltam dados do titular: ${base.ownerMissing.map(f => OWNER_LABEL[f]).join(', ')}.`)
    return done({ ...base, next: base.blockers.length ? 'blocked' : 'purchase' })
  } catch (e) {
    const msg = e instanceof RegistrarTimeout ? 'A Hostinger não respondeu a tempo.' : (e as HostingerError).status === 401 ? 'Token recusado pela Hostinger (401): verifique Integrações → Registrador.' : `Falha ao consultar a Hostinger: ${clean((e as Error).message)}`
    return done({ ...base, blockers: [msg], ...(pendingOp ? { next: 'reconcile' as NextStep } : {}) })
  }
}

/* ───────────── Acções ───────────── */

export type ResultStage = 'ok' | 'validation_rejected' | 'temporary' | 'purchase_rejected' | 'purchase_unconfirmed' | 'blocked'
export interface ActionResult {
  ok: boolean; outcome: string; message: string; preview?: Preview
  /** Rejeições do WHOIS por campo (já em português; nunca o corpo da API). */
  fields?: FieldMessage[]; summary?: string; stage?: ResultStage
  /** Houve um pedido de compra enviado à Hostinger? (false = nenhum pedido de compra foi enviado) */
  purchaseSent?: boolean; canRetry?: boolean; reference?: string | null
  /** Rejeição geral (a Hostinger não indicou o campo): mensagem própria, não é um campo. */
  general?: boolean; generalMessage?: string
}
const NO_PURCHASE = 'Nenhum pedido de compra foi enviado.'
export const UNCONFIRMED = 'Resultado por confirmar. Consulte o estado na Hostinger antes de repetir.'

async function activateRegistered(s: any, opId: string, ref: string | null, client: HostingerClient, actor: string | null) {
  await setOp(opId, { status: 'succeeded', provider_ref: ref, provider_status: 'registered', message: 'Registo confirmado pela Hostinger.' })
  await event(opId, 'registered', { outcome: 'succeeded', message: `registado${ref ? ` (${ref})` : ''}`, actor })
  const { activateFromRegistrar } = await import('@/lib/commerce/provisioning')
  await activateFromRegistrar(s.id, ref)
  await applyNameserversInternal(s, opId, client, actor)
}

export async function applyNameserversInternal(s: any, opId: string, client: HostingerClient, actor: string | null) {
  const { ns } = await nameserversFor(s)
  try {
    const r = await client.setNameservers(s.domain, ns)
    if (r.status >= 200 && r.status < 300) {
      await setOp(opId, { ns_status: 'applied', ns_message: `Aplicados: ${ns.join(', ')}`, dns_status: 'pending' })
      await event(opId, 'nameservers', { http: r.status, outcome: 'applied', message: ns.join(', '), actor })
      await checkDns(s.id).catch(() => {})
      return true
    }
    const err = client.errorOf(r)
    await setOp(opId, { ns_status: 'failed', ns_message: `Falha ao aplicar ${ns.join(', ')}: ${clean(err.message)}` })
    await event(opId, 'nameservers', { http: r.status, outcome: 'failed', message: err.message, actor })
  } catch (e) {
    await setOp(opId, { ns_status: 'failed', ns_message: e instanceof RegistrarTimeout ? 'Sem resposta ao aplicar os nameservers.' : clean((e as Error).message) })
    await event(opId, 'nameservers', { outcome: 'failed', message: (e as Error).message, actor })
  }
  return false
}

/** Rejeição dos dados do titular antes da compra: fica «Pendente de revisão» (sem comprar, sem inventar valores).
 *  Campos identificados pela API → avisos junto deles. Rejeição geral → mensagem própria com referência (nunca «_general» nem contada como campo). */
async function whoisRejected(opId: string, orderNumber: string, w: Extract<WhoisOutcome, { rejected: true }>, p: Preview | undefined, actor: string | null): Promise<ActionResult> {
  const ref = `${orderNumber}/${randomUUID().slice(0, 6)}`
  const diag = diagnosticLine({ ref, ...w.diag })
  // Diagnóstico seguro: código HTTP, etapa, forma da resposta e chaves rejeitadas; nada de dados pessoais, listas nem do corpo do pedido
  await event(opId, 'whois', { http: w.diag.http, outcome: w.fields.length ? 'needs_correction' : 'rejected_general', message: diag, actor })
  console.warn('[registrar/hostinger] whois rejeitado', diag)
  const names = [...new Set(w.fields.map(f => f.message.split(' — ')[0]))].slice(0, 6).join(', ')
  const review = w.fields.length ? `a Hostinger rejeitou ${names}` : 'a Hostinger não aceitou o perfil do titular e não indicou qual dado precisa de correção'
  await getPool().query("UPDATE registrar_operations SET provider_status = 'whois_review', message = ? WHERE id = ? AND status IN ('pending','failed')", [clean(`Pendente de revisão: ${review}. Referência: ${ref}.`), opId]).catch(() => {})
  const generalText = w.general ? `${w.general} Referência: ${ref}.` : null
  const head = w.fields.length ? `A Hostinger rejeitou ${w.fields.length} campo(s) do titular: corrija-os e valide novamente.` : (generalText ?? '')
  return { ok: false, outcome: 'needs_correction', stage: 'validation_rejected', purchaseSent: false, canRetry: true, fields: w.fields, preview: p, reference: ref,
    general: !!w.general, generalMessage: generalText ?? undefined,
    message: `${NO_PURCHASE} ${head}${w.fields.length && generalText ? ` ${generalText}` : ''}`.trim() }
}
async function clearWhoisReview(opId: string) {
  await getPool().query("UPDATE registrar_operations SET provider_status = NULL, message = NULL WHERE id = ? AND provider_status = 'whois_review'", [opId]).catch(() => {})
}

/** Valida os dados do titular na Hostinger SEM comprar: reutiliza ou cria o perfil de contacto (sem custo) e devolve avisos por campo. */
export async function validateOwner(serviceId: string, adminId: string): Promise<ActionResult> {
  const s = await loadService(serviceId)
  if (s.payment_status !== 'paid') throw new FlowError('Pagamento do cliente por validar.', 409)
  const h = await hostingerForDomain(s.domain)
  if ('error' in h) throw new FlowError(h.error, 409)
  const op = await ensureOperation(s, h.mode)
  if (!['pending', 'failed'].includes(op.status)) return { ok: false, outcome: 'not_pending', stage: 'blocked', purchaseSent: true, message: op.status === 'unknown' ? UNCONFIRMED : 'Já existe um pedido enviado à Hostinger: a validação dos dados do titular já não se aplica.' }
  const owner = await loadOwner(s.profile_id)
  const miss = ownerMissing(owner)
  if (miss.length) {
    const fields: FieldMessage[] = miss.map(f => ({ field: f, key: f, message: f === 'phone' ? 'Telefone — Verifique o indicativo e o número local.' : `${OWNER_LABEL[f]} — Campo obrigatório. Preencha-o antes de validar.` }))
    return { ok: false, outcome: 'needs_correction', stage: 'validation_rejected', purchaseSent: false, canRetry: true, fields, message: `${NO_PURCHASE} Faltam ou estão inválidos ${fields.length} campo(s) do titular.` }
  }
  const lk = await lock(op.id)
  try {
    const w = await ensureWhois(h.client, s.profile_id, h.extension, owner, adminId, op.id)
    if ('rejected' in w) return await whoisRejected(op.id, s.order_number, w, undefined, adminId)
    if ('temporary' in w) return { ok: false, outcome: 'temporary', stage: 'temporary', purchaseSent: false, canRetry: true, message: `${w.message} ${NO_PURCHASE}` }
    await clearWhoisReview(op.id)
    return { ok: true, outcome: 'validated', stage: 'ok', purchaseSent: false, message: `Dados do titular aceites pela Hostinger${w.reused ? ' (perfil existente reutilizado)' : ''}. ${NO_PURCHASE}` }
  } finally { await unlock(op.id, lk) }
}

/** Compra autorizada. confirmToken tem de corresponder ao que o administrador viu. */
export async function purchase(serviceId: string, confirmToken: string, adminId: string): Promise<ActionResult> {
  const s = await loadService(serviceId)
  const h = await hostingerForDomain(s.domain)
  if ('error' in h) throw new FlowError(h.error, 409)
  const op = await ensureOperation(s, h.mode)
  const lk = await lock(op.id)
  try {
    const p = await preview(serviceId)  // revalida tudo no servidor (pagamento, portefólio, disponibilidade, custo, titular)
    if (p.next !== 'purchase') return { ok: false, outcome: p.next, message: p.blockers[0] ?? p.notes[0] ?? 'Compra não permitida neste estado.', preview: p }
    if (!confirmToken || confirmToken !== p.confirmToken) return { ok: false, outcome: 'changed', message: 'Os dados mudaram desde a pré-visualização (custo, titular, nameservers ou método de pagamento). Reveja antes de confirmar.', preview: p }
    const w = await ensureWhois(h.client, s.profile_id, h.extension, p.owner, adminId, op.id)
    if ('rejected' in w) return await whoisRejected(op.id, s.order_number, w, p, adminId)
    if ('temporary' in w) return { ok: false, outcome: 'temporary', stage: 'temporary', purchaseSent: false, canRetry: true, message: `${w.message} ${NO_PURCHASE}`, preview: p }
    await clearWhoisReview(op.id)
    // Passa a «submitted» de forma atómica: só um pedido de compra por item, para sempre
    const [claim] = await getPool().query(`UPDATE registrar_operations SET status = 'submitted', attempts = attempts + 1, authorized_by = ?, authorized_at = CURRENT_TIMESTAMP(6),
      cost_amount = ?, cost_minor = ?, cost_currency = ?, item_id = ?, provider_status = 'requested', message = 'Compra pedida à Hostinger.' WHERE id = ? AND status IN ('pending','failed')`,
    [adminId, p.cost!.amount, p.cost!.amountMinor, p.cost!.currency, p.cost!.itemId, op.id]) as any
    if (!claim.affectedRows) return { ok: false, outcome: 'busy', message: 'Outro pedido já foi enviado para este item.' }
    await event(op.id, 'purchase_request', { outcome: 'submitted', message: `${p.domain} · ${p.years} ano(s) · ${p.cost!.product} · ${p.cost!.amountMinor} (unid. menores) ${p.cost!.currency} · ${p.cost!.itemId}`, actor: adminId })
    const contacts = { owner_id: w.id, admin_id: w.id, billing_id: w.id, tech_id: w.id }
    let r
    try {
      r = await h.client.purchase({ domain: p.domain, item_id: p.cost!.itemId, payment_method_id: p.paymentMethod!.id, domain_contacts: contacts })
    } catch (e) {
      const timeout = e instanceof RegistrarTimeout
      await setOpIfSubmitted(op.id, { status: 'unknown', provider_status: 'no_response', message: timeout ? 'Compra sem resposta (timeout): consultar o portefólio antes de qualquer nova tentativa.' : 'Ligação perdida durante a compra: consultar o portefólio.' })
      await event(op.id, 'purchase_response', { outcome: 'unknown', message: (e as Error).message, actor: adminId })
      return { ok: false, outcome: 'unknown', stage: 'purchase_unconfirmed', purchaseSent: true, canRetry: false, message: UNCONFIRMED }
    }
    const order = (r.json as any)?.data ?? r.json ?? {}
    const orderId = order?.id != null ? String(order.id) : null
    if (r.status === 202) {
      await setOpIfSubmitted(op.id, { provider_order_id: orderId, provider_status: 'payment_pending', message: 'Pagamento à Hostinger em processamento (HTTP 202): o domínio ainda não está registado.' })
      await event(op.id, 'purchase_response', { http: 202, outcome: 'payment_pending', message: `encomenda ${orderId ?? '?'}`, actor: adminId })
      return { ok: true, outcome: 'payment_pending', stage: 'ok', purchaseSent: true, message: 'A Hostinger está a processar o pagamento (HTTP 202). O domínio ainda não está registado: use «Consultar estado na Hostinger» mais tarde.' }
    }
    if (r.status >= 200 && r.status < 300) {
      await setOpIfSubmitted(op.id, { provider_order_id: orderId, provider_status: String(order?.status ?? 'ordered').slice(0, 64), message: 'Encomenda criada na Hostinger; a confirmar o registo.' })
      await event(op.id, 'purchase_response', { http: r.status, outcome: 'ordered', message: `encomenda ${orderId ?? '?'} ${order?.status ?? ''}`, actor: adminId })
      return await reconcileLocked(s, op.id, h.client, adminId)
    }
    const err = h.client.errorOf(r)
    if (r.status >= 500 || r.status === 0 || r.status === 409) {
      await setOpIfSubmitted(op.id, { status: 'unknown', provider_status: `http_${r.status}`, message: `Resposta ambígua (HTTP ${r.status}): consultar o portefólio.` })
      await event(op.id, 'purchase_response', { http: r.status, outcome: 'unknown', message: err.message, actor: adminId })
      return { ok: false, outcome: 'unknown', stage: 'purchase_unconfirmed', purchaseSent: true, canRetry: false, message: UNCONFIRMED }
    }
    // 401/422/…: recusado — nada comprado; pode voltar a tentar depois de corrigir
    await setOpIfSubmitted(op.id, { status: 'failed', provider_status: `http_${r.status}`, message: `Recusado pela Hostinger: ${clean(err.message)}` })
    await event(op.id, 'purchase_response', { http: r.status, outcome: 'failed', message: err.message, actor: adminId })
    return { ok: false, outcome: 'failed', stage: 'purchase_rejected', purchaseSent: true, canRetry: true, message: `A Hostinger recusou o pedido de compra (HTTP ${r.status}). Nada foi comprado. Referência: ${s.order_number}.`, reference: s.order_number }
  } finally { await unlock(op.id, lk) }
}

async function reconcileLocked(s: any, opId: string, client: HostingerClient, actor: string | null): Promise<ActionResult> {
  const [[op]] = await getPool().query('SELECT * FROM registrar_operations WHERE id = ?', [opId]) as any
  let details: DomainDetails | null
  let entry: PortfolioDomain | undefined
  try {
    details = await client.domain(s.domain)
    if (isRegistered(details)) {
      await activateRegistered(s, opId, op.provider_order_id ?? s.domain, client, actor)
      return { ok: true, outcome: 'registered', message: 'Registo confirmado pela Hostinger.' }
    }
    entry = (await client.portfolio()).find(d => (d.domain ?? '').toLowerCase() === s.domain)
  } catch (e) {
    await event(opId, 'reconcile', { outcome: 'unknown', message: (e as Error).message, actor })
    return { ok: false, outcome: 'manual', message: e instanceof RegistrarTimeout ? 'A Hostinger não respondeu à consulta: nenhuma nova compra. Tente consultar mais tarde ou verifique no hPanel.' : `Consulta falhou: ${clean((e as Error).message)}. Nenhuma nova compra.` }
  }
  if (entry) {
    const ver = entry.verification?.type ?? null
    if (ver) {
      await setOp(opId, { status: 'submitted', provider_status: `verification_${ver}`.slice(0, 64), message: VERIFY_MSG[ver] ?? `A aguardar verificação «${ver}».` })
      await event(opId, 'reconcile', { outcome: 'verification', message: ver, actor })
      return { ok: true, outcome: 'verification', message: VERIFY_MSG[ver] ?? `A aguardar verificação «${ver}» no hPanel.` }
    }
    // Conclusão já pedida e ainda não confirmada: mantém o estado (a conclusão não é repetida) e aguarda
    if (['setup_requested', 'setup_unconfirmed'].includes(op.provider_status ?? '')) {
      await event(opId, 'reconcile', { outcome: 'setup_pending', message: entry.status ?? '', actor })
      return { ok: true, outcome: 'pending', message: 'O pedido de conclusão foi enviado à Hostinger mas o domínio ainda não aparece como registado. Consulte mais tarde: o pedido não é repetido e nenhuma nova compra é feita.' }
    }
    // Pago e na conta, mas sem registo: aguarda configuração → «Concluir registo» (sem nova compra)
    await setOp(opId, { status: 'submitted', provider_status: 'awaiting_setup', message: 'Domínio pago na conta Hostinger a aguardar configuração: use «Concluir registo (sem nova compra)».' })
    await event(opId, 'reconcile', { outcome: 'awaiting_setup', message: entry.status ?? '', actor })
    return { ok: true, outcome: 'awaiting_setup', message: 'O domínio está pago na conta Hostinger mas ainda não registado. Use «Concluir registo na Hostinger» (sem nova compra).' }
  }
  if (op.provider_status === 'payment_pending' || op.provider_status === 'setup_requested') {
    await event(opId, 'reconcile', { outcome: 'pending', message: op.provider_status, actor })
    return { ok: true, outcome: 'pending', message: op.provider_status === 'setup_requested' ? 'Pedido de conclusão aceite; a aguardar o registo na Hostinger.' : 'Pagamento à Hostinger ainda em processamento: o domínio não aparece na conta. Consulte mais tarde.' }
  }
  if (op.status === 'unknown' || op.provider_status === 'requested' || /^http_/.test(op.provider_status ?? '') || op.provider_status === 'no_response') {
    await setOp(opId, { status: 'unknown', message: 'Inconclusivo: o domínio não aparece na conta Hostinger. Revisão manual no hPanel antes de qualquer nova compra.' })
    await event(opId, 'reconcile', { outcome: 'manual', message: 'domínio ausente do portefólio', actor })
    return { ok: false, outcome: 'manual', message: 'Inconclusivo: o domínio não aparece na conta Hostinger. Verifique as encomendas no hPanel. Se não houve compra, use «Libertar nova tentativa»; se houve, aguarde ou use «Marcar como registado…» com a referência.' }
  }
  await event(opId, 'reconcile', { outcome: 'pending', message: op.provider_status ?? '', actor })
  return { ok: true, outcome: 'pending', message: 'A aguardar o registo na Hostinger. Consulte mais tarde.' }
}

/** Consulta o estado (portefólio/detalhe). Nunca compra. Também associa um domínio já registado na conta. */
export async function reconcile(serviceId: string, adminId: string | null): Promise<ActionResult> {
  const s = await loadService(serviceId)
  if (s.payment_status !== 'paid') throw new FlowError('Pagamento do cliente por validar.', 409)
  const h = await hostingerForDomain(s.domain)
  if ('error' in h) throw new FlowError(h.error, 409)
  const op = await ensureOperation(s, h.mode)
  if (op.status === 'succeeded') return { ok: true, outcome: 'registered', message: 'Já confirmado pela Hostinger.' }
  const lk = await lock(op.id)
  try { return await reconcileLocked(s, op.id, h.client, adminId) } finally { await unlock(op.id, lk) }
}

/** Domínio já pago a aguardar configuração (assinatura existente): conclui o registo com POST /portfolio/{domain}/setup, sem nova compra.
 *  Revalida tudo no servidor (portefólio, perfil WHOIS ↔ titular, confirmToken), envia os quatro contactos explicitamente, pede UMA vez
 *  (reserva atómica: duplo clique e resposta inconclusiva não repetem o pedido) e só marca «Registado» se a Hostinger confirmar depois. */
export async function completeSetup(serviceId: string, confirmToken: string, adminId: string, whoisId?: number | null): Promise<ActionResult> {
  const s = await loadService(serviceId)
  if (s.payment_status !== 'paid') throw new FlowError('Pagamento do cliente por validar.', 409)
  const h = await hostingerForDomain(s.domain)
  if ('error' in h) throw new FlowError(h.error, 409)
  const op = await ensureOperation(s, h.mode)
  const lk = await lock(op.id)
  try {
    const p = await preview(serviceId, { whoisId })
    if (p.next === 'link' || (p.next === 'done')) return await reconcileLocked(s, op.id, h.client, adminId)
    if (p.next !== 'setup') return { ok: false, outcome: p.next === 'blocked' ? 'blocked' : 'not_awaiting', stage: 'blocked', purchaseSent: false, preview: p,
      message: `${p.blockers[0] ?? p.notes[0] ?? 'O domínio não está a aguardar configuração: nada a concluir.'} Nada foi pedido à Hostinger.` }
    if (!confirmToken || confirmToken !== p.confirmToken) return { ok: false, outcome: 'changed', stage: 'blocked', purchaseSent: false, preview: p, message: 'Os dados mudaram desde a pré-visualização (titular, perfil WHOIS ou estado do domínio). Reveja antes de concluir. Nada foi pedido à Hostinger.' }
    let contacts = p.setup?.contacts ?? null
    if (!contacts) {   // ainda não há perfil WHOIS deste titular: cria-o (sem custo) e envia-o explicitamente
      const w = await ensureWhois(h.client, s.profile_id, h.extension, p.owner, adminId, op.id)
      if ('rejected' in w) return await whoisRejected(op.id, s.order_number, w, p, adminId)
      if ('temporary' in w) return { ok: false, outcome: 'temporary', stage: 'temporary', purchaseSent: false, canRetry: true, preview: p, message: `${w.message} Nada foi pedido à Hostinger.` }
      contacts = { owner_id: w.id, admin_id: w.id, tech_id: w.id, billing_id: w.id }
    }
    const prev = { status: op.status as string, provider_status: (op.provider_status ?? null) as string | null, message: (op.message ?? null) as string | null }
    // Reserva atómica: só um pedido de conclusão por domínio enquanto o anterior não for confirmado
    const [claim] = await getPool().query(`UPDATE registrar_operations SET status = 'submitted', provider_status = 'setup_requested', authorized_by = ?, authorized_at = CURRENT_TIMESTAMP(6),
      message = 'Conclusão do registo pedida à Hostinger (sem nova compra).' WHERE id = ? AND status <> 'succeeded' AND (provider_status IS NULL OR provider_status NOT IN ('setup_requested','setup_unconfirmed'))`, [adminId, op.id]) as any
    if (!claim.affectedRows) return { ok: false, outcome: 'busy', purchaseSent: false, message: 'Já existe um pedido de conclusão para este domínio. Consulte o estado: o pedido não é repetido.' }
    const restore = () => setOp(op.id, prev)
    await event(op.id, 'setup_request', { outcome: 'submitted', message: `${s.domain} · contactos: perfil WHOIS ${contacts!.owner_id} (titular, administrativo, técnico, faturação)`, actor: adminId })
    let r
    try { r = await h.client.setup(s.domain, { domain_contacts: contacts }) }
    catch (e) {
      await setOpIfSubmitted(op.id, { provider_status: 'setup_unconfirmed', message: 'Pedido de conclusão sem resposta: consulte o estado (não é repetido automaticamente).' })
      await event(op.id, 'setup', { outcome: 'unknown', message: (e as Error).message, actor: adminId })
      const c = await reconcileLocked(s, op.id, h.client, adminId)
      return c.outcome === 'registered' ? c : { ok: false, outcome: 'unknown', stage: 'purchase_unconfirmed', purchaseSent: false, canRetry: false, message: `${e instanceof RegistrarTimeout ? 'A Hostinger não respondeu ao pedido de conclusão.' : 'Ligação perdida durante o pedido de conclusão.'} ${c.message} Nenhuma nova compra foi feita.` }
    }
    if (r.status >= 200 && r.status < 300) {
      await event(op.id, 'setup', { http: r.status, outcome: 'setup_requested', actor: adminId })
      return await reconcileLocked(s, op.id, h.client, adminId)   // «Registado» só se a Hostinger o confirmar
    }
    const err = h.client.errorOf(r)
    await event(op.id, 'setup', { http: r.status, outcome: r.status >= 500 || r.status === 0 || r.status === 409 ? 'unknown' : 'failed', message: err.message, actor: adminId })
    if (r.status >= 500 || r.status === 0 || r.status === 409) {
      await setOpIfSubmitted(op.id, { provider_status: 'setup_unconfirmed', message: `Resposta ambígua ao pedido de conclusão (HTTP ${r.status}): consulte o estado.` })
      const c = await reconcileLocked(s, op.id, h.client, adminId)
      return c.outcome === 'registered' ? c : { ok: false, outcome: 'unknown', stage: 'purchase_unconfirmed', purchaseSent: false, canRetry: false, message: `Resposta inconclusiva da Hostinger ao pedido de conclusão (HTTP ${r.status}). ${c.message} Nenhuma nova compra foi feita.` }
    }
    await restore()   // recusado: nada mudou; pode voltar a tentar depois de corrigir
    if (r.status === 404) return { ok: false, outcome: 'not_awaiting', purchaseSent: false, message: 'A Hostinger indica que o domínio não está a aguardar configuração (404). Verifique no hPanel. Nenhuma nova compra foi feita.' }
    if (r.status === 422) return { ok: false, outcome: 'needs_correction', stage: 'validation_rejected', purchaseSent: false, canRetry: true, reference: s.order_number, message: `A Hostinger recusou os contactos da conclusão do registo (422). Reveja o perfil WHOIS do titular. Nenhuma nova compra foi feita. Referência: ${s.order_number}.` }
    return { ok: false, outcome: 'manual', purchaseSent: false, message: `Não foi possível concluir pela API (HTTP ${r.status}). Conclua no hPanel: Domínios → ${s.domain}. Nenhuma nova compra foi feita.` }
  } catch (e) {
    if (e instanceof FlowError) throw e
    return { ok: false, outcome: 'manual', purchaseSent: false, message: e instanceof RegistrarTimeout ? 'Sem resposta da Hostinger: consulte o estado antes de repetir.' : `Falha: ${clean((e as Error).message)}` }
  } finally { await unlock(op.id, lk) }
}

/** Domínio já registado na conta (ex.: encomenda antiga registada no hPanel): associa sem comprar. */
export async function linkRegistered(serviceId: string, adminId: string): Promise<ActionResult> {
  return reconcile(serviceId, adminId)
}

export async function applyNameservers(serviceId: string, adminId: string): Promise<ActionResult> {
  const s = await loadService(serviceId)
  const h = await hostingerForDomain(s.domain)
  if ('error' in h) throw new FlowError(h.error, 409)
  const op = await getOperation(serviceId)
  if (op?.status !== 'succeeded') throw new FlowError('O domínio ainda não está registado: os nameservers aplicam-se depois do registo.', 409)
  const lk = await lock(op.id)
  try {
    const ok = await applyNameserversInternal(s, op.id, h.client, adminId)
    const [[o]] = await getPool().query('SELECT ns_message FROM registrar_operations WHERE id = ?', [op.id]) as any
    return { ok, outcome: ok ? 'applied' : 'failed', message: o?.ns_message ?? '' }
  } finally { await unlock(op.id, lk) }
}

/** Revisão manual concluída no hPanel: confirma que NÃO houve compra e liberta nova tentativa. */
export async function releaseAfterReview(serviceId: string, note: string, adminId: string): Promise<ActionResult> {
  if (note.trim().length < 5) throw new FlowError('Descreva o que verificou no hPanel (ex.: «sem encomenda para o domínio»).')
  const s = await loadService(serviceId)
  const h = await hostingerForDomain(s.domain)
  if ('error' in h) throw new FlowError(h.error, 409)
  const op = await getOperation(serviceId)
  const otherPending = op && op.provider !== 'hostinger' && ['submitted', 'unknown'].includes(op.status)
  if (!op || (op.status !== 'unknown' && !otherPending)) throw new FlowError('Só uma operação inconclusiva (ou pendente noutro fornecedor) pode ser libertada.', 409)
  const lk = await lock(op.id)
  try {
    // Última verificação: se entretanto aparecer na conta, não liberta
    const entry = (await h.client.portfolio()).find(d => (d.domain ?? '').toLowerCase() === s.domain)
    if (entry || isRegistered(await h.client.domain(s.domain))) return { ok: false, outcome: 'found', message: 'O domínio aparece agora na conta Hostinger: não é necessária nova compra. Consulte o estado.' }
    await setOp(op.id, { status: 'failed', provider_status: 'released', message: `Libertado após revisão: ${clean(note)}` })
    await event(op.id, 'release', { outcome: 'released', message: note, actor: adminId })
    return { ok: true, outcome: 'released', message: 'Nova tentativa permitida.' }
  } finally { await unlock(op.id, lk) }
}

/** Delegação pública: os nameservers do domínio já respondem com os da encomenda? */
export async function checkDns(serviceId: string): Promise<{ status: 'pending' | 'confirmed'; found: string[] }> {
  const s = await loadService(serviceId)
  const op = await getOperation(serviceId)
  const { ns, useDefault } = await nameserversFor(s)
  const { checkDns: probe, checkDelegation } = await import('@/lib/dns/probe')
  // ViralizaHost: delegação + SOA autoritativo em ns1/ns2; externos: só a delegação escolhida
  const r = useDefault ? await probe(s.domain, ns) : await checkDelegation(s.domain, ns)
  const status = r.verdict === 'ok' ? 'confirmed' : 'pending'
  if (op) await getPool().query('UPDATE registrar_operations SET dns_status = ?, dns_checked_at = CURRENT_TIMESTAMP(6) WHERE id = ?', [status, op.id])
  return { status, found: r.delegation }
}

/** Resumo para a lista de encomendas (sem chamadas ao fornecedor). */
export async function operationsByService(serviceIds: string[]) {
  if (!serviceIds.length) return {}
  const [rows] = await getPool().query(`SELECT service_id, provider, status, provider_status, provider_order_id, provider_ref, ns_status, ns_message, dns_status, cost_amount, cost_currency, attempts, message
    FROM registrar_operations WHERE operation = 'register' AND service_id IN (${serviceIds.map(() => '?').join(',')})`, serviceIds) as any
  return Object.fromEntries((rows as any[]).map(r => [r.service_id, r]))
}
