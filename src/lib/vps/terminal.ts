import 'server-only'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { getPool } from '@/lib/db/pool'
import { VpsManageError, audit, ownedVmForTerminal } from './manage'
import { trustedHostKey } from './hostkeys'

// Terminal SSH no navegador. O navegador só conhece o ID do serviço: o IP, a porta e o utilizador são resolvidos AQUI, a partir da
// instância autorizada. O serviço WebSocket→SSH (scripts/terminal/server.mjs) chama estas funções por loopback com um segredo partilhado.
// Nada aqui guarda ou regista palavras-passe nem o conteúdo do terminal.
/* eslint-disable @typescript-eslint/no-explicit-any */
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
export const TICKET_TTL_SEC = 30
const TICKETS_PER_MINUTE = Math.max(1, Number(process.env.TERMINAL_TICKETS_PER_MINUTE) || 6)

/** Sessão do portal (cookie vh_session) → linha de auth_sessions ainda válida e utilizador não banido. */
export async function portalSession(token: string | undefined | null): Promise<{ sessionId: string; profileId: string; expiresAt: Date } | null> {
  if (!token || token.length > 200) return null
  const [rows] = await getPool().query(`SELECT s.id, s.user_id, s.expires_at FROM auth_sessions s JOIN auth_users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > CURRENT_TIMESTAMP(6) AND (u.banned_until IS NULL OR u.banned_until < CURRENT_TIMESTAMP(6)) LIMIT 1`, [sha256(token)]) as any
  const r = rows[0]; return r ? { sessionId: r.id, profileId: r.user_id, expiresAt: new Date(String(r.expires_at).replace(' ', 'T') + (String(r.expires_at).endsWith('Z') ? '' : 'Z')) } : null
}

/** Destinos privados, de loopback ou reservados nunca são ligados (SSRF); só em ensaio com TERMINAL_ALLOW_PRIVATE_TARGETS=1. */
export function isPublicIp(ip: string): boolean {
  if (process.env.TERMINAL_ALLOW_PRIVATE_TARGETS === '1' && process.env.NODE_ENV !== 'development') return isIP(ip) > 0
  const v = isIP(ip); if (!v) return false
  if (v === 6) { const l = ip.toLowerCase(); return !(l === '::1' || l === '::' || l.startsWith('fe80') || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('::ffff:')) }
  const o = ip.split('.').map(Number)
  return !(o[0] === 0 || o[0] === 10 || o[0] === 127 || o[0] >= 224 || (o[0] === 100 && o[1] >= 64 && o[1] <= 127) || (o[0] === 169 && o[1] === 254) || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168) || (o[0] === 192 && o[1] === 0) || (o[0] === 198 && (o[1] === 18 || o[1] === 19)))
}

/** Emite um ticket de uso único (30 s) ligado ao utilizador, à sessão do portal e à VM. Recusa tudo o que managed() recusa. */
export async function issueTerminalTicket(profileId: string, serviceId: string, sessionToken: string | undefined) {
  const sess = await portalSession(sessionToken)
  if (!sess || sess.profileId !== profileId) throw new VpsManageError('Sessão inválida. Inicie sessão novamente.', 401)
  const { vmId, ip, user } = await ownedVmForTerminal(profileId, serviceId)
  if (!isPublicIp(ip)) throw new VpsManageError('Endereço do VPS não permitido para o terminal.', 403, 'target_refused')
  const key = await trustedHostKey(serviceId, vmId)
  if (!key) throw new VpsManageError('A identidade deste servidor ainda não foi validada: por segurança o terminal está bloqueado. Peça à equipa para validar e registar a chave de host (abra um pedido de suporte). Pode continuar a usar o PowerShell ou o Terminal.', 409, 'hostkey_missing')
  const db = getPool()
  const [[rate]] = await db.query('SELECT COUNT(*) n FROM vps_terminal_tickets WHERE profile_id = ? AND created_at > CURRENT_TIMESTAMP(6) - INTERVAL 60 SECOND', [profileId]) as any
  if (Number(rate.n) >= TICKETS_PER_MINUTE) throw new VpsManageError('Demasiadas tentativas. Aguarde um minuto.', 429)
  await db.query('DELETE FROM vps_terminal_tickets WHERE expires_at < CURRENT_TIMESTAMP(6) - INTERVAL 1 HOUR').catch(() => {})
  const ticket = randomBytes(32).toString('base64url')
  await db.query('INSERT INTO vps_terminal_tickets (id, ticket_hash, profile_id, session_id, service_id, provider_vm_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP(6) + INTERVAL ? SECOND)',
    [randomUUID(), sha256(ticket), profileId, sess.sessionId, serviceId, vmId, TICKET_TTL_SEC])
  return { ticket, expiresInSec: TICKET_TTL_SEC, user, fingerprint: key.fingerprint }
}

