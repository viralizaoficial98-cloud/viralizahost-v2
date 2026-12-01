import { NextResponse, type NextRequest } from 'next/server'
import { TerminalRefusal, consumeTerminalTicket, portalSession, recordTerminalResult, terminalSecretOk, verifyTerminalSession } from '@/lib/vps/terminal'

export const dynamic = 'force-dynamic'

// Rota INTERNA do terminal SSH: só o serviço WebSocket→SSH (loopback) a usa. Defesas: segredo partilhado (tempo constante),
// recusa de pedidos vindos do proxy (último salto de X-Forwarded-For ≠ loopback) e respostas sem cache. Os corpos nunca são registados.
const deny = () => NextResponse.json({ error: 'Não encontrado.' }, { status: 404 })
export async function POST(req: NextRequest) {
  // O Next preenche X-Forwarded-For com o endereço do socket quando falta (chamada direta por loopback → 127.0.0.1). Pelo Apache, o ÚLTIMO
  // elemento é o IP real do cliente (o proxy acrescenta-o): qualquer coisa que não seja loopback é recusada, mesmo com X-Forwarded-For forjado.
  const hops = (req.headers.get('x-forwarded-for') ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const last = hops[hops.length - 1] ?? '127.0.0.1'
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(last)) return deny()
  if (!terminalSecretOk(req.headers.get('x-terminal-secret'))) return deny()
  const body = await req.json().catch(() => ({})) as Record<string, unknown>
  const ns = { headers: { 'Cache-Control': 'no-store' } }
  try {
    if (body.action === 'session') { const s = await portalSession(typeof body.sessionToken === 'string' ? body.sessionToken : null); return NextResponse.json(s ? { ok: true, profileId: s.profileId } : { ok: false }, ns) }
    if (body.action === 'consume') return NextResponse.json({ ok: true, target: await consumeTerminalTicket(body.ticket, body.sessionToken, body.clientIp) }, ns)
    if (body.action === 'verify') return NextResponse.json(await verifyTerminalSession(body.terminalSessionId, body.sessionToken), ns)
    if (body.action === 'result') { await recordTerminalResult(body.terminalSessionId, { result: typeof body.result === 'string' ? body.result : undefined }); return NextResponse.json({ ok: true }, ns) }
    if (body.action === 'end') { await recordTerminalResult(body.terminalSessionId, { ended: true, endReason: typeof body.reason === 'string' ? body.reason : undefined }); return NextResponse.json({ ok: true }, ns) }
    return NextResponse.json({ error: 'Operação inválida.' }, { status: 400 })
  } catch (e) {
    if (e instanceof TerminalRefusal) return NextResponse.json({ ok: false, code: e.code, error: e.message }, { status: 200, ...ns })
    console.error('[internal/vps-terminal]', (e as Error).message)
    return NextResponse.json({ ok: false, code: 'error', error: 'Indisponível.' }, { status: 200, ...ns })
  }
}
