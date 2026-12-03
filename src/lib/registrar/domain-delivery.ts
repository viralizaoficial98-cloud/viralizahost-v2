import 'server-only'
import { randomUUID } from 'node:crypto'
import { getPool } from '@/lib/db/pool'
import { loadWhmConfig } from '@/lib/whm/config'
import { createZone, zoneExists } from '@/lib/whm/client'
import { checkDelegation, checkDns, type DnsCheck } from '@/lib/dns/probe'
import { validateNameservers } from '@/lib/commerce/nameservers'
import { hostingerForDomain } from './settings'
import {
  FlowError, applyNameserversInternal, clean, completeSetup, ensureOperation, event, getOperation, loadService, lock, nameserversFor, preview, purchase, reconcile, setOp, unlock,
  type ActionResult, type Preview,
} from './hostinger-flow'

// «Aprovar e entregar domínio»: uma única aprovação do administrador (com o pagamento já confirmado) que, conforme o estado real no fornecedor,
//   compra (uma só vez) → conclui o setup de uma assinatura existente → consulta/associa o domínio → e depois configura o DNS escolhido pelo cliente.
// Regras: a confirmação de pagamento e a aprovação de compra são coisas separadas; nunca há segunda compra (a decisão vem sempre do estado
// do fornecedor, lido de novo); «Registado» só com confirmação da Hostinger; o DNS é retomável («Retomar configuração DNS») sem tocar no registo.

/* eslint-disable @typescript-eslint/no-explicit-any */
export type DnsMode = 'hosting' | 'viraliza' | 'external'
export interface DeliveryCheck { key: string; label: string; ok: boolean; blocking: boolean; detail: string }
export interface Delivery {
  stage: string; stageLabel: string; statusLine: string
  registered: boolean
  checks: DeliveryCheck[]; blockers: string[]
  nextAction: { kind: 'approve' | 'resume_dns' | 'none'; label: string; hint: string }
  dns: { mode: DnsMode | null; modeLabel: string | null; stage: string | null; status: 'pending' | 'confirmed' | 'failed' | null; detail: string | null; needsDestination: boolean; destination: string | null; checkedAt: string | null }
  lastResponse: string | null
  history: { kind: string; outcome: string | null; message: string | null; at: string }[]
}
export interface DeliverResult { ok: boolean; outcome: string; message: string; steps: string[]; stage?: string; purchaseSent?: boolean; delivery?: Delivery; preview?: Preview; fields?: ActionResult['fields']; reference?: string | null }

const MODE_LABEL: Record<DnsMode, string> = { hosting: 'DNS ViralizaHost com alojamento (zona criada pelo WHM)', viraliza: 'DNS ViralizaHost (só domínio)', external: 'Nameservers externos (zona gerida pelo fornecedor externo)' }
const HOSTING_TYPES = "('hosting','wordpress','website-builder')"

/* ───────────── Modo de DNS (escolha do cliente + encomenda) ───────────── */

async function dnsContext(s: any): Promise<{ mode: DnsMode; ns: string[]; hosting: { id: string; provisioning_status: string } | null; existingAccount: boolean }> {
  const { ns, useDefault } = await nameserversFor(s)
  const [[h]] = await getPool().query(`SELECT id, provisioning_status FROM services WHERE order_id = ? AND id <> ? AND service_type IN ${HOSTING_TYPES} AND LOWER(domain) = ? LIMIT 1`, [s.order_id, s.id, String(s.domain).toLowerCase()]) as any
  if (!useDefault) return { mode: 'external', ns, hosting: h ?? null, existingAccount: false }
  if (h) return { mode: 'hosting', ns, hosting: h, existingAccount: false }
  const [[ha]] = await getPool().query('SELECT id FROM hosting_accounts WHERE profile_id = ? AND LOWER(primary_domain) = ? LIMIT 1', [s.profile_id, String(s.domain).toLowerCase()]) as any
  return ha ? { mode: 'hosting', ns, hosting: null, existingAccount: true } : { mode: 'viraliza', ns, hosting: null, existingAccount: false }
}