export interface TerminalTarget { terminalSessionId: string; serviceId: string; host: string; port: number; user: string; hostKey: { fingerprint: string; algorithm: string | null }; sessionExpiresAt: string }
export class TerminalRefusal extends Error { constructor(message: string, public code: string) { super(message) } }

/** Consome o ticket (atómico, uma só vez) e resolve o destino no backend. O serviço WS passa o cookie do handshake e o IP do cliente (só para auditoria). */
export async function consumeTerminalTicket(ticket: unknown, sessionToken: unknown, clientIp: unknown): Promise<TerminalTarget> {
  const t = typeof ticket === 'string' && ticket.length > 20 && ticket.length < 100 ? ticket : null
  if (!t) throw new TerminalRefusal('Ticket inválido.', 'ticket_invalid')
  const db = getPool()
  const [u] = await db.query('UPDATE vps_terminal_tickets SET used_at = CURRENT_TIMESTAMP(6) WHERE ticket_hash = ? AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP(6)', [sha256(t)]) as any
  if (!u.affectedRows) throw new TerminalRefusal('Ticket inválido, expirado ou já utilizado.', 'ticket_invalid')
  const [[row]] = await db.query('SELECT profile_id, session_id, service_id, provider_vm_id FROM vps_terminal_tickets WHERE ticket_hash = ?', [sha256(t)]) as any
  const sess = await portalSession(typeof sessionToken === 'string' ? sessionToken : null)
  if (!sess || sess.sessionId !== row.session_id || sess.profileId !== row.profile_id) throw new TerminalRefusal('A sessão do portal não corresponde ao ticket.', 'session_mismatch')
  const target = await resolveAndAuthorize(row.profile_id, row.service_id, row.provider_vm_id)
  const id = randomUUID()
  await db.query('INSERT INTO vps_terminal_sessions (id, service_id, profile_id, provider_vm_id, ssh_user, client_ip) VALUES (?, ?, ?, ?, ?, ?)',
    [id, row.service_id, row.profile_id, row.provider_vm_id, target.user.slice(0, 64), typeof clientIp === 'string' ? clientIp.slice(0, 45) : null])
  return { terminalSessionId: id, serviceId: row.service_id, ...target, sessionExpiresAt: sess.expiresAt.toISOString() }
}

/** Titularidade e destino, outra vez, imediatamente antes de abrir o SSH (e em cada reverificação). */
async function resolveAndAuthorize(profileId: string, serviceId: string, expectedVm: string) {
  let o
  try { o = await ownedVmForTerminal(profileId, serviceId) } catch (e) {
    throw new TerminalRefusal(e instanceof VpsManageError ? e.message : 'Acesso não autorizado.', e instanceof VpsManageError && e.status === 403 ? 'forbidden' : 'access_revoked')
  }
  if (o.vmId !== String(expectedVm)) throw new TerminalRefusal('A VM associada a este serviço mudou.', 'access_revoked')
  if (!isPublicIp(o.ip)) throw new TerminalRefusal('Endereço do VPS não permitido.', 'target_refused')
  const key = await trustedHostKey(serviceId, o.vmId)
  if (!key) throw new TerminalRefusal('Chave de host por validar (ou invalidada após reinstalação).', 'hostkey_missing')
  const port = Number(process.env.VPS_SSH_PORT) > 0 && process.env.TERMINAL_ALLOW_PRIVATE_TARGETS === '1' ? Number(process.env.VPS_SSH_PORT) : 22
  return { host: o.ip, port, user: o.user, hostKey: { fingerprint: key.fingerprint, algorithm: key.algorithm } }
}

