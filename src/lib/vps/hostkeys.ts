import 'server-only'
import { randomUUID } from 'node:crypto'
import { getPool } from '@/lib/db/pool'

// Chave de host SSH de cada VM: a impressão digital tem de ser validada por um canal INDEPENDENTE do próprio SSH
// (consola do hPanel, ticket de suporte, presencialmente) e registada por um administrador. O terminal só liga se a chave
// apresentada pelo servidor coincidir com a registada («trusted»). Após reinstalar, a chave passa a «superseded».
/* eslint-disable @typescript-eslint/no-explicit-any */
export const FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}$/
export const HOSTKEY_CHANNELS = ['hpanel_console', 'support_ticket', 'in_person', 'other'] as const
export class HostKeyError extends Error { constructor(message: string, public status = 400) { super(message) } }

export interface HostKeyRow { id: string; fingerprint: string; algorithm: string | null; status: string; validation_channel: string; note: string | null; created_at: string; provider_vm_id: string }

export async function trustedHostKey(serviceId: string, vmId: string): Promise<HostKeyRow | null> {
  const [rows] = await getPool().query("SELECT * FROM vps_host_keys WHERE service_id = ? AND provider_vm_id = ? AND status = 'trusted' ORDER BY created_at DESC LIMIT 1", [serviceId, String(vmId)]) as any
  return rows[0] ?? null
}
/** Estado para o painel (uma única consulta para vários serviços): chave em vigor, ou a última substituída (a pedir nova validação). */
export async function hostKeyStates(serviceIds: string[]) {
  const out: Record<string, { trusted: { fingerprint: string; algorithm: string | null; channel: string; at: string; vmId: string } | null; needsRevalidation: boolean; lastReason: string | null }> = {}
  if (!serviceIds.length) return out
  const [rows] = await getPool().query(`SELECT service_id, fingerprint, algorithm, status, validation_channel, created_at, superseded_reason, provider_vm_id FROM vps_host_keys
    WHERE service_id IN (${serviceIds.map(() => '?').join(',')}) ORDER BY created_at DESC`, serviceIds) as any
  for (const id of serviceIds) {
    const mine = (rows as any[]).filter(r => r.service_id === id), cur = mine.find(r => r.status === 'trusted') ?? null, last = mine[0] ?? null
    out[id] = { trusted: cur ? { fingerprint: cur.fingerprint, algorithm: cur.algorithm, channel: cur.validation_channel, at: String(cur.created_at), vmId: cur.provider_vm_id } : null, needsRevalidation: !cur && !!last && last.status === 'superseded', lastReason: last?.superseded_reason ?? null }
  }
  return out
}
export async function hostKeyState(serviceId: string) { return (await hostKeyStates([serviceId]))[serviceId] }

export async function registerHostKey(adminId: string, serviceId: string, input: { fingerprint?: unknown; algorithm?: unknown; channel?: unknown; note?: unknown; confirmText?: unknown }) {
  if (String(input.confirmText ?? '').trim().toUpperCase() !== 'VALIDEI') throw new HostKeyError('Escreva VALIDEI para confirmar que a impressão digital foi verificada por um canal independente.')
  const fp = String(input.fingerprint ?? '').trim()
  if (!FINGERPRINT_RE.test(fp)) throw new HostKeyError('Impressão digital inválida. Use o formato do OpenSSH: SHA256:… (43 caracteres base64).')
  const channel = String(input.channel ?? '')
  if (!(HOSTKEY_CHANNELS as readonly string[]).includes(channel)) throw new HostKeyError('Indique o canal independente usado para validar a chave.')
  const [[sv]] = await getPool().query("SELECT s.id, v.provider_vm_id FROM services s JOIN vps_provider_orders v ON v.service_id = s.id WHERE s.id = ? AND v.provider_vm_id IS NOT NULL", [serviceId]) as any
  if (!sv) throw new HostKeyError('Serviço VPS sem VM associada.', 404)
  const vm = String(sv.provider_vm_id)
  const { isProtectedVm } = await import('./cloud')
  if (await isProtectedVm(vm)) throw new HostKeyError('VM protegida: nenhum registo é permitido.', 403)
  const alg = ['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521'].includes(String(input.algorithm ?? '')) ? String(input.algorithm) : null
  const db = getPool()
  await db.query("UPDATE vps_host_keys SET status = 'superseded', superseded_at = CURRENT_TIMESTAMP(6), superseded_reason = 'replaced' WHERE service_id = ? AND status = 'trusted'", [serviceId])
  const id = randomUUID()
  await db.query('INSERT INTO vps_host_keys (id, service_id, provider_vm_id, algorithm, fingerprint, status, validation_channel, note, validated_by) VALUES (?, ?, ?, ?, ?, \'trusted\', ?, ?, ?)',
    [id, serviceId, vm, alg, fp, channel, String(input.note ?? '').slice(0, 300) || null, adminId])
  return { id, fingerprint: fp, vmId: vm }
}
export async function revokeHostKey(serviceId: string, reason = 'revoked') {
  const [u] = await getPool().query("UPDATE vps_host_keys SET status = 'revoked', superseded_at = CURRENT_TIMESTAMP(6), superseded_reason = ? WHERE service_id = ? AND status = 'trusted'", [reason, serviceId]) as any
  return u.affectedRows as number
}
/** Reinstalação (ou VM trocada): a chave deixa de valer e a ligação fica bloqueada até nova validação explícita. */
export async function invalidateHostKeys(serviceId: string, reason: 'reinstall' | 'vm_changed') {
  await getPool().query("UPDATE vps_host_keys SET status = 'superseded', superseded_at = CURRENT_TIMESTAMP(6), superseded_reason = ? WHERE service_id = ? AND status = 'trusted'", [reason, serviceId]).catch(() => {})
}