/** Destino de alojamento DEFINIDO para o domínio (conta de alojamento existente): nunca se inventa um endereço. */
async function hostingTarget(s: any): Promise<string | null> {
  const [[ha]] = await getPool().query('SELECT ip_address FROM hosting_accounts WHERE profile_id = ? AND LOWER(primary_domain) = ? AND ip_address IS NOT NULL LIMIT 1', [s.profile_id, String(s.domain).toLowerCase()]) as any
  return ha?.ip_address ?? null
}

/** IPv4 público indicado pelo administrador para o adddns (o WHM exige um endereço para os registos A). Nunca se inventa um. */
export function validDestinationIp(raw: string): string | null {
  const ip = String(raw ?? '').trim()
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return null
  const o = m.slice(1).map(Number)
  if (o.some(n => n > 255 || (m[o.indexOf(n) + 1].length > 1 && m[o.indexOf(n) + 1].startsWith('0')))) return null
  const [a, b] = o
  if (a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return null
  return ip
}
export async function setDestination(serviceId: string, rawIp: string, adminId: string | null) {
  const ip = validDestinationIp(rawIp)
  if (!ip) throw new FlowError('O destino tem de ser um endereço IPv4 público válido (por exemplo, o IP do servidor de alojamento).', 400, { code: 'invalid_destination' })
  const op = await getOperation(serviceId)
  if (!op) throw new FlowError('Ainda não há operação de registo para este domínio.', 409)
  await setOp(op.id, { dns_target_ip: ip })
  await event(op.id, 'dns', { outcome: 'destination_set', message: `Destino do DNS definido: ${ip}`, actor: adminId })
}
async function destinationFor(s: any, opId: string): Promise<string | null> {
  const [[o]] = await getPool().query('SELECT dns_target_ip FROM registrar_operations WHERE id = ?', [opId]) as any
  return o?.dns_target_ip ?? await hostingTarget(s)
}

/* ───────────── Vista da entrega (painel) ───────────── */

const STAGE_LABEL: Record<string, string> = {
  not_approved: 'Por aprovar', review: 'Pendente de revisão (titular)', completing: 'A concluir o registo na Hostinger', unconfirmed: 'Registo por confirmar',
  registered_dns: 'Domínio registado · DNS pendente', delivered: 'Entregue',
}
const DNS_STAGE_LABEL: Record<string, string> = {
  awaiting_destination: 'A aguardar um destino (IP) para criar a zona', waiting_hosting: 'A aguardar o alojamento (o WHM cria a zona)', applying_ns: 'A aplicar nameservers', zone_missing: 'Zona em falta', zone_created: 'Zona criada, a verificar',
  propagating: 'Propagação pendente', refused: 'Servidores recusam a zona', wrong_delegation: 'Delegação aponta para outros servidores', unreachable: 'Servidores sem resposta',
  confirmed: 'DNS activo', external_confirmed: 'Delegação confirmada (DNS externo)', failed: 'Falha na configuração do DNS',
}

export async function deliveryView(serviceId: string, p?: Preview): Promise<Delivery> {
  const s = await loadService(serviceId)
  const pv = p ?? await preview(serviceId)
  const op = await getOperation(serviceId)
  const ctx = await dnsContext(s).catch(() => null)
  const registered = op?.status === 'succeeded'
  const dnsOk = op?.dns_status === 'confirmed'
  const checks: DeliveryCheck[] = []
  const add = (key: string, label: string, ok: boolean, detail: string, blocking = true) => checks.push({ key, label, ok, blocking, detail })
  add('payment', 'Pagamento confirmado', s.payment_status === 'paid', s.payment_status === 'paid' ? 'Pagamento validado (a aprovação de compra é um passo separado).' : 'O pagamento do cliente ainda não foi validado: nada é comprado.')
  const buying = pv.next === 'purchase' || (pv.next === 'blocked' && !pv.portfolio)
  add('domain', `Domínio ${s.domain}`, pv.next !== 'blocked' || !buying, pv.next === 'purchase' ? 'Disponível para registo.' : pv.portfolio ? `Já na conta Hostinger (estado «${pv.portfolio.status ?? '?'}»).` : pv.blockers[0] ?? 'Disponibilidade por confirmar.')
  add('price', 'Preço no fornecedor', pv.next !== 'purchase' || !!pv.cost, pv.cost ? `${(pv.cost.amountMinor / 100).toFixed(2)} ${pv.cost.currency} (${pv.cost.product})` : pv.next === 'purchase' ? 'Custo não confirmado no catálogo da Hostinger.' : 'Não se aplica (sem nova compra).')
  add('owner', 'Dados do titular', pv.ownerMissing.length === 0, pv.ownerMissing.length ? `Faltam ou estão inválidos: ${pv.ownerMissing.join(', ')}.` : 'Completos.')
  const prof = pv.setup?.profile
  add('whois', 'Perfil WHOIS', op?.provider_status !== 'whois_review' && (!prof || prof.matches),
    op?.provider_status === 'whois_review' ? (op.message ?? 'A Hostinger rejeitou dados do titular.') : prof ? (prof.matches ? `Perfil ${prof.id} corresponde ao titular.` : `Perfil ${prof.id} não corresponde ao titular (${prof.mismatches.join(', ')}).`) : 'Validado (ou criado, sem custo) ao aprovar, antes de qualquer compra.')
  const nsv = ctx ? validateNameservers({ useDefault: ctx.mode !== 'external', ns: ctx.ns }) : null
  add('nameservers', 'Nameservers escolhidos', !!nsv?.ok, nsv?.ok ? ctx!.ns.join(', ') : (nsv && !nsv.ok ? nsv.message : 'Por confirmar.'))
  if (ctx?.mode === 'viraliza') {
    const cfg = await loadWhmConfig().catch(() => null)
    add('dns', 'Servidor WHM para a zona', !!cfg, cfg ? 'Configurado (a zona só é criada se estiver em falta).' : 'WHM não configurado: o registo avança, o DNS fica pendente.', false)
  }
  const blockers = checks.filter(c => c.blocking && !c.ok).map(c => c.detail)
  if (pv.next === 'blocked') for (const b of pv.blockers) if (!blockers.includes(b)) blockers.push(b)

  const ps = op?.provider_status ?? ''
  const stage = registered ? (dnsOk ? 'delivered' : 'registered_dns') : ps === 'whois_review' ? 'review' : ['setup_requested', 'setup_unconfirmed', 'awaiting_setup'].includes(ps) ? 'completing'
    : op && ['submitted', 'unknown'].includes(op.status) ? 'unconfirmed' : 'not_approved'
  const canApprove = ['purchase', 'setup', 'link', 'reconcile'].includes(pv.next) && s.payment_status === 'paid' && !registered && (pv.next !== 'purchase' || blockers.length === 0) && (pv.next !== 'setup' || blockers.length === 0)
  const nextAction: Delivery['nextAction'] = registered
    ? (dnsOk ? { kind: 'none', label: '', hint: 'Entrega concluída.' } : { kind: 'resume_dns', label: 'Retomar configuração DNS', hint: op?.dns_stage === 'awaiting_destination' ? 'Indique o IP público do servidor de alojamento (destino do site e e-mail) e retome: só o DNS é repetido, nunca a compra nem o registo.' : 'Só repete a configuração do DNS: nunca repete a compra nem o registo.' })
    : canApprove ? { kind: 'approve', label: 'Aprovar e entregar domínio', hint: pv.next === 'purchase' ? 'Envia um único pedido de compra à Hostinger e configura o DNS.' : pv.next === 'setup' ? 'Conclui o registo da assinatura existente (sem nova compra) e configura o DNS.' : pv.next === 'link' ? 'Associa o domínio já registado e configura o DNS (sem compra).' : 'Consulta a Hostinger antes de qualquer nova tentativa (sem nova compra).' }
      : { kind: 'none', label: '', hint: blockers[0] ?? 'Sem ação disponível.' }
  const [evs] = await getPool().query("SELECT kind, outcome, message, created_at FROM registrar_operation_events WHERE operation_id = ? ORDER BY created_at DESC LIMIT 25", [op?.id ?? '']) as any
  return {
    stage, stageLabel: STAGE_LABEL[stage], registered,
    statusLine: registered ? (dnsOk ? 'Domínio registado · DNS activo' : 'Domínio registado · DNS pendente') : STAGE_LABEL[stage],
    checks, blockers, nextAction,
    dns: { mode: (op?.dns_mode ?? ctx?.mode ?? null) as DnsMode | null, modeLabel: (op?.dns_mode ?? ctx?.mode) ? MODE_LABEL[(op?.dns_mode ?? ctx?.mode) as DnsMode] : null, stage: op?.dns_stage ?? null,
      status: !registered ? null : dnsOk ? 'confirmed' : op?.dns_stage === 'failed' ? 'failed' : 'pending', detail: op?.dns_detail ?? (op?.dns_stage ? DNS_STAGE_LABEL[op.dns_stage] : null), needsDestination: op?.dns_stage === 'awaiting_destination', destination: op?.dns_target_ip ?? null, checkedAt: op?.dns_checked_at ? new Date(op.dns_checked_at).toISOString() : null },
    lastResponse: (() => { const m = op?.last_response ?? op?.message; return m == null ? null : String(m).replace(/\s+(forma|chaves)=\S*(\[[^\]]*\])?/g, '').replace(/_general/g, 'geral').slice(0, 400) })(),
    history: (evs ?? []).map((e: any) => ({ kind: e.kind, outcome: e.outcome == null ? null : String(e.outcome).replace(/_general/g, '_geral'), message: e.message == null ? null : String(e.message).replace(/\s+(forma|chaves)=\S*(\[[^\]]*\])?/g, '').replace(/_general/g, 'geral').slice(0, 400), at: new Date(e.created_at).toISOString() })),
  }
}

