import 'server-only'
import { randomUUID } from 'node:crypto'
import { getPool, type Queryable } from '@/lib/db/pool'
import { imageRow, loadVpsSettings, vpsClient } from './settings'
import { ACTION_PENDING, specsFromVm, type VirtualMachine } from './hostinger-vps'
import { AWAITING_CHOICE_MSG, describeVpsOptions } from './install-shared'
import { VPS_CYCLES, specMismatches, type VpsSpecs } from '@/lib/commerce/vps-shared'
import { assertVmNotProtected, isProtectedVm, loadCloudSettings, monthSpendMinor } from './cloud'
import { AWAITING_ACTIVATION_MSG } from './stages'
import { checkBoughtMatches, checkPlanMapping, isApproved, json as jsonA, readAccessSecret, readDivergence, setPendingDivergence, type Divergence } from './activation'
import type { Subscription, Template, VpsCatalogItem } from './hostinger-vps'

// Aprovisionamento de VPS (chamado por provisionService). VALIDAR O PAGAMENTO NUNCA COMPRA: o pagamento validado deixa o
// serviço «a aguardar ativação»; só «Iniciar ativação» (activation.ts → startVpsActivation) regista quem a iniciou e compra.
//   Automático (opção activa + plano em modo automático + item e limite de custo por ciclo + localização/sistema):
//     1. confirma o preço actual do item no catálogo: moeda igual e custo ≤ limite do plano; senão, tarefa manual;
//     2. regista a operação (UNIQUE por serviço) e só UMA execução passa de «pending» a «submitting»;
//     3. compra (POST /api/vps/v1/virtual-machines) com item, método de pagamento da conta e setup
//        (template, centro de dados, hostname único). Nunca envia palavra-passe, comprovativos nem dados do cliente;
//     4. resposta inconclusiva → NÃO repete: concilia pela lista de VMs (hostname único / subscrição); se não confirmar,
//        fica em revisão manual. 202 → espera a VM «initial» e chama /setup uma vez. «running» → serviço activo.
//   Manual (sem automatização, por escolha ou por salvaguarda): tarefa no painel para a equipa adquirir e associar.
// Cloud VPS: nenhuma compra sem autorização (pedido com «Autorizar aquisição», ou modo automático sem pedido);
// operações de compra activáveis no painel; limite mensal de despesas; VMs protegidas nunca são associadas.

/* eslint-disable @typescript-eslint/no-explicit-any */
export type VpsOutcome = { serviceId: string; status: 'active' | 'manual_required' | 'failed' | 'skipped' | 'in_progress'; message: string }
const rows = async <T = any>(db: Queryable, sql: string, p: unknown[] = []) => (await db.query(sql, p))[0] as T[]
const json = (v: unknown) => { if (!v) return null; try { return typeof v === 'string' ? JSON.parse(v) : v } catch { return null } }
const addMonths = (m: number) => { const d = new Date(); d.setUTCMonth(d.getUTCMonth() + (m || 1)); return d.toISOString().slice(0, 10) }

async function setService(serviceId: string, status: string, message: string | null, extra: Record<string, unknown> = {}) {
  const sets = ['provisioning_status = ?', 'provisioning_error = ?'], params: unknown[] = [status, message]
  if (status === 'active') sets.push("status = 'active'", 'provisioned_at = CURRENT_TIMESTAMP(6)', 'started_at = COALESCE(started_at, CURRENT_TIMESTAMP(6))')
  for (const [k, v] of Object.entries(extra)) { sets.push(`\`${k}\` = ?`); params.push(v) }
  await getPool().query(`UPDATE services SET ${sets.join(', ')} WHERE id = ?`, [...params, serviceId])
  // O pedido Cloud VPS (se existir) acompanha o estado do aprovisionamento
  const { syncRequestFromService } = await import('./requests')
  await syncRequestFromService(serviceId, status).catch(() => {})
}
async function event(opId: string, ev: string, detail: string | null, actor: string | null = null) {
  await getPool().query('INSERT INTO vps_provider_events (id, provider_order_id, event, detail, actor) VALUES (?, ?, ?, ?, ?)', [randomUUID(), opId, ev, detail?.slice(0, 500) ?? null, actor]).catch(() => {})
}

/** Contexto do serviço VPS: plano, ciclo, opções aceites e associação ao fornecedor. */
async function context(serviceId: string) {
  const [s] = await rows(getPool(), `SELECT s.id, s.order_id, s.order_item_id, s.profile_id, s.product_id, s.provisioning_status, o.payment_status,
      oi.billing_cycle, oi.months, oi.options, p.name, p.slug, p.category, p.subcategory, p.plan_specs, p.provider_product_id, p.provider_mode,
      pp.provider_item_id, pp.provider_cost_minor, pp.provider_currency, pp.provider_cost_limit_minor
    FROM services s JOIN orders o ON o.id = s.order_id LEFT JOIN order_items oi ON oi.id = s.order_item_id LEFT JOIN products p ON p.id = s.product_id
    LEFT JOIN product_prices pp ON pp.product_id = p.id AND pp.cycle = oi.billing_cycle WHERE s.id = ?`, [serviceId])
  return s ?? null
}
export const vpsContext = context
export const vpsEvent = event
export const isServerVps = (s: { category?: string | null; subcategory?: string | null; service_type?: string | null }) => s.category === 'vps' && !s.subcategory

function manualTask(c: any, reason: string) {
  const o = json(c.options) ?? {}
  const cyc = VPS_CYCLES.find(x => x.cycle === c.billing_cycle)?.label ?? c.billing_cycle
  const opts = describeVpsOptions(o, n => `Kz ${n}`)
  return `Tarefa da equipa: preparar o VPS «${c.name}» (${cyc}${opts ? `; ${opts}` : ''}) e associá-lo em «Associar VPS…» ou confirmar a entrega. ${reason}`.trim()
}

