// Serviço WebSocket → SSH do terminal da Área do Cliente («Os meus VPS → Acesso → Abrir terminal SSH»).
//   node --env-file=<ficheiro de ambiente do serviço> scripts/terminal/server.mjs        (em produção: PM2 «viralizahost-terminal»)
//
// O navegador só envia o ID do serviço (ao pedir o ticket à aplicação). Este processo NÃO decide o destino: o IP, a porta e o
// utilizador vêm da aplicação (rota interna, por loopback, com segredo partilhado) a partir da instância autorizada.
//   1. handshake: Origem exata + cookie de sessão válido (verificado pela aplicação);
//   2. 1.ª mensagem: ticket de uso único + palavra-passe SSH (só pelo canal WSS autenticado), nunca na URL;
//   3. a aplicação consome o ticket e devolve o destino e a impressão digital da chave de host JÁ VALIDADA para essa VM;
//   4. a chave de host é verificada ANTES de enviar qualquer credencial (hostVerifier); se faltar ou mudar → bloqueia;
//   5. a palavra-passe fica em memória só durante a tentativa e é descartada logo a seguir; nunca é registada.
// Os registos têm apenas metadados (nunca palavras-passe, tickets, cookies nem o conteúdo do terminal).
import http from 'node:http'
import { WebSocketServer } from 'ws'
import { Client } from 'ssh2'

const env = (k, d) => process.env[k] ?? d
const num = (k, d) => { const n = Number(process.env[k]); return Number.isFinite(n) && n > 0 ? n : d }
const CFG = {
  host: env('TERMINAL_HOST', '127.0.0.1'), port: num('TERMINAL_PORT', 3101), path: env('TERMINAL_PATH', '/ws/vps-terminal'),
  appUrl: env('TERMINAL_APP_URL', 'http://127.0.0.1:3000').replace(/\/$/, ''), secret: env('TERMINAL_INTERNAL_SECRET', ''),
  origins: env('TERMINAL_ALLOWED_ORIGIN', '').split(',').map(s => s.trim()).filter(Boolean),
  maxMs: num('TERMINAL_MAX_MINUTES', 60) * 60_000, idleMs: num('TERMINAL_IDLE_MINUTES', 10) * 60_000,
  perProfile: num('TERMINAL_MAX_PER_PROFILE', 2), total: num('TERMINAL_MAX_TOTAL', 50), maxMsg: num('TERMINAL_MAX_MESSAGE', 16_384),
  verifyMs: num('TERMINAL_VERIFY_SECONDS', 10) * 1000, authMs: num('TERMINAL_AUTH_SECONDS', 15) * 1000, connectMs: num('TERMINAL_CONNECT_SECONDS', 15) * 1000,
}
if (CFG.secret.length < 32) { console.error('TERMINAL_INTERNAL_SECRET (≥ 32 caracteres) é obrigatório.'); process.exit(1) }
if (!CFG.origins.length) { console.error('TERMINAL_ALLOWED_ORIGIN é obrigatório (ex.: https://viralizahost.com).'); process.exit(1) }

const log = (event, meta = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...meta }))

async function app(body) {
  const r = await fetch(`${CFG.appUrl}/api/internal/vps-terminal`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-terminal-secret': CFG.secret }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000), cache: 'no-store' })
  if (!r.ok) throw new Error(`app ${r.status}`)
  return r.json()
}
const cookieOf = (h, name) => { for (const p of String(h ?? '').split(';')) { const i = p.indexOf('='); if (i > 0 && p.slice(0, i).trim() === name) return decodeURIComponent(p.slice(i + 1).trim()) } return null }

const active = new Set()
const byProfile = new Map()
const server = http.createServer((req, res) => { if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, sessions: active.size })) } else { res.writeHead(404); res.end() } })
const wss = new WebSocketServer({ noServer: true, maxPayload: CFG.maxMsg, perMessageDeflate: false })

