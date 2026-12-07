import 'server-only'
import { vpsStage, VPS_STAGE_CLIENT, type VpsStage } from './stages'
import { accessSecretInfo, revealAccessSecret, readDivergence } from './activation'
import { getPool } from '@/lib/db/pool'
import { createHash, randomUUID } from 'node:crypto'
import { imageRow, loadVpsSettings, publicVpsOptions, vpsClient } from './settings'
import { ACTION_PENDING, type VpsAction } from './hostinger-vps'
import { VPS_CLIENT_STATE, accessUrlFor, fitsLocation, vpsClientState, panelFamily, type VpsClientState } from './install-shared'
import { VPS_CYCLES } from '@/lib/commerce/vps-shared'
import { assertVmNotProtected, loadCloudSettings } from './cloud'
import { invalidateHostKeys } from './hostkeys'
import { connect } from 'node:net'

// «Os meus VPS» (Área do Cliente). Cada função recebe o id do cliente autenticado e só actua sobre serviços dele
// (services.profile_id). Nenhuma palavra-passe é guardada, registada ou enviada por e-mail: a palavra-passe root
// segue uma única vez, por HTTPS, para a API da Hostinger e é descartada. Consola: a API não a disponibiliza.

/* eslint-disable @typescript-eslint/no-explicit-any */
export class VpsManageError extends Error { constructor(message: string, public status = 400, public code?: string) { super(message) } }
const json = (v: unknown) => { if (!v) return null; try { return typeof v === 'string' ? JSON.parse(v) : v } catch { return null } }

export interface MyVps {
  id: string; name: string; plan: string; cycleLabel: string; orderId: string; orderNumber: string
  state: VpsClientState; stateLabel: string; stateHelp: string; message: string | null
  location: string | null; ip: string | null; power: string | null
  install: { id: string | null; label: string; category: string; includedOs: string | null; version: string | null } | null
  awaitingChoice: boolean; sshUser: string; accessUrl: string | null
  /** Gestão pela API disponível (VM da Hostinger associada). Em entrega manual: só suporte. */
  manageable: boolean; vmId: string | null; nextDue: string | null; reference: string
  /** Entrega: o cliente ainda não definiu senha root nem chave SSH (a senha gerada pela Hostinger não é devolvida). */
  accessPending: boolean; accessMethod: string | null; hostname: string | null; activatedAt: string | null
  /** Percurso da venda (pagamento validado → ativação → pronto) e acesso inicial disponível para revelar uma vez. */
  stage: VpsStage
  credentials: { available: boolean; expiresAt: string | null; revealedAt: string | null } | null
}

const BASE_SQL = `SELECT s.id, s.status, s.provisioning_status, s.provisioning_error, s.next_due_date, s.profile_id, s.external_ref,
    o.id order_id, COALESCE(o.order_number, 'importado') order_number, IF(s.activation_source = 'import' AND o.id IS NULL, 'paid', o.payment_status) payment_status, oi.options, oi.billing_cycle,
    COALESCE(p.name, s.service_name) plan_name, p.slug plan_slug, p.plan_specs,
    v.id op_id, v.provider, v.provider_vm_id, v.started_at, v.setup_status, v.provider_subscription_id, v.divergence, v.provider_status, v.ipv4, v.request, v.status op_status, v.access_method, v.access_configured_at, v.client_hostname, v.firewall_id, s.provisioned_at
  FROM services s LEFT JOIN orders o ON o.id = s.order_id LEFT JOIN order_items oi ON oi.id = s.order_item_id LEFT JOIN products p ON p.id = s.product_id
  LEFT JOIN vps_provider_orders v ON v.service_id = s.id
  WHERE s.profile_id = ? AND ((p.category = 'vps' AND p.subcategory IS NULL) OR (s.activation_source = 'import' AND s.service_type = 'vps')) AND s.status <> 'cancelled'`

async function toMyVps(r: any): Promise<MyVps> {
  const o = json(r.options) ?? {}
  const req = json(r.request) ?? {}
  const cur = req.current_image ?? o.image ?? null
  const awaiting = !!o.later && !o.image?.id
  let state = vpsClientState({ payment_status: r.payment_status, service_status: r.status, provisioning_status: r.provisioning_status, provisioning_error: r.provisioning_error, awaiting_choice: awaiting })
  const stage = vpsStage({ paymentStatus: r.payment_status, serviceActive: r.status === 'active' && r.provisioning_status === 'active', awaitingChoice: awaiting,
    op: r.op_id ? { status: r.op_status, started_at: r.started_at ? String(r.started_at) : null, provider_vm_id: r.provider_vm_id, provider_subscription_id: r.provider_subscription_id, provider_status: r.provider_status, setup_status: r.setup_status } : null,
    divergencePending: !!readDivergence(r).pending })
  // Etapas de ativação: o cliente vê «pagamento validado / a ativar», não «intervenção» (a equipa trata das verificações)
  if (['awaiting_activation', 'purchasing', 'purchase_unconfirmed', 'subscription_pending', 'needs_setup'].includes(stage) && state !== 'ready') state = 'preparing'
  const row = cur?.id ? await imageRow(cur.id) : null
  const ready = state === 'ready'
  const ip = ready ? r.ipv4 ?? null : null
  return {
    id: r.id, name: r.plan_name, plan: r.plan_name, cycleLabel: VPS_CYCLES.find(c => c.cycle === r.billing_cycle)?.label ?? r.billing_cycle ?? '—',
    orderId: r.order_id, orderNumber: r.order_number, state, stateLabel: state === 'preparing' ? VPS_STAGE_CLIENT[stage] : VPS_CLIENT_STATE[state].label,
    stateHelp: awaiting ? 'Escolha o que instalar para iniciarmos a preparação do VPS.' : VPS_CLIENT_STATE[state].help,
    // Mensagens internas (custos, ids do fornecedor) não são mostradas ao cliente
    message: state === 'intervention' && !awaiting ? 'A equipa foi notificada e está a tratar da activação. Pode pedir suporte com a referência abaixo.' : null,
    location: o.location?.label ?? null, ip, power: ready ? r.provider_status ?? null : null,
    install: cur ? { id: cur.id ?? null, label: cur.label, category: cur.category ?? row?.category ?? 'os', includedOs: cur.includedOs ?? row?.includedOs ?? null, version: cur.version ?? row?.version ?? null } : null,
    awaitingChoice: awaiting && r.payment_status === 'paid', sshUser: row?.sshUser ?? 'root', accessUrl: ready ? accessUrlFor(row?.accessUrl, ip) : null,
    manageable: ready && r.provider !== 'manual' && !!r.provider_vm_id, vmId: ready ? r.provider_vm_id ?? null : null,
    nextDue: r.next_due_date ? String(r.next_due_date instanceof Date ? r.next_due_date.toISOString() : r.next_due_date).slice(0, 10) : null,
    reference: `${r.order_number}${r.provider_vm_id ? ` · VM ${r.provider_vm_id}` : ''}`,
    accessPending: ready && !r.access_configured_at, accessMethod: r.access_method ?? null,
    hostname: ready ? (r.client_hostname ?? req.hostname ?? null) : null,
    activatedAt: r.provisioned_at ? String(r.provisioned_at instanceof Date ? r.provisioned_at.toISOString() : r.provisioned_at).slice(0, 10) : null,
    stage, credentials: ready ? await accessSecretInfo(r.id) : null,
  }
}

export async function listMyVps(profileId: string): Promise<MyVps[]> {
  const [rows] = await getPool().query(`${BASE_SQL} ORDER BY s.created_at DESC`, [profileId]) as any
  return Promise.all((rows as any[]).map(toMyVps))
}
async function own(profileId: string, serviceId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(String(serviceId))) throw new VpsManageError('VPS não encontrado.', 404)
  const [[r]] = await getPool().query(`${BASE_SQL} AND s.id = ?`, [profileId, serviceId]) as any
  if (!r) throw new VpsManageError('VPS não encontrado.', 404) // também para VPS de outro cliente (sem revelar que existe)
  return r
}
export async function getMyVps(profileId: string, serviceId: string) { return toMyVps(await own(profileId, serviceId)) }