/** Template a usar: o contratado, desde que continue a existir com o MESMO nome; senão divergência por aprovar. */
export function resolveTemplate(o: any, tpls: Template[], div: Divergence): { ok: true; id: string; label: string; overridden: boolean } | { ok: false; subject: string; message: string; options: { id: string; label: string }[] } {
  const want = String(o.image?.id ?? ''), label = String(o.image?.label ?? ''), subject = `tpl:${want}`
  const ap = isApproved(div, 'template', subject)
  if (ap?.templateId) { const t = tpls.find(x => String(x.id) === ap.templateId); if (t) return { ok: true, id: String(t.id), label: t.name, overridden: true } }
  const t = tpls.find(x => String(x.id) === want)
  const norm = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, '')
  if (t && norm(t.name) === norm(label)) return { ok: true, id: String(t.id), label: t.name, overridden: false }
  const fam = norm(label.split(/\s+/)[0] ?? '')
  const similar = tpls.filter(x => fam && norm(x.name).includes(fam)), options = (similar.length ? similar : tpls).slice(0, 30).map(x => ({ id: String(x.id), label: x.name }))
  const sug = similar.find(x => String(x.id) !== want)
  return { ok: false, subject, options, message: t
    ? `Divergência de sistema operativo: o cliente contratou «${label}» (template ${want}), mas esse template chama-se agora «${t.name}» na Hostinger.`
    : `Divergência de sistema operativo: o template contratado «${label}» (id ${want}) já não existe na Hostinger${sug ? `; a Hostinger sugere «${sug.name}»` : ''}.` }
}

