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


    // ── 1. VPS pronto (via fluxo real) ──
    console.log('\n1. Preparação: VPS do cliente 1 criado no simulador')
    const KEY_ORDER = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl pedido@teste'
    const KEY_TEAM = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEquipaTeamTeamTeamTeamTeamTeamTeamTeamTe0 equipa@viraliza'
    const KEY_CLIENT = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIClienteClienteClienteClienteClienteClie0 portatil@cliente'
    const KEY_PROV = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIProvedorProvedorProvedorProvedorProvedor0 hpanel@fornecedor'
    const o1 = await newOrder(c1, p1.slug, { sshKey: KEY_ORDER }); made.push(o1.id); await approve(o1.id); let sv = await svcOf(o1.id)
    ok((await start(sv, { sshKey: KEY_TEAM })).status === 200, 'ativação iniciada (chave da equipa)')
    ok((await waitActive(sv.id))?.status === 'active', 'VPS ativo'); sv = await svcOf(o1.id)
    const o2 = await newOrder(c2, p1.slug); made.push(o2.id); await approve(o2.id); let sv2 = await svcOf(o2.id); await start(sv2); await waitActive(sv2.id); sv2 = await svcOf(o2.id)
    const SID = sv.id, VM = sv.vm
    const A = (s, view) => s.req(`/api/client/vps/${SID}?view=${view}`)
    const P = async (s, body) => { await sleep(700); return s.req(`/api/client/vps/${SID}`, { method: 'POST', body }) }   // a Hostinger recusa operações enquanto há uma ação em curso
    const vmOps = async vm => (await mockStats()).vmOps?.[vm] ?? 0

    console.log('\n2. Acesso: IP, utilizador, comando SSH e chaves com a origem')
    await mockPost(`/api/vps/v1/virtual-machines/${VM}/ssh-keys`, { keys: [KEY_PROV] })   // chave posta fora do portal (hPanel/fornecedor)
    r = await A(c1, 'access'); const acc = r.json
    ok(r.status === 200 && acc.host && acc.user === 'root' && acc.sshCommand === `ssh root@${acc.host}`, `IP ${acc.host}, utilizador ${acc.user}, comando «${acc.sshCommand}»`)
    const orig = f => acc.keys.find(k => k.fingerprint === f)?.origin
    const fpOf = k => require('node:crypto').createHash('sha256').update(Buffer.from(k.split(' ')[1], 'base64')).digest('base64').replace(/=+$/, '')
    ok(orig('SHA256:' + fpOf(KEY_ORDER)) === 'order' && orig('SHA256:' + fpOf(KEY_TEAM)) === 'team' && orig('SHA256:' + fpOf(KEY_PROV)) === 'provider', 'origens: pedido, equipa ViralizaHost e fornecedor distinguidas', JSON.stringify(acc.keys.map(k => k.origin)))
    ok(!/"key":|AAAAC3Nza/.test(JSON.stringify(acc)), 'a resposta não inclui o corpo das chaves (só impressão digital)')
    ok(acc.keys.find(k => k.origin === 'provider').removable === false && acc.keys.find(k => k.origin === 'team').removable === false && acc.keys.find(k => k.origin === 'order').removable === true, 'só as chaves do cliente são removíveis')
    ok(acc.console.available === false && /consola/i.test(acc.console.reason), 'consola web: indisponível, com o motivo')

    console.log('\n3. Gestão de chaves públicas')
    r = await P(c1, { action: 'ssh_key', key: 'chave-privada-colada' }); ok(r.status === 422, 'chave inválida → 422')
    r = await P(c1, { action: 'ssh_key', key: KEY_CLIENT }); ok(r.status === 200, 'chave adicionada pelo cliente')
    acc.keys = (await A(c1, 'access')).json.keys
    ok(acc.keys.find(k => k.fingerprint === 'SHA256:' + fpOf(KEY_CLIENT))?.origin === 'client', 'a chave nova aparece como «adicionada por si»')
    const fpC = 'SHA256:' + fpOf(KEY_CLIENT), fpP = 'SHA256:' + fpOf(KEY_PROV), fpT = 'SHA256:' + fpOf(KEY_TEAM), fpO = 'SHA256:' + fpOf(KEY_ORDER)
    ok((await P(c1, { action: 'ssh_key_remove', fingerprint: fpC })).status === 422, 'remover sem confirmação → 422')
    ok((await P(c1, { action: 'ssh_key_remove', fingerprint: fpP, confirmText: 'REMOVER' })).status === 403, 'chave do fornecedor: não removível (403)')
    ok((await P(c1, { action: 'ssh_key_remove', fingerprint: fpT, confirmText: 'REMOVER' })).status === 403, 'chave da equipa: não removível (403)')
    ok((await P(c1, { action: 'ssh_key_remove', fingerprint: 'SHA256:' + 'A'.repeat(43), confirmText: 'REMOVER' })).status === 404, 'chave inexistente nesta VM → 404')
    r = await P(c1, { action: 'ssh_key_remove', fingerprint: fpC, confirmText: 'REMOVER' }); ok(r.status === 200, 'chave do cliente removida com confirmação')
    await sleep(800)
    const after = (await A(c1, 'access')).json.keys.map(k => k.fingerprint)
    ok(!after.includes(fpC) && after.includes(fpP) && after.includes(fpT) && after.includes(fpO), 'as outras chaves ficam (só a escolhida foi removida)')
    const evs = JSON.stringify(await all('SELECT detail FROM vps_provider_events WHERE provider_order_id = ?', [sv.opid]))
    ok(evs.includes(fpC) && !/AAAAC3Nza|AAAAIClient/.test(evs), 'auditoria regista a impressão digital, nunca a chave')

    console.log('\n4. Palavra-passe root (reutiliza a ação existente)')
    const PW = `Acesso-${Date.now() % 100000}-Forte9#`
    r = await P(c1, { action: 'root_password', password: 'fraca' }); ok(r.status === 422, 'senha fraca → 422')
    r = await P(c1, { action: 'root_password', password: PW }); ok(r.status === 200, 'palavra-passe root redefinida')
    const logs = JSON.stringify([await all('SELECT detail FROM vps_provider_events'), await all("SELECT description FROM activity_logs ORDER BY created_at DESC LIMIT 200")])
    ok(!logs.includes(PW), 'a palavra-passe não aparece em eventos nem em registos de atividade')
    ok((await A(c1, 'access')).json.passwordSet === true, 'estado do acesso: palavra-passe definida')

    console.log('\n5. Capacidades reais (API e plano) antes de oferecer cada ação')
    let caps = (await A(c1, 'capabilities')).json.capabilities
    ok(caps.power.available && caps.rootPassword.available && caps.sshKeys.available, 'ligar/desligar/reiniciar, senha root e chaves: disponíveis')
    ok(caps.docker.available === false && /Docker/.test(caps.docker.reason), `Docker Manager indisponível sem Docker na VM (${caps.docker.reason})`)
    ok(caps.console.available === false, 'consola web: indisponível')
    await mockPost(`/_docker?vm=${VM}&on=1`); await sleep(100); await new Promise(r2 => setTimeout(r2, 100))
    ok((await A(c1, 'docker')).status === 200, 'com Docker na VM a API responde (leitura)')
    r = await A(c1, 'docker'); ok(r.json.projects?.[0]?.name === 'app-web', 'projetos Docker listados')
    r = await P(c1, { action: 'docker_op', op: 'stop', project: 'app-web' }); ok(r.status === 200 && r.json.projects[0].status === 'exited', 'parar projeto Docker')
    r = await P(c1, { action: 'docker_op', op: 'restart', project: 'inexistente' }); ok(r.status === 404, 'projeto inexistente → 404')
    r = await P(c1, { action: 'docker_op', op: 'down', project: 'app-web' }); ok(r.status === 422, 'remover projeto sem confirmação → 422')
    r = await P(c1, { action: 'docker_op', op: 'down', project: 'app-web', confirmText: 'REMOVER' }); ok(r.status === 200 && r.json.projects.length === 0, 'remover projeto com confirmação')

    console.log('\n6. DNS: hostname, PTR e servidores de nomes')
    const dns0 = (await A(c1, 'dns')).json; const ip4 = dns0.ips.find(x => x.version === 4)
    ok(!!dns0.hostname && !!ip4?.id, `hostname ${dns0.hostname} e IP ${ip4?.address}`)
    ok((await P(c1, { action: 'dns_op', op: 'hostname-set', hostname: 'Inválido_Host!' })).status === 422, 'hostname inválido → 422')
    r = await P(c1, { action: 'dns_op', op: 'hostname-set', hostname: 'meu-servidor.exemplo.pt' }); ok(r.status === 200 && r.json.hostname === 'meu-servidor.exemplo.pt', 'hostname atualizado')
    ok((await P(c1, { action: 'dns_op', op: 'ptr-set', ipId: 999999, domain: 'meu-servidor.exemplo.pt' })).status === 404, 'PTR num IP que não é desta VM → 404')
    r = await P(c1, { action: 'dns_op', op: 'ptr-set', ipId: ip4.id, domain: 'meu-servidor.exemplo.pt' }); ok(r.status === 200 && r.json.ips.find(x => x.id === ip4.id).ptr === 'meu-servidor.exemplo.pt', 'PTR definido')
    ok((await P(c1, { action: 'dns_op', op: 'nameservers-set', ns1: '1.1.1.1' })).status === 422, 'servidores de nomes sem confirmação → 422')
    ok((await P(c1, { action: 'dns_op', op: 'nameservers-set', ns1: '10.0.0.1', confirmText: 'ALTERAR' })).status === 422, 'servidor de nomes privado → 422')
    ok((await P(c1, { action: 'dns_op', op: 'nameservers-set', ns1: '1.1.1.1', ns2: '8.8.8.8', confirmText: 'ALTERAR' })).status === 200, 'servidores de nomes públicos aplicados')
    r = await P(c1, { action: 'dns_op', op: 'ptr-delete', ipId: ip4.id, confirmText: 'REMOVER' }); ok(r.status === 200 && r.json.ips.find(x => x.id === ip4.id).ptr === null, 'PTR removido')

    console.log('\n7. Ações existentes mantidas: ligar, desligar, reiniciar')
    r = await P(c1, { action: 'restart' }); ok(r.status === 200, 'reiniciar (ação existente)')
    for (let i = 0; i < 8; i++) { await sleep(1500); if ((await c1.req(`/api/client/vps/${SID}?live=1`)).json?.state === 'running') break }

    console.log('\n8. Isolamento: o cliente 2 tenta usar o VPS do cliente 1')
    const ops0 = await vmOps(VM)
    const attempts = [['GET', 'access'], ['GET', 'capabilities'], ['GET', 'docker'], ['GET', 'dns'], ['GET', 'details'], ['GET', 'backups'], ['GET', 'firewall'], ['GET', 'metrics']]
    for (const [, v] of attempts) { const x = await A(c2, v); ok(x.status === 404 || x.status === 403, `cliente 2: ver «${v}» do VPS do cliente 1 → ${x.status}`) }
    for (const body of [{ action: 'ssh_key', key: KEY_CLIENT }, { action: 'ssh_key_remove', fingerprint: fpO, confirmText: 'REMOVER' }, { action: 'root_password', password: 'Outro-Cliente-Forte9#' }, { action: 'restart' }, { action: 'stop' },
      { action: 'dns_op', op: 'hostname-set', hostname: 'roubado.exemplo.pt' }, { action: 'docker_op', op: 'stop', project: 'app-web' }, { action: 'reinstall', image: IMG, acceptDataLoss: true, confirmText: 'REINSTALAR' }, { action: 'reveal_access' }]) {
      const x = await P(c2, body); ok(x.status === 404 || x.status === 403, `cliente 2: «${body.action}${body.op ? ':' + body.op : ''}» → ${x.status}`)
    }
    ok((await vmOps(VM)) === ops0, 'nenhuma operação chegou à VM do cliente 1 (simulador)')
    const anonR = await anon.req(`/api/client/vps/${SID}?view=access`); ok(anonR.status === 401, 'anónimo → 401')
    ok(!/hostinger-de-ensaio|Bearer/.test(JSON.stringify([acc, dns0, caps])), 'nenhuma credencial ou token da conta Hostinger chega ao navegador')

    console.log('\n9. VMs protegidas, internas ou de outro serviço nunca são geridas')
    const protVm = '1564781'; const prot0 = await vmOps(protVm)
    await db.query('UPDATE vps_provider_orders SET provider_vm_id = ? WHERE service_id = ?', [protVm, SID])
    for (const v of ['access', 'dns', 'capabilities']) { const x = await A(c1, v); ok(x.status === 403, `VM protegida: «${v}» → ${x.status}`) }
    ok((await P(c1, { action: 'restart' })).status === 403 && (await P(c1, { action: 'dns_op', op: 'hostname-set', hostname: 'x.exemplo.pt' })).status === 403, 'VM protegida: reiniciar e DNS → 403')
    ok((await vmOps(protVm)) === prot0, 'a VM protegida não recebeu nenhuma operação')
    await db.query('UPDATE vps_provider_orders SET provider_vm_id = ? WHERE service_id = ?', [sv2.vm, SID])
    ok((await A(c1, 'access')).status === 403 && (await P(c1, { action: 'restart' })).status === 403, 'VM que pertence a outro serviço/cliente → 403')
    await db.query("INSERT INTO vps_instances (id, provider_vm_id, is_internal, link_status, hostname) VALUES (UUID(), '999001', 1, 'unlinked', 'interna-ensaio') ON DUPLICATE KEY UPDATE is_internal = 1").catch(() => {})
    await db.query('UPDATE vps_provider_orders SET provider_vm_id = ? WHERE service_id = ?', ['999001', SID])
    ok((await A(c1, 'access')).status === 403, 'VM interna → 403')
    await db.query('UPDATE vps_provider_orders SET provider_vm_id = ? WHERE service_id = ?', [VM, SID]); await db.query("DELETE FROM vps_instances WHERE provider_vm_id = '999001'").catch(() => {})
    ok((await A(c1, 'access')).status === 200, 'VM própria restaurada: acesso normal')

    console.log('\n10. Interface por separadores (desktop e iPhone)')
    for (const [name, opts, ck] of [['desktop', DESKTOP, c1.cookie], ['iphone', IPHONE, c1.cookie]]) {
      const { ctx, p } = await ctxFor(b, opts, ck)
      await p.goto(`${BASE}/vps/${SID}`, { waitUntil: 'domcontentloaded' }); await p.getByTestId('vps-tabs').waitFor({ timeout: 20000 })
      const labels = await p.locator('[data-testid=vps-tabs] [role=tab]').allInnerTexts()
      ok(JSON.stringify(labels) === JSON.stringify(['Visão geral', 'Acesso', 'Segurança', 'Backups e monitorização', 'SO e aplicações', 'DNS']), `${name}: separadores ${labels.join(' · ')}`)
      const acBox = await p.getByTestId('vps-access').boundingBox(), dtBox = await p.getByText('Detalhes', { exact: true }).first().boundingBox()
      ok(acBox && dtBox && acBox.y < dtBox.y, `${name}: «Acesso ao VPS» tem prioridade (acima dos detalhes)`)
      ok((await p.getByTestId('vps-ssh').innerText()).trim() === `ssh root@${(await p.getByTestId('vps-ip').innerText()).trim().split(/\s/)[0]}`, `${name}: IP, utilizador e comando SSH copiável`)
      if (name === 'desktop') { await p.screenshot({ path: `${OUT}/cliente-01-visao-geral.png`, fullPage: true }) }
      await p.getByTestId('vps-tab-access').click(); await p.getByTestId('vps-guide').waitFor(); await p.locator('[data-testid=ssh-key-row]').first().waitFor()
      const badges = await p.locator('[data-testid=ssh-key-origin]').allInnerTexts()
      ok(['Do seu pedido', 'Equipa ViralizaHost', 'Gerida pelo fornecedor'].every(t => badges.includes(t)), `${name}: chaves identificadas (${badges.join(', ')})`)
      ok(await p.getByTestId('vps-console-note').isVisible() && /SSH/.test(await p.getByTestId('vps-console-note').innerText()), `${name}: nota da consola explica o acesso por SSH`)
      ok(await p.locator('[data-testid=ssh-key-row][data-origin=provider] [data-testid=ssh-key-locked]').count() === 1, `${name}: chave do fornecedor marcada como protegida`)
      await p.screenshot({ path: `${OUT}/cliente-02-acesso-${name}.png`, fullPage: true })
      if (name === 'desktop') {
        await p.locator('[data-testid=ssh-key-row][data-origin=order] [data-testid=ssh-key-remove]').click()
        const dlg = p.getByTestId('ssh-key-remove-confirm'); await dlg.waitFor()
        ok(await p.getByTestId('ssh-key-remove-go').isDisabled(), 'remover chave: botão só ativa depois de escrever REMOVER')
        await dlg.screenshot({ path: `${OUT}/cliente-03-remover-chave.png` })
      }
      for (const t of ['security', 'backups', 'os', 'dns']) {
        await p.getByTestId(`vps-tab-${t}`).click(); await p.getByTestId(`vps-panel-${t}`).waitFor(); await p.waitForTimeout(900)
        if (t === 'backups') ok(await p.getByTestId('risk-destructive').count() >= 1, `${name}: backups: aviso de operação destrutiva`)
        if (t === 'os') ok(await p.getByTestId('risk-destructive').count() >= 1 && await p.getByTestId('vps-reinstall').count() === 1, `${name}: SO e aplicações: reinstalar assinalado como destrutivo`)
        if (name === 'desktop') await p.screenshot({ path: `${OUT}/cliente-04-${t}.png`, fullPage: true })
        if (name === 'iphone') ok(await overflow(p) <= 1, `${name}: ${t} sem deslocamento horizontal`)
      }
      ok(p.errors.length === 0, `${name}: sem erros de página`, p.errors.join('|'))
      await ctx.close()
    }
  } catch (e) {
    ok(false, 'execução', e.stack)
  } finally {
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