const refuse = (socket, code, text) => { socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); socket.destroy() }
server.on('upgrade', async (req, socket, head) => {
  try {
    if (new URL(req.url, 'http://x').pathname !== CFG.path) return refuse(socket, 404, 'Not Found')
    if (!CFG.origins.includes(req.headers.origin ?? '')) { log('handshake_refused', { why: 'origin' }); return refuse(socket, 403, 'Forbidden') }   // Origem EXATA
    const token = cookieOf(req.headers.cookie, 'vh_session')
    const who = token ? await app({ action: 'session', sessionToken: token }) : null
    if (!who?.ok) { log('handshake_refused', { why: 'session' }); return refuse(socket, 401, 'Unauthorized') }
    if (active.size >= CFG.total || (byProfile.get(who.profileId) ?? 0) >= CFG.perProfile) { log('handshake_refused', { why: 'limit' }); return refuse(socket, 429, 'Too Many Requests') }
    const clientIp = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '').split(',')[0].trim().slice(0, 45)
    wss.handleUpgrade(req, socket, head, ws => session(ws, { token, profileId: who.profileId, clientIp }))
  } catch (e) { log('handshake_error', { err: String(e.message).slice(0, 80) }); refuse(socket, 500, 'Error') }
})

function session(ws, ctx) {
  byProfile.set(ctx.profileId, (byProfile.get(ctx.profileId) ?? 0) + 1)
  const S = { ws, ctx, id: null, serviceKey: null, conn: null, stream: null, timers: [], closed: false, started: Date.now(), lastInput: Date.now(), sessionExpiresAt: null, authed: false, hostKeyBad: false }
  active.add(S)
  const send = o => { if (ws.readyState === 1) ws.send(JSON.stringify(o)) }
  const state = (s, extra = {}) => send({ t: 'state', s, ...extra })
  const cleanup = (reason, code = 1000, show = true) => {
    if (S.closed) return; S.closed = true
    for (const t of S.timers) { clearTimeout(t); clearInterval(t) }
    if (show) state('closed', { reason })
    try { S.stream?.end() } catch {} try { S.conn?.end() } catch {} try { S.conn?.destroy() } catch {}
    try { ws.close(code, reason.slice(0, 100)) } catch {} setTimeout(() => { try { ws.terminate() } catch {} }, 1500).unref()
    active.delete(S); byProfile.set(ctx.profileId, Math.max(0, (byProfile.get(ctx.profileId) ?? 1) - 1))
    if (S.id) app({ action: 'end', terminalSessionId: S.id, reason }).catch(() => {})
    log('session_closed', { id: S.id?.slice(0, 8), reason, seconds: Math.round((Date.now() - S.started) / 1000) })
  }
  const fail = (s, code, result) => { state(s); if (S.id && result) app({ action: 'result', terminalSessionId: S.id, result }).catch(() => {}); cleanup(s, code, false) }

  S.timers.push(setTimeout(() => { if (!S.authed) { state('closed', { reason: 'timeout' }); cleanup('error', 4408, false) } }, CFG.authMs))

  ws.on('close', () => cleanup('user', 1000, false))
  ws.on('error', () => cleanup('error', 1011, false))
  ws.on('message', (data, isBinary) => {
    if (S.closed) return
    if (!S.authed) {   // 1.ª mensagem (texto JSON): ticket + palavra-passe. Nada disto é registado.
      if (isBinary || S.authStarted) return cleanup('error', 4400, false)
      S.authStarted = true
      let m; try { m = JSON.parse(data.toString('utf8')) } catch { return cleanup('error', 4400, false) }
      const pw = m?.password, ticket = m?.ticket
      if (m?.t !== 'auth' || typeof ticket !== 'string' || typeof pw !== 'string' || pw.length < 1 || pw.length > 256) return cleanup('error', 4400, false)
      const cols = Math.min(500, Math.max(10, Number(m.cols) | 0 || 80)), rows = Math.min(200, Math.max(2, Number(m.rows) | 0 || 24))
      m.password = undefined
      start(S, { ticket, password: pw, cols, rows }).catch(e => { log('start_error', { err: String(e.message).slice(0, 80) }); fail('error', 4500, 'error') })
      return
    }
    if (isBinary) { if (!S.stream) return; S.lastInput = Date.now(); S.stream.write(data); return }
    let m; try { m = JSON.parse(data.toString('utf8')) } catch { return }
    if (m?.t === 'resize' && S.stream) { S.lastInput = Date.now(); S.stream.setWindow(Math.min(200, Math.max(2, Number(m.rows) | 0 || 24)), Math.min(500, Math.max(10, Number(m.cols) | 0 || 80)), 0, 0) }
    else if (m?.t === 'close') cleanup('user')
  })

  async function start(S, a) {
    state('connecting')
    let pw = a.password
    a.password = undefined
    const res = await app({ action: 'consume', ticket: a.ticket, sessionToken: ctx.token, clientIp: ctx.clientIp })
    a.ticket = undefined
    if (!res.ok) { pw = undefined; log('ticket_refused', { code: res.code }); state('refused', { code: res.code }); return cleanup(res.code === 'hostkey_missing' ? 'hostkey_missing' : 'access_revoked', 4403, false) }
    const T = res.target
    S.id = T.terminalSessionId; S.sessionExpiresAt = Date.parse(T.sessionExpiresAt)
    // uma só sessão por serviço (a segunda é recusada, a primeira continua)
    if ([...active].some(x => x !== S && x.serviceKey === T.serviceId)) { pw = undefined; state('busy'); return cleanup('error', 4409, false) }
    S.serviceKey = T.serviceId
    S.authed = true
    state('verifying_host')
    const expected = T.hostKey.fingerprint
    const conn = S.conn = new Client()
    conn.on('ready', () => {
      pw = undefined
      app({ action: 'result', terminalSessionId: S.id, result: 'ready' }).catch(() => {})
      conn.shell({ term: 'xterm-256color', cols: a.cols, rows: a.rows }, (err, stream) => {
        if (err) return fail('error', 4500, 'error')
        S.stream = stream; state('ready', { user: T.user })
        stream.on('data', d => { if (ws.readyState === 1) { ws.send(d, { binary: true }); if (ws.bufferedAmount > 1_000_000) { stream.pause(); const t = setInterval(() => { if (ws.bufferedAmount < 200_000) { clearInterval(t); stream.resume() } }, 50); S.timers.push(t) } } })
        stream.on('close', () => cleanup('server'))
      })
    })
    conn.on('error', err => {
      pw = undefined
      if (S.hostKeyBad) return fail('hostkey_changed', 4403, 'hostkey_changed')
      if (err?.level === 'client-authentication') return fail('auth_failed', 4401, 'auth_failed')
      log('ssh_error', { level: err?.level ?? null, code: err?.code ?? null })
      fail('error', 4502, 'error')
    })
    conn.on('close', () => cleanup('server'))
    conn.connect({
      host: T.host, port: T.port, username: T.user, password: pw, readyTimeout: CFG.connectMs, keepaliveInterval: 20_000, tryKeyboard: false,
      hostHash: 'sha256',
      // ANTES de autenticar: só segue se a chave de host for exatamente a registada para esta VM por um canal independente
      hostVerifier: hash => { const fp = `SHA256:${Buffer.from(hash, 'hex').toString('base64').replace(/=+$/, '')}`; if (fp === expected) { state('authenticating'); return true } S.hostKeyBad = true; return false },
    })
    pw = undefined   // a referência local é descartada logo a seguir à tentativa
    // limites e reverificação (titularidade, sessão do portal, chave de host)
    S.timers.push(setTimeout(() => cleanup('max_duration'), CFG.maxMs))
    S.timers.push(setInterval(() => { if (Date.now() - S.lastInput > CFG.idleMs) cleanup('idle') }, 5_000))
    S.timers.push(setInterval(async () => {
      if (S.closed) return
      if (Date.now() > S.sessionExpiresAt) return cleanup('session_expired', 4401)
      try { const v = await app({ action: 'verify', terminalSessionId: S.id, sessionToken: ctx.token }); if (!v.ok) cleanup(v.code === 'session_expired' ? 'session_expired' : 'access_revoked', 4403) } catch { /* indisponibilidade da app: mantém; o limite de tempo continua a valer */ }
    }, CFG.verifyMs))
  }
}

server.listen(CFG.port, CFG.host, () => log('listening', { host: CFG.host, port: CFG.port, path: CFG.path, origins: CFG.origins.length }))
const stop = () => { for (const S of [...active]) { try { S.ws.close(1001, 'restart') } catch {} } server.close(); setTimeout(() => process.exit(0), 1500).unref() }
process.on('SIGTERM', stop); process.on('SIGINT', stop)