/** Ponto de entrada (pagamento já validado; provisionService já reservou o serviço). */
export async function provisionVps(serviceId: string): Promise<VpsOutcome> {
  const c = await context(serviceId)
  if (!c) return { serviceId, status: 'failed', message: 'Serviço inexistente.' }
  const done = async (status: VpsOutcome['status'], message: string, extra: Record<string, unknown> = {}) => {
    await setService(serviceId, status === 'skipped' ? 'pending' : status, status === 'active' ? null : message, extra)
    return { serviceId, status, message }
  }
  if (c.payment_status !== 'paid') return done('skipped', 'Pagamento ainda não validado.')
  const [op] = await rows(getPool(), 'SELECT * FROM vps_provider_orders WHERE service_id = ?', [serviceId])
  // «Escolher mais tarde»: antes de tudo, o que falta é a escolha do cliente
  { const o0 = json(c.options) ?? {}; if (o0.later && !o0.image?.id && !op?.started_at) return done('manual_required', AWAITING_CHOICE_MSG) }
  // Validar o pagamento ≠ ativar: sem «Iniciar ativação» (started_at) nada é comprado, em nenhum modo comercial
  if (!op?.started_at && !(op && op.status !== 'pending')) {
    // Pedido Cloud VPS associado: o pagamento confirmado passa o pedido a «Pago» (a aquisição continua por autorizar)
    const [rq] = await rows(getPool(), "SELECT id FROM vps_requests WHERE service_id = ? AND status = 'awaiting_payment'", [serviceId])
    if (rq) { const { markVpsRequestPaid } = await import('./requests'); await markVpsRequestPaid(rq.id, null).catch(() => false) }
    return done('manual_required', AWAITING_ACTIVATION_MSG)
  }
  // Autorização de aquisição (pedido autorizado, ou modo automático sem pedido) — antes de qualquer compra
  if (!op || op.status === 'pending' || (op.status === 'failed' && !op.provider_order_id)) {
    const { purchaseAuthorization } = await import('./requests')
    const auth = await purchaseAuthorization(serviceId)
    if (!auth.ok) return done('manual_required', auth.message)
  }
  // Já houve tentativa: nunca comprar de novo aqui — conciliar (excepto recusa explícita sem encomenda)
  if (op && !(op.status === 'failed' && !op.provider_order_id) && op.status !== 'pending') return reconcileVps(serviceId)

  // «Escolher mais tarde»: nada é comprado até o cliente escolher a instalação em «Os meus VPS»
  const o = json(c.options) ?? {}
  if (o.later && !o.image?.id) return done('manual_required', AWAITING_CHOICE_MSG)
  // Salvaguardas: qualquer falta → tarefa manual (sem compra)
  if (!c.provider_product_id || c.provider_mode !== 'auto') return done('manual_required', manualTask(c, 'Plano em activação manual.'))
  if (!c.provider_item_id || c.provider_cost_limit_minor == null || !c.provider_currency) return done('manual_required', manualTask(c, 'Falta o item de preço ou o limite de custo deste ciclo.'))
  if (!o.location?.id || !o.image?.id) return done('manual_required', manualTask(c, 'A encomenda não tem localização e sistema operativo.'))
  const img = await imageRow(o.image.id)
  if (img?.source === 'manual' || !/^\d+$/.test(String(o.image.id))) return done('manual_required', manualTask(c, 'Instalação de entrega manual (sem template da Hostinger).'))
  const cl = await vpsClient('purchase')
  if ('error' in cl) return done('manual_required', manualTask(c, cl.error))
  const settings = await loadVpsSettings()
  // Preço actual do fornecedor vs limite do plano (evita cobranças inesperadas)
  let price: { id: string; currency: string; price: number; first_period_price?: number | null } | undefined
  let catalogItems: Awaited<ReturnType<typeof cl.client.catalog>> = []
  try { catalogItems = await cl.client.catalog(); price = catalogItems.flatMap(i => i.prices).find(p => p.id === c.provider_item_id) } catch (e) { return done('manual_required', manualTask(c, `Catálogo da Hostinger indisponível (${(e as Error).message}); nada foi comprado.`)) }
  if (!price) return done('manual_required', manualTask(c, `O item ${c.provider_item_id} já não existe no catálogo da Hostinger; nada foi comprado.`))
  const cost = price.first_period_price ?? price.price
  if (price.currency !== c.provider_currency) return done('manual_required', manualTask(c, `Moeda do fornecedor mudou (${price.currency} ≠ ${c.provider_currency}); nada foi comprado.`))
  if (cost > Number(c.provider_cost_limit_minor)) return done('manual_required', manualTask(c, `Custo actual ${(cost / 100).toFixed(2)} ${price.currency} acima do limite ${(Number(c.provider_cost_limit_minor) / 100).toFixed(2)} ${price.currency}; nada foi comprado.`))
  // Orçamento: limite mensal de despesas no fornecedor (Cloud VPS → Fornecedores)
  const cloud = await loadCloudSettings()
  if (cloud.spendLimitMonthlyMinor != null) {
    const spent = await monthSpendMinor()
    if (spent + cost > cloud.spendLimitMonthlyMinor) return done('manual_required', manualTask(c, `Limite mensal de despesas atingido (${((spent + cost) / 100).toFixed(2)} > ${(cloud.spendLimitMonthlyMinor / 100).toFixed(2)} ${price.currency}); nada foi comprado.`))
  }

  // Plano vendido → item/recursos/duração: o SKU tem de corresponder ao que foi vendido (antes de qualquer compra)
  const mc = checkPlanMapping(c, catalogItems)
  if (op?.id) await getPool().query('UPDATE vps_provider_orders SET plan_check = ?, message = ? WHERE id = ? AND status = ?', [JSON.stringify(mc), mc.ok ? null : mc.message!.slice(0, 480), op.id, 'pending'])
  if (!mc.ok) { if (op?.id) await event(op.id, 'plan_check_failed', mc.problems.join('; '), null); return done('manual_required', mc.message!) }
  // Centro de dados e template ainda disponíveis (e o template continua a ser o contratado)
  const [dcs, tpls] = await Promise.all([cl.client.dataCenters().catch(() => null), cl.client.templates().catch(() => null)])
  if (!dcs || !tpls) return done('manual_required', manualTask(c, 'Não foi possível validar o centro de dados e o template na Hostinger; nada foi comprado.'))
  if (!dcs.some(d => String(d.id) === String(o.location.id))) return done('manual_required', `O centro de dados «${o.location.label ?? o.location.id}» (id ${o.location.id}) já não está disponível na Hostinger. Nada foi comprado: o cliente deve rever a localização do pedido.`)
  const div0 = readDivergence(op)
  const tr = resolveTemplate(o, tpls, div0)
  if (!tr.ok) { if (op?.id) { await setPendingDivergence(op.id, 'template', tr.subject, tr.message, tr.options); await event(op.id, 'divergence_template', tr.message, null) } return done('manual_required', `${tr.message} Nada foi comprado — aprove um template alternativo no painel ou peça ao cliente para rever o pedido.`) }

  // Operação única por serviço
  const ref = `vh${serviceId.replace(/-/g, '').slice(0, 14)}`
  // Hostname pedido pelo cliente (gravado na encomenda); sem ele, um nome único que permite a conciliação
  const hostname = (typeof o.hostname === 'string' && o.hostname) ? o.hostname : `${ref}.${settings.hostnameSuffix}`
  const adm = (jsonA(op?.request) ?? {}).activation ?? {}
  const sshKeys = [o.sshKey, adm.ssh_key].filter((k: unknown) => typeof k === 'string' && k) as string[]
  const secret = await readAccessSecret(serviceId)
  const setupPlain = { template_id: Number(tr.id), data_center_id: Number(o.location.id), hostname, ...(sshKeys.length ? { ssh_keys: sshKeys } : {}), ...(op?.monarx || adm.monarx ? { install_monarx: true } : {}) }
  // `request` (gravado) nunca leva a senha; `payload` (enviado) leva-a só em memória
  const request = { item_id: c.provider_item_id, payment_method_id: settings.paymentMethodId ?? undefined, setup: setupPlain }
  const payload = { ...request, setup: { ...setupPlain, ...(secret ? { password: secret } : {}) } }
  const opId = op?.id ?? randomUUID()
  if (!op) {
    await getPool().query(`INSERT IGNORE INTO vps_provider_orders (id, service_id, order_item_id, mode, client_ref, item_id, expected_cost_minor, cost_limit_minor, currency, status, request)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`, [opId, serviceId, c.order_item_id, cl.mode, ref, c.provider_item_id, cost, c.provider_cost_limit_minor, price.currency, JSON.stringify({ ...request, hostname, activation: adm })])
  } else {
    await getPool().query("UPDATE vps_provider_orders SET status = 'pending', item_id = ?, expected_cost_minor = ?, cost_limit_minor = ?, currency = ?, request = ?, mode = ? WHERE id = ? AND status IN ('failed','pending')", [c.provider_item_id, cost, c.provider_cost_limit_minor, price.currency, JSON.stringify({ ...request, hostname, activation: adm }), cl.mode, op.id])
  }
  const [mine] = await rows(getPool(), 'SELECT id FROM vps_provider_orders WHERE service_id = ?', [serviceId])
  const [claim] = await getPool().query("UPDATE vps_provider_orders SET status = 'submitting', attempts = attempts + 1, message = NULL WHERE service_id = ? AND status = 'pending'", [serviceId]) as any
  if (!claim.affectedRows) return done('in_progress', 'Compra já em curso noutra execução: a acompanhar o estado.')
  await event(mine.id, 'purchase_sent', `item ${c.provider_item_id} (${mc.product?.name ?? '—'}, ${mc.period ?? '—'}), template ${tr.id} «${tr.label}», centro ${o.location.id}, hostname ${hostname}${secret ? ', senha inicial definida' : ''}${sshKeys.length ? ', chave SSH' : ''}; custo ${(cost / 100).toFixed(2)} ${price.currency} (limite ${(Number(c.provider_cost_limit_minor) / 100).toFixed(2)})`)

  const r = await cl.client.purchase(payload)
  if (r.kind === 'ok') {
    const vm = r.vm
    await getPool().query("UPDATE vps_provider_orders SET status = 'submitted', provider_order_id = ?, provider_subscription_id = ?, provider_vm_id = ?, provider_status = ?, ipv4 = ?, match_kind = 'response', setup_status = 'included', setup_at = CURRENT_TIMESTAMP(6) WHERE id = ?",
      [r.orderId, r.subscriptionId, vm?.id != null ? String(vm.id) : null, vm?.state ?? r.orderStatus, vm?.ipv4?.[0]?.address ?? null, mine.id])
    await event(mine.id, 'purchase_ok', `encomenda ${r.orderId ?? '—'}, VM ${vm?.id ?? '—'} (${vm?.state ?? r.orderStatus ?? '?'}), total ${r.total ?? '?'} ${r.currency ?? ''}`)
    return reconcileVps(serviceId)
  }
  if (r.kind === 'processing') {
    await getPool().query("UPDATE vps_provider_orders SET status = 'payment_processing', provider_order_id = ?, provider_subscription_id = ?, provider_status = 'payment_initiated', message = ?, setup_status = 'pending' WHERE id = ?", [r.orderId, r.subscriptionId, r.message, mine.id])
    await event(mine.id, 'purchase_processing', `encomenda ${r.orderId ?? '—'}, subscrição ${r.subscriptionId ?? '—'}: pagamento em processamento`)
    return done('in_progress', 'Compra feita na Hostinger: pagamento ao fornecedor em processamento. A configuração conclui-se automaticamente.')
  }
  if (r.kind === 'refused') {
    await getPool().query("UPDATE vps_provider_orders SET status = 'failed', message = ? WHERE id = ?", [r.message, mine.id])
    await event(mine.id, 'purchase_refused', `HTTP ${r.status}: ${r.message}`)
    return done('failed', `A Hostinger recusou a compra (${r.message}). Nada foi comprado: corrija e use «Repetir», ou adquira manualmente.`)
  }
  // Inconclusivo: concilia já; se não confirmar, revisão manual (sem nova compra)
  await getPool().query("UPDATE vps_provider_orders SET status = 'unknown', message = ? WHERE id = ?", [r.message, mine.id])
  await event(mine.id, 'purchase_unknown', r.message)
  return reconcileVps(serviceId)
}

