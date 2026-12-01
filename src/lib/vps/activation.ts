import 'server-only'
import { randomInt, randomUUID } from 'node:crypto'
import { getPool } from '@/lib/db/pool'
import { decryptSecret, encryptSecret } from '@/lib/crypto'
import { hostKeyState } from './hostkeys'
import { compareSpecs, VPS_CYCLES, type VpsSpecs } from '@/lib/commerce/vps-shared'
import { specsFromMetadata, specsFromVm } from './hostinger-specs'
import type { Subscription, VirtualMachine, VpsCatalogItem } from './hostinger-vps'
import { AWAITING_ACTIVATION_MSG, vpsStage, type VpsStage } from './stages'

// Ativação de um VPS vendido pelo checkout — tudo o que é decidido no servidor:
//   · «Iniciar ativação» (só com o pagamento validado) regista quem iniciou, guarda as credenciais iniciais CIFRADAS e
//     executa a compra + configuração com os dados da encomenda (provisioning.ts), sem voltar a pedir nada ao cliente;
//   · verificação plano → item/recursos/duração e disponibilidade do centro de dados e do template ANTES de comprar;
//   · divergências (recursos/duração/template) param o fluxo até aprovação expressa e registada;
//   · «Concluir configuração» configura a VM já comprada (POST …/setup) com os dados da encomenda;
//   · a senha root inicial nunca vai para registos, comprovativos nem histórico: fica cifrada (AES-256-GCM) com validade
//     e é revelada UMA vez ao cliente na Área do Cliente.

/* eslint-disable @typescript-eslint/no-explicit-any */
export class ActivationError extends Error { constructor(public code: string, message: string, public status = 400) { super(message) } }
const rows = async <T = any>(sql: string, p: unknown[] = []) => (await getPool().query(sql, p))[0] as T[]
export const json = (v: unknown) => { if (!v) return null; try { return typeof v === 'string' ? JSON.parse(v) : v } catch { return null } }
const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')