/* ───────────── Aprovar e entregar ───────────── */

const stageOf = (opId: string, delivery_stage: string) => setOp(opId, { delivery_stage })
const note = (opId: string, last: string) => setOp(opId, { last_response: clean(last).slice(0, 480) })

export async function deliver(serviceId: string, confirmToken: string, adminId: string, whoisId?: number | null, destinationIp?: string | null): Promise<DeliverResult> {
  if (destinationIp && !validDestinationIp(destinationIp)) throw new FlowError('O destino tem de ser um endereço IPv4 público válido. Nada foi enviado.', 400, { code: 'invalid_destination' })
  const s = await loadService(serviceId)
  if (s.service_type !== 'domain') throw new FlowError('Só os serviços de domínio têm entrega automatizada.', 400)
  if (s.payment_status !== 'paid') throw new FlowError('Pagamento do cliente por validar: nada é comprado.', 409)
  const h = await hostingerForDomain(s.domain)
  if ('error' in h) throw new FlowError(h.error, 409)
  const op = await ensureOperation(s, h.mode)
  await getPool().query('UPDATE registrar_operations SET approved_by = COALESCE(approved_by, ?), approved_at = COALESCE(approved_at, CURRENT_TIMESTAMP(6)) WHERE id = ?', [adminId, op.id])
  await event(op.id, 'delivery', { outcome: 'approved', message: 'Aprovar e entregar domínio', actor: adminId })
  const steps: string[] = []
  const done = async (r: ActionResult | null, extra: Partial<DeliverResult> = {}): Promise<DeliverResult> => {
    const p = await preview(serviceId).catch(() => undefined)
    return { ok: r?.ok ?? false, outcome: r?.outcome ?? 'blocked', message: r?.message ?? '', steps, stage: r?.stage, purchaseSent: r?.purchaseSent, fields: r?.fields, reference: r?.reference, preview: p, delivery: await deliveryView(serviceId, p).catch(() => undefined), ...extra }
  }
  await stageOf(op.id, 'validating')
  let last: ActionResult | null = null
  for (let i = 0; i < 4; i++) {
    const p = await preview(serviceId, { whoisId })
    const v = await deliveryView(serviceId, p)
    if (p.next === 'done' || v.registered) break
    if (p.next === 'blocked') { steps.push(`Bloqueado: ${p.blockers[0] ?? 'ver pré-visualização'}`); return await done({ ok: false, outcome: 'blocked', stage: 'blocked', purchaseSent: false, message: `${p.blockers[0] ?? 'Entrega bloqueada.'} Nada foi pedido à Hostinger.` }) }
    if (p.next === 'purchase' || p.next === 'setup') {
      if (v.blockers.length) { steps.push(`Bloqueado: ${v.blockers[0]}`); return await done({ ok: false, outcome: 'blocked', stage: 'blocked', purchaseSent: false, message: `${v.blockers[0]} Nada foi pedido à Hostinger.` }) }
      // A primeira ação tem de corresponder ao que o administrador viu; as seguintes (após consultar o fornecedor) são do mesmo domínio e sem custo
      if (i === 0 && (!confirmToken || confirmToken !== p.confirmToken)) return await done({ ok: false, outcome: 'changed', stage: 'blocked', purchaseSent: false, message: 'Os dados mudaram desde a pré-visualização (custo, titular, perfil WHOIS, nameservers ou estado no fornecedor). Reveja e aprove de novo. Nada foi pedido à Hostinger.' })
    }
    if (p.next === 'purchase') {
      await stageOf(op.id, 'purchasing'); steps.push('Compra enviada à Hostinger (um único pedido)')
      last = await purchase(serviceId, p.confirmToken!, adminId)
      await note(op.id, last.message)
      if (last.outcome === 'registered') break
      if (last.outcome === 'unknown' || last.outcome === 'payment_pending' || last.outcome === 'awaiting_setup') { steps.push('Resposta inconclusiva: a consultar a Hostinger antes de qualquer nova tentativa'); continue }
      return await done(last)
    }
    if (p.next === 'setup') {
      await stageOf(op.id, 'setup'); steps.push('Concluir o registo da assinatura existente (setup, sem nova compra)')
      last = await completeSetup(serviceId, p.confirmToken!, adminId, whoisId)
      await note(op.id, last.message)
      if (last.outcome === 'registered') break
      return await done(last)
    }
    // reconcile | link: consulta o fornecedor (e associa o domínio se já estiver registado)
    await stageOf(op.id, 'confirming'); steps.push(p.next === 'link' ? 'Domínio já registado: a associar à encomenda' : 'A consultar a Hostinger')
    last = await reconcile(serviceId, adminId)
    await note(op.id, last.message)
    if (last.outcome === 'registered') break
    if (last.outcome === 'awaiting_setup') { steps.push('Assinatura pendente de configuração encontrada'); continue }
    return await done(last)
  }
  const after = await getOperation(serviceId)
  if (after?.status !== 'succeeded') return await done(last ?? { ok: false, outcome: 'pending', message: 'O registo ainda não está confirmado pela Hostinger. Consulte mais tarde.' })
  steps.push('Registo confirmado pela Hostinger')
  await stageOf(op.id, 'registered')
  if (destinationIp) await setDestination(serviceId, destinationIp, adminId).catch(() => undefined)
  const dns = await runDns(serviceId, adminId).catch((e): DnsResult => ({ ok: false, stage: 'failed', status: 'failed', message: e instanceof FlowError ? e.message : 'Falha ao configurar o DNS: retome a configuração.' }))
  steps.push(`DNS: ${dns.message}`)
  return await done({ ok: true, outcome: dns.status === 'confirmed' ? 'delivered' : 'registered_dns_pending', stage: 'ok', purchaseSent: last?.purchaseSent,
    message: dns.status === 'confirmed' ? 'Domínio registado e DNS activo.' : `Domínio registado · DNS pendente. ${dns.message}` })
}