/** Subscrição comprada por esta operação quando a resposta foi inconclusiva (HTTP 500/timeout): procura heurística, só leitura. */
function findPurchasedSubscription(subs: Subscription[], items: VpsCatalogItem[], claimed: Set<string>, sinceMs: number) {
  const names = new Set(items.map(i => String(i.name).replace(/\s*\(.*\)\s*$/, '').toLowerCase().trim()))
  const cand = subs.filter(sb => !claimed.has(String(sb.id)) && ['active', 'future', 'in_trial'].includes(String(sb.status ?? 'active'))
    && names.has(String(sb.name ?? '').replace(/\s*\(.*\)\s*$/, '').toLowerCase().trim())
    && (!sb.created_at || Date.parse(sb.created_at) >= sinceMs - 10 * 60000))
  return cand
}

/**
 * Conciliação (sem compras): procura a VM/subscrição da operação, verifica que correspondem aos recursos e à duração
 * vendidos, conclui a configuração de uma VM «initial» quando a identificação é certa e activa o serviço quando a VM está
 * «running». Seguro em paralelo (bloqueio de 30 s por operação). A ausência de uma VM pelo hostname NÃO prova que a compra falhou.
 */
export async function reconcileVps(serviceId: string, actor: string | null = null): Promise<VpsOutcome> {
  const db = getPool()
  const [op] = await rows(db, 'SELECT * FROM vps_provider_orders WHERE service_id = ?', [serviceId])
  if (!op) return { serviceId, status: 'skipped', message: 'Sem compra registada para este serviço.' }
  // Compra ainda em curso noutra execução (pedido enviado há pouco, sem resposta): não concluir «sem VM» antes do tempo
  if (op.status === 'submitting') {
    const [recent] = await rows(db, "SELECT 1 x FROM vps_provider_events WHERE provider_order_id = ? AND event = 'purchase_sent' AND created_at > CURRENT_TIMESTAMP(6) - INTERVAL 120 SECOND", [op.id])
    if (recent) return { serviceId, status: 'in_progress', message: 'Compra enviada à Hostinger há instantes: a aguardar resposta.' }
  }
  const [lock] = await db.query('UPDATE vps_provider_orders SET locked_until = CURRENT_TIMESTAMP(6) + INTERVAL 30 SECOND WHERE id = ? AND (locked_until IS NULL OR locked_until < CURRENT_TIMESTAMP(6))', [op.id]) as any
  if (!lock.affectedRows) return { serviceId, status: 'in_progress', message: 'Consulta já em curso.' }
  const done = async (status: VpsOutcome['status'], message: string, extra: Record<string, unknown> = {}) => {
    await setService(serviceId, status === 'skipped' ? 'pending' : status, status === 'active' ? null : message, extra)
    await db.query('UPDATE vps_provider_orders SET locked_until = NULL WHERE id = ?', [op.id])
    return { serviceId, status, message }
  }
  try {
    if (op.status === 'active') return done('active', 'VPS activo.')
    if (op.status === 'failed') return done('failed', `A Hostinger recusou a compra (${op.message ?? 'sem detalhe'}). Nada foi comprado.`)
    const cl = await vpsClient('read')
    if ('error' in cl) return done('manual_required', `Não é possível consultar a Hostinger (${cl.error}): confirme no hPanel. Não é feita nova compra.`)
    const req = json(op.request) ?? {}
    const c = await context(serviceId)
    const div = readDivergence(op)
    const [items, subs] = await Promise.all([cl.client.catalog().catch(() => []), cl.client.subscriptions().catch(() => null as Subscription[] | null)])
    let vm: VirtualMachine | null = null, kind: string | null = op.match_kind ?? null
    let allVms: VirtualMachine[] | null = null
    if (op.provider_vm_id) { vm = await cl.client.virtualMachine(op.provider_vm_id).catch(() => null); if (vm) kind = kind ?? 'response' }
    if (!vm) {
      allVms = await cl.client.virtualMachines().catch(() => null)
      if (!allVms) return done(op.status === 'unknown' ? 'manual_required' : 'in_progress', 'Não foi possível listar as VMs na Hostinger agora: nova consulta mais tarde. Não é feita nova compra.')
      const byHost = req.hostname ? allVms.find(v => v.hostname === req.hostname) : null
      const bySub = op.provider_subscription_id ? allVms.find(v => v.subscription_id === op.provider_subscription_id) : null
      vm = byHost ?? bySub ?? null
      // Uma subscrição achada por pesquisa (heurística) continua «heurística»: a VM dela exige «Concluir configuração»
      if (vm) kind = bySub && !byHost ? (op.match_kind === 'heuristic' ? 'heuristic' : 'subscription') : 'hostname'
    }
    // Infraestrutura protegida, interna ou de outro serviço/cliente nunca é associada
    if (vm && await isProtectedVm(vm.id)) {
      await event(op.id, 'protected_vm_ignored', `VM ${vm.id} é protegida: não associada`, actor)
      return done('manual_required', `A conciliação encontrou a VM protegida ${vm.id}: nada foi associado. Verificar no hPanel.`)
    }
    if (vm) {
      const [other] = await rows(db, 'SELECT service_id FROM vps_provider_orders WHERE provider_vm_id = ? AND service_id <> ?', [String(vm.id), serviceId])
      const [inst] = await rows(db, "SELECT 1 x FROM vps_instances WHERE provider_vm_id = ? AND (is_internal = 1 OR (link_status = 'linked' AND (service_id IS NULL OR service_id <> ?)))", [String(vm.id), serviceId])
      if (other || inst) {
        await event(op.id, 'vm_claimed_elsewhere', `VM ${vm.id} é interna ou já está associada a outro serviço: não associada`, actor)
        return done('manual_required', `A VM ${vm.id} é interna ou já está associada a outro serviço/cliente: nada foi associado. Verificar no hPanel.`)
      }
    }
    if (!vm) {
      if (op.status === 'payment_processing') return done('in_progress', 'Pagamento ao fornecedor em processamento: a VM ainda não existe.')
      // Sem VM pelo hostname/subscrição: procurar a subscrição comprada (a ausência de VM não prova que a compra falhou)
      if (subs) {
        const claimed = new Set<string>((await rows(db, "SELECT provider_subscription_id AS s FROM vps_provider_orders WHERE provider_subscription_id IS NOT NULL AND service_id <> ? UNION SELECT subscription_id FROM vps_instances WHERE subscription_id IS NOT NULL", [serviceId])).map((r: any) => String(r.s)))
        const since = Date.parse(String(op.started_at ?? op.created_at).replace(' ', 'T') + 'Z') || Date.now() - 3600_000
        const cand = findPurchasedSubscription(subs, items, claimed, since)
        if (cand.length > 1) {
          await event(op.id, 'reconcile_ambiguous', `subscrições possíveis: ${cand.map(x => `${x.id} (${x.name})`).join(', ')}`, actor)
          return done('manual_required', `Várias subscrições recentes podem corresponder a esta compra (${cand.map(x => `${x.id} ${x.name}`).join('; ')}): confirme no hPanel e associe a VM correta. Não é feita nova compra.`)
        }
        if (cand.length === 1) {
          const sb = cand[0], subject = `sub:${sb.id}`
          const m = checkBoughtMatches(c, { sub: sb, items })
          await db.query("UPDATE vps_provider_orders SET provider_subscription_id = ?, match_kind = 'heuristic' WHERE id = ?", [sb.id, op.id])
          await event(op.id, 'subscription_found', `subscrição ${sb.id} (${m.found}) encontrada depois de resposta inconclusiva`, actor)
          if (!m.ok && !isApproved(div, 'resources', subject)) {
            const msg = `Divergência: a subscrição ${sb.id} encontrada (${m.found}) não corresponde ao que foi vendido («${c?.name}», ${VPS_CYCLES.find(x => x.cycle === c?.billing_cycle)?.label ?? c?.billing_cycle}): ${m.problems.join('; ')}. Nada foi associado — aprove a divergência ou trate no hPanel.`
            await setPendingDivergence(op.id, 'resources', subject, msg)
            return done('manual_required', msg)
          }
          const bySubVm = allVms?.find(v => v.subscription_id === sb.id) ?? null
          if (!bySubVm) {
            await db.query("UPDATE vps_provider_orders SET status = 'unknown', message = ? WHERE id = ?", [`Subscrição ${sb.id} (${m.found}) sem VM utilizável na API`, op.id])
            return done('manual_required', `Subscrição ${sb.id} (${m.found}) encontrada na Hostinger, mas a API ainda não expõe uma VM utilizável (a configuração está pendente no hPanel). Use «Consultar Hostinger» mais tarde; não é feita nova compra.`)
          }
          vm = bySubVm; kind = 'heuristic'
        }
      }
      if (!vm) {
        await db.query("UPDATE vps_provider_orders SET status = 'unknown', message = ? WHERE id = ?", ['Sem VM nem subscrição encontradas na conta para esta compra.', op.id])
        await event(op.id, 'reconcile_not_found', `hostname ${req.hostname ?? '—'}, subscrição ${op.provider_subscription_id ?? '—'}`, actor)
        return done('manual_required', `Resultado da compra por confirmar: nenhuma VM «${req.hostname ?? '—'}» nem subscrição correspondente encontradas na Hostinger. Verifique no hPanel antes de qualquer nova tentativa (não é feita nova compra automática).`)
      }
    }
    // A VM encontrada corresponde aos recursos e à duração vendidos? (senão, divergência por aprovar)
    const vsub = subs?.find(x => String(x.id) === String(vm!.subscription_id ?? '')) ?? null
    const subject = vm.subscription_id ? `sub:${vm.subscription_id}` : `vm:${vm.id}`
    const mm = checkBoughtMatches(c, { vm, sub: vsub, items })
    if (!mm.ok && !isApproved(div, 'resources', subject)) {
      const msg = `Divergência: a VM ${vm.id} encontrada (${mm.found}) não corresponde ao que foi vendido («${c?.name}»): ${mm.problems.join('; ')}. Nada foi associado nem configurado — aprove a divergência ou trate no hPanel.`
      await db.query('UPDATE vps_provider_orders SET provider_vm_id = ?, provider_subscription_id = COALESCE(provider_subscription_id, ?), provider_status = ?, match_kind = ? WHERE id = ?', [String(vm.id), vm.subscription_id ?? null, vm.state ?? null, kind, op.id])
      await setPendingDivergence(op.id, 'resources', subject, msg)
      await event(op.id, 'divergence_resources', msg, actor)
      return done('manual_required', msg)
    }
    const ip = vm.ipv4?.[0]?.address ?? null
    await db.query('UPDATE vps_provider_orders SET provider_vm_id = ?, provider_subscription_id = COALESCE(provider_subscription_id, ?), provider_status = ?, ipv4 = ?, match_kind = COALESCE(match_kind, ?) WHERE id = ?', [String(vm.id), vm.subscription_id ?? null, vm.state ?? null, ip, kind, op.id])
    if (op.status === 'unknown') { await event(op.id, 'reconcile_found', `VM ${vm.id} encontrada (${vm.state}) depois de resposta inconclusiva`, actor); await db.query("UPDATE vps_provider_orders SET status = 'submitted', message = NULL WHERE id = ? AND status = 'unknown'", [op.id]) }
    // VM paga e por configurar: /setup uma única vez (identificação certa → automático; heurística → «Concluir configuração»)
    if (vm.state === 'initial') {
      const sst = op.setup_status ?? (req.setup_sent ? 'sent' : null)
      if (sst === 'sent' || sst === 'sending') return done('in_progress', `VM ${vm.id} a configurar na Hostinger.`)
      if (sst === 'failed') return done('manual_required', `VM ${vm.id} comprada, mas a configuração falhou (${op.setup_message ?? 'sem detalhe'}): corrija e use «Concluir configuração».`)
      if (kind === 'heuristic') {
        await db.query("UPDATE vps_provider_orders SET setup_status = 'pending' WHERE id = ? AND (setup_status IS NULL OR setup_status = 'included')", [op.id])
        return done('manual_required', `VM ${vm.id} (${mm.found}) comprada e por configurar. Confirme os dados da encomenda e use «Concluir configuração».`)
      }
      try { await db.query('UPDATE vps_provider_orders SET locked_until = NULL WHERE id = ?', [op.id]); return await sendVpsSetup(serviceId, actor, vm) }
      catch (e) { return { serviceId, status: 'manual_required', message: (e as Error).message } }
    }
    if (vm.state === 'running') {
      // «Pronto a utilizar» só depois de terminada a instalação: nenhuma acção pendente e a última sem erro
      const acts = await cl.client.actions(vm.id).catch(() => null)
      if (!acts) return done('in_progress', `VM ${vm.id} em execução; a confirmar o fim da instalação.`)
      const pending = acts.find(a => ACTION_PENDING.includes(String(a.state)))
      if (pending) return done('in_progress', `VM ${vm.id} em execução; instalação em curso (${pending.name ?? 'acção'}: ${pending.state}).`)
      if (acts[0]?.state === 'error' && !req.install_error_seen) {
        req.install_error_seen = true
        await db.query('UPDATE vps_provider_orders SET request = ? WHERE id = ?', [JSON.stringify(req), op.id])
        await event(op.id, 'install_error', `acção ${acts[0].id} (${acts[0].name ?? '—'}) terminou com erro`, actor)
        return done('manual_required', `VM ${vm.id} criada mas a instalação falhou na Hostinger (acção ${acts[0].name ?? acts[0].id}). Verificar no hPanel e reinstalar ou associar.`)
      }
      if (acts[0]?.state === 'error') return done('manual_required', `VM ${vm.id}: a última instalação falhou na Hostinger. Verificar no hPanel.`)
      await db.query("UPDATE vps_provider_orders SET status = 'active', message = NULL, setup_status = 'done', setup_message = NULL WHERE id = ?", [op.id])
      const warn = specMismatches((json(c?.plan_specs) ?? {}) as VpsSpecs, specsFromVm(vm))
      await event(op.id, 'vm_running', `VM ${vm.id} activa (${ip ?? 'sem IP'})${warn.length ? `; ATENÇÃO: ${warn.join('; ')}` : ''}`, actor)
      const months = Number(c?.months ?? VPS_CYCLES.find(x => x.cycle === c?.billing_cycle)?.months ?? 1)
      // Acesso do cliente: senha inicial (guardada cifrada, revelada uma vez) e/ou chave SSH; senão o cliente define no portal
      const keys = (Array.isArray(req.setup?.ssh_keys) && req.setup.ssh_keys.length) || !!req.activation?.ssh_key
      const hasPw = !!(await readAccessSecret(serviceId))
      const method = hasPw ? 'password' : keys ? 'ssh_key' : null
      await db.query("UPDATE vps_provider_orders SET access_method = COALESCE(access_method, ?), access_configured_at = IF(? = 1, COALESCE(access_configured_at, CURRENT_TIMESTAMP(6)), access_configured_at) WHERE id = ?", [method, method ? 1 : 0, op.id])
      // Hostname pedido pelo cliente: já enviado na configuração; aplicado aqui só se a compra usou um nome técnico único
      const wanted = (json(c?.options) ?? {}).hostname
      if (wanted && req.setup?.hostname !== wanted && !req.client_hostname_applied) {
        req.client_hostname_applied = true
        await db.query('UPDATE vps_provider_orders SET request = ?, client_hostname = ? WHERE id = ?', [JSON.stringify(req), wanted, op.id])
        const h = await cl.client.op('hostname-set', { vm: vm.id, body: { hostname: wanted } })
        await event(op.id, h.ok ? 'hostname_set' : 'hostname_failed', h.ok ? `hostname «${wanted}» aplicado` : `hostname «${wanted}» não aplicado: ${h.message}`, actor)
      } else if (wanted) await db.query('UPDATE vps_provider_orders SET client_hostname = ? WHERE id = ?', [wanted, op.id])
      const res = await done('active', 'VPS activo.', { external_ref: `VM ${vm.id}${ip ? ` · ${ip}` : ''}`, next_due_date: addMonths(months), activation_source: 'provider' })
      if (warn.length) await db.query('UPDATE vps_provider_orders SET message = ? WHERE id = ?', [`Características da VM diferem do anunciado: ${warn.join('; ')}`, op.id])
      return res
    }
    if (['error', 'destroyed', 'destroying', 'suspended'].includes(String(vm.state))) {
      await event(op.id, 'vm_problem', `VM ${vm.id} em «${vm.state}»`, actor)
      return done('manual_required', `VM ${vm.id} em estado «${vm.state}» na Hostinger: verificar no hPanel.`)
    }
    if (op.status === 'unknown') await db.query("UPDATE vps_provider_orders SET status = 'submitted' WHERE id = ?", [op.id])
    return done('in_progress', `VM ${vm.id} em «${vm.state}» na Hostinger.`)
  } catch (e) {
    await db.query('UPDATE vps_provider_orders SET locked_until = NULL WHERE id = ?', [op.id]).catch(() => {})
    return { serviceId, status: 'in_progress', message: `Consulta falhou: ${(e as Error).message}` }
  }
}