export async function audit(r: { op_id: string | null; id: string }, event: string, detail: string, actor: string) {
  const opId = r.op_id
  if (opId) await getPool().query('INSERT INTO vps_provider_events (id, provider_order_id, event, detail, actor) VALUES (?, ?, ?, ?, ?)', [randomUUID(), opId, event, detail.slice(0, 500), actor]).catch(() => {})
  await getPool().query("INSERT INTO activity_logs (id, profile_id, action, entity_type, entity_id, description) VALUES (UUID(), ?, 'update', 'service', ?, ?)", [actor, r.id, `VPS: ${detail}`.slice(0, 500)]).catch(() => {})
}
/** VM gerível pelo cliente: serviço pronto, VM da Hostinger associada e API acessível. */
async function managed(profileId: string, serviceId: string) {
  const r = await own(profileId, serviceId)
  const v = await toMyVps(r)
  if (!v.manageable || !r.provider_vm_id) throw new VpsManageError('A gestão deste VPS não está disponível no portal: peça suporte com a referência indicada.', 409)
  // Infraestrutura protegida: nenhuma operação (mesmo que, por erro, estivesse associada a um cliente)
  await assertVmNotProtected(r.provider_vm_id).catch(e => { throw new VpsManageError(e.message, 403) })
  // A VM tem de pertencer a ESTE serviço: nunca uma VM interna nem uma ligada a outro serviço/cliente (defesa em profundidade)
  const [[claim]] = await getPool().query("SELECT 1 x FROM vps_instances WHERE provider_vm_id = ? AND (is_internal = 1 OR (link_status = 'linked' AND service_id IS NOT NULL AND service_id <> ?)) LIMIT 1", [String(r.provider_vm_id), serviceId]).catch(() => [[null]]) as any
  const [[other]] = await getPool().query('SELECT 1 x FROM vps_provider_orders WHERE provider_vm_id = ? AND service_id <> ? LIMIT 1', [String(r.provider_vm_id), serviceId]).catch(() => [[null]]) as any
  if (claim || other) throw new VpsManageError('Este VPS não está associado à sua conta de forma exclusiva: peça suporte.', 403)
  if (!(await loadCloudSettings()).operations.clientManagement) throw new VpsManageError('A gestão pelo portal está temporariamente desactivada. Peça suporte.', 503)
  const cl = await vpsClient('read')
  if ('error' in cl) throw new VpsManageError('Gestão temporariamente indisponível. Tente mais tarde ou peça suporte.', 503)
  return { r, v, client: cl.client, vmId: String(r.provider_vm_id) }
}

/** Terminal SSH: reutiliza TODAS as verificações de titularidade de managed() (dono, VM protegida, interna, de outro serviço, API) e exige VPS pronto com IP. */
export async function ownedVmForTerminal(profileId: string, serviceId: string) {
  const { r, v, vmId } = await managed(profileId, serviceId)
  if (v.state !== 'ready') throw new VpsManageError('O VPS ainda não está pronto.', 409, 'not_ready')
  if (!v.ip) throw new VpsManageError('Este VPS ainda não tem endereço IP.', 409, 'no_ip')
  return { r, v, vmId, ip: v.ip, user: v.sshUser }
}

/** Estado em tempo real (estado da VM e últimas acções) para mostrar o progresso. */
export async function liveStatus(profileId: string, serviceId: string) {
  const { r, client, vmId } = await managed(profileId, serviceId)
  const vm = await client.virtualMachine(vmId).catch(() => null)
  if (!vm) throw new VpsManageError('Não foi possível consultar o estado do VPS agora.', 503)
  const actions = (await client.actions(vmId).catch(() => [] as VpsAction[])).slice(0, 5)
  if (vm.state && vm.state !== r.provider_status) await getPool().query('UPDATE vps_provider_orders SET provider_status = ? WHERE id = ?', [vm.state, r.op_id]).catch(() => {})
  const busy = (vm as any).actions_lock === 'locked' || actions.some(a => ACTION_PENDING.includes(String(a.state)))
  return { state: vm.state ?? null, ip: vm.ipv4?.[0]?.address ?? null, busy, actions: actions.map(a => ({ id: a.id, name: a.name ?? null, state: a.state, at: a.updated_at ?? a.created_at ?? null })) }
}

/** Revelação ÚNICA da senha inicial definida pela equipa: só o dono, só com o VPS pronto; o valor cifrado é apagado. */
export async function revealInitialAccess(profileId: string, serviceId: string) {
  const r = await own(profileId, serviceId)
  const v = await toMyVps(r)
  if (v.state !== 'ready') throw new VpsManageError('O VPS ainda não está pronto: as credenciais ficam disponíveis quando a instalação terminar.', 409)
  await assertVmNotProtected(r.provider_vm_id).catch(e => { throw new VpsManageError(e.message, 403) })
  const pw = await revealAccessSecret(r.id)
  if (!pw) throw new VpsManageError('Não há credenciais iniciais por mostrar (já foram reveladas ou expiraram). Defina uma nova senha root abaixo.', 410)
  await audit(r, 'client_access_revealed', 'credenciais iniciais reveladas ao cliente (valor não registado)', profileId)
  return { password: pw, user: v.sshUser, host: v.ip, hostname: v.hostname }
}

/** Ligar, desligar, reiniciar — só quando o estado actual o permite e nenhuma operação está em curso. */
export async function powerAction(profileId: string, serviceId: string, op: string) {
  if (!['start', 'stop', 'restart'].includes(op)) throw new VpsManageError('Operação inválida.')
  const { r, client, vmId } = await managed(profileId, serviceId)
  const vm = await client.virtualMachine(vmId).catch(() => null)
  if (!vm) throw new VpsManageError('Não foi possível confirmar o estado do VPS: nada foi alterado.', 503)
  const acts = await client.actions(vmId).catch(() => null)
  if ((vm as any).actions_lock === 'locked' || acts?.some(a => ACTION_PENDING.includes(String(a.state)))) throw new VpsManageError('Há uma operação em curso neste VPS. Aguarde que termine.', 409)
  const allowed = op === 'start' ? vm.state === 'stopped' : vm.state === 'running'
  if (!allowed) throw new VpsManageError(op === 'start' ? 'O VPS já está ligado (ou num estado que não permite ligar).' : 'O VPS não está ligado: esta operação não está disponível agora.', 409)
  const res = await client.manage(vmId, op as 'start' | 'stop' | 'restart')
  if (!res.ok) throw new VpsManageError(`A Hostinger não aceitou a operação (${res.message}).`, 502)
  await audit(r, `client_${op}`, `${op} pedido pelo cliente (acção ${res.action?.id ?? '—'})`, profileId)
  return { action: res.action }
}