/* ───────────── DNS (retomável; nunca compra nem regista) ───────────── */

export interface DnsResult { ok: boolean; stage: string; status: 'pending' | 'confirmed' | 'failed'; message: string }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function setDns(opId: string, stage: string, status: 'pending' | 'confirmed' | 'failed', detail: string, extra: Record<string, unknown> = {}): Promise<DnsResult> {
  await setOp(opId, { dns_stage: stage, dns_status: status, dns_detail: clean(detail).slice(0, 480), last_response: clean(detail).slice(0, 480), dns_checked_at: new Date(), ...extra })
  return { ok: status !== 'failed', stage, status, message: detail }
}

async function ensureZone(s: any, opId: string, actor: string | null): Promise<{ ok: true; created: boolean } | { ok: false; message: string; awaiting?: 'destination' | 'in_progress' }> {
  const cfg = await loadWhmConfig().catch(() => null)
  if (!cfg) return { ok: false, message: 'O servidor WHM não está configurado (Integrações → WHM/cPanel): a zona não pode ser criada. Registo mantido.' }
  const domain = String(s.domain).toLowerCase(), db = getPool()
  try {
    if (await zoneExists(cfg.config, domain)) {
      await db.query("INSERT INTO domain_zones (id, domain, service_id, server_id, status, source) VALUES (?, ?, ?, ?, 'existing', 'existing') ON DUPLICATE KEY UPDATE status = IF(status = 'creating', 'existing', status), service_id = COALESCE(service_id, VALUES(service_id))", [randomUUID(), domain, s.id, cfg.serverId])
      await event(opId, 'dns', { outcome: 'zone_exists', message: `zona de ${domain} já existe no WHM: não é criada outra`, actor })
      return { ok: true, created: false }
    }
    // O adddns exige um endereço para os registos A: sem destino definido NÃO se envia nada ao WHM (nunca se inventa um IP)
    const target = await destinationFor(s, opId)
    if (!target) {
      const msg = 'Falta o destino (IP público do servidor de alojamento) para criar a zona no WHM. O domínio está registado: indique o IP e retome a configuração DNS.'
      await event(opId, 'dns', { outcome: 'awaiting_destination', message: msg, actor })
      return { ok: false, message: msg, awaiting: 'destination' }
    }
    // Reserva atómica (uma zona por domínio): só quem a obtém chama o adddns. Se o bloqueio da operação expirou com a 1.ª ainda em curso, a 2.ª não cria outra zona.
    const [ins] = await db.query("INSERT IGNORE INTO domain_zones (id, domain, service_id, server_id, status) VALUES (?, ?, ?, ?, 'creating')", [randomUUID(), domain, s.id, cfg.serverId]) as any
    let claimed = ins.affectedRows === 1
    if (!claimed) {
      const [re] = await db.query("UPDATE domain_zones SET status = 'creating', service_id = COALESCE(service_id, ?) WHERE domain = ? AND (status = 'failed' OR (status = 'creating' AND updated_at < CURRENT_TIMESTAMP(6) - INTERVAL 300 SECOND))", [s.id, domain]) as any
      claimed = re.affectedRows === 1
    }
    if (!claimed) {
      if (await zoneExists(cfg.config, domain).catch(() => false)) { await db.query("UPDATE domain_zones SET status = IF(status = 'creating', 'created', status) WHERE domain = ?", [domain]); return { ok: true, created: false } }
      const msg = 'A criação da zona já está em curso noutra operação: não é criada outra. Aguarde e retome a verificação do DNS.'
      await event(opId, 'dns', { outcome: 'zone_in_progress', message: msg, actor })
      return { ok: false, message: msg, awaiting: 'in_progress' }
    }
    try { await createZone(cfg.config, domain, target) }
    catch (e) {
      if (await zoneExists(cfg.config, domain).catch(() => false)) { await event(opId, 'dns', { outcome: 'zone_created_after_error', message: `a zona de ${domain} foi criada apesar do erro de resposta`, actor }) }
      else { await db.query("UPDATE domain_zones SET status = 'failed' WHERE domain = ?", [domain]); await event(opId, 'dns', { outcome: 'zone_failed', message: (e as Error).message, actor }); return { ok: false, message: `Não foi possível criar a zona no WHM (${clean((e as Error).message)}). Retome a configuração DNS: o registo não é repetido.` } }
    }
    await db.query("UPDATE domain_zones SET status = 'created' WHERE domain = ?", [domain])
    await event(opId, 'dns', { outcome: 'zone_created', message: `zona de ${domain} criada com o destino ${target}`, actor })
    return { ok: true, created: true }
  } catch (e) {
    return { ok: false, message: `Não foi possível consultar o WHM (${clean((e as Error).message)}). Nada foi criado: retome a configuração DNS.` }
  }
}