/**
 * «Concluir configuração»: configura a VM JÁ COMPRADA (POST …/setup) com os dados gravados na encomenda — template,
 * centro de dados, hostname, chaves SSH, Monarx e a senha inicial (decifrada só em memória). Uma única vez (reserva
 * atómica do estado da configuração). Recusa VMs internas/protegidas/de outro serviço e divergências por aprovar.
 */
export async function sendVpsSetup(serviceId: string, actor: string | null, vmHint?: VirtualMachine | null): Promise<VpsOutcome> {
  const { ActivationError } = await import('./activation')
  const db = getPool()
  const c = await context(serviceId)
  const [op] = await rows(db, 'SELECT * FROM vps_provider_orders WHERE service_id = ?', [serviceId])
  if (!c || !op) throw new ActivationError('no_operation', 'Não há compra registada para este serviço.', 409)
  if (!op.provider_vm_id) throw new ActivationError('no_vm', 'Ainda não há uma VM identificada: use «Consultar Hostinger».', 409)
  await assertVmNotProtected(op.provider_vm_id).catch(e => { throw new ActivationError('vm_protected', e.message, 403) })
  const [other] = await rows(db, 'SELECT service_id FROM vps_provider_orders WHERE provider_vm_id = ? AND service_id <> ?', [op.provider_vm_id, serviceId])
  const [inst] = await rows(db, "SELECT 1 x FROM vps_instances WHERE provider_vm_id = ? AND (is_internal = 1 OR (link_status = 'linked' AND (service_id IS NULL OR service_id <> ?)))", [op.provider_vm_id, serviceId])
  if (other || inst) throw new ActivationError('vm_claimed', 'Essa VM é interna ou está associada a outro serviço/cliente: configuração recusada.', 409)
  const cl = await vpsClient('read')
  if ('error' in cl) throw new ActivationError('provider_unavailable', `Não é possível consultar a Hostinger (${cl.error}).`, 503)
  const vm = vmHint ?? await cl.client.virtualMachine(op.provider_vm_id).catch(() => null)
  if (!vm) throw new ActivationError('vm_missing', `A VM ${op.provider_vm_id} não foi encontrada na conta Hostinger.`, 409)
  if (vm.state !== 'initial') throw new ActivationError('not_initial', `A VM ${vm.id} não está por configurar (estado «${vm.state}»).`, 409)
  const done = async (status: VpsOutcome['status'], message: string) => { await setService(serviceId, status, message); return { serviceId, status, message } }
  const div = readDivergence(op)
  const [items, subs, tpls] = await Promise.all([cl.client.catalog().catch(() => []), cl.client.subscriptions().catch(() => null as Subscription[] | null), cl.client.templates().catch(() => null)])
  const vsub = subs?.find(x => String(x.id) === String(vm.subscription_id ?? '')) ?? null
  const subject = vm.subscription_id ? `sub:${vm.subscription_id}` : `vm:${vm.id}`
  const mm = checkBoughtMatches(c, { vm, sub: vsub, items })
  if (!mm.ok && !isApproved(div, 'resources', subject)) {
    const msg = `Divergência: a VM ${vm.id} (${mm.found}) não corresponde ao que foi vendido («${c?.name}»): ${mm.problems.join('; ')}. Configuração parada — aprove a divergência.`
    await setPendingDivergence(op.id, 'resources', subject, msg); await event(op.id, 'divergence_resources', msg, actor)
    return done('manual_required', msg)
  }
  const o = json(c.options) ?? {}
  if (!o.location?.id || !o.image?.id) throw new ActivationError('no_config', 'A encomenda não tem localização e sistema operativo.', 409)
  if (!tpls) throw new ActivationError('provider_unavailable', 'Não foi possível validar os templates na Hostinger agora.', 503)
  const tr = resolveTemplate(o, tpls, div)
  if (!tr.ok) {
    await setPendingDivergence(op.id, 'template', tr.subject, tr.message, tr.options); await event(op.id, 'divergence_template', tr.message, actor)
    return done('manual_required', `${tr.message} Configuração parada — aprove um template alternativo (ou peça ao cliente para rever).`)
  }
  const req = json(op.request) ?? {}, adm = req.activation ?? {}
  const sshKeys = [o.sshKey, adm.ssh_key].filter((k: unknown) => typeof k === 'string' && k) as string[]
  const hostname = (typeof o.hostname === 'string' && o.hostname) ? o.hostname : (req.setup?.hostname ?? req.hostname)
  const plain = { template_id: Number(tr.id), data_center_id: Number(o.location.id), ...(hostname ? { hostname } : {}), ...(sshKeys.length ? { ssh_keys: sshKeys } : {}), ...(op.monarx || adm.monarx ? { install_monarx: true } : {}) }
  // Reserva atómica: uma única configuração por VM (cliques repetidos, pedidos concorrentes, reprocessamento)
  const [claim] = await db.query("UPDATE vps_provider_orders SET setup_status = 'sending', setup_at = CURRENT_TIMESTAMP(6), setup_message = NULL WHERE id = ? AND (setup_status IS NULL OR setup_status IN ('pending','failed','included'))", [op.id]) as any
  if (!claim.affectedRows) throw new ActivationError('setup_in_progress', 'A configuração desta VM já foi enviada ou está em curso.', 409)
  const secret = await readAccessSecret(serviceId)
  const s = await cl.client.setup(vm.id, { ...plain, ...(secret ? { password: secret } : {}) })
  if (!s.ok) {
    await db.query("UPDATE vps_provider_orders SET setup_status = 'failed', setup_message = ? WHERE id = ?", [`${s.message ?? 'sem detalhe'}`.slice(0, 480), op.id])
    await event(op.id, 'setup_failed', `configuração falhou: ${s.message}`, actor)
    return done('manual_required', `VM ${vm.id} comprada, mas a configuração falhou (${s.message}): corrija e use «Concluir configuração» ou conclua no hPanel.`)
  }
  await db.query("UPDATE vps_provider_orders SET setup_status = 'sent', status = IF(status = 'unknown', 'submitted', status), request = ? WHERE id = ?", [JSON.stringify({ ...req, setup: plain, hostname: hostname ?? req.hostname }), op.id])
  await event(op.id, 'setup_sent', `configuração enviada à VM ${vm.id}: template ${tr.id} «${tr.label}»${tr.overridden ? ' (substituto aprovado)' : ''}, centro ${o.location.id}${hostname ? `, hostname ${hostname}` : ''}${secret ? ', senha inicial definida' : ''}${sshKeys.length ? ', chave SSH' : ''}${plain.install_monarx ? ', Monarx' : ''}`, actor)
  return done('in_progress', `VM ${vm.id} a configurar na Hostinger.`)
}