// ── Senha root inicial ────────────────────────────────────────────────────────
// Regras da API (SetupRequest.password, especificação 3.9.2): 12–50 caracteres, maiúscula, minúscula, número e pelo
// menos um de # + ? @ (nenhum outro símbolo). A mesma senha serve de acesso root e ao painel.
const SPECIAL = '#+?@'
export function strictPasswordProblem(pw: string): string | null {
  if (pw.length < 12 || pw.length > 50) return 'A senha deve ter entre 12 e 50 caracteres.'
  if (/[^A-Za-z0-9#+?@]/.test(pw)) return 'Só são permitidas letras, números e os símbolos # + ? @ (regra da Hostinger).'
  if (!/[A-Z]/.test(pw) || !/[a-z]/.test(pw) || !/\d/.test(pw) || !/[#+?@]/.test(pw)) return 'Inclua maiúscula, minúscula, número e pelo menos um de # + ? @.'
  return null
}
export function generateRootPassword(length = 22): string {
  const U = 'ABCDEFGHJKLMNPQRSTUVWXYZ', L = 'abcdefghijkmnopqrstuvwxyz', D = '23456789'
  const all = U + L + D + SPECIAL
  const pick = (set: string) => set[randomInt(set.length)]
  const chars = [pick(U), pick(U), pick(L), pick(L), pick(D), pick(D), pick(SPECIAL), pick(SPECIAL)]
  while (chars.length < length) chars.push(pick(all))
  for (let i = chars.length - 1; i > 0; i--) { const j = randomInt(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]] }
  return chars.join('')
}

// ── Segredos de acesso (cifrados, validade, revelação única) ───────────────────
const hasKey = () => (process.env.WHM_ENCRYPTION_KEY?.length ?? 0) >= 64
export async function storeAccessSecret(serviceId: string, password: string, adminId: string | null, ttlDays = 14) {
  if (!hasKey()) throw new ActivationError('no_key', 'Sem WHM_ENCRYPTION_KEY: a senha não pode ser guardada cifrada. Configure a chave ou deixe o cliente definir a senha.', 503)
  const enc = encryptSecret(password)
  if (!enc.startsWith('enc:')) throw new ActivationError('no_key', 'A senha não foi cifrada: operação recusada.', 503)
  await getPool().query(`INSERT INTO vps_access_secrets (id, service_id, kind, secret_enc, created_by, expires_at) VALUES (?, ?, 'root_password', ?, ?, CURRENT_TIMESTAMP(6) + INTERVAL ? DAY)
    ON DUPLICATE KEY UPDATE secret_enc = VALUES(secret_enc), created_by = VALUES(created_by), created_at = CURRENT_TIMESTAMP(6), expires_at = VALUES(expires_at), revealed_at = NULL`, [randomUUID(), serviceId, enc, adminId, ttlDays])
}
/** Só para o servidor (enviar à Hostinger). Nunca devolver ao navegador. */
export async function readAccessSecret(serviceId: string): Promise<string | null> {
  const [r] = await rows("SELECT secret_enc FROM vps_access_secrets WHERE service_id = ? AND kind = 'root_password' AND secret_enc IS NOT NULL AND expires_at > CURRENT_TIMESTAMP(6)", [serviceId])
  if (!r?.secret_enc) return null
  const pw = decryptSecret(r.secret_enc)
  return pw || null
}
export async function accessSecretInfo(serviceId: string): Promise<{ available: boolean; expiresAt: string | null; revealedAt: string | null }> {
  const [r] = await rows("SELECT secret_enc IS NOT NULL AS has, expires_at, revealed_at FROM vps_access_secrets WHERE service_id = ? AND kind = 'root_password'", [serviceId])
  if (!r) return { available: false, expiresAt: null, revealedAt: null }
  const live = new Date(String(r.expires_at).replace(' ', 'T') + 'Z').getTime() > Date.now()
  return { available: !!Number(r.has) && live, expiresAt: String(r.expires_at), revealedAt: r.revealed_at ? String(r.revealed_at) : null }
}
/** Revelação única ao dono do serviço: devolve a senha e apaga o valor cifrado (atómico: só um pedido a obtém). */
export async function revealAccessSecret(serviceId: string): Promise<string | null> {
  const db = getPool()
  const [r] = await rows("SELECT id, secret_enc FROM vps_access_secrets WHERE service_id = ? AND kind = 'root_password' AND secret_enc IS NOT NULL AND expires_at > CURRENT_TIMESTAMP(6)", [serviceId])
  if (!r) return null
  const [u] = await db.query("UPDATE vps_access_secrets SET secret_enc = NULL, revealed_at = CURRENT_TIMESTAMP(6) WHERE id = ? AND secret_enc IS NOT NULL", [r.id]) as any
  if (!u.affectedRows) return null
  return decryptSecret(r.secret_enc) || null
}
export async function purgeExpiredAccessSecrets() { await getPool().query("UPDATE vps_access_secrets SET secret_enc = NULL WHERE secret_enc IS NOT NULL AND expires_at <= CURRENT_TIMESTAMP(6)").catch(() => {}) }

// ── Verificação do plano vendido contra o item/produto do fornecedor ──────────
const periodMonths = (period: number, unit: string) => { const u = String(unit ?? '').toLowerCase(); return u.startsWith('year') ? period * 12 : u.startsWith('month') ? period : u.startsWith('day') ? Math.round(period / 30) : NaN }
const fmtSpecs = (s: { vcpu?: number | null; ramGb?: number | null; diskGb?: number | null } | null) => s ? [s.vcpu != null ? `${s.vcpu} vCPU` : null, s.ramGb != null ? `${s.ramGb} GB RAM` : null, s.diskGb != null ? `${s.diskGb} GB disco` : null].filter(Boolean).join(' / ') : 'recursos desconhecidos'
const cycleLabel = (months: number) => VPS_CYCLES.find(x => x.months === months)?.label ?? `${months} meses`

export interface MappingCheck { ok: boolean; problems: string[]; message: string | null; product?: { id: string; name: string; specs: string }; period?: string; checkedAt: string }
/** Antes de comprar: o item de preço pertence ao produto associado, tem os recursos e a duração VENDIDOS. */
export function checkPlanMapping(c: { name: string; provider_product_id: string | null; provider_item_id: string | null; plan_specs: unknown; months?: number | null; billing_cycle?: string | null }, items: VpsCatalogItem[]): MappingCheck {
  const at = new Date().toISOString(), problems: string[] = []
  const item = items.find(i => i.prices.some(p => p.id === c.provider_item_id))
  if (!item) return { ok: false, problems: [`o item ${c.provider_item_id} já não existe no catálogo da Hostinger`], message: `O item ${c.provider_item_id} já não existe no catálogo da Hostinger. Nada foi comprado.`, checkedAt: at }
  const price = item.prices.find(p => p.id === c.provider_item_id)!
  const ps = specsFromMetadata(item.metadata)
  const sold = (json(c.plan_specs) ?? {}) as VpsSpecs
  if (c.provider_product_id && item.id !== c.provider_product_id) problems.push(`o item pertence ao produto «${item.id}», não ao produto associado ao plano («${c.provider_product_id}»)`)
  problems.push(...compareSpecs(sold, ps).mismatches)
  const months = Number(c.months ?? VPS_CYCLES.find(x => x.cycle === c.billing_cycle)?.months ?? 0), pm = periodMonths(price.period, price.period_unit)
  if (months && Number.isFinite(pm) && pm !== months) problems.push(`duração do item ${cycleLabel(pm)} ≠ duração vendida ${cycleLabel(months)}`)
  const product = { id: item.id, name: item.name, specs: fmtSpecs(ps) }
  const period = Number.isFinite(pm) ? cycleLabel(pm) : `${price.period} ${price.period_unit}`
  if (!problems.length) return { ok: true, problems, message: null, product, period, checkedAt: at }
  return { ok: false, problems, product, period, checkedAt: at,
    message: `Mapeamento inválido: o plano «${c.name}» (${fmtSpecs(sold)}, ${cycleLabel(months)}) está associado ao item ${c.provider_item_id} (${item.name}: ${product.specs}, ${period}). ${problems.join('; ')}. Nada foi comprado — corrija o item em Cloud VPS → Planos e preços e volte a iniciar a ativação.` }
}
/** Depois de comprar: a VM / subscrição encontrada corresponde aos recursos e à duração vendidos? */
export function checkBoughtMatches(c: { name: string; plan_specs: unknown; months?: number | null; billing_cycle?: string | null }, subject: { vm?: VirtualMachine | null; sub?: Subscription | null; items?: VpsCatalogItem[] }): { ok: boolean; problems: string[]; found: string } {
  const sold = (json(c.plan_specs) ?? {}) as VpsSpecs, problems: string[] = []
  let found = ''
  let specs = subject.vm ? specsFromVm(subject.vm) : null
  const label = subject.vm?.plan ?? subject.sub?.name ?? ''
  if (!specs && subject.sub && subject.items) {
    const n = norm(String(subject.sub.name ?? '').replace(/\s*\(.*\)\s*$/, ''))
    const it = subject.items.find(i => norm(String(i.name).replace(/\s*\(.*\)\s*$/, '')) === n)
    if (it) specs = specsFromMetadata(it.metadata)
  }
  found = `${label || 'VPS'}${specs ? ` (${fmtSpecs(specs)})` : ''}`
  if (specs) problems.push(...compareSpecs(sold, specs).mismatches)
  else problems.push('não foi possível determinar os recursos do VPS encontrado')
  const months = Number(c.months ?? VPS_CYCLES.find(x => x.cycle === c.billing_cycle)?.months ?? 0)
  if (subject.sub?.billing_period != null && months) { const pm = periodMonths(Number(subject.sub.billing_period), String(subject.sub.billing_period_unit)); if (Number.isFinite(pm) && pm !== months) problems.push(`duração da subscrição ${cycleLabel(pm)} ≠ duração vendida ${cycleLabel(months)}`) }
  return { ok: problems.length === 0, problems, found: `${found}${subject.sub?.billing_period != null ? `, ${cycleLabel(periodMonths(Number(subject.sub.billing_period), String(subject.sub.billing_period_unit)))}` : ''}` }
}

// ── Divergências (aprovação expressa e registada) ─────────────────────────────
export type DivergenceKind = 'resources' | 'template'
export interface Divergence { pending: null | { kind: DivergenceKind; subject: string; message: string; at: string; options?: { id: string; label: string }[] }; approved: { kind: DivergenceKind; subject: string; by: string; at: string; note: string; templateId?: string; templateLabel?: string }[] }
export const readDivergence = (op: { divergence?: unknown } | null | undefined): Divergence => { const d = json(op?.divergence) as Divergence | null; return { pending: d?.pending ?? null, approved: Array.isArray(d?.approved) ? d!.approved : [] } }
export const isApproved = (d: Divergence, kind: DivergenceKind, subject: string) => d.approved.find(a => a.kind === kind && a.subject === subject) ?? null
export async function setPendingDivergence(opId: string, kind: DivergenceKind, subject: string, message: string, options?: { id: string; label: string }[]) {
  const [op] = await rows('SELECT divergence FROM vps_provider_orders WHERE id = ?', [opId]); const d = readDivergence(op)
  d.pending = { kind, subject, message: message.slice(0, 700), at: new Date().toISOString(), ...(options ? { options: options.slice(0, 40) } : {}) }
  await getPool().query('UPDATE vps_provider_orders SET divergence = ? WHERE id = ?', [JSON.stringify(d), opId])
}

export const SEPARATOR = '·'

/** Configuração completa do VPS tal como o cliente a escolheu (IDs técnicos + nomes apresentados). */
export function describeConfig(c: any) {
  const o = json(c.options) ?? {}
  return {
    plan: { name: c.name as string, slug: c.slug as string, productId: c.product_id as string, providerProductId: (c.provider_product_id ?? null) as string | null, providerItemId: (c.provider_item_id ?? null) as string | null, specs: json(c.plan_specs) },
    cycle: { id: c.billing_cycle as string, months: Number(c.months ?? 0), label: cycleLabel(Number(c.months ?? 0)) },
    location: o.location ? { id: String(o.location.id), label: String(o.location.label ?? ''), country: o.location.country ?? null } : null,
    image: o.image ? { id: String(o.image.id), label: String(o.image.label ?? ''), includedOs: o.image.includedOs ?? null, category: o.image.category ?? null } : null,
    later: !!o.later, hostname: (o.hostname ?? null) as string | null, sshKey: !!o.sshKey,
    addons: Array.isArray(o.addons) ? o.addons.map((a: any) => ({ id: String(a.id), label: String(a.label ?? a.id) })) : [],
  }
}

const SSH_KEY = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/]{40,}={0,3}(?: [^\r\n]{0,200})?$/
export interface StartInput { password?: string | null; generate?: boolean; sshKey?: string | null; monarx?: boolean; confirm?: boolean }

/**
 * «Iniciar ativação» — só depois de o pagamento estar validado. Idempotente e à prova de cliques repetidos e
 * pedidos concorrentes: a linha da operação (UNIQUE por serviço) é reservada atomicamente e só uma execução compra.
 */
export async function startVpsActivation(serviceId: string, adminId: string, input: StartInput = {}) {
  const db = getPool()
  const { vpsContext, vpsEvent, isServerVps } = await import('./provisioning')
  const c = await vpsContext(serviceId)
  if (!c) throw new ActivationError('not_found', 'Serviço inexistente.', 404)
  if (!isServerVps(c)) throw new ActivationError('not_vps', 'Só para encomendas de Servidor VPS.')
  if (input.confirm !== true) throw new ActivationError('confirm_required', 'Confirme que o pagamento foi verificado e que autoriza a compra no fornecedor.')
  const [ord] = await rows('SELECT status, payment_status FROM orders WHERE id = ?', [c.order_id])
  if (!ord || ['rejected', 'cancelled'].includes(ord.status)) throw new ActivationError('order_closed', 'Encomenda cancelada ou rejeitada.', 409)
  if (ord.payment_status !== 'paid') throw new ActivationError('not_paid', 'O pagamento ainda não foi validado: use «Validar pagamento» primeiro.', 409)
  const [pay] = await rows("SELECT 1 x FROM payments p LEFT JOIN invoices iv ON iv.id = p.invoice_id WHERE (p.order_id = ? OR iv.order_id = ?) AND p.status = 'approved' LIMIT 1", [c.order_id, c.order_id])
  if (!pay) throw new ActivationError('not_paid', 'Não existe um pagamento validado para esta encomenda.', 409)
  if (c.provisioning_status === 'active') throw new ActivationError('already_active', 'O VPS já está ativo.', 409)
  const o = json(c.options) ?? {}
  if (o.later && !o.image?.id) throw new ActivationError('awaiting_choice', 'O cliente ainda não escolheu a instalação.', 409)
  const sshKey = input.sshKey ? String(input.sshKey).trim().replace(/\s+/g, ' ') : null
  if (sshKey && (sshKey.length > 8000 || !SSH_KEY.test(sshKey))) throw new ActivationError('ssh_key_invalid', 'Chave pública SSH inválida (cole a chave PÚBLICA completa).')
  let password: string | null = null
  if (input.generate) password = generateRootPassword()
  else if (input.password) { const bad = strictPasswordProblem(String(input.password)); if (bad) throw new ActivationError('password_invalid', bad); password = String(input.password) }

  const [op] = await rows('SELECT id, status, started_at, started_by, provider_order_id FROM vps_provider_orders WHERE service_id = ?', [serviceId])
  const retry = op && (op.status === 'pending' || (op.status === 'failed' && !op.provider_order_id))
  if (op && !retry) throw new ActivationError('already_started', 'A ativação já foi iniciada para este VPS: acompanhe o estado ou use «Consultar Hostinger».', 409)
  const { loadVpsSettings } = await import('./settings'); const st = await loadVpsSettings()
  const ref = `vh${serviceId.replace(/-/g, '').slice(0, 14)}`
  const request = JSON.stringify({ activation: { ssh_key: sshKey, monarx: !!input.monarx, password_set: !!password } })
  let opId = op?.id as string | undefined
  if (!op) {
    opId = randomUUID()
    const [ins] = await db.query(`INSERT IGNORE INTO vps_provider_orders (id, service_id, order_item_id, mode, client_ref, item_id, status, started_by, started_at, monarx, setup_status, request)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, CURRENT_TIMESTAMP(6), ?, 'pending', ?)`, [opId, serviceId, c.order_item_id, st.mode === 'live' ? 'live' : 'test', ref, c.provider_item_id ?? 'manual', adminId, input.monarx ? 1 : 0, request]) as any
    if (!ins.affectedRows) throw new ActivationError('already_started', 'A ativação foi iniciada por outro clique ou administrador ao mesmo tempo: nada foi duplicado.', 409)
  } else {
    // Nova tentativa depois de uma recusa/bloqueio antes da compra: reserva atómica da retoma
    const [u] = await db.query(`UPDATE vps_provider_orders SET started_by = ?, started_at = CURRENT_TIMESTAMP(6), monarx = ?, request = ?, plan_check = NULL, status = 'pending', message = NULL, setup_status = 'pending'
      WHERE id = ? AND status IN ('pending','failed') AND (locked_until IS NULL OR locked_until < CURRENT_TIMESTAMP(6))
        AND (started_at IS NULL OR status = 'failed' OR started_at < (CURRENT_TIMESTAMP(6) - INTERVAL 5 MINUTE) OR JSON_VALUE(plan_check, '$.ok') IN ('false','0'))`, [adminId, input.monarx ? 1 : 0, request, op.id]) as any
    if (!u.affectedRows) throw new ActivationError('already_started', 'Há uma ativação em curso para este VPS.', 409)
  }
  if (password) await storeAccessSecret(serviceId, password, adminId)
  // Pedido Cloud VPS (se existir): «Iniciar ativação» é também a autorização de aquisição
  await db.query("UPDATE vps_requests SET status = IF(status IN ('paid','failed'), 'purchase_authorized', status), purchase_authorized_by = COALESCE(purchase_authorized_by, ?), purchase_authorized_at = COALESCE(purchase_authorized_at, CURRENT_TIMESTAMP(6)) WHERE service_id = ?", [adminId, serviceId]).catch(() => {})
  await vpsEvent(opId!, 'activation_started', `ativação iniciada pelo administrador${password ? '; senha inicial definida (guardada cifrada)' : '; sem senha inicial (o cliente define o acesso)'}${sshKey ? '; chave SSH adicional' : ''}${input.monarx ? '; Monarx pedido' : ''}`, adminId)
  const { provisionService } = await import('@/lib/commerce/provisioning')
  await db.query("UPDATE services SET provisioning_status = 'pending', provisioning_error = NULL WHERE id = ? AND provisioning_status IN ('manual_required','failed','pending')", [serviceId])
  const outcome = await provisionService(serviceId)
  return { outcome, passwordSet: !!password }
}

/** «Concluir configuração» da VM já comprada (estado «initial»): usa os dados gravados na encomenda. */
export async function completeVpsSetup(serviceId: string, adminId: string, input: { confirm?: boolean } = {}) {
  if (input.confirm !== true) throw new ActivationError('confirm_required', 'Confirme a configuração da VM com os dados da encomenda.')
  const { vpsContext, sendVpsSetup } = await import('./provisioning')
  const c = await vpsContext(serviceId)
  if (!c) throw new ActivationError('not_found', 'Serviço inexistente.', 404)
  const [op] = await rows('SELECT * FROM vps_provider_orders WHERE service_id = ?', [serviceId])
  if (!op) throw new ActivationError('no_operation', 'Não há compra registada para este serviço.', 409)
  if (!op.provider_vm_id) throw new ActivationError('no_vm', 'Ainda não há uma VM identificada: use «Consultar Hostinger».', 409)
  return sendVpsSetup(serviceId, adminId)
}

/** Aprovação expressa de uma divergência (recursos/duração ou template), com nota obrigatória. */
export async function approveVpsDivergence(serviceId: string, adminId: string, input: { kind?: string; templateId?: string | number | null; note?: string; confirmText?: string }) {
  if (String(input.confirmText ?? '').trim().toUpperCase() !== 'ACEITO A DIVERGENCIA') throw new ActivationError('confirm_required', 'Escreva «ACEITO A DIVERGENCIA» para aprovar.')
  const note = String(input.note ?? '').trim()
  if (note.length < 5) throw new ActivationError('note_required', 'Indique o motivo da aprovação (mín. 5 caracteres).')
  const [op] = await rows('SELECT id, divergence FROM vps_provider_orders WHERE service_id = ?', [serviceId])
  if (!op) throw new ActivationError('no_operation', 'Não há compra registada para este serviço.', 409)
  const d = readDivergence(op)
  if (!d.pending) throw new ActivationError('nothing_pending', 'Não há nenhuma divergência por aprovar.', 409)
  if (input.kind && input.kind !== d.pending.kind) throw new ActivationError('kind_mismatch', 'A divergência por aprovar já mudou: recarregue.', 409)
  const rec: Divergence['approved'][number] = { kind: d.pending.kind, subject: d.pending.subject, by: adminId, at: new Date().toISOString(), note: note.slice(0, 400) }
  if (d.pending.kind === 'template') {
    const t = d.pending.options?.find(x => String(x.id) === String(input.templateId ?? ''))
    if (!t) throw new ActivationError('template_required', 'Escolha o template que substitui o contratado (um dos disponíveis na lista).')
    rec.templateId = String(t.id); rec.templateLabel = t.label
  }
  d.approved.push(rec); d.pending = null
  await getPool().query('UPDATE vps_provider_orders SET divergence = ? WHERE id = ?', [JSON.stringify(d), op.id])
  const { vpsEvent } = await import('./provisioning')
  await vpsEvent(op.id, 'divergence_approved', `${rec.kind}: aprovado${rec.templateLabel ? ` (template «${rec.templateLabel}»)` : ''} — ${rec.note}`, adminId)
  return { approved: rec }
}

/** Vista do administrador: configuração, verificação, divergência, estados separados e acesso. */
export async function vpsAdminView(c: any, op: any, opts: { paymentStatus: string | null; serviceActive: boolean }) {
  const div = readDivergence(op)
  const pc = json(op?.plan_check) as MappingCheck | null
  const stage: VpsStage = vpsStage({ paymentStatus: opts.paymentStatus, serviceActive: opts.serviceActive, awaitingChoice: !!(json(c.options)?.later && !json(c.options)?.image?.id),
    op: op ? { status: op.status, started_at: op.started_at ? String(op.started_at) : null, provider_vm_id: op.provider_vm_id, provider_subscription_id: op.provider_subscription_id, provider_status: op.provider_status, setup_status: op.setup_status, plan_check_failed: !!pc && !pc.ok } : null,
    divergencePending: !!div.pending })
  const secret = await accessSecretInfo(c.id)
  let startedByName: string | null = null
  if (op?.started_by) { const [p] = await rows('SELECT full_name, email FROM profiles WHERE id = ?', [op.started_by]); startedByName = p ? (p.full_name || p.email) : null }
  const [v] = await rows("SELECT p.full_name, p.email, y.paid_at, y.reviewed_by FROM payments y LEFT JOIN invoices iv ON iv.id = y.invoice_id LEFT JOIN profiles p ON p.id = y.reviewed_by WHERE (y.order_id = ? OR iv.order_id = ?) AND y.status = 'approved' ORDER BY y.paid_at DESC LIMIT 1", [c.order_id, c.order_id])
  return {
    stage, config: describeConfig(c), startedBy: startedByName, startedAt: op?.started_at ? String(op.started_at) : null,
    paymentValidatedBy: v ? (v.full_name || v.email || null) : null, paymentValidatedAt: v?.paid_at ? String(v.paid_at) : null,
    purchaseStatus: op?.status ?? null, setupStatus: op?.setup_status ?? null, setupMessage: op?.setup_message ?? null,
    planCheck: pc, divergence: div, monarx: !!Number(op?.monarx ?? 0), accessSecret: secret, hostKey: await hostKeyState(c.id),
    canStart: opts.paymentStatus === 'paid' && !opts.serviceActive && (!op || op.status === 'pending' || (op.status === 'failed' && !op.provider_order_id)) && !div.pending && stage !== 'awaiting_choice',
    canComplete: stage === 'needs_setup' && !div.pending,
  }
}
export { AWAITING_ACTIVATION_MSG }
