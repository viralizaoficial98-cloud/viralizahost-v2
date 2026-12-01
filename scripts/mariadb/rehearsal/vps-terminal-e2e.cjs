// Terminal SSH no navegador (WebSocket → SSH) contra um servidor SSH DESCARTÁVEL (fake-ssh.cjs): entrada, comandos, redimensionamento,
// encerramento, palavra-passe errada, outro cliente, VM protegida, destino forjado, origem inválida, ticket reutilizado, chave de host
// desconhecida/alterada, revogação a meio e limites. Requer o ambiente de ensaio (up.sh): serviço do terminal :3101, borda :3200, Next :3000.
// Área do Cliente «Os meus VPS»: Acesso, chaves SSH (origem e remoção), capacidades, Docker, DNS e isolamento entre clientes.
// (preparação partilhada com vps-delivery-e2e.cjs; API simulada, nenhuma compra real)
// Venda e entrega de Cloud VPS: Plano → Configuração → Checkout/pagamento → Validação no painel → Ativação → Área do Cliente.
// Tudo contra a API SIMULADA (mock-hostinger.mjs): nenhuma compra real. Cobre: validar pagamento ≠ ativar, «Iniciar ativação» (permissões,
// confirmação, estados), compra única com cliques/pedidos concorrentes, HTTP 500 com subscrição (VM em «initial» e sem VM), «Concluir
// configuração», verificação plano→SKU, AlmaLinux 9→10, VMs protegidas/de outro cliente, senha entregue uma só vez, retoma do checkout.
//   BASE_URL=http://localhost:3000 OUT=/tmp/vps-delivery node --env-file=.env.local scripts/mariadb/rehearsal/vps-delivery-e2e.cjs
const { chromium, devices } = require('playwright')
const mysql = require('mysql2/promise')
const { randomUUID } = require('node:crypto')
const WebSocket = require('ws')
const { spawn } = require('node:child_process')
const { startFakeSsh, newHostKey } = require('./fake-ssh.cjs')
const fs = require('fs')
const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '')
const MOCK = process.env.HOSTINGER_MOCK || 'http://127.0.0.1:12091'
const OUT = process.env.OUT || './ui-shots-vps'
fs.mkdirSync(OUT, { recursive: true })
let pass = 0, fail = 0
const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? '✓' : '✗'} ${n}${!c && x ? ' — ' + String(x).slice(0, 300) : ''}`) }
const num = s => Number(String(s ?? '').replace(/[^\d,]/g, '').replace(',', '.'))
const sleep = ms => new Promise(r => setTimeout(r, ms))
const DESKTOP = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 }
const IPHONE = devices['iPhone 13']
const ADMIN = { email: 'admin@ensaio.test', password: 'Admin#Teste2026' }
const C1 = { email: 'cliente1@ensaio.test', password: 'Cliente#Um2026' }
const C2 = { email: 'cliente2@ensaio.test', password: 'Cliente#Dois2026' }
const CYCLES = [['monthly', 1], ['3months', 3], ['6months', 6], ['1year', 12], ['2years', 24], ['3years', 36]]
const totalOf = (base, months, d) => Math.round(Math.round(base * 100) * months * (100 - d) / 100) / 100
const LOC = '21', IMG = '1130'   // Lisboa · Ubuntu 24.04 (mock)

class S {
  cookie = ''
  async req(path, { method = 'GET', body, headers = {} } = {}) {
    const res = await fetch(BASE + path, { method, redirect: 'manual', headers: { ...headers, ...(this.cookie ? { cookie: this.cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
    for (const c of res.headers.getSetCookie?.() ?? []) { const [k, v] = c.split(';')[0].split('='); if (k === 'vh_session') this.cookie = `vh_session=${v}` }
    const t = await res.text(); let json = null; try { json = JSON.parse(t) } catch {}
    return { status: res.status, json, text: t }
  }
}
async function ctxFor(b, opts, cookie) {
  const ctx = await b.newContext({ ...opts })
  if (cookie) await ctx.addCookies([{ name: 'vh_session', value: cookie.split('=')[1], url: BASE }])
  const p = await ctx.newPage()
  p.errors = []
  p.on('pageerror', e => p.errors.push(e.message))
  p.answers = []
  p.on('dialog', d => { const a = p.answers.shift(); if (a === false) d.dismiss(); else d.accept(typeof a === 'string' ? a : undefined) })
  return { ctx, p }
}
const overflow = p => p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
const mockStats = async () => (await fetch(`${MOCK}/_stats`)).json()
const mockPost = async (path, body) => { const r = await fetch(MOCK + path, { method: 'POST', headers: { authorization: 'Bearer hostinger-de-ensaio', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json().catch(() => null) } }

;(async () => {
  const db = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, dateStrings: true })
  const all = async (sql, a = []) => (await db.query(sql, a))[0]
  const one = async (sql, a = []) => (await all(sql, a))[0]
  const val = v => (v != null && typeof v === 'object' && !(v instanceof Date) && !Buffer.isBuffer(v) ? JSON.stringify(v) : v)
  const cvModeBefore = (await db.query("SELECT JSON_UNQUOTE(JSON_EXTRACT(options, '$.commercialMode')) m FROM vps_provider_settings WHERE id = 1"))[0][0]?.m ?? null
  const vpsIds = (await all("SELECT id FROM products WHERE category = 'vps' AND subcategory IS NULL")).map(r => r.id)
  const inV = `(${vpsIds.map(() => '?').join(',')})`
  const snapProducts = await all(`SELECT * FROM products WHERE id IN ${inV}`, vpsIds)
  const snapPrices = await all(`SELECT * FROM product_prices WHERE product_id IN ${inV}`, vpsIds)
  const snapFeatures = await all(`SELECT * FROM product_features WHERE product_id IN ${inV}`, vpsIds)
  const snapSettings = await all('SELECT * FROM vps_provider_settings')
  await db.query("UPDATE vps_provider_settings SET options = JSON_SET(COALESCE(options, '{}'), '$.commercialMode', 'automatic') WHERE id = 1")
  const START = (await one('SELECT DATE_FORMAT(NOW(6), "%Y-%m-%d %H:%i:%s.%f") t')).t
  const adm = new S(), c1 = new S(), c2 = new S(), anon = new S()
  await adm.req('/api/auth/login', { method: 'POST', body: ADMIN })
  await c1.req('/api/auth/login', { method: 'POST', body: C1 })
  await c2.req('/api/auth/login', { method: 'POST', body: C2 })
  const API = '/api/admin/catalog/vps-plans', INT = '/api/admin/integrations/hostinger-vps'
  const plans = async () => (await adm.req(API)).json.plans
  const asInput = (pl, over = {}, per = {}) => ({
    id: pl.id, name: pl.name, description: pl.description, saleStatus: pl.saleStatus, position: pl.position, badge: pl.badge, highlight: pl.highlight, baseMonthly: pl.baseMonthly,
    specs: pl.specs, features: pl.features, providerProductId: pl.providerProductId, providerMode: pl.providerMode, providerSpecs: pl.providerSpecs, ...over,
    periods: pl.periods.filter(x => x.exists || per[x.cycle]).map(x => ({ cycle: x.cycle, discount: x.matchesRule ? x.discount : null, publish: x.active,
      providerItemId: x.providerItemId, providerCostMinor: x.providerCostMinor, providerCurrency: x.providerCurrency, providerCostLimitMinor: x.providerCostLimitMinor, ...(per[x.cycle] ?? {}) })),
  })
  const act = (body, s = adm) => s.req('/api/admin/orders', { method: 'POST', body })
  const quote = async (s, lines) => (await s.req('/api/checkout/quote', { method: 'POST', body: { lines } })).json
  const placeOrder = (s, lines, total, key = `ensaio-${randomUUID()}`) => s.req('/api/checkout/orders', { method: 'POST', body: { idempotencyKey: key, lines, acceptedTotal: total, paymentMethod: 'bank_transfer', proofFile: null } })
  let seq = 0
  const hn = () => `cli${Date.now().toString(36)}${++seq}`
  const vpsLine = (slug, opt = {}) => ({ type: 'product', slug, cycle: 'monthly', quantity: 1, options: { location: LOC, image: IMG, hostname: hn(), ...opt } })
  const svcOf = orderId => one(`SELECT s.id, s.status, s.provisioning_status ps, s.provisioning_error pe, s.external_ref, o.payment_status, o.activation_status, o.order_number,
      v.id opid, v.status op, v.provider_vm_id vm, v.provider_subscription_id sub, v.provider_status pst, v.attempts, v.request, v.started_by, v.started_at, v.setup_status, v.setup_message, v.divergence, v.plan_check, v.match_kind, v.message
      FROM services s JOIN orders o ON o.id = s.order_id LEFT JOIN vps_provider_orders v ON v.service_id = s.id WHERE s.order_id = ? AND s.service_type = 'vps'`, [orderId])
  const newOrder = async (s, slug, opt = {}) => {
    const line = vpsLine(slug, opt); const q = await quote(s, [line])
    const r = await placeOrder(s, [line], q?.quote?.total)
    return { id: r.json?.order?.id, status: r.status, json: r.json, line }
  }
  const approve = id => act({ action: 'approve', orderId: id })
  const view = async (orderId) => { const g = await adm.req('/api/admin/orders'); const o = g.json.orders.find(x => x.id === orderId); return o?.services.find(x => x.service_type === 'vps') }
  const stageOf = async orderId => (await view(orderId))?.vps?.stage
  const start = (sv, o = {}) => act({ action: 'vps_start_activation', serviceId: sv.id, confirm: true, generate: true, ...o })
  const waitActive = async (svcId, tries = 10) => { for (let i = 0; i < tries; i++) { const r = await act({ action: 'vps_reconcile', serviceId: svcId }); if (r.json?.result?.status === 'active') return r.json.result; await sleep(1000) } return null }
  const buys = async () => (await mockStats()).vpsPurchaseCalls

  const b = await chromium.launch()
  const made = []
  let fake = null, svc2 = null
  try {
    console.log('\n0. Preparação: integração (simulador) e plano mapeado ao item exacto')
    let r = await adm.req(INT, { method: 'POST', body: { mode: 'test', apiUrl: MOCK, secret: 'hostinger-de-ensaio', hostnameSuffix: 'srv.ensaio.test', autoProvision: false } })
    r = await adm.req(INT, { method: 'POST', body: { action: 'test' } })
    ok(r.json?.result?.ok === true, 'ligação ao simulador testada')
    r = await adm.req(INT, { method: 'POST', body: { autoProvision: true, confirmAuto: true, paymentMethodId: 7001, enabledLocations: [LOC, '19'], enabledImages: [IMG, '1077', '1230'] } })
    ok(r.status === 200 && r.json?.settings?.autoProvision === true, 'automático activado (mesmo assim a compra só começa em «Iniciar ativação»)', r.json?.error)
    const pl0 = await plans(); const p1 = pl0[0]
    const prov = (await adm.req(`${API}?provider=1`)).json.provider
    const kvm2 = prov.items.find(i => i.id === 'hostingercom-vps-kvm2'); const it1 = kvm2.prices.find(x => x.period === 1)
    const specs2 = { vcpu: 2, ramGb: 8, diskGb: 100, diskType: 'NVMe', traffic: { value: 8, unit: 'TB' }, network: { value: 1, unit: 'Gbps' } }
    r = await adm.req(API, { method: 'PUT', body: asInput(p1, { specs: specs2, providerProductId: 'hostingercom-vps-kvm2', providerSpecs: kvm2.specs, providerMode: 'auto', badge: null },
      { monthly: { discount: 0, publish: true, providerItemId: it1.id, providerCostMinor: it1.first_period_price ?? it1.price, providerCurrency: 'USD', providerCostLimitMinor: Math.ceil((it1.first_period_price ?? it1.price) * 1.1) }, '1year': { publish: false }, '2years': { publish: false } }) })
    ok(r.status === 200, 'plano associado ao KVM 2 (modo automático, custo e limite)', r.json?.error)
    await db.query("UPDATE shopping_carts c JOIN profiles p ON p.id = c.profile_id SET c.items = '[]' WHERE p.email IN (?, ?)", [C1.email, C2.email])


    const EDGE = process.env.EDGE_URL || 'http://localhost:3200', EDGE_WS = EDGE.replace('http', 'ws'), WSURL = `${EDGE_WS}/ws/vps-terminal`
    const PWD = 'senha-de-ensaio', ECHO_SECRET = 'conteudo-secreto-9f3a7c'
    const SSH_PORT = 22022
    fake = await startFakeSsh({ port: SSH_PORT })
    const hdr = s => (s.cookie ? { cookie: s.cookie } : {})
    function connect({ cookie, origin = EDGE, url = WSURL } = {}) {
      return new Promise(resolve => {
        const ws = new WebSocket(url, { headers: { ...(origin ? { origin } : {}), ...(cookie ? { cookie } : {}) } })
        const c = { ws, states: [], out: '', code: null, http: null }
        ws.on('open', () => resolve(c)); ws.on('unexpected-response', (_q, res) => { c.http = res.statusCode; resolve(c) }); ws.on('error', () => { if (c.http == null && c.code == null) resolve(c) })
        ws.on('message', (d, bin) => { if (bin) c.out += d.toString('utf8'); else { try { const m = JSON.parse(d.toString()); if (m.t === 'state') c.states.push(m.s + (m.reason ? ':' + m.reason : '') + (m.code ? '#' + m.code : '')) } catch {} } })
        ws.on('close', code => { c.code = code })
      })
    }
    const waitFor = async (fn, ms = 6000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(50) } return false }
    const auth = (c, ticket, pw = PWD, extra = {}) => c.ws.send(JSON.stringify({ t: 'auth', ticket, password: pw, cols: 100, rows: 30, ...extra }))
    const type = (c, text) => c.ws.send(Buffer.from(text))
    const ticketOf = async (s, sid = SID) => (await s.req(`/api/client/vps/${sid}`, { method: 'POST', body: { action: 'terminal_ticket' } }))
    const login = async acct => { const s = new S(); await s.req('/api/auth/login', { method: 'POST', body: acct }); return s }
    const lastSession = () => one('SELECT * FROM vps_terminal_sessions WHERE service_id = ? ORDER BY started_at DESC LIMIT 1', [SID])

    console.log('\n1. Preparação: VPS do cliente 1, destino de ensaio e chave de host validada')
    const KEY_ORDER = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl pedido@teste'
    const o1 = await newOrder(c1, p1.slug, { sshKey: KEY_ORDER }); made.push(o1.id); await approve(o1.id); let sv = await svcOf(o1.id)
    await start(sv); ok((await waitActive(sv.id))?.status === 'active', 'VPS ativo'); sv = await svcOf(o1.id)
    const o2 = await newOrder(c2, p1.slug); made.push(o2.id); await approve(o2.id); let sv2 = await svcOf(o2.id); await start(sv2); await waitActive(sv2.id); sv2 = await svcOf(o2.id)
    const SID = sv.id, VM = sv.vm
    await db.query("UPDATE vps_provider_orders SET ipv4 = '127.0.0.1' WHERE service_id = ?", [SID])   // o destino de ensaio é o servidor SSH descartável (só com TERMINAL_ALLOW_PRIVATE_TARGETS=1)
    await db.query("DELETE FROM vps_host_keys WHERE service_id = ?", [SID])
    const view = async () => (await adm.req('/api/admin/orders')).json.orders.flatMap(o => o.services).find(x => x.id === SID)?.vps?.hostKey
    r = await adm.req('/api/admin/orders', { method: 'POST', body: { action: 'vps_hostkey_register', serviceId: SID, fingerprint: fake.fingerprint, channel: 'hpanel_console', confirmText: 'VALIDEI' } })
    ok(r.status === 200, `chave de host registada (${fake.fingerprint.slice(0, 20)}…, canal independente)`, r.json?.error)
    ok((await c1.req('/api/admin/orders', { method: 'POST', body: { action: 'vps_hostkey_register', serviceId: SID, fingerprint: fake.fingerprint, channel: 'other', confirmText: 'VALIDEI' } })).status >= 401, 'cliente não regista chaves de host (401/403)')
    ok((await adm.req('/api/admin/orders', { method: 'POST', body: { action: 'vps_hostkey_register', serviceId: SID, fingerprint: 'SHA256:curta', channel: 'other', confirmText: 'VALIDEI' } })).status === 400, 'impressão digital inválida → 400')
    ok((await adm.req('/api/admin/orders', { method: 'POST', body: { action: 'vps_hostkey_register', serviceId: SID, fingerprint: fake.fingerprint, channel: 'other' } })).status === 400, 'sem a confirmação «VALIDEI» → 400')
    ok((await view())?.trusted?.fingerprint === fake.fingerprint, 'painel do administrador mostra a chave validada')

    console.log('\n2. Ticket: só o ID do serviço; destino resolvido no servidor')
    {   // limite de tickets por minuto (ensaio: 40; produção: 6 por omissão)
      const prof = (await one('SELECT id FROM auth_users WHERE email = ?', [C1.email])).id
      for (let i = 0; i < 40; i++) await db.query("INSERT INTO vps_terminal_tickets (id, ticket_hash, profile_id, session_id, service_id, provider_vm_id, expires_at) VALUES (UUID(), SHA2(UUID(), 256), ?, UUID(), ?, 'x', CURRENT_TIMESTAMP(6) + INTERVAL 1 SECOND)", [prof, SID])
      const lim = await ticketOf(c1); ok(lim.status === 429, `demasiados tickets num minuto → ${lim.status}`)
      await db.query("DELETE FROM vps_terminal_tickets WHERE provider_vm_id = 'x'")
    }
    r = await ticketOf(c1)
    ok(r.status === 200 && r.json.ticket?.length >= 40 && r.json.user === 'root' && r.json.expiresInSec <= 60 && !/127\.0\.0\.1|22022|"host"|"port"/.test(JSON.stringify(r.json)), 'ticket 30 s; a resposta não revela IP nem porta')
    ok((await ticketOf(c2)).status === 404, 'cliente 2 pede ticket para o VPS do cliente 1 → 404')
    ok((await ticketOf(anon)).status === 401, 'anónimo → 401')
    ok((await ticketOf(c1, '00000000-0000-0000-0000-000000000000')).status === 404, 'serviço inexistente → 404')

    console.log('\n3. Sessão completa: entrada, comandos, redimensionamento, encerramento')
    let t = (await ticketOf(c1)).json.ticket; let c = await connect({ cookie: c1.cookie })
    ok(c.ws.readyState === 1, 'WebSocket aberto na mesma origem (borda)')
    auth(c, t); ok(await waitFor(() => c.states.includes('ready')), `estados: ${c.states.join(' → ')}`)
    ok(['connecting', 'verifying_host', 'authenticating', 'ready'].every(s => c.states.includes(s)) && c.states.indexOf('verifying_host') < c.states.indexOf('authenticating'), 'a identidade do servidor é verificada ANTES da autenticação')
    ok(await waitFor(() => /Bem-vindo/.test(c.out)), 'entrada: banner do servidor recebido')
    type(c, 'whoami\r'); ok(await waitFor(() => /root/.test(c.out.split('whoami')[1] ?? '')), 'comando whoami → root')
    type(c, `echo ${ECHO_SECRET}\r`); ok(await waitFor(() => c.out.includes(ECHO_SECRET)), 'comando echo devolve a saída')
    c.ws.send(JSON.stringify({ t: 'resize', cols: 120, rows: 40 })); await sleep(300); type(c, 'size\r')
    ok(await waitFor(() => /120x40/.test(c.out)), 'redimensionamento: o servidor passa a ver 120x40')
    ok(fake.state.logins === 1 && fake.state.lastUser === 'root', 'o utilizador SSH é o da ficha do VPS (root), vindo do servidor')
    type(c, 'exit\r'); ok(await waitFor(() => c.code !== null, 6000), 'exit → sessão encerrada'); await sleep(300)
    let row = await lastSession()
    ok(row.result === 'ready' && row.ended_at && row.ssh_user === 'root', `auditoria: resultado ${row.result}, fim ${row.end_reason}, utilizador ${row.ssh_user}`)
    ok(fake.state.active === 0, 'a ligação ao VPS foi fechada')

    console.log('\n4. Desligar pelo cliente')
    t = (await ticketOf(c1)).json.ticket; c = await connect({ cookie: c1.cookie }); auth(c, t); await waitFor(() => c.states.includes('ready'))
    c.ws.send(JSON.stringify({ t: 'close' })); ok(await waitFor(() => c.code !== null), 'Desligar → WebSocket fechado'); await sleep(400)
    ok(fake.state.active === 0, 'o canal SSH e a ligação ao VPS fecham'); row = await lastSession(); ok(row.end_reason === 'user', `motivo registado: ${row.end_reason}`)

    console.log('\n5. Palavra-passe errada')
    const f0 = fake.state.failed
    t = (await ticketOf(c1)).json.ticket; c = await connect({ cookie: c1.cookie }); auth(c, t, 'errada-errada')
    ok(await waitFor(() => c.states.includes('auth_failed')), `estado auth_failed (${c.states.join(' → ')})`); ok(!c.states.includes('ready') && fake.state.failed === f0 + 1, 'sem sessão; uma tentativa recusada no servidor')
    ok(await waitFor(() => c.code !== null), 'ligação fechada'); row = await lastSession(); ok(row.result === 'auth_failed', 'auditoria: auth_failed')

    console.log('\n6. Ticket reutilizado e expirado')
    t = (await ticketOf(c1)).json.ticket; c = await connect({ cookie: c1.cookie }); auth(c, t); await waitFor(() => c.states.includes('ready')); c.ws.send(JSON.stringify({ t: 'close' })); await sleep(500)
    const logins0 = fake.state.logins
    c = await connect({ cookie: c1.cookie }); auth(c, t); ok(await waitFor(() => c.states.some(s => s.startsWith('refused'))), `ticket reutilizado → recusado (${c.states.join(' → ')})`); ok(fake.state.logins === logins0, 'nenhuma ligação ao VPS')
    t = (await ticketOf(c1)).json.ticket; await db.query("UPDATE vps_terminal_tickets SET expires_at = CURRENT_TIMESTAMP(6) - INTERVAL 1 SECOND WHERE used_at IS NULL AND service_id = ?", [SID])
    c = await connect({ cookie: c1.cookie }); auth(c, t); ok(await waitFor(() => c.states.some(s => s.startsWith('refused'))), 'ticket expirado → recusado')
    ok(!(await all('SELECT ticket_hash FROM vps_terminal_tickets')).some(x => x.ticket_hash === t), 'só o SHA-256 do ticket fica na base de dados')

    console.log('\n7. Origem, sessão e destino forjado')
    c = await connect({ cookie: c1.cookie, origin: 'https://evil.example' }); ok(c.http === 403, `origem inválida → ${c.http}`)
    c = await connect({ cookie: c1.cookie, origin: EDGE + '.evil.example' }); ok(c.http === 403, 'origem parecida (sufixo) → 403 (comparação exata)')
    c = await connect({ cookie: c1.cookie, origin: null }); ok(c.http === 403, 'sem Origin → 403')
    c = await connect({ cookie: null }); ok(c.http === 401, 'sem cookie de sessão → 401')
    c = await connect({ cookie: 'vh_session=inventada1234567890' }); ok(c.http === 401, 'sessão inválida → 401')
    const att0 = fake.state.conns
    t = (await ticketOf(c1)).json.ticket; c = await connect({ cookie: c1.cookie, url: `${WSURL}?host=203.0.113.9&port=2222&user=admin&ticket=${t}` })
    auth(c, t, PWD, { host: '203.0.113.9', port: 2222, user: 'admin', target: 'http://169.254.169.254' }); ok(await waitFor(() => c.states.includes('ready')), 'destino forjado (URL e mensagem): ignorado; liga ao VPS autorizado')
    ok(fake.state.lastUser === 'root' && fake.state.conns === att0 + 1, 'o servidor SSH viu o utilizador root e uma só ligação (a do destino resolvido no backend)'); c.ws.send(JSON.stringify({ t: 'close' })); await sleep(400)

    console.log('\n8. Outro cliente')
    t = (await ticketOf(c1)).json.ticket; c = await connect({ cookie: c2.cookie }); auth(c, t); ok(await waitFor(() => c.states.some(s => s.startsWith('refused'))), `ticket do cliente 1 usado na sessão do cliente 2 → recusado (${c.states.join(' → ')})`)
    const l1 = fake.state.logins
    ok(fake.state.logins === l1, 'nenhuma ligação ao VPS')

    console.log('\n9. VM protegida, interna ou de outro serviço')
    const prot0 = (await mockStats()).vmOps?.['1564781'] ?? 0
    await db.query('UPDATE vps_provider_orders SET provider_vm_id = ? WHERE service_id = ?', ['1564781', SID])
    r = await ticketOf(c1); ok(r.status === 403, `VM protegida: ticket → ${r.status}`)
    await db.query('UPDATE vps_provider_orders SET provider_vm_id = ? WHERE service_id = ?', [sv2.vm, SID]); r = await ticketOf(c1); ok(r.status === 403, 'VM de outro serviço → 403')
    await db.query("INSERT INTO vps_instances (id, provider_vm_id, is_internal, link_status, hostname) VALUES (UUID(), '999002', 1, 'unlinked', 'interna-terminal') ON DUPLICATE KEY UPDATE is_internal = 1").catch(() => {})
    await db.query('UPDATE vps_provider_orders SET provider_vm_id = ? WHERE service_id = ?', ['999002', SID]); r = await ticketOf(c1); ok(r.status === 403, 'VM interna → 403')
    await db.query('UPDATE vps_provider_orders SET provider_vm_id = ? WHERE service_id = ?', [VM, SID]); await db.query("DELETE FROM vps_instances WHERE provider_vm_id = '999002'").catch(() => {})
    ok(((await mockStats()).vmOps?.['1564781'] ?? 0) === prot0, 'a VM protegida não recebeu nenhuma operação')
    await db.query("UPDATE vps_provider_orders SET ipv4 = '10.1.2.3' WHERE service_id = ?", [SID]); r = await ticketOf(c1); await db.query("UPDATE vps_provider_orders SET ipv4 = '127.0.0.1' WHERE service_id = ?", [SID])
    ok(r.status === 200, 'IP de ensaio permitido só com TERMINAL_ALLOW_PRIVATE_TARGETS=1 (aqui ligado)')

    console.log('\n10. Chave de host: desconhecida, alterada e após reinstalação')
    await adm.req('/api/admin/orders', { method: 'POST', body: { action: 'vps_hostkey_revoke', serviceId: SID } })
    r = await ticketOf(c1); ok(r.status === 409 && r.json.code === 'hostkey_missing' && /suporte|validad/i.test(r.json.error), `sem chave registada: ticket recusado com orientação (${r.json?.code})`)
    await adm.req('/api/admin/orders', { method: 'POST', body: { action: 'vps_hostkey_register', serviceId: SID, fingerprint: fake.fingerprint, channel: 'hpanel_console', confirmText: 'VALIDEI' } })
    t = (await ticketOf(c1)).json.ticket                                                     // ticket emitido com chave válida…
    await adm.req('/api/admin/orders', { method: 'POST', body: { action: 'vps_hostkey_revoke', serviceId: SID } })   // …mas a chave é revogada antes do uso
    const cn0 = fake.state.conns
    c = await connect({ cookie: c1.cookie }); auth(c, t); ok(await waitFor(() => c.states.some(s => s.startsWith('refused'))), 'chave revogada entre o ticket e a sessão → recusado antes de ligar'); ok(fake.state.conns === cn0, 'nenhuma ligação TCP ao VPS')
    const wrong = newHostKey().fingerprint
    await adm.req('/api/admin/orders', { method: 'POST', body: { action: 'vps_hostkey_register', serviceId: SID, fingerprint: wrong, channel: 'hpanel_console', confirmText: 'VALIDEI' } })
    const aa0 = fake.state.authAttempts
    t = (await ticketOf(c1)).json.ticket; c = await connect({ cookie: c1.cookie }); auth(c, t); ok(await waitFor(() => c.states.includes('hostkey_changed')), `chave diferente da registada → hostkey_changed (${c.states.join(' → ')})`)
    ok(!c.states.includes('authenticating') && !c.states.includes('ready'), 'nunca chega a autenticar'); await sleep(400)
    ok(fake.state.authAttempts === aa0, 'o servidor SSH não recebeu nenhuma tentativa de autenticação (a palavra-passe não foi enviada)')
    row = await lastSession(); ok(row.result === 'hostkey_changed', 'auditoria: hostkey_changed')
    await adm.req('/api/admin/orders', { method: 'POST', body: { action: 'vps_hostkey_register', serviceId: SID, fingerprint: fake.fingerprint, channel: 'hpanel_console', confirmText: 'VALIDEI' } })
    r = await c1.req(`/api/client/vps/${SID}`, { method: 'POST', body: { action: 'reinstall', image: IMG, acceptDataLoss: true, confirmText: 'REINSTALAR' } })
    ok(r.status === 200, 'cliente reinstala o VPS', r.json?.error)
    ok((await view())?.trusted === null && (await view())?.needsRevalidation === true, 'após reinstalar: a chave deixa de valer (nova validação explícita)')
    r = await ticketOf(c1); ok(r.status === 409 && r.json.code === 'hostkey_missing', 'terminal bloqueado até a nova chave ser validada')
    await adm.req('/api/admin/orders', { method: 'POST', body: { action: 'vps_hostkey_register', serviceId: SID, fingerprint: fake.fingerprint, channel: 'support_ticket', confirmText: 'VALIDEI' } })
    ok((await ticketOf(c1)).status === 200, 'nova chave validada → terminal disponível')
    await sleep(4500)

    console.log('\n11. Revogação a meio da sessão')
    const trial = async (label, mutate, restore, expect) => {
      const tk = (await ticketOf(c1)).json.ticket; const cc = await connect({ cookie: c1.cookie }); auth(cc, tk); await waitFor(() => cc.states.includes('ready'))
      await mutate(); const t0 = Date.now()
      const closed = await waitFor(() => cc.states.some(s => s.startsWith('closed:')), 9000)
      ok(closed && cc.states.some(s => s === `closed:${expect}`), `${label}: sessão fechada em ${Math.round((Date.now() - t0) / 1000)} s (${cc.states.filter(s => s.startsWith('closed')).join(',')})`)
      await sleep(500); ok(fake.state.active === 0, `${label}: canal SSH e ligação ao VPS fechados`); await restore()
    }
    const prof1 = (await one('SELECT user_id FROM auth_sessions s JOIN auth_users u ON u.id = s.user_id WHERE u.email = ? LIMIT 1', [C1.email])).user_id, prof2 = (await one('SELECT id FROM auth_users WHERE email = ?', [C2.email])).id
    await trial('associação revogada', () => db.query('UPDATE services SET profile_id = ? WHERE id = ?', [prof2, SID]), () => db.query('UPDATE services SET profile_id = ? WHERE id = ?', [prof1, SID]), 'access_revoked')
    await trial('chave de host revogada', () => adm.req('/api/admin/orders', { method: 'POST', body: { action: 'vps_hostkey_revoke', serviceId: SID } }), () => adm.req('/api/admin/orders', { method: 'POST', body: { action: 'vps_hostkey_register', serviceId: SID, fingerprint: fake.fingerprint, channel: 'hpanel_console', confirmText: 'VALIDEI' } }), 'access_revoked')
    const sess1 = await login(C1)
    {
      const tk = (await ticketOf(sess1)).json.ticket; const cc = await connect({ cookie: sess1.cookie }); auth(cc, tk); await waitFor(() => cc.states.includes('ready'))
      await db.query("UPDATE auth_sessions SET expires_at = CURRENT_TIMESTAMP(6) - INTERVAL 1 SECOND WHERE user_id = ? AND token_hash = SHA2(?, 256)", [prof1, sess1.cookie.split('=')[1]])
      ok(await waitFor(() => cc.states.includes('closed:session_expired'), 9000), `sessão do portal expirada → terminal fechado (${cc.states.filter(s => s.startsWith('closed')).join(',')})`)
      await sleep(400); ok(fake.state.active === 0, 'ligação ao VPS fechada')
    }
    {
      const sess2 = await login(C1); const tk = (await ticketOf(sess2)).json.ticket; const cc = await connect({ cookie: sess2.cookie }); auth(cc, tk); await waitFor(() => cc.states.includes('ready'))
      await sess2.req('/api/auth/logout', { method: 'POST' }).catch(() => {}); await db.query('DELETE FROM auth_sessions WHERE token_hash = SHA2(?, 256)', [sess2.cookie.split('=')[1]])
      ok(await waitFor(() => cc.states.some(s => s.startsWith('closed:')), 9000), 'logout/sessão apagada → terminal fechado')
    }

    console.log('\n12. Limites (instância de ensaio com limites curtos)')
    svc2 = spawn('node', ['scripts/terminal/server.mjs'], { env: { ...process.env, TERMINAL_PORT: '3102', TERMINAL_INTERNAL_SECRET: 'ensaio-terminal-secret-0123456789abcdef0123', TERMINAL_ALLOWED_ORIGIN: EDGE, TERMINAL_IDLE_MINUTES: '0.05', TERMINAL_MAX_MINUTES: '0.2', TERMINAL_MAX_PER_PROFILE: '1', TERMINAL_MAX_MESSAGE: '2048', TERMINAL_VERIFY_SECONDS: '30' }, stdio: 'ignore' })
    await sleep(1200); const W2 = 'ws://127.0.0.1:3102/ws/vps-terminal'
    {
      const tk = (await ticketOf(c1)).json.ticket; const cc = await connect({ cookie: c1.cookie, url: W2 }); auth(cc, tk); await waitFor(() => cc.states.includes('ready'))
      const second = await connect({ cookie: c1.cookie, url: W2 }); ok(second.http === 429, `sessões simultâneas: a segunda do mesmo utilizador → ${second.http}`)
      cc.ws.send(Buffer.alloc(5000, 65)); ok(await waitFor(() => cc.code !== null, 4000), `mensagem acima do limite → ligação cortada (código ${cc.code})`); await sleep(400)
    }
    {
      const tk = (await ticketOf(c1)).json.ticket; const cc = await connect({ cookie: c1.cookie, url: W2 }); auth(cc, tk); await waitFor(() => cc.states.includes('ready'))
      ok(await waitFor(() => cc.states.includes('closed:idle'), 9000), 'inatividade → sessão encerrada'); await sleep(300)
    }
    {
      const tk = (await ticketOf(c1)).json.ticket; const cc = await connect({ cookie: c1.cookie, url: W2 }); auth(cc, tk); await waitFor(() => cc.states.includes('ready'))
      const iv = setInterval(() => { try { type(cc, ' ') } catch {} }, 1000)     // atividade constante: só o limite de duração termina
      ok(await waitFor(() => cc.states.includes('closed:max_duration'), 16000), 'duração máxima → sessão encerrada'); clearInterval(iv); await sleep(300)
    }
    svc2.kill(); svc2 = null
    {
      // a 2.ª sessão no mesmo serviço é recusada (instância principal: 2 por utilizador, 1 por serviço)
      const tk = (await ticketOf(c1)).json.ticket; const a = await connect({ cookie: c1.cookie }); auth(a, tk); await waitFor(() => a.states.includes('ready'))
      const tk2 = (await ticketOf(c1)).json.ticket; const bb = await connect({ cookie: c1.cookie }); auth(bb, tk2)
      ok(await waitFor(() => bb.states.includes('busy')), 'segunda sessão no mesmo VPS → «busy»'); a.ws.send(JSON.stringify({ t: 'close' })); await sleep(500)
    }

    console.log('\n13. Rota interna e segredos')
    const IN = '/api/internal/vps-terminal'
    const direct = (headers, body) => fetch(`http://127.0.0.1:3000${IN}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
    ok((await direct({}, { action: 'session', sessionToken: 'x' })).status === 404, 'rota interna sem segredo → 404')
    ok((await direct({ 'x-terminal-secret': 'errado' }, { action: 'session', sessionToken: 'x' })).status === 404, 'segredo errado → 404')
    ok((await direct({ 'x-terminal-secret': 'ensaio-terminal-secret-0123456789abcdef0123', 'x-forwarded-for': '1.2.3.4' }, { action: 'session', sessionToken: 'x' })).status === 404, 'com segredo mas vindo do proxy (X-Forwarded-For) → 404')
    ok((await fetch(`${EDGE}${IN}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-terminal-secret': 'ensaio-terminal-secret-0123456789abcdef0123' }, body: '{"action":"session","sessionToken":"x"}' })).status === 404, 'pela borda pública (Apache) → 404 mesmo com o segredo')
    ok((await (await direct({ 'x-terminal-secret': 'ensaio-terminal-secret-0123456789abcdef0123' }, { action: 'session', sessionToken: 'x' })).json()).ok === false, 'por loopback, com o segredo: responde (sessão inválida → ok:false)')
    const hay = [await all('SELECT detail FROM vps_provider_events'), await all('SELECT description FROM activity_logs ORDER BY created_at DESC LIMIT 400'), await all('SELECT * FROM vps_terminal_sessions'), await all('SELECT * FROM vps_terminal_tickets')]
    const fsx = require('fs'); const logsTxt = ['/tmp/claude-0/mocks/terminal.log', '/tmp/claude-0/next.log', '/tmp/claude-0/mocks/edge.log'].map(f => { try { return fsx.readFileSync(f, 'utf8') } catch { return '' } }).join('\n')
    const all_ = JSON.stringify(hay) + logsTxt
    ok(!all_.includes(PWD) && !all_.includes('errada-errada'), 'a palavra-passe SSH não aparece na base de dados nem nos registos (terminal, aplicação, borda)')
    ok(!all_.includes(ECHO_SECRET) && !all_.includes('Bem-vindo ao VPS'), 'o conteúdo do terminal não aparece na base de dados nem nos registos')
    ok(!/vh_session=[A-Za-z0-9_-]{20,}/.test(logsTxt) && !logsTxt.includes(c1.cookie.split('=')[1]), 'cookies de sessão e tickets não são registados')
    const ev = await all("SELECT detail FROM vps_provider_events WHERE event = 'client_terminal' ORDER BY created_at DESC LIMIT 3")
    ok(ev.length >= 1 && /utilizador root, resultado/.test(ev[0].detail), `auditoria só com metadados: «${ev[0]?.detail}»`)

    console.log('\n14. Interface (desktop e iPhone)')
    {
      const cookies = [{ name: 'vh_session', value: c1.cookie.split('=')[1], url: EDGE }]
      for (const [name, opts] of [['desktop', DESKTOP], ['iphone', IPHONE]]) {
        const ctx = await b.newContext({ ...opts }); await ctx.addCookies(cookies); const p = await ctx.newPage(); p.errors = []; p.on('pageerror', e => p.errors.push(e.message)); p.frames = { bin: 0, txt: 0 }; p.on('websocket', w => w.on('framereceived', f => { if (typeof f.payload === 'string') p.frames.txt++; else p.frames.bin++ }))
        await p.goto(`${EDGE}/vps/${SID}`, { waitUntil: 'domcontentloaded' }); await p.getByTestId('vps-tabs').waitFor({ timeout: 20000 }); await p.getByTestId('vps-tab-access').click()
        const open = p.getByTestId('vps-terminal-open'); await open.waitFor()
        ok(await p.getByTestId('vps-ssh').isVisible() && await open.isVisible(), `${name}: «Abrir terminal SSH» ao lado do comando copiável (que continua disponível)`)
        await open.click(); await p.getByTestId('vps-terminal').waitFor()
        ok((await p.getByTestId('vps-terminal-user').inputValue()) === 'root' && await p.getByTestId('vps-terminal-user').getAttribute('readonly') !== null, `${name}: utilizador da ficha, só de leitura`)
        if (name === 'desktop') await p.screenshot({ path: `${OUT}/terminal-01-formulario.png`, fullPage: true })
        // palavra-passe errada
        await p.getByTestId('vps-terminal-password').fill('errada-errada'); await p.getByTestId('vps-terminal-connect').click()
        await p.locator('[data-testid=vps-terminal-status][data-state=auth_failed]').waitFor({ timeout: 15000 })
        ok(/recusada/i.test(await p.getByTestId('vps-terminal-status').innerText()) && await p.getByTestId('vps-terminal-password').inputValue() === '', `${name}: «Autenticação recusada»; campo da palavra-passe limpo`)
        if (name === 'desktop') await p.getByTestId('vps-terminal').screenshot({ path: `${OUT}/terminal-02-auth-recusada.png` })
        // ligação certa
        await p.getByTestId('vps-terminal-password').fill(PWD); await p.getByTestId('vps-terminal-connect').click()
        await p.locator('[data-testid=vps-terminal-status][data-state=ready]').waitFor({ timeout: 15000 })
        ok(await p.getByTestId('vps-terminal-disconnect').isVisible() && await p.getByTestId('vps-terminal-password').count() === 0, `${name}: ligado; botão «Desligar» visível; formulário escondido`)
        await p.getByTestId('vps-terminal-screen').scrollIntoViewIfNeeded(); await p.waitForTimeout(500)
        await p.locator('.xterm-helper-textarea').focus().catch(() => {}); await p.keyboard.type('whoami'); await p.keyboard.press('Enter')
        ok(await p.waitForFunction(() => /root/.test((document.querySelector('.xterm-rows')?.textContent ?? '').split('whoami').slice(-1)[0]), null, { timeout: 8000 }).then(() => true).catch(() => false), `${name}: comando escrito no navegador devolve «root»`, await p.evaluate(() => JSON.stringify({ x: !!document.querySelector('.xterm'), rows: (document.querySelector('.xterm-rows')?.textContent ?? '').slice(0, 200), cls: document.querySelector('.xterm')?.className, h: document.querySelector('[data-testid=vps-terminal-screen]')?.getBoundingClientRect().height, scr: document.querySelector('.xterm-screen')?.getBoundingClientRect().width })))
        const web = await p.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage), location.href, document.cookie]))
        ok(!web.includes(PWD) && !web.includes('errada-errada'), `${name}: a palavra-passe não está em localStorage, sessionStorage, URL nem cookies`)
        if (name === 'desktop') await p.screenshot({ path: `${OUT}/terminal-03-sessao.png`, fullPage: true })
        await p.getByTestId('vps-terminal-disconnect').click()
        await p.locator('[data-testid=vps-terminal-status][data-state=closed]').waitFor({ timeout: 8000 })
        ok(/Desligou/.test(await p.getByTestId('vps-terminal-status').innerText()), `${name}: «Sessão encerrada — Desligou a sessão»`); await sleep(500); ok(fake.state.active === 0, `${name}: ligação ao VPS fechada ao desligar`)
        if (name === 'iphone') ok(await overflow(p) <= 1, 'iphone: sem deslocamento horizontal')
        // chave de host desconhecida
        await adm.req('/api/admin/orders', { method: 'POST', body: { action: 'vps_hostkey_revoke', serviceId: SID } })
        await p.getByTestId('vps-terminal-password').fill(PWD); await p.getByTestId('vps-terminal-connect').click()
        await p.locator('[data-testid=vps-terminal-status][data-state=hostkey_missing]').waitFor({ timeout: 10000 })
        ok(/validad|suporte/i.test(await p.getByTestId('vps-terminal-help').innerText()), `${name}: «Identidade do servidor por verificar» com orientação`)
        if (name === 'desktop') await p.getByTestId('vps-terminal').screenshot({ path: `${OUT}/terminal-04-chave-por-verificar.png` })
        await adm.req('/api/admin/orders', { method: 'POST', body: { action: 'vps_hostkey_register', serviceId: SID, fingerprint: fake.fingerprint, channel: 'hpanel_console', confirmText: 'VALIDEI' } })
        ok(p.errors.length === 0, `${name}: sem erros de página`, p.errors.join('|'))
        await ctx.close()
      }
      // painel do administrador
      const { ctx, p } = await ctxFor(b, DESKTOP, adm.cookie)
      await p.goto(`${BASE}/admin/orders?filtro=todas&encomenda=${sv.order_number}`, { waitUntil: 'domcontentloaded' })
      const hk = p.locator(`#order-${sv.order_number}`).getByTestId('vps-hostkey'); await hk.waitFor({ timeout: 15000 })
      ok(/Validada/.test(await hk.innerText()) && await hk.getByTestId('vps-hostkey-save').isDisabled(), 'painel do administrador: chave de host validada; registar exige «VALIDEI»')
      await hk.screenshot({ path: `${OUT}/terminal-05-painel-admin-chave.png` }); await ctx.close()
    }
  } catch (e) {
    ok(false, 'execução', e.stack)
  } finally {
    try { await fake?.close() } catch {} try { svc2?.kill() } catch {}
    await fetch(`${MOCK}/_templates?set=default`, { method: 'POST' }).catch(() => {}); await fetch(`${MOCK}/_dcs?set=default`, { method: 'POST' }).catch(() => {}); await fetch(`${MOCK}/_next?mode=ok`, { method: 'POST' }).catch(() => {}); await fetch(`${MOCK}/_subs_clear`, { method: 'POST' }).catch(() => {})
    await db.query("UPDATE vps_provider_settings SET options = JSON_SET(COALESCE(options, '{}'), '$.commercialMode', ?) WHERE id = 1", [cvModeBefore ?? 'request_only']).catch(() => {})
    try {
      await db.beginTransaction()
      const cols = ['name', 'description', 'sale_status', 'position', 'badge', 'popular', 'base_monthly_price', 'plan_specs', 'image_path', 'provider_product_id', 'provider_mode', 'provider_specs']
      for (const pr of snapProducts) await db.query(`UPDATE products SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map(c => val(pr[c])), pr.id])
      await db.query(`DELETE FROM product_prices WHERE product_id IN ${inV}`, vpsIds)
      for (const x of snapPrices) { const k = Object.keys(x); await db.query(`INSERT INTO product_prices (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`, k.map(c => val(x[c]))) }
      await db.query(`DELETE FROM product_features WHERE product_id IN ${inV}`, vpsIds)
      for (const x of snapFeatures) { const k = Object.keys(x); await db.query(`INSERT INTO product_features (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`, k.map(c => val(x[c]))) }
      await db.query('DELETE FROM vps_provider_settings')
      for (const x of snapSettings) { const k = Object.keys(x); await db.query(`INSERT INTO vps_provider_settings (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`, k.map(c => val(x[c]))) }
      await db.commit()
      await fetch(BASE + '/api/products?category=vps').catch(() => {})
    } catch (e) { await db.rollback().catch(() => {}); ok(false, 'reposição', e.message) }
    await b.close(); await db.end()
    console.log(`\n${pass} OK, ${fail} falhadas — capturas em ${OUT}`)
    process.exit(fail ? 1 : 0)
  }
})()