/** Associação manual (a equipa adquiriu o VPS): confirma a VM na Hostinger quando possível e activa o serviço. */
export async function linkVps(serviceId: string, vmId: string, adminId: string): Promise<VpsOutcome> {
  const id = String(vmId ?? '').trim()
  if (!/^\d{1,12}$/.test(id)) throw new Error('Indique o número da VM na Hostinger (só dígitos).')
  await assertVmNotProtected(id).catch(e => { throw new Error(e.message) })
  const db = getPool()
  const [other] = await rows(db, 'SELECT service_id FROM vps_provider_orders WHERE provider_vm_id = ? AND service_id <> ?', [id, serviceId])
  if (other) throw new Error('Essa VM já está associada a outro serviço.')
  const [inst] = await rows(db, "SELECT is_internal, link_status, service_id FROM vps_instances WHERE provider_vm_id = ?", [id])
  if (inst && Number(inst.is_internal)) throw new Error('Essa VM é interna da ViralizaHost: nunca é associada a clientes.')
  if (inst && inst.link_status === 'linked' && inst.service_id && inst.service_id !== serviceId) throw new Error('Essa VM já está associada a outro cliente.')
  const c = await context(serviceId)
  if (!c) throw new Error('Serviço inexistente.')
  if (c.payment_status !== 'paid') throw new Error('Pagamento ainda não validado: associe depois da validação.')
  let vm: VirtualMachine | null = null
  const cl = await vpsClient('read')
  if (!('error' in cl)) {
    vm = await cl.client.virtualMachine(id).catch(() => null)
    if (!vm) throw new Error(`VM ${id} não encontrada na conta Hostinger.`)
  }
  const [op] = await rows(db, 'SELECT id, status FROM vps_provider_orders WHERE service_id = ?', [serviceId])
  if (op && ['submitting', 'submitted', 'payment_processing'].includes(op.status)) throw new Error('Há uma compra automática em curso: use «Consultar Hostinger».')
  const opId = op?.id ?? randomUUID()
  if (!op) await db.query(`INSERT INTO vps_provider_orders (id, service_id, order_item_id, mode, client_ref, item_id, status, provider_vm_id, provider_status, ipv4, request)
    VALUES (?, ?, ?, 'manual', ?, ?, 'active', ?, ?, ?, NULL)`, [opId, serviceId, c.order_item_id, `man${serviceId.replace(/-/g, '').slice(0, 14)}`, c.provider_item_id ?? 'manual', id, vm?.state ?? 'manual', vm?.ipv4?.[0]?.address ?? null])
  else await db.query("UPDATE vps_provider_orders SET status = 'active', provider_vm_id = ?, provider_status = ?, ipv4 = ? WHERE id = ?", [id, vm?.state ?? 'manual', vm?.ipv4?.[0]?.address ?? null, opId])
  const warn = vm ? specMismatches((json(c.plan_specs) ?? {}) as VpsSpecs, specsFromVm(vm)) : []
  await event(opId, 'manual_link', `VM ${id} associada pela equipa${vm ? ` (${vm.state})` : ' (sem consulta à API)'}${warn.length ? `; ATENÇÃO: ${warn.join('; ')}` : ''}`, adminId)
  const months = Number(c.months ?? VPS_CYCLES.find(x => x.cycle === c.billing_cycle)?.months ?? 1)
  const ip = vm?.ipv4?.[0]?.address
  await setService(serviceId, 'active', null, { external_ref: `VM ${id}${ip ? ` · ${ip}` : ''}`, next_due_date: addMonths(months), activation_source: 'manual' })
  return { serviceId, status: 'active', message: `VM ${id} associada.${warn.length ? ` Atenção: ${warn.join('; ')}` : ''}` }
}