/** Regras da Hostinger para a palavra-passe root (12–50, maiúscula, minúscula, número e símbolo permitido). */
export function rootPasswordProblem(pw: string): string | null {
  if (pw.length < 12 || pw.length > 50) return 'Use entre 12 e 50 caracteres.'
  if (!/[A-Z]/.test(pw) || !/[a-z]/.test(pw) || !/\d/.test(pw)) return 'Inclua maiúsculas, minúsculas e números.'
  if (!/[-().&@?'#;/,+]/.test(pw)) return "Inclua pelo menos um destes símbolos: - ( ) . & @ ? ' # ; / , +"
  if (/[^A-Za-z0-9\-().&@?'#;/,+]/.test(pw)) return "Só são permitidos letras, números e os símbolos - ( ) . & @ ? ' # ; / , +"
  return null
}
export async function setRootPassword(profileId: string, serviceId: string, password: unknown) {
  const pw = typeof password === 'string' ? password : ''
  const problem = rootPasswordProblem(pw)
  if (problem) throw new VpsManageError(problem, 422)
  const { r, client, vmId } = await managed(profileId, serviceId)
  const res = await client.manage(vmId, 'root-password', { password: pw })
  if (!res.ok) throw new VpsManageError(res.status === 422 ? 'A Hostinger recusou esta palavra-passe (pode constar de listas de palavras-passe comprometidas). Escolha outra.' : `Não foi possível alterar a palavra-passe (${res.message}).`, res.status === 422 ? 422 : 502)
  await audit(r, 'client_root_password', 'palavra-passe root definida pelo cliente (valor não guardado)', profileId)
  await getPool().query("UPDATE vps_provider_orders SET access_method = 'password', access_configured_at = COALESCE(access_configured_at, CURRENT_TIMESTAMP(6)) WHERE id = ?", [r.op_id])
  return { action: res.action }
}

/** Impressão digital SHA256 de uma chave pública OpenSSH (o corpo em base64 é a própria chave pública: não é segredo). */
export function sshFingerprint(key: string): string {
  const body = String(key).trim().split(/\s+/)[1] ?? ''
  try { return `SHA256:${createHash('sha256').update(Buffer.from(body, 'base64')).digest('base64').replace(/=+$/, '')}` } catch { return 'SHA256:?' }
}
const SSH_KEY = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/]{40,}={0,3}(?: [^\r\n]{0,200})?$/
export async function addSshKey(profileId: string, serviceId: string, key: unknown) {
  const k = String(key ?? '').trim().replace(/\s+/g, ' ')
  if (k.length > 8000 || !SSH_KEY.test(k)) throw new VpsManageError('Chave pública SSH inválida. Cole a chave completa (ex.: «ssh-ed25519 AAAA… nome»). Nunca cole a chave privada.', 422)
  const { r, client, vmId } = await managed(profileId, serviceId)
  const res = await client.manage(vmId, 'ssh-keys-add', { keys: [k] })
  if (!res.ok) throw new VpsManageError(`Não foi possível adicionar a chave (${res.message}).`, 502)
  await audit(r, 'client_ssh_key', `chave SSH ${k.split(' ')[0]} adicionada (${sshFingerprint(k)})`, profileId)
  await getPool().query("UPDATE vps_provider_orders SET access_method = COALESCE(access_method, 'ssh_key'), access_configured_at = COALESCE(access_configured_at, CURRENT_TIMESTAMP(6)) WHERE id = ?", [r.op_id])
  return { action: res.action }
}
export async function listSshKeys(profileId: string, serviceId: string) {
  const { client, vmId } = await managed(profileId, serviceId)
  return (await client.sshKeys(vmId).catch(() => [])).map(k => { const [type, body, ...c] = k.split(' '); return { type, fingerprint: `${body?.slice(0, 12)}…${body?.slice(-8)}`, comment: c.join(' ') || null } })
}

/** Opções que o cliente pode instalar (reinstalar ou escolher mais tarde): licença incluída e compatíveis. */
async function installChoices(r: any, locationId: string | null) {
  let specs: { ramGb?: number | null } = {}
  try { specs = json(r.plan_specs) ?? {} } catch { /* */ }
  const o = await publicVpsOptions({ slug: r.plan_slug, ramGb: specs.ramGb ?? null })
  return o.images.filter(i => fitsLocation(i, locationId))
}
export async function availableInstalls(profileId: string, serviceId: string, opts: { includePanels?: boolean } = {}) {
  const r = await own(profileId, serviceId)
  const o = json(r.options) ?? {}
  const req = json(r.request) ?? {}
  const current = String((req.current_image ?? o.image)?.id ?? '')
  // Licença paga: só a já paga (a mesma imagem); outras licenças pagas exigem nova encomenda/suporte
  // Painéis têm fluxo próprio («Instalar painel»: licença confirmada, requisitos, estado): não entram na reinstalação de SO/aplicações
  return (await installChoices(r, o.location?.id ?? null)).filter(i => (opts.includePanels || i.category !== 'panel') && (i.license.type === 'included' || i.id === current))
}

/** Reinstalar (apaga todos os dados): exige confirmação explícita e separada. Reserva atómica por VPS (ver startImageInstall). */
export async function reinstall(profileId: string, serviceId: string, input: { image?: unknown; acceptDataLoss?: unknown; confirmText?: unknown }) {
  return startImageInstall(profileId, serviceId, input, 'os')
}

// ───────────────────────── Instalar painel (e reinstalar SO) ─────────────────────────
// A API da Hostinger (OpenAPI 6.3.0) só devolve {id, name, description, documentation} por template: NÃO classifica painéis nem indica
// licença, requisitos ou compatibilidade. A categoria, a licença (e a sua confirmação), a RAM mínima, os planos/localizações e o endereço de
// acesso vêm do catálogo do administrador («Cloud VPS → SO e aplicações»), associados ao id real do template. A elegibilidade é recalculada
// no servidor a cada pedido (dono, estado do serviço, VM protegida/interna, catálogo, licença, plano, localização, RAM, estado e acções da VM,
// existência do template no fornecedor) e a instalação reutiliza a operação de reinstalação (`recreate`) com reserva atómica.

export interface PanelOption {
  id: string; label: string; panel: string; version: string | null; includedOs: string | null
  license: { type: 'included' | 'paid'; confirmed: boolean; monthlyKz: number | null; note: string | null; text: string }
  manual: boolean; current: boolean; accessKnown: boolean
  eligible: boolean; reasons: string[]; limitations: string[]
}
export interface InstallOpView {
  id: string; kind: string; templateId: string; label: string; panel: string | null; includedOs: string | null
  status: string; stage: 'accepted' | 'running' | 'installed' | 'unconfirmed' | 'failed' | 'sending'; stageLabel: string; help: string
  requestedAt: string | null; finishedAt: string | null; active: boolean
  panelAccess: null | { state: 'available' | 'starting' | 'unknown_address'; url: string | null; nextStep: string | null; passwordPending: boolean }
}
export interface PanelCatalog {
  status: 'ok' | 'empty' | 'provider_unavailable'; message: string | null
  vm: { state: string | null; ramGb: number | null; busy: boolean; providerPlan: string | null; cpus: number | null; diskGb: number | null; currentImage: string | null; commercialPlan: string | null; divergence: string | null } | null
  panels: PanelOption[]; operation: InstallOpView | null
}
const NO_EVIDENCE_SECONDS = () => Math.max(5, Number(process.env.VPS_INSTALL_NO_EVIDENCE_SECONDS) || 120)
const licenseText = (l: { type: string; confirmed: boolean; monthlyKz: number | null }) =>
  l.type === 'paid' ? (l.confirmed ? `Licença paga${l.monthlyKz ? ` (${l.monthlyKz.toLocaleString('pt-PT')} Kz/mês)` : ''} — confirmada` : 'Licença paga — por confirmar')
    : l.confirmed ? 'Sem licença adicional — confirmado' : 'Licença por confirmar pela equipa'

async function liveVm(client: any, vmId: string) {
  try {
    const [vm, acts] = await Promise.all([client.virtualMachine(vmId), client.actions(vmId)])
    return { ok: true as const, vm, acts: acts as VpsAction[] }
  } catch { return { ok: false as const, vm: null, acts: [] as VpsAction[] } }
}
const vmRamGb = (vm: any) => (vm?.memory ? Math.round((Number(vm.memory) / 1024) * 10) / 10 : null)

/** Elegibilidade de uma opção (revalidada no servidor em cada pedido). Reúne motivos de bloqueio e limitações não verificáveis. */
function evaluate(img: any, ctx: { plan: { slug: string; ramGb: number | null }; locationId: string | null; currentId: string; live: Awaited<ReturnType<typeof liveVm>>; templates: Map<string, string> | null; active: any | null }) {
  const reasons: string[] = [], limitations: string[] = []
  const { live } = ctx
  if (ctx.active) reasons.push('Há uma instalação em curso ou por confirmar neste VPS.')
  if (!/^\d+$/.test(img.id) || img.source === 'manual') reasons.push('Este painel é instalado manualmente pela equipa: peça suporte.')
  if (!fitsLocation(img, ctx.locationId)) reasons.push('Indisponível na localização deste VPS.')
  if (img.plans?.length && !img.plans.includes(ctx.plan.slug)) reasons.push('Não compatível com o plano deste VPS.')
  const ramGb = vmRamGb(live.vm) ?? ctx.plan.ramGb
  if (img.minRamGb) {
    if (ramGb != null && ramGb < img.minRamGb) reasons.push(`Requer pelo menos ${img.minRamGb} GB de RAM (este VPS tem ${ramGb} GB).`)
    else if (ramGb == null) limitations.push('Não foi possível verificar a RAM do VPS face ao mínimo exigido.')
  } else limitations.push('A API da Hostinger não indica requisitos mínimos por painel e a equipa não definiu a RAM mínima: não verificado.')
  const cur = img.id === ctx.currentId
  if (img.license.type === 'paid' && !cur) reasons.push('Requer uma licença paga que a ViralizaHost não contrata automaticamente: peça suporte para a contratar e instalar.')
  else if (!img.licenseConfirmed && !cur) reasons.push('Licença e requisitos por confirmar pela equipa: ainda não é possível instalar. Pedir suporte acelera a confirmação.')
  if (cur) reasons.push('Este painel já está instalado neste VPS.')
  if (ctx.templates && !ctx.templates.has(img.id)) reasons.push('Esta imagem já não está disponível no fornecedor.')
  // O ID tem de continuar a ser o MESMO produto no fornecedor: se o nome do template já não é o do painel (ex.: ID reutilizado para outra aplicação), bloqueia
  else if (ctx.templates && img.category === 'panel') {
    const fam = panelFamily(`${img.name ?? ''} ${img.label ?? ''}`), live = ctx.templates.get(img.id) ?? ''
    if (fam && panelFamily(live) !== fam) reasons.push(`O nome desta imagem no fornecedor («${live || 'sem nome'}») não corresponde ao painel ${fam}: bloqueado até a equipa confirmar o ID.`)
  }
  if (live.ok) {
    const st = String(live.vm?.state ?? '')
    if (!['running', 'stopped'].includes(st)) reasons.push(`O VPS está no estado «${st || 'desconhecido'}»: aguarde que fique ligado ou desligado.`)
    if (live.vm?.actions_lock === 'locked' || live.acts.some(a => ACTION_PENDING.includes(String(a.state)))) reasons.push('Há uma operação em curso neste VPS. Aguarde que termine.')
  } else reasons.push('Não foi possível consultar o estado do VPS no fornecedor agora. Tente mais tarde.')
  return { eligible: reasons.length === 0, reasons, limitations }
}

async function templateIds(client: any): Promise<Map<string, string> | null> {
  try { return new Map((await client.templates() as { id: number; name?: string }[]).map(t => [String(t.id), String(t.name ?? '')] as [string, string])) } catch { return null }
}

async function planCtx(r: any) {
  let specs: { ramGb?: number | null } = {}
  try { specs = json(r.plan_specs) ?? {} } catch { /* */ }
  return { slug: String(r.plan_slug ?? ''), ramGb: specs.ramGb ?? null }
}

/** Recursos REAIS da VM no fornecedor face ao nome comercial do plano: divergências ficam visíveis (a elegibilidade usa sempre a VM real). */
export function specsView(r: any, vm: any) {
  let specs: { ramGb?: number | null; diskGb?: number | null; vcpu?: number | null } = {}
  try { specs = json(r.plan_specs) ?? {} } catch { /* */ }
  const ramGb = vmRamGb(vm), diskGb = vm?.disk ? Math.round(Number(vm.disk) / 1024) : null
  const diffs: string[] = []
  if (specs.ramGb != null && ramGb != null && Math.abs(specs.ramGb - ramGb) > 0.5) diffs.push(`RAM ${ramGb} GB no fornecedor vs ${specs.ramGb} GB no plano`)
  if (specs.diskGb != null && diskGb != null && Math.abs(specs.diskGb - diskGb) > 5) diffs.push(`disco ${diskGb} GB vs ${specs.diskGb} GB`)
  if (specs.vcpu != null && vm?.cpus != null && Number(vm.cpus) !== Number(specs.vcpu)) diffs.push(`${vm.cpus} vCPU vs ${specs.vcpu}`)
  return { providerPlan: vm?.plan ? String(vm.plan) : null, cpus: vm?.cpus != null ? Number(vm.cpus) : null, diskGb, currentImage: vm?.template?.name ? String(vm.template.name) : null, commercialPlan: r.plan_name ? String(r.plan_name) : null,
    divergence: diffs.length ? `Os recursos reais deste VPS no fornecedor diferem do plano «${r.plan_name ?? ''}»: ${diffs.join('; ')}. A elegibilidade usa sempre os recursos reais.` : null }
}

/** Catálogo de painéis para este VPS do cliente, com elegibilidade, estado do fornecedor e da última operação. */
export async function panelCatalog(profileId: string, serviceId: string): Promise<PanelCatalog> {
  const { r, client, vmId } = await managed(profileId, serviceId)
  const o = json(r.options) ?? {}, req = json(r.request) ?? {}
  const currentId = String((req.current_image ?? o.image)?.id ?? '')
  const [live, templates, active] = await Promise.all([liveVm(client, vmId), templateIds(client), reconcileActive(r, client, vmId)])
  const plan = await planCtx(r)
  // Todos os painéis activados pelo administrador: os incompatíveis com este VPS aparecem bloqueados, com o motivo
  const panels: PanelOption[] = []
  for (const full of (await loadVpsSettings()).images.filter(x => x.enabled && x.category === 'panel')) {
    const e = evaluate(full, { plan, locationId: o.location?.id ?? null, currentId, live, templates, active })
    // Sem consulta ao fornecedor não se pode confirmar o template: bloqueado com motivo próprio
    if (templates === null) { e.reasons.push('Não foi possível confirmar a imagem com o fornecedor agora. Tente mais tarde.'); e.eligible = false }
    const lic = { type: full.license.type, confirmed: full.licenseConfirmed === true, monthlyKz: full.license.monthlyKz ?? null, note: full.license.note ?? null }
    panels.push({ id: full.id, label: full.label, panel: full.name, version: full.version, includedOs: full.includedOs, license: { ...lic, text: licenseText(lic) },
      manual: !/^\d+$/.test(full.id) || full.source === 'manual', current: full.id === currentId, accessKnown: !!full.accessUrl, ...e })
  }
  panels.sort((a, b) => Number(b.eligible) - Number(a.eligible) || (/cloudpanel/i.test(b.label) ? 1 : 0) - (/cloudpanel/i.test(a.label) ? 1 : 0) || (/cpanel/i.test(b.label) ? 1 : 0) - (/cpanel/i.test(a.label) ? 1 : 0) || a.label.localeCompare(b.label))
  const status: PanelCatalog['status'] = templates === null ? 'provider_unavailable' : panels.length === 0 ? 'empty' : 'ok'
  const message = status === 'provider_unavailable' ? 'Não foi possível consultar o catálogo de imagens do fornecedor agora. Isto é temporário: tente novamente dentro de instantes.'
    : status === 'empty' ? 'Ainda não há imagens de painel publicadas para este VPS. Os sistemas operativos continuam disponíveis em «Reinstalar»; peça suporte para saber se um painel pode ser instalado.' : null
  const op = await latestOperation(serviceId, r)
  return { status, message, vm: live.ok ? { state: live.vm?.state ?? null, ramGb: vmRamGb(live.vm), busy: live.vm?.actions_lock === 'locked' || live.acts.some(a => ACTION_PENDING.includes(String(a.state))), ...specsView(r, live.vm) } : null, panels, operation: op }
}

/** Reconcilia a operação activa com o fornecedor (sem enviar nada): aceita, em curso, concluída, falhada ou por confirmar. */
async function reconcileActive(r: any, client: any, vmId: string): Promise<any | null> {
  const db = getPool()
  const [[op]] = await db.query('SELECT * FROM vps_install_operations WHERE service_id = ? AND active = 1', [r.id]) as any
  if (!op) return null
  if (['reserved', 'sending'].includes(op.status) && Date.now() - new Date(op.requested_at).getTime() < 90_000) return op   // ainda a ser enviada
  const live = await liveVm(client, vmId)
  if (!live.ok) return op                                              // sem consulta: mantém o estado (não repete)
  const target = String(op.template_id), sentAt = new Date(op.sent_at ?? op.requested_at).getTime()
  // Só contam acções posteriores ao pedido (id acima da linha de base; sem base, pelo relógio com folga curta): uma instalação anterior não prova esta
  const base = op.baseline_action != null ? Number(op.baseline_action) : null
  const recent = live.acts.filter(a => base != null && Number.isFinite(Number(a.id)) ? Number(a.id) > base : new Date(a.created_at ?? 0).getTime() >= sentAt - 3_000)
  const vmState = String(live.vm?.state ?? ''), tplId = String(live.vm?.template?.id ?? '')
  const pending = live.vm?.actions_lock === 'locked' || recent.some(a => ACTION_PENDING.includes(String(a.state)))
  const errored = recent.find(a => String(a.state) === 'error')
  const set = async (status: string, message: string | null, finish: boolean, action?: string | null) => {
    await db.query(`UPDATE vps_install_operations SET status = ?, message = ?, action_id = COALESCE(?, action_id)${finish ? ', active = NULL, finished_at = CURRENT_TIMESTAMP(6)' : ''} WHERE id = ?`, [status, message, action ?? null, op.id])
    return { ...op, status, message, active: finish ? null : 1 }
  }
  const act = recent[0]
  if (errored) { const x = await set('failed', 'A instalação falhou no fornecedor.', true, String(errored.id)); await auditOp(r, op, 'client_install_failed', 'a instalação falhou no fornecedor'); return finishNull(x) }
  if (vmState === 'recreating' || pending) return await set('running', null, false, act ? String(act.id) : null)
  if (recent.length && vmState === 'running' && (tplId === target || recent.some(a => String(a.state) === 'success'))) {
    const x = await set('succeeded', null, true, act ? String(act.id) : null); await auditOp(r, op, 'client_install_done', 'instalação concluída (VM em execução)'); return finishNull(x)
  }
  if (op.status === 'unknown' || op.status === 'sending') {
    // Sem qualquer sinal do pedido passado o tempo de segurança: não chegou ao fornecedor → pode repetir
    if (!recent.length && vmState !== 'recreating' && Date.now() - sentAt > NO_EVIDENCE_SECONDS() * 1000) {
      const x = await set('failed', 'O pedido não chegou ao fornecedor (sem acção registada). Pode tentar de novo.', true)
      await auditOp(r, op, 'client_install_failed', 'sem evidência do pedido no fornecedor; operação libertada'); return finishNull(x)
    }
    return op
  }
  return op
}
const finishNull = (_x?: unknown) => null as null // eslint-disable-line @typescript-eslint/no-unused-vars
async function auditOp(r: any, op: any, event: string, text: string) {
  await audit({ op_id: r.op_id, id: r.id }, event, `${text}: «${op.template_label}» (template ${op.template_id}, ${op.kind}) na VM ${op.provider_vm_id}`, op.profile_id)
}

async function probePanel(ip: string | null, urlTpl: string | null): Promise<'ok' | 'down'> {
  if (!ip || !urlTpl) return 'down'
  let port = 443
  try { const u = new URL(urlTpl.replace(/\{ip\}/g, ip)); port = Number(u.port) || (u.protocol === 'http:' ? 80 : 443) } catch { return 'down' }
  const testMode = process.env.VPS_PANEL_PROBE_TEST === '1'   // só no ambiente de ensaio (up.sh); nunca definido em produção
  const host = testMode ? '127.0.0.1' : ip
  if (!testMode && /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(ip)) return 'down'
  return await new Promise<'ok' | 'down'>(resolve => {
    const s = connect({ host, port, timeout: 3000 })
    s.once('connect', () => { s.destroy(); resolve('ok') }); s.once('timeout', () => { s.destroy(); resolve('down') }); s.once('error', () => resolve('down'))
  })
}

async function latestOperation(serviceId: string, r: any): Promise<InstallOpView | null> {
  const [[op]] = await getPool().query('SELECT * FROM vps_install_operations WHERE service_id = ? ORDER BY requested_at DESC LIMIT 1', [serviceId]) as any
  if (!op) return null
  const st = String(op.status)
  const stage: InstallOpView['stage'] = st === 'succeeded' ? 'installed' : st === 'failed' ? 'failed' : st === 'unknown' ? 'unconfirmed' : st === 'running' ? 'running' : st === 'sending' || st === 'reserved' ? 'sending' : 'accepted'
  const LABEL = { accepted: 'Pedido aceite', running: 'Instalação em curso', installed: 'Instalação concluída', unconfirmed: 'Resultado por confirmar', failed: 'Erro na instalação', sending: 'A enviar o pedido' } as const
  const HELP = {
    accepted: 'O fornecedor aceitou o pedido. A instalação começa em instantes.', running: 'O VPS está a ser reinstalado. Pode sair desta página: o estado é recuperado quando voltar.',
    installed: 'A reinstalação terminou. O painel pode demorar alguns minutos a arrancar.', unconfirmed: 'Não recebemos uma resposta conclusiva do fornecedor. Estamos a confirmar o estado: não repita o pedido.',
    failed: op.message ?? 'A instalação não foi concluída.', sending: 'A enviar o pedido ao fornecedor…',
  } as const
  const img = await imageRow(op.template_id)
  let panelAccess: InstallOpView['panelAccess'] = null
  if (stage === 'installed' && op.kind === 'panel') {
    const ip = r.ipv4 ?? null
    const [[pw]] = await getPool().query("SELECT 1 x FROM vps_provider_events WHERE provider_order_id = ? AND event = 'client_panel_password' AND created_at >= ? LIMIT 1", [r.op_id, op.requested_at]) as any
    if (!img?.accessUrl) panelAccess = { state: 'unknown_address', url: null, nextStep: 'O endereço de acesso a este painel ainda não está confirmado pela ViralizaHost. Peça suporte para o receber.', passwordPending: !pw }
    else if (await probePanel(ip, img.accessUrl) === 'ok') panelAccess = { state: 'available', url: accessUrlFor(img.accessUrl, ip), nextStep: pw ? 'Abra o painel e termine a configuração inicial (conta de administrador e domínio).' : 'Defina a palavra-passe do painel e abra o painel para a configuração inicial.', passwordPending: !pw }
    else panelAccess = { state: 'starting', url: null, nextStep: 'A reinstalação terminou, mas o painel ainda não responde. Aguarde alguns minutos e volte a verificar.', passwordPending: !pw }
  }
  return { id: op.id, kind: op.kind, templateId: String(op.template_id), label: op.template_label, panel: op.kind === 'panel' ? img?.name ?? op.template_label : null, includedOs: op.included_os, status: st, stage, stageLabel: LABEL[stage], help: HELP[stage],
    requestedAt: op.requested_at ? new Date(op.requested_at).toISOString() : null, finishedAt: op.finished_at ? new Date(op.finished_at).toISOString() : null, active: !!op.active, panelAccess }
}

/** Estado recuperável da última instalação (reconcilia com o fornecedor antes de responder). */
export async function installStatus(profileId: string, serviceId: string) {
  const { r, client, vmId } = await managed(profileId, serviceId)
  await reconcileActive(r, client, vmId)
  return latestOperation(serviceId, r)
}

/**
 * Instala uma imagem (SO ou painel) usando o `recreate` do fornecedor. Destrutivo: exige confirmação explícita (REINSTALAR).
 * 1) titularidade/estado/VM protegida (managed); 2) elegibilidade recalculada no servidor; 3) reserva atómica (um pedido activo por VPS);
 * 4) um único pedido; 5) timeout/resposta inconclusiva → «unknown»: não se repete antes de reconciliar com o fornecedor.
 */
export async function startImageInstall(profileId: string, serviceId: string, input: { image?: unknown; acceptDataLoss?: unknown; confirmText?: unknown }, expect: 'os' | 'panel') {
  if (input.acceptDataLoss !== true || String(input.confirmText ?? '').trim().toUpperCase() !== 'REINSTALAR') throw new VpsManageError('Confirme que aceita a perda de todos os dados e escreva REINSTALAR.', 422)
  const { r, client, vmId } = await managed(profileId, serviceId)
  const o = json(r.options) ?? {}, req0 = json(r.request) ?? {}
  const currentId = String((req0.current_image ?? o.image)?.id ?? '')
  const imageId = String(input.image ?? '')
  // Estado anterior por reconciliar (timeout, pedido em curso): não se envia nada novo
  const active = await reconcileActive(r, client, vmId)
  if (active) throw new VpsManageError(active.status === 'unknown' ? 'Há um pedido anterior com resultado por confirmar. Estamos a consultar o fornecedor: aguarde antes de repetir.' : 'Já há uma instalação em curso neste VPS. Aguarde que termine.', 409, 'busy')
  let img: any
  if (expect === 'panel') {
    const plan = await planCtx(r)
    const full = (await loadVpsSettings()).images.find(i => i.id === imageId && i.category === 'panel' && i.enabled) ?? null
    if (!full) throw new VpsManageError('Painel indisponível para este VPS (catálogo, plano ou localização). Escolha outro ou peça suporte.', 422, 'panel_unavailable')
    const live = await liveVm(client, vmId), templates = await templateIds(client)
    if (templates === null) throw new VpsManageError('Não foi possível confirmar a imagem com o fornecedor agora. Nada foi enviado; tente mais tarde.', 503, 'provider_unavailable')
    const ev = evaluate(full, { plan, locationId: o.location?.id ?? null, currentId, live, templates, active: null })
    if (!ev.eligible) throw new VpsManageError(`Este painel não pode ser instalado: ${ev.reasons[0]}`, 422, 'panel_ineligible')
    img = full
  } else {
    const choices = await availableInstalls(profileId, serviceId)
    const c = choices.find(i => i.id === imageId)
    if (!c) throw new VpsManageError('Instalação indisponível para este VPS (localização, plano ou licença). Escolha outra ou peça suporte.', 422)
    if (!/^\d+$/.test(c.id)) throw new VpsManageError('Esta instalação é feita pela equipa: peça suporte.', 409)
    img = c
    const live = await liveVm(client, vmId)
    if (live.ok && (live.vm?.actions_lock === 'locked' || live.acts.some(a => ACTION_PENDING.includes(String(a.state))))) throw new VpsManageError('Há uma operação em curso neste VPS. Aguarde que termine.', 409)
  }
  const opId = randomUUID(), kind = expect === 'panel' ? 'panel' : (img.category ?? 'os')
  const before = await liveVm(client, vmId)
  const ids = before.acts.map(a => Number(a.id)).filter(Number.isFinite)
  const baseline = before.ok ? (ids.length ? Math.max(...ids) : 0) : null
  try {
    await getPool().query("INSERT INTO vps_install_operations (id, service_id, profile_id, provider_vm_id, kind, template_id, template_label, included_os, license_type, license_confirmed, baseline_action, status, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', 1)",
      [opId, serviceId, profileId, vmId, kind, img.id, String(img.label).slice(0, 160), img.includedOs ?? null, img.license?.type ?? null, img.licenseConfirmed ? 1 : 0, baseline])
  } catch (e) {
    if ((e as { code?: string }).code === 'ER_DUP_ENTRY') throw new VpsManageError('Já há uma instalação em curso neste VPS. Aguarde que termine.', 409, 'busy')
    throw e
  }
  await getPool().query("UPDATE vps_install_operations SET status = 'sending', sent_at = CURRENT_TIMESTAMP(6) WHERE id = ?", [opId])
  await audit(r, 'client_install_requested', `instalação pedida pelo cliente: «${img.label}» (template ${img.id}, ${kind}) na VM ${vmId}; confirmação de perda de dados dada`, profileId)
  const res = await client.manage(vmId, 'recreate', { template_id: Number(img.id) })
  const opRow = { template_label: img.label, template_id: img.id, kind, provider_vm_id: vmId, profile_id: profileId }
  if (!res.ok) {
    const definitive = [400, 401, 403, 404, 409, 422].includes(res.status)
    if (definitive) {
      await getPool().query("UPDATE vps_install_operations SET status = 'failed', active = NULL, finished_at = CURRENT_TIMESTAMP(6), message = ? WHERE id = ?", [`O fornecedor recusou o pedido (${res.message})`.slice(0, 400), opId])
      await auditOp(r, opRow, 'client_install_failed', `pedido recusado pelo fornecedor (HTTP ${res.status}); nada foi alterado`)
      throw new VpsManageError(`A Hostinger não aceitou a instalação (${res.message}). Nada foi alterado.`, 502)
    }
    // Timeout / ligação perdida / 5xx: o pedido pode ter sido executado. Fica «unknown» (activa) até reconciliar; a chave de host pode ter mudado.
    await getPool().query("UPDATE vps_install_operations SET status = 'unknown', message = ? WHERE id = ?", ['Resposta inconclusiva do fornecedor: a confirmar.', opId])
    await invalidateHostKeys(r.id, 'reinstall')
    await auditOp(r, opRow, 'client_install_unknown', `resultado por confirmar (HTTP ${res.status || 'sem resposta'})`)
    return { ok: true, unconfirmed: true, operationId: opId, message: 'Não recebemos uma resposta conclusiva do fornecedor. O pedido pode ter sido aceite: estamos a confirmar. Não repita.' }
  }
  const req = json(r.request) ?? {}
  req.current_image = { id: img.id, label: img.label, category: img.category, name: img.name, version: img.version, includedOs: img.includedOs }
  await getPool().query('UPDATE vps_provider_orders SET request = ? WHERE id = ?', [JSON.stringify(req), r.op_id])
  await getPool().query("UPDATE vps_install_operations SET status = 'accepted', action_id = ?, message = NULL WHERE id = ?", [res.action?.id != null ? String(res.action.id) : null, opId])
  await invalidateHostKeys(r.id, 'reinstall')   // nova instalação = nova chave de host: exige validação explícita (o terminal continua a exigir a identidade do servidor)
  await auditOp(r, opRow, 'client_reinstall', `reinstalação confirmada pelo cliente e aceite pelo fornecedor (acção ${res.action?.id ?? '—'})`)
  return { action: res.action, operationId: opId }
}

/** Palavra-passe do painel (só painéis): enviada uma vez para a API; nunca guardada nem registada. */
export const panelPasswordProblem = (pw: string): string | null => {
  if (pw.length < 12 || pw.length > 50) return 'Use entre 12 e 50 caracteres.'
  if (!/[A-Z]/.test(pw) || !/[a-z]/.test(pw) || !/\d/.test(pw)) return 'Inclua maiúsculas, minúsculas e números.'
  if (!/[#%+:?@]/.test(pw)) return 'Inclua pelo menos um destes símbolos: # % + : ? @'
  if (/[^A-Za-z0-9#%+:?@]/.test(pw)) return 'Só são permitidos letras, números e os símbolos # % + : ? @'
  return null
}
export async function setPanelPassword(profileId: string, serviceId: string, password: unknown) {
  const pw = typeof password === 'string' ? password : ''
  const problem = panelPasswordProblem(pw)
  if (problem) throw new VpsManageError(problem, 422)
  const { r, client, vmId } = await managed(profileId, serviceId)
  const [[op]] = await getPool().query("SELECT id FROM vps_install_operations WHERE service_id = ? AND kind = 'panel' AND status = 'succeeded' ORDER BY requested_at DESC LIMIT 1", [serviceId]) as any
  if (!op) throw new VpsManageError('Só disponível depois de instalar um painel neste VPS.', 409)
  const res = await client.manage(vmId, 'panel-password', { password: pw })
  if (!res.ok) throw new VpsManageError(res.status === 422 ? 'A Hostinger recusou esta palavra-passe. Escolha outra.' : `Não foi possível definir a palavra-passe do painel (${res.message}).`, res.status === 422 ? 422 : 502)
  await audit(r, 'client_panel_password', 'palavra-passe do painel definida pelo cliente (valor não guardado)', profileId)
  return { action: res.action }
}

/** «Escolher mais tarde»: o cliente escolhe a instalação depois do pagamento; inicia o aprovisionamento. */
export async function chooseInstall(profileId: string, serviceId: string, imageId: unknown) {
  const r = await own(profileId, serviceId)
  const o = json(r.options) ?? {}
  if (!(o.later && !o.image?.id)) throw new VpsManageError('A instalação deste VPS já foi escolhida.', 409)
  if (r.payment_status !== 'paid') throw new VpsManageError('Disponível depois de o pagamento ser confirmado.', 409)
  const img = (await installChoices(r, o.location?.id ?? null)).find(i => i.id === String(imageId ?? '') && i.license.type === 'included')
  if (!img) throw new VpsManageError('Instalação indisponível nesta localização ou neste plano. Escolha outra.', 422)
  const next = { ...o, later: false, image: { id: img.id, label: img.label, category: img.category, name: img.name, version: img.version, includedOs: img.includedOs, license: { type: 'included', monthlyKz: 0, total: 0 } }, chosenAt: new Date().toISOString() }
  const [u] = await getPool().query("UPDATE order_items oi JOIN services s ON s.order_item_id = oi.id SET oi.options = ? WHERE s.id = ? AND s.profile_id = ? AND JSON_EXTRACT(oi.options, '$.later') = true AND JSON_EXTRACT(oi.options, '$.image.id') IS NULL", [JSON.stringify(next), serviceId, profileId]) as any
  if (!u.affectedRows) throw new VpsManageError('A instalação deste VPS já foi escolhida.', 409)
  await getPool().query("UPDATE services SET provisioning_status = 'pending', provisioning_error = NULL WHERE id = ?", [serviceId])
  await audit(r, 'client_choose_install', `instalação escolhida depois do pagamento: «${img.label}»`, profileId)
  const { provisionService, refreshOrderActivation } = await import('@/lib/commerce/provisioning')
  const out = await provisionService(serviceId)
  await refreshOrderActivation(r.order_id).catch(() => {})
  return out
}

// ── Detalhes, histórico e métricas reais ──
const iso = (v: unknown) => (v ? new Date(String(v)).toISOString() : null)
/** Ficha técnica actual (da Hostinger) + histórico de operações (sem dados internos de custos). */
export async function vpsDetails(profileId: string, serviceId: string) {
  const { r, client, vmId } = await managed(profileId, serviceId)
  const vm = await client.virtualMachine(vmId).catch(() => null)
  if (!vm) throw new VpsManageError('Não foi possível consultar o VPS agora.', 503)
  const [hist] = await getPool().query(`SELECT event, detail, created_at FROM vps_provider_events WHERE provider_order_id = ? AND event IN
    ('vm_running','manual_link','import_link','manual_delivery','hostname_set','client_start','client_stop','client_restart','client_root_password','client_ssh_key','client_reinstall',
     'client_ssh_key_remove','client_dns','client_docker','client_backup_restore','client_snapshot_create','client_snapshot_restore','client_snapshot_delete','client_firewall','client_choose_install') ORDER BY created_at DESC LIMIT 30`, [r.op_id]) as any
  const o = json(r.options) ?? {}
  return {
    cpus: vm.cpus ?? null, memoryMb: vm.memory ?? null, diskMb: vm.disk ?? null, bandwidthMb: vm.bandwidth ?? null,
    ipv4: vm.ipv4?.map(x => x.address) ?? [], ipv6: vm.ipv6?.map(x => x.address) ?? [], hostname: vm.hostname ?? null, state: vm.state ?? null,
    template: vm.template?.name ?? null, location: o.location?.label ?? null, plan: vm.plan ?? r.plan_name,
    history: (hist as any[]).map(h => ({ event: h.event, detail: String(h.event).startsWith('client_') || ['vm_running', 'hostname_set'].includes(h.event) ? h.detail : null, at: iso(h.created_at) })),
  }
}
/** Métricas da Hostinger (CPU %, RAM/disco/tráfego em bytes, uptime) — últimas 24 h ou 7 dias. */
export async function vpsMetrics(profileId: string, serviceId: string, range: '24h' | '7d' = '24h') {
  const { client, vmId } = await managed(profileId, serviceId)
  const to = new Date(), from = new Date(to.getTime() - (range === '7d' ? 7 : 1) * 86400_000)
  const d = (x: Date) => x.toISOString().slice(0, 10)
  const m = await client.metrics(vmId, d(from), d(to)).catch(() => null)
  if (!m) throw new VpsManageError('Métricas indisponíveis neste momento.', 503)
  const serie = (k: string) => Object.entries(m[k]?.usage ?? {}).map(([t, v]) => ({ t: Number(t), v: Number(v) })).sort((a, b) => a.t - b.t)
  return { range, unit: Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v?.unit ?? null])), cpu: serie('cpu_usage'), ram: serie('ram_usage'), disk: serie('disk_space'), out: serie('outgoing_traffic'), in: serie('incoming_traffic'), uptime: serie('uptime') }
}

// ── Backups e snapshots (restaurar/apagar: confirmação explícita) ──
const confirm = (v: unknown, word: string) => { if (String(v ?? '').trim().toUpperCase() !== word) throw new VpsManageError(`Confirme escrevendo ${word}.`, 422) }
export async function vpsBackups(profileId: string, serviceId: string) {
  const { client, vmId } = await managed(profileId, serviceId)
  const [backups, snapshot] = await Promise.all([client.backups(vmId).catch(() => null), client.snapshot(vmId).catch(() => undefined)])
  if (!backups) throw new VpsManageError('Cópias de segurança indisponíveis neste momento.', 503)
  return { backups: backups.map(b => ({ id: b.id, sizeKb: b.size ?? null, restoreSeconds: b.restore_time ?? null, location: b.location ?? null, at: b.created_at ?? null })), snapshot: snapshot === undefined ? null : snapshot, snapshotAvailable: snapshot !== undefined }
}
async function busyGuard(client: any, vmId: string) {
  const acts = await client.actions(vmId).catch(() => null)
  if (acts?.some((a: VpsAction) => ACTION_PENDING.includes(String(a.state)))) throw new VpsManageError('Há uma operação em curso neste VPS. Aguarde que termine.', 409)
}
export async function vpsBackupOp(profileId: string, serviceId: string, input: { op?: unknown; backupId?: unknown; confirmText?: unknown }) {
  const op = String(input.op ?? '')
  if (!['backup-restore', 'snapshot-create', 'snapshot-restore', 'snapshot-delete'].includes(op)) throw new VpsManageError('Operação inválida.')
  if (op !== 'snapshot-create') confirm(input.confirmText, op === 'snapshot-delete' ? 'APAGAR' : 'RESTAURAR')
  const { r, client, vmId } = await managed(profileId, serviceId)
  await busyGuard(client, vmId)
  let backup: string | undefined
  if (op === 'backup-restore') {
    const list = await client.backups(vmId).catch(() => [])
    const b = list.find(x => String(x.id) === String(input.backupId ?? ''))
    if (!b) throw new VpsManageError('Cópia de segurança inexistente neste VPS.', 404) // só backups DESTA VM
    backup = String(b.id)
  }
  const res = await client.op(op as 'backup-restore', { vm: vmId, backup })
  if (!res.ok) throw new VpsManageError(`A Hostinger não aceitou a operação (${res.message}). Nada foi alterado.`, 502)
  await audit(r, `client_${op.replace('-', '_')}`, `${op}${backup ? ` (backup ${backup})` : ''} pedido pelo cliente`, profileId)
  return { action: res.data }
}

// ── Firewall dedicada a ESTE VPS (nunca as regras de outras VMs da conta) ──
const FW_PROTOCOLS = ['TCP', 'UDP', 'ICMP', 'SSH', 'HTTP', 'HTTPS', 'MySQL', 'PostgreSQL', 'any'] as const
async function ownFirewall(r: any, client: any, vmId: string, create: boolean) {
  if (r.firewall_id) { const fw = await client.firewall(r.firewall_id).catch(() => null); if (fw) return fw }
  const name = `vh-${vmId}`
  const found = (await client.firewalls().catch(() => [])).find((f: any) => f.name === name)
  if (found) { await getPool().query('UPDATE vps_provider_orders SET firewall_id = ? WHERE id = ?', [String(found.id), r.op_id]); return found }
  if (!create) return null
  const c = await client.op('firewall-create', { body: { name } })
  if (!c.ok || !c.data?.id) throw new VpsManageError(`Não foi possível criar a firewall (${c.ok ? 'sem id' : c.message}).`, 502)
  await getPool().query('UPDATE vps_provider_orders SET firewall_id = ? WHERE id = ?', [String(c.data.id), r.op_id])
  return c.data
}
export async function vpsFirewall(profileId: string, serviceId: string) {
  const { r, client, vmId } = await managed(profileId, serviceId)
  const fw = await ownFirewall(r, client, vmId, false)
  return { firewall: fw ? { id: fw.id, name: fw.name, synced: fw.is_synced ?? null, rules: (fw.rules ?? []).map((x: any) => ({ id: x.id, action: x.action, protocol: x.protocol, port: x.port, source: x.source, sourceDetail: x.source_detail })) } : null, protocols: FW_PROTOCOLS }
}
export async function vpsFirewallOp(profileId: string, serviceId: string, input: Record<string, unknown>) {
  const op = String(input.op ?? '')
  const { r, client, vmId } = await managed(profileId, serviceId)
  if (op === 'create') { await ownFirewall(r, client, vmId, true); await audit(r, 'client_firewall', 'firewall criada', profileId); return vpsFirewall(profileId, serviceId) }
  const fw = await ownFirewall(r, client, vmId, false)
  if (!fw) throw new VpsManageError('Crie primeiro a firewall deste VPS.', 409)
  let res: any
  if (op === 'add-rule') {
    const action = input.ruleAction === 'drop' ? 'drop' : 'accept'
    const protocol = String(input.protocol ?? '')
    if (!(FW_PROTOCOLS as readonly string[]).includes(protocol)) throw new VpsManageError('Protocolo inválido.', 422)
    const port = String(input.port ?? '').trim() || 'any'
    if (port !== 'any' && (!/^\d{1,5}(?::\d{1,5})?$/.test(port) || port.split(':').some(x => Number(x) < 1 || Number(x) > 65535))) throw new VpsManageError('Porta inválida (ex.: 22, 80 ou 8000:8100).', 422)
    const src = String(input.sourceDetail ?? 'any').trim() || 'any'
    if (src !== 'any' && !/^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$|^[0-9a-f:]+(\/\d{1,3})?$/i.test(src)) throw new VpsManageError('Origem inválida (any, IP ou CIDR).', 422)
    res = await client.op('firewall-rule-add', { firewall: fw.id, body: { protocol, port, source: src === 'any' ? 'any' : 'custom', source_detail: src, action } })
  } else if (op === 'delete-rule') {
    const ruleId = String(input.ruleId ?? '')
    if (!(fw.rules ?? []).some((x: any) => String(x.id) === ruleId)) throw new VpsManageError('Regra inexistente nesta firewall.', 404)
    res = await client.op('firewall-rule-delete', { firewall: fw.id, rule: ruleId })
  } else if (op === 'activate' || op === 'deactivate' || op === 'sync') {
    res = await client.op(op === 'sync' ? 'firewall-sync' : op === 'activate' ? 'firewall-activate' : 'firewall-deactivate', { firewall: fw.id, vm: vmId })
  } else throw new VpsManageError('Operação inválida.')
  if (!res.ok) throw new VpsManageError(`A Hostinger não aceitou a operação (${res.message}).`, 502)
  await audit(r, 'client_firewall', `firewall: ${op}`, profileId)
  return vpsFirewall(profileId, serviceId)
}

// ── Acesso ao VPS: IP, utilizador, comando SSH e chaves públicas (origem + remoção) ──
type KeyOrigin = 'client' | 'order' | 'team' | 'provider'
/** Chave pública SSH de root da VM, com a origem: «client» (adicionada no portal), «order» (do pedido), «team» (equipa ViralizaHost) ou «provider» (gerida pelo fornecedor / fora do portal). */
async function classifyKeys(r: any, client: any, vmId: string) {
  const raw: string[] = await client.sshKeys(vmId).catch(() => null)
  if (!raw) throw new VpsManageError('Não foi possível ler as chaves SSH agora. Tente mais tarde.', 503)
  const [ev] = await getPool().query("SELECT detail FROM vps_provider_events WHERE provider_order_id = ? AND event = 'client_ssh_key'", [r.op_id]) as any
  const clientFp = new Set<string>(); for (const e of ev as any[]) { const m = String(e.detail ?? '').match(/SHA256:[A-Za-z0-9+/]+/); if (m) clientFp.add(m[0]) }
  const o = json(r.options) ?? {}, orderFp = o.sshKey ? sshFingerprint(String(o.sshKey)) : null
  const teamFp = new Set<string>(((json(r.request)?.setup?.ssh_keys ?? []) as string[]).map(sshFingerprint))
  return raw.map(k => {
    const [type, , ...c] = k.trim().split(/\s+/), fingerprint = sshFingerprint(k)
    const origin: KeyOrigin = clientFp.has(fingerprint) ? 'client' : orderFp === fingerprint ? 'order' : teamFp.has(fingerprint) ? 'team' : 'provider'
    return { key: k.trim(), type, fingerprint, comment: c.join(' ') || null, origin, removable: origin === 'client' || origin === 'order' }
  })
}
export async function vpsAccess(profileId: string, serviceId: string) {
  const { r, v, client, vmId } = await managed(profileId, serviceId)
  const keys = await classifyKeys(r, client, vmId)
  return {
    host: v.ip, user: v.sshUser, port: 22, hostname: v.hostname, sshCommand: v.ip ? `ssh ${v.sshUser}@${v.ip}` : null,
    passwordSet: v.accessMethod === 'password', accessMethod: v.accessMethod, accessUrl: v.accessUrl,
    // O servidor não devolve a chave da máquina (host key): a primeira ligação mostra a impressão digital; ver o guia
    keys: keys.map(({ key: _k, ...k }) => k), // eslint-disable-line @typescript-eslint/no-unused-vars -- a chave completa não sai do servidor
    // Nenhuma sessão, token ou credencial da conta Hostinger chega ao navegador; a Hostinger não oferece consola web por API
    console: { available: false, reason: 'A API da Hostinger não disponibiliza consola web para VPS. Use o comando SSH acima.' },
  }
}
/** Remove uma chave pública SSH desta VM (só as adicionadas pelo cliente ou no pedido; as da equipa e do fornecedor ficam protegidas). */
export async function removeSshKey(profileId: string, serviceId: string, input: { fingerprint?: unknown; confirmText?: unknown }) {
  confirm(input.confirmText, 'REMOVER')
  const fpIn = String(input.fingerprint ?? '')
  if (!/^SHA256:[A-Za-z0-9+/]{20,60}$/.test(fpIn)) throw new VpsManageError('Chave inválida.', 422)
  const { r, client, vmId } = await managed(profileId, serviceId)
  await busyGuard(client, vmId)
  const keys = await classifyKeys(r, client, vmId)
  const k = keys.find(x => x.fingerprint === fpIn)
  if (!k) throw new VpsManageError('Essa chave não existe neste VPS.', 404) // só chaves DESTA VM
  if (!k.removable) throw new VpsManageError(k.origin === 'team' ? 'Esta chave é da equipa ViralizaHost (suporte e entrega) e não pode ser removida no portal. Peça suporte se precisar de a retirar.' : 'Esta chave é gerida pelo fornecedor e não pode ser removida no portal.', 403)
  const res = await client.manage(vmId, 'ssh-keys-remove', { keys: [k.key] })
  if (!res.ok) throw new VpsManageError(`Não foi possível remover a chave (${res.message}).`, 502)
  await audit(r, 'client_ssh_key_remove', `chave SSH ${k.type} removida (${k.fingerprint})`, profileId)
  return { action: res.action, remaining: keys.length - 1, lockoutRisk: keys.length - 1 === 0 && r.access_method !== 'password' }
}

// ── Capacidades reais: cada ação só é oferecida se a API e o plano a suportam (sondas só de leitura, 60 s em cache) ──
export interface Capability { available: boolean; reason: string | null }
const capCache = new Map<string, { at: number; v: Record<string, Capability> }>()
export async function vpsCapabilities(profileId: string, serviceId: string) {
  const { r, client, vmId } = await managed(profileId, serviceId)
  const hit = capCache.get(vmId); if (hit && Date.now() - hit.at < 60_000) return { capabilities: hit.v }
  const vm = `/api/vps/v1/virtual-machines/${encodeURIComponent(vmId)}`
  const yes = (): Capability => ({ available: true, reason: null })
  const verdict = (x: 'yes' | 'no' | 'unknown', no: string): Capability => x === 'yes' ? yes() : { available: false, reason: x === 'no' ? no : 'Não foi possível confirmar agora com o fornecedor. Tente mais tarde.' }
  const [metrics, backups, firewall, docker, snapshot] = await Promise.all([
    client.supports(`${vm}/metrics?date_from=${new Date(Date.now() - 86400000).toISOString().slice(0, 10)}&date_to=${new Date().toISOString().slice(0, 10)}`),
    client.supports(`${vm}/backups`), client.supports('/api/vps/v1/firewall'), client.supports(`${vm}/docker`),
    client.snapshot(vmId).then(() => 'yes' as const).catch(() => 'unknown' as const), // 404 = «sem snapshot» (suportado)
  ])
  void r
  const v: Record<string, Capability> = {
    power: yes(), rootPassword: yes(), sshKeys: yes(), reinstall: yes(), hostname: yes(), ptr: yes(), nameservers: yes(),
    metrics: verdict(metrics, 'As métricas não estão disponíveis para esta VM.'),
    backups: verdict(backups, 'Cópias de segurança automáticas não estão incluídas neste plano/VM.'),
    snapshots: verdict(snapshot, 'Snapshots não estão disponíveis para esta VM.'),
    firewall: verdict(firewall, 'A firewall da Hostinger não está disponível para esta conta/VM.'),
    docker: verdict(docker, 'O Docker Manager só existe em VMs com Docker instalado (use uma instalação com Docker em «SO e aplicações»).'),
    console: { available: false, reason: 'A API da Hostinger não disponibiliza consola web para VPS.' },
  }
  capCache.set(vmId, { at: Date.now(), v })
  return { capabilities: v }
}

// ── Docker Manager (só projetos já existentes: ligar, parar, reiniciar; remover exige confirmação) ──
async function dockerProjects(client: any, vmId: string) {
  const list = await client.docker(vmId).catch(() => null)
  if (!list) throw new VpsManageError('O Docker Manager não está disponível neste VPS (ou não foi possível consultá-lo agora).', 409)
  return list as { name: string; status?: string; containers?: { name?: string; image?: string; status?: string }[] }[]
}
export async function vpsDocker(profileId: string, serviceId: string) {
  const { client, vmId } = await managed(profileId, serviceId)
  const list = await dockerProjects(client, vmId)
  return { projects: list.map(p => ({ name: p.name, status: p.status ?? null, containers: (p.containers ?? []).slice(0, 30).map(c => ({ name: c.name ?? null, image: c.image ?? null, status: c.status ?? null })) })) }
}
export async function vpsDockerOp(profileId: string, serviceId: string, input: { op?: unknown; project?: unknown; confirmText?: unknown }) {
  const op = String(input.op ?? '')
  if (!['start', 'stop', 'restart', 'down'].includes(op)) throw new VpsManageError('Operação inválida.')
  if (op === 'down') confirm(input.confirmText, 'REMOVER')
  const { r, client, vmId } = await managed(profileId, serviceId)
  const list = await dockerProjects(client, vmId)
  const project = list.find(p => p.name === String(input.project ?? ''))
  if (!project) throw new VpsManageError('Projeto inexistente neste VPS.', 404)
  const res = await client.op(`docker-${op}` as 'docker-start', { vm: vmId, project: project.name })
  if (!res.ok) throw new VpsManageError(`A Hostinger não aceitou a operação (${res.message}).`, 502)
  await audit(r, 'client_docker', `Docker: ${op} do projeto «${project.name.slice(0, 64)}»`, profileId)
  return vpsDocker(profileId, serviceId)
}

// ── DNS do VPS: hostname, DNS inverso (PTR) e servidores de nomes da VM ──
const HOSTNAME = /^(?=.{3,191}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/
const PTR_DOMAIN = /^(?=.{4,191}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const PUBLIC_V4 = (ip: string) => { const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/); if (!m) return false; const o = m.slice(1).map(Number); if (o.some(n => n > 255)) return false
  return !(o[0] === 0 || o[0] === 10 || o[0] === 127 || o[0] >= 224 || (o[0] === 169 && o[1] === 254) || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168)) }
export async function vpsDns(profileId: string, serviceId: string) {
  const { client, vmId } = await managed(profileId, serviceId)
  const vm = await client.virtualMachine(vmId).catch(() => null)
  if (!vm) throw new VpsManageError('Não foi possível consultar o VPS agora.', 503)
  const ips = [...(vm.ipv4 ?? []).map(x => ({ v: 4, ...x })), ...(vm.ipv6 ?? []).map(x => ({ v: 6, ...x }))]
  return { hostname: vm.hostname ?? null, ips: ips.map((x: any) => ({ id: x.id ?? null, address: x.address, version: x.v, ptr: x.ptr ?? null })) }
}
export async function vpsDnsOp(profileId: string, serviceId: string, input: Record<string, unknown>) {
  const op = String(input.op ?? '')
  if (!['hostname-set', 'hostname-reset', 'ptr-set', 'ptr-delete', 'nameservers-set'].includes(op)) throw new VpsManageError('Operação inválida.')
  const { r, client, vmId } = await managed(profileId, serviceId)
  await busyGuard(client, vmId)
  let res: any, what = op
  if (op === 'hostname-set') {
    const h = String(input.hostname ?? '').trim().toLowerCase()
    if (!HOSTNAME.test(h)) throw new VpsManageError('Hostname inválido (letras minúsculas, números, hífenes e pontos).', 422)
    res = await client.op('hostname-set', { vm: vmId, body: { hostname: h } }); what = `hostname → ${h}`
  } else if (op === 'hostname-reset') {
    confirm(input.confirmText, 'REPOR'); res = await client.op('hostname-reset', { vm: vmId }); what = 'hostname e PTR repostos ao valor por omissão'
  } else if (op === 'ptr-set' || op === 'ptr-delete') {
    const dns = await vpsDns(profileId, serviceId)
    const ip = dns.ips.find(x => String(x.id) === String(input.ipId ?? '')) // só IPs DESTA VM
    if (!ip || ip.id == null) throw new VpsManageError('Endereço IP inexistente neste VPS.', 404)
    if (op === 'ptr-set') {
      const d = String(input.domain ?? '').trim().toLowerCase().replace(/\.$/, '')
      if (!PTR_DOMAIN.test(d)) throw new VpsManageError('Domínio inválido para o DNS inverso (ex.: servidor.exemplo.pt).', 422)
      res = await client.op('ptr-set', { vm: vmId, ip: ip.id, body: { domain: d } }); what = `PTR de ${ip.address} → ${d}`
    } else { confirm(input.confirmText, 'REMOVER'); res = await client.op('ptr-delete', { vm: vmId, ip: ip.id }); what = `PTR de ${ip.address} removido` }
  } else {
    confirm(input.confirmText, 'ALTERAR')
    const ns = [input.ns1, input.ns2, input.ns3].map(x => String(x ?? '').trim()).filter(Boolean)
    if (!ns.length || ns.some(x => !PUBLIC_V4(x))) throw new VpsManageError('Indique 1 a 3 servidores de nomes com endereços IPv4 públicos (ex.: 1.1.1.1).', 422)
    res = await client.op('nameservers-set', { vm: vmId, body: Object.fromEntries(ns.map((x, i) => [`ns${i + 1}`, x])) }); what = `servidores de nomes → ${ns.join(', ')}`
  }
  if (!res.ok) throw new VpsManageError(`A Hostinger não aceitou a operação (${res.message}). Nada foi alterado.`, 502)
  await audit(r, 'client_dns', what, profileId)
  return vpsDns(profileId, serviceId)
}