/** Reverificação periódica de uma sessão aberta: sessão do portal válida, titularidade intacta, chave de host ainda em vigor. */
export async function verifyTerminalSession(terminalSessionId: unknown, sessionToken: unknown): Promise<{ ok: true; sessionExpiresAt: string } | { ok: false; code: string }> {
  const [[row]] = await getPool().query('SELECT profile_id, service_id, provider_vm_id, ended_at FROM vps_terminal_sessions WHERE id = ?', [String(terminalSessionId ?? '')]) as any
  if (!row || row.ended_at) return { ok: false, code: 'access_revoked' }
  const sess = await portalSession(typeof sessionToken === 'string' ? sessionToken : null)
  if (!sess || sess.profileId !== row.profile_id) return { ok: false, code: 'session_expired' }
  try { await resolveAndAuthorize(row.profile_id, row.service_id, row.provider_vm_id) } catch (e) { return { ok: false, code: e instanceof TerminalRefusal ? e.code : 'access_revoked' } }
  return { ok: true, sessionExpiresAt: sess.expiresAt.toISOString() }
}

/** Resultado/fim de uma sessão: só metadados (nunca conteúdo). */
export async function recordTerminalResult(terminalSessionId: unknown, patch: { result?: string; endReason?: string; ended?: boolean }) {
  const id = String(terminalSessionId ?? '')
  const RES = ['connecting', 'ready', 'auth_failed', 'hostkey_missing', 'hostkey_changed', 'refused', 'error'], END = ['user', 'idle', 'max_duration', 'session_expired', 'access_revoked', 'server', 'error']
  const sets: string[] = [], args: unknown[] = []
  if (patch.result && RES.includes(patch.result)) { sets.push('result = ?'); args.push(patch.result) }
  if (patch.ended) { sets.push('ended_at = COALESCE(ended_at, CURRENT_TIMESTAMP(6))'); sets.push('end_reason = COALESCE(end_reason, ?)'); args.push(patch.endReason && END.includes(patch.endReason) ? patch.endReason : 'server') }
  if (!sets.length) return
  await getPool().query(`UPDATE vps_terminal_sessions SET ${sets.join(', ')} WHERE id = ?`, [...args, id])
  const [[s]] = await getPool().query('SELECT s.service_id, s.profile_id, s.ssh_user, s.result, s.end_reason, v.id op_id FROM vps_terminal_sessions s LEFT JOIN vps_provider_orders v ON v.service_id = s.service_id WHERE s.id = ?', [id]) as any
  if (s && (patch.ended || (patch.result && patch.result !== 'connecting'))) {
    await audit({ op_id: s.op_id, id: s.service_id }, 'client_terminal', `terminal SSH: utilizador ${s.ssh_user}, resultado ${s.result}${patch.ended ? `, fim ${s.end_reason}` : ''}`, s.profile_id)
  }
}

/** Segredo partilhado do serviço WS (comparação em tempo constante). Sem segredo configurado (≥ 32 caracteres) a rota interna fica desligada. */
export function terminalSecretOk(h: string | null): boolean {
  const s = process.env.TERMINAL_INTERNAL_SECRET ?? ''
  if (s.length < 32 || !h) return false
  const a = Buffer.from(h), b = Buffer.from(s)
  return a.length === b.length && timingSafeEqual(a, b)
}