/**
 * Activação manual sem VM da Hostinger (ex.: infra própria): a equipa confirma a entrega com o IP.
 * Nenhuma palavra-passe é guardada nem enviada: o acesso inicial é configurado pelo cliente em «Os meus VPS»
 * (chave SSH) ou entregue pela equipa por canal seguro.
 */
export async function deliverManualVps(serviceId: string, input: { ip?: unknown; note?: unknown }, adminId: string): Promise<VpsOutcome> {
  const ip = String(input.ip ?? '').trim()
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip) || ip.split('.').some(x => Number(x) > 255)) throw new Error('Indique o IPv4 público do VPS.')
  const note = String(input.note ?? '').trim().slice(0, 300)
  const db = getPool()
  const c = await context(serviceId)
  if (!c) throw new Error('Serviço inexistente.')
  if (!isServerVps(c)) throw new Error('Só para serviços Servidor VPS.')
  if (c.payment_status !== 'paid') throw new Error('Pagamento ainda não validado: confirme a entrega depois da validação.')
  const o = json(c.options) ?? {}
  if (o.later && !o.image?.id) throw new Error('O cliente ainda não escolheu a instalação.')
  const [op] = await rows(db, 'SELECT id, status FROM vps_provider_orders WHERE service_id = ?', [serviceId])
  if (op && ['submitting', 'submitted', 'payment_processing', 'unknown'].includes(op.status)) throw new Error('Há uma compra automática em curso ou por confirmar: concilie primeiro.')
  const opId = op?.id ?? randomUUID()
  if (!op) await db.query(`INSERT INTO vps_provider_orders (id, service_id, order_item_id, provider, mode, client_ref, item_id, status, provider_status, ipv4, request, access_method, access_configured_at)
    VALUES (?, ?, ?, 'manual', 'manual', ?, 'manual', 'active', 'delivered', ?, NULL, 'manual', CURRENT_TIMESTAMP(6))`, [opId, serviceId, c.order_item_id, `man${serviceId.replace(/-/g, '').slice(0, 14)}`, ip])
  else await db.query("UPDATE vps_provider_orders SET status = 'active', provider = 'manual', provider_status = 'delivered', ipv4 = ?, access_method = 'manual', access_configured_at = CURRENT_TIMESTAMP(6) WHERE id = ?", [ip, opId])
  await event(opId, 'manual_delivery', `entrega confirmada pela equipa (${ip})${note ? `: ${note}` : ''}`, adminId)
  const months = Number(c.months ?? VPS_CYCLES.find(x => x.cycle === c.billing_cycle)?.months ?? 1)
  await setService(serviceId, 'active', null, { external_ref: `Manual · ${ip}`, next_due_date: addMonths(months), activation_source: 'manual' })
  return { serviceId, status: 'active', message: `Entrega confirmada (${ip}).` }
}