function verdictToResult(r: DnsCheck, mode: DnsMode, zoneKnown: boolean): { stage: string; status: 'pending' | 'confirmed'; message: string } {
  if (r.verdict === 'ok') return { stage: mode === 'external' ? 'external_confirmed' : 'confirmed', status: 'confirmed', message: r.message }
  if (r.verdict === 'zone_missing') return { stage: zoneKnown ? 'refused' : 'zone_missing', status: 'pending', message: zoneKnown ? `A zona existe no WHM, mas ${r.message.replace(/ \(zona em falta nos servidores\)\.?$/, '')} Verifique os servidores DNS.` : r.message }
  if (r.verdict === 'wrong_delegation') return { stage: 'wrong_delegation', status: 'pending', message: r.message }
  if (r.verdict === 'unreachable') return { stage: 'unreachable', status: 'pending', message: r.message }
  return { stage: 'propagating', status: 'pending', message: r.message }
}

/** Configura e verifica o DNS conforme a escolha do cliente. Idempotente e retomável: só toca em nameservers, zona e leituras DNS. */
export async function runDns(serviceId: string, adminId: string | null, opts: { verifyOnly?: boolean } = {}): Promise<DnsResult> {
  const s = await loadService(serviceId)
  if (s.payment_status !== 'paid') throw new FlowError('Pagamento do cliente por validar.', 409)
  const op = await getOperation(serviceId)
  if (op?.status !== 'succeeded') throw new FlowError('O domínio ainda não está registado: o DNS configura-se depois da confirmação do registo.', 409)
  const lk = await lock(op.id)
  try {
    const ctx = await dnsContext(s)
    await setOp(op.id, { dns_mode: ctx.mode, delivery_stage: 'dns' })
    const h = await hostingerForDomain(s.domain)
    // 1) delegação escolhida aplicada no registrador (a compra não aceita nameservers)
    if (!opts.verifyOnly && op.ns_status !== 'applied') {
      await setDns(op.id, 'applying_ns', 'pending', 'A aplicar os nameservers escolhidos no registrador.', { dns_mode: ctx.mode })
      if ('error' in h) return await setDns(op.id, 'failed', 'failed', `Não foi possível aplicar os nameservers: ${h.error}`)
      if (!(await applyNameserversInternal(s, op.id, h.client, adminId))) {
        const [[o]] = await getPool().query('SELECT ns_message FROM registrar_operations WHERE id = ?', [op.id]) as any
        return await setDns(op.id, 'failed', 'failed', `${o?.ns_message ?? 'Falha ao aplicar os nameservers.'} Retome a configuração DNS: o registo não é repetido.`)
      }
    }
    // 2) externos: só a delegação (a zona é do fornecedor externo)
    if (ctx.mode === 'external') {
      const r = await checkDelegation(s.domain, ctx.ns)
      const v = verdictToResult(r, 'external', false)
      await event(op.id, 'dns', { outcome: v.stage, message: v.message, actor: adminId })
      const out = await setDns(op.id, v.stage, v.status, v.message)
      if (v.status === 'confirmed') await setOp(op.id, { delivery_stage: 'delivered' })
      return out
    }
    // 3) alojamento: o WHM cria a zona com a conta; só se espera e verifica (nunca se cria uma zona paralela)
    let created = false, zoneKnown = false
    if (ctx.mode === 'hosting') {
      if (ctx.hosting && ctx.hosting.provisioning_status !== 'active') {
        const msg = ctx.hosting.provisioning_status === 'in_progress' || ctx.hosting.provisioning_status === 'pending'
          ? 'A aguardar o aprovisionamento do alojamento no WHM: é ele que cria a zona. A verificação segue automaticamente.' : 'O alojamento deste domínio ainda não está activo (ver a tarefa de alojamento): a zona é criada pelo WHM com a conta, por isso não se cria outra.'
        await event(op.id, 'dns', { outcome: 'waiting_hosting', message: msg, actor: adminId })
        return await setDns(op.id, 'waiting_hosting', 'pending', msg)
      }
      const cfg = await loadWhmConfig().catch(() => null)
      if (cfg) {
        try { zoneKnown = await zoneExists(cfg.config, s.domain) } catch (e) { return await setDns(op.id, 'failed', 'failed', `Não foi possível consultar o WHM (${clean((e as Error).message)}). Retome a configuração DNS.`) }
        if (!zoneKnown) { const msg = 'A conta de alojamento existe mas a zona DNS não: não se cria uma zona paralela. Verifique a conta no WHM.'; await event(op.id, 'dns', { outcome: 'zone_missing', message: msg, actor: adminId }); return await setDns(op.id, 'zone_missing', 'pending', msg) }
      }
    } else if (!opts.verifyOnly) {
      // 4) só domínio com DNS ViralizaHost: consulta o WHM e cria a zona apenas se estiver em falta
      const z = await ensureZone(s, op.id, adminId)
      if (!z.ok) return z.awaiting ? await setDns(op.id, z.awaiting === 'destination' ? 'awaiting_destination' : 'zone_missing', 'pending', z.message) : await setDns(op.id, 'failed', 'failed', z.message)
      created = z.created; zoneKnown = true
    } else {
      const cfg = await loadWhmConfig().catch(() => null)
      zoneKnown = cfg ? await zoneExists(cfg.config, s.domain).catch(() => false) : false
    }
    // 5) verificação: delegação pública + SOA autoritativo em ns1 e ns2
    let r = await checkDns(s.domain, ctx.ns)
    for (let i = 0; created && r.verdict !== 'ok' && i < 3; i++) { await sleep(800); r = await checkDns(s.domain, ctx.ns) }
    const v = verdictToResult(r, ctx.mode, zoneKnown)
    await event(op.id, 'dns', { outcome: v.stage, message: `${v.message} [${r.servers.map(x => `${x.ns}:${x.result}`).join(' ')}]`, actor: adminId })
    const target = ctx.mode === 'viraliza' ? await destinationFor(s, op.id) : 'n/a'
    const tail = v.status === 'confirmed' && ctx.mode === 'viraliza' && !target ? ' Site e e-mail por configurar: ainda não há destino de alojamento definido para este domínio.' : ''
    const out = await setDns(op.id, v.stage, v.status, `${created ? 'Zona criada no WHM. ' : ''}${v.message}${tail}`)
    if (v.status === 'confirmed') await setOp(op.id, { delivery_stage: 'delivered' })
    return out
  } finally { await unlock(op.id, lk) }
}