/** Revisão manual concluída: a equipa confirmou no hPanel que NADA foi comprado — permite uma nova tentativa. */
export async function confirmNotPurchased(serviceId: string, note: string, adminId: string) {
  const db = getPool()
  const [op] = await rows(db, 'SELECT id, status FROM vps_provider_orders WHERE service_id = ?', [serviceId])
  if (!op || !['unknown', 'failed'].includes(op.status)) throw new Error('Só se aplica a compras com resultado por confirmar ou recusadas.')
  if (String(note ?? '').trim().length < 5) throw new Error('Indique o que foi verificado no hPanel (mín. 5 caracteres).')
  await db.query("UPDATE vps_provider_orders SET status = 'pending', provider_order_id = NULL, message = NULL WHERE id = ?", [op.id])
  await event(op.id, 'confirmed_not_purchased', String(note).slice(0, 400), adminId)
  await setService(serviceId, 'pending', 'Nova tentativa autorizada pela equipa.')
}

/** Concilia todas as compras em aberto (cron). */
export async function reconcileOpenVps() {
  const open = await rows(getPool(), "SELECT service_id FROM vps_provider_orders WHERE status IN ('submitting','submitted','payment_processing','unknown')")
  const out: VpsOutcome[] = []
  for (const o of open) out.push(await reconcileVps(o.service_id))
  return out
}