/** Retomar a configuração DNS: nunca repete a compra nem o registo (só corre depois de «Registado»). */
export async function resumeDns(serviceId: string, adminId: string, destinationIp?: string | null): Promise<DeliverResult> {
  if (destinationIp) await setDestination(serviceId, destinationIp, adminId)
  const op = await getOperation(serviceId)
  if (op) await event(op.id, 'delivery', { outcome: 'resume_dns', message: 'Retomar configuração DNS', actor: adminId })
  const r = await runDns(serviceId, adminId)
  const p = await preview(serviceId).catch(() => undefined)
  return { ok: r.ok, outcome: r.status === 'confirmed' ? 'delivered' : 'registered_dns_pending', message: r.status === 'confirmed' ? `Domínio registado e DNS activo. ${r.message}` : `Domínio registado · DNS pendente. ${r.message}`, steps: [`DNS: ${r.message}`], purchaseSent: false, preview: p, delivery: await deliveryView(serviceId, p).catch(() => undefined) }
}

/** Alojamento aprovisionado: retoma a verificação do DNS dos domínios da mesma encomenda que esperavam pela zona (melhor esforço). */
export async function afterHostingProvisioned(orderId: string, domain: string) {
  try {
    const [rows] = await getPool().query(`SELECT s.id FROM services s JOIN registrar_operations o ON o.service_id = s.id AND o.operation = 'register'
      WHERE s.order_id = ? AND s.service_type = 'domain' AND LOWER(s.domain) = ? AND o.status = 'succeeded' AND o.dns_stage = 'waiting_hosting'`, [orderId, String(domain).toLowerCase()]) as any
    for (const r of rows) await runDns(r.id, null).catch(() => undefined)
  } catch { /* não bloqueia o aprovisionamento */ }
}
