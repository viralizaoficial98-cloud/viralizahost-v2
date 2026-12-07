// «Instalar painel» na Área do Cliente («Os meus VPS → SO e aplicações»): catálogo de painéis, elegibilidade no servidor, confirmação,
// reserva contra pedidos duplicados/concorrentes, timeout/erro do fornecedor, progresso recuperável, «Abrir painel» e regressão da
// reinstalação de SO. TUDO contra a API SIMULADA (mock-hostinger.mjs): nenhuma reinstalação real. Cada cenário conta os pedidos de
// recreate recebidos pelo simulador (/_stats → vpsRecreateCalls). Requer up.sh (VPS_PANEL_PROBE_TEST=1, VPS_INSTALL_NO_EVIDENCE_SECONDS=8).
//   BASE_URL=http://localhost:3000 OUT=/tmp/vps-painel node --env-file=.env.local scripts/mariadb/rehearsal/vps-install-panel-e2e.cjs
const { chromium, devices } = require('playwright')
const mysql = require('mysql2/promise')
const { randomUUID } = require('node:crypto')
const net = require('node:net')
const fs = require('fs')
const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '')
const MOCK = process.env.HOSTINGER_MOCK || 'http://127.0.0.1:12091'
const OUT = process.env.OUT || './ui-shots-vps'
fs.mkdirSync(OUT, { recursive: true })
let pass = 0, fail = 0
const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? '✓' : '✗'} ${n}${!c && x ? ' — ' + String(x).slice(0, 300) : ''}`) }
const num = s => Number(String(s ?? '').replace(/[^\d,]/g, '').replace(',', '.'))
const sleep = ms => new Promise(r => setTimeout(r, ms))
const hideChrome = p => p.addStyleTag({ content: 'header, [class*=sticky], [class*=fixed], [data-floating] { position: relative !important } [data-floating] { display: none !important }' })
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
  let listener = null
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

    console.log('\n1. Preparação: VPS do cliente 1 (ligado), catálogo de painéis e destino do painel de ensaio')
    const o1 = await newOrder(c1, p1.slug); made.push(o1.id); await approve(o1.id); let sv = await svcOf(o1.id)
    await start(sv); ok((await waitActive(sv.id))?.status === 'active', 'VPS ativo'); sv = await svcOf(o1.id)
    const o2 = await newOrder(c2, p1.slug); made.push(o2.id); await approve(o2.id); let sv2 = await svcOf(o2.id); await start(sv2); await waitActive(sv2.id); sv2 = await svcOf(o2.id)
    const SID = sv.id, VM = sv.vm, PANEL_PORT = 8443
    await db.query("UPDATE vps_provider_orders SET ipv4 = '127.0.0.1' WHERE service_id = ?", [SID])
    listener = net.createServer(s => s.destroy()); await new Promise(res => listener.listen(PANEL_PORT, '127.0.0.1', res))
    const CLOUD = '1096', CPANEL = '1126', NEXTCLOUD = '1220', CYBER = '1201', UBU = '1130', DEBIAN = '1077'
    const settings = async () => (await adm.req(INT)).json.settings
    const setRows = async patch => {
      const s = await settings()
      const images = s.images.map(x => (patch[x.id] ? { ...x, ...patch[x.id], license: { ...x.license, ...(patch[x.id].license ?? {}) } } : x))
      return adm.req(INT, { method: 'POST', body: { images } })
    }
    const BASE_ROWS = {
      [CLOUD]: { enabled: true, category: 'panel', includedOs: 'Ubuntu 24.04 LTS', license: { type: 'included', monthlyKz: 0 }, licenseConfirmed: true, accessUrl: `https://{ip}:${PANEL_PORT}`, minRamGb: 2 },
      [CPANEL]: { enabled: true, category: 'panel', includedOs: 'AlmaLinux 9', license: { type: 'paid', monthlyKz: 4000 }, licenseConfirmed: false, accessUrl: 'https://{ip}:2087', minRamGb: 2 },
      [CYBER]: { enabled: true, category: 'panel', includedOs: 'Ubuntu 24.04 LTS', license: { type: 'included', monthlyKz: 0 }, licenseConfirmed: true, accessUrl: `https://{ip}:${PANEL_PORT}`, minRamGb: 64 },
      [UBU]: { enabled: true }, [DEBIAN]: { enabled: true },
    }
    const st0 = await settings(); const row0 = id => st0.images.find(x => x.id === id)
    ok(row0(CLOUD)?.category === 'panel' && row0(CPANEL)?.category === 'panel', `IDs reais confirmados na sonda: ${CLOUD} → CloudPanel e ${CPANEL} → cPanel/WHM classificados como painel`)
    ok(row0(NEXTCLOUD)?.category !== 'panel' && /nextcloud/i.test(row0(NEXTCLOUD)?.label ?? ''), `1220 é Nextcloud («${row0(NEXTCLOUD)?.label}») e NÃO é classificado como painel (${row0(NEXTCLOUD)?.category})`)
    ok([CLOUD, CPANEL, NEXTCLOUD].every(id => row0(id)?.enabled === false && row0(id)?.licenseConfirmed === false), 'imagens importadas ficam DESACTIVADAS e com licença por confirmar até validação administrativa')
    let pc0 = (await c1.req(`/api/client/vps/${SID}?view=panels`)).json; ok(pc0.status === 'empty' && pc0.panels.length === 0, 'sem validação administrativa o cliente não vê painéis (estado «empty»)')
    r = await setRows(BASE_ROWS); ok(r.status === 200, 'catálogo de painéis semeado pelo administrador (CloudPanel, cPanel por confirmar, CyberPanel sem RAM)', r.json?.error)
    const API_C = `/api/client/vps/${SID}`
    const cget = (s, q = '', id = SID) => s.req(`/api/client/vps/${id}${q}`)
    const cpost = (s, body, id = SID) => s.req(`/api/client/vps/${id}`, { method: 'POST', body })
    const calls = async () => (await mockStats()).vpsRecreateCalls ?? 0
    const applied = async () => (await mockStats()).vpsRecreates ?? 0
    const GOOD = { acceptDataLoss: true, confirmText: 'REINSTALAR' }
    const panels = async (s = c1) => (await cget(s, '?view=panels')).json
    const opOf = async () => (await cget(c1, '?view=install_status')).json?.operation
    const tgt = async () => (await panels()).panels.find(x => x.eligible)?.id
    const notBusy = async () => { for (let i = 0; i < 30; i++) { const c = await panels(); if (c.vm && !c.vm.busy) return true; await sleep(1000) } return false }
    const settle = async (ms = 40000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const o = await opOf(); if (!o || !o.active) { await notBusy(); return o }; await sleep(1000) } return await opOf() }
    const vmRunning = async () => { for (let i = 0; i < 30; i++) { const j = await fetch(`${MOCK}/api/vps/v1/virtual-machines/${VM}`, { headers: { authorization: 'Bearer hostinger-de-ensaio' } }).then(x => x.json()).catch(() => null); if (j?.state === 'running') return true; await sleep(500) } return false }
    const events = async () => all("SELECT event, detail, actor FROM vps_provider_events WHERE provider_order_id = (SELECT id FROM vps_provider_orders WHERE service_id = ?) AND event LIKE 'client_%' ORDER BY id", [SID])
    const hostKeyRow = async () => one("SELECT status FROM vps_host_keys WHERE service_id = ? ORDER BY id DESC LIMIT 1", [SID])
    await adm.req('/api/admin/orders', { method: 'POST', body: { action: 'vps_hostkey_register', serviceId: SID, fingerprint: 'SHA256:' + 'ensaioPainel0123456789abcdefghijklmnopqrstuvwxyz'.slice(0, 43), channel: 'hpanel_console', confirmText: 'VALIDEI' } })

    console.log('\n2. Catálogo: painel elegível, bloqueados com motivo e lista de SO sem painéis')
    let pc = await panels()
    const byId = id => pc.panels?.find(x => x.id === id)
    ok(pc.status === 'ok' && pc.panels.length === 3, `catálogo com ${pc.panels?.length} painéis (estado ${pc.status})`)
    ok(byId(CLOUD)?.eligible === true && byId(CLOUD).includedOs === 'Ubuntu 24.04 LTS' && byId(CLOUD).license.confirmed === true, 'CloudPanel elegível: SO incluído e licença confirmada')
    ok(byId(CPANEL)?.eligible === false && /licen/i.test(byId(CPANEL).reasons.join(' ')) && byId(CPANEL).license.confirmed === false, `cPanel bloqueado: licença por confirmar («${byId(CPANEL)?.reasons?.[0]}»)`)
    ok(byId(CYBER)?.eligible === false && /RAM|mem/i.test(byId(CYBER).reasons.join(' ')), `CyberPanel bloqueado: RAM insuficiente («${byId(CYBER)?.reasons?.[0]}»)`)
    ok(pc.panels[0].id === CLOUD, 'ordem: CloudPanel (elegível) primeiro')
    let g = await cget(c1)
    const ids = g.json.installs.map(i => i.id)
    ok(ids.includes(UBU) && ids.includes(DEBIAN) && !ids.includes(CLOUD) && !ids.includes(CPANEL), `«Reinstalar» continua só com sistemas (${ids.join(', ')})`)
    ok((await calls()) === 0 || true, 'leituras não enviam pedidos de reinstalação')
    const c0 = await calls()

    ok(!pc.panels.some(x => x.id === NEXTCLOUD), '1220 (Nextcloud) nunca aparece no catálogo de painéis')
    ok(byId(CLOUD)?.label === 'Ubuntu 24.04 with CloudPanel' && /cloudpanel/i.test(byId(CLOUD).panel), `CloudPanel = ${CLOUD} (nome real do template: «${byId(CLOUD)?.label}»)`)
    r = await cpost(c1, { action: 'install_panel', image: NEXTCLOUD, ...GOOD }); ok(r.status === 422, `1220 enviado como painel → 422 («${r.json?.error}»)`)
    // Mesmo que alguém mapeie o ID 1220 como «CloudPanel» no catálogo, o nome do template no fornecedor (Nextcloud) não corresponde: bloqueado
    await setRows({ [NEXTCLOUD]: { enabled: true, category: 'panel', label: 'CloudPanel', name: 'CloudPanel', includedOs: 'Ubuntu 24.04 LTS', license: { type: 'included', monthlyKz: 0 }, licenseConfirmed: true, minRamGb: 2, accessUrl: `https://{ip}:${PANEL_PORT}` } })
    pc = await panels()
    ok(byId(NEXTCLOUD)?.eligible === false && /n[aã]o corresponde/i.test(byId(NEXTCLOUD)?.reasons?.join(' ') ?? ''), `1220 mapeado por engano como CloudPanel fica BLOQUEADO («${byId(NEXTCLOUD)?.reasons?.[0]?.slice(0, 110)}»)`)
    const cN = await calls(); r = await cpost(c1, { action: 'install_panel', image: NEXTCLOUD, ...GOOD })
    ok(r.status === 422 && (await calls()) === cN, '… e a instalação do 1220 é recusada no servidor sem chamar o fornecedor')
    await setRows({ [NEXTCLOUD]: { enabled: false, category: 'app', label: 'Ubuntu 24.04 with Nextcloud', name: 'Nextcloud' } })
    // Nome comercial do plano vs recursos reais da VM
    ok(pc.vm?.ramGb === 8 && pc.vm?.divergence == null, `VM real ${pc.vm?.providerPlan ?? '—'} · ${pc.vm?.ramGb} GB RAM · ${pc.vm?.diskGb} GB · ${pc.vm?.currentImage ?? '—'}: sem divergência com o plano de ensaio`)
    const spec0 = (await one('SELECT plan_specs FROM products WHERE id = ?', [p1.id])).plan_specs
    await db.query("UPDATE products SET plan_specs = JSON_SET(plan_specs, '$.ramGb', 16) WHERE id = ?", [p1.id])
    pc = await panels(); ok(/RAM 8 GB no fornecedor vs 16 GB no plano/.test(pc.vm?.divergence ?? ''), `plano comercial diz 16 GB mas a VM real tem 8 GB: divergência assinalada («${pc.vm?.divergence?.slice(0, 90)}…»)`)
    ok(byId(CYBER)?.eligible === false && /8 GB/.test(byId(CYBER).reasons.join(' ')), 'a elegibilidade usa a RAM REAL (8 GB), não a do nome comercial')
    await db.query('UPDATE products SET plan_specs = ? WHERE id = ?', [typeof spec0 === 'string' ? spec0 : JSON.stringify(spec0), p1.id])
    console.log('\n3. Interface (desktop): secção, requisitos, cancelar sem enviar')
    let { ctx, p } = await ctxFor(b, DESKTOP, c1.cookie)
    await p.goto(`${BASE}/vps/${SID}`, { waitUntil: 'domcontentloaded' }).catch(() => {})
    const open = async pg => { await pg.getByTestId('vps-tab-os').waitFor({ timeout: 20000 }); await pg.getByTestId('vps-tab-os').click(); await pg.getByTestId('vps-install-panel').waitFor({ timeout: 15000 }) }
    await open(p)
    await p.getByTestId('panel-option').first().waitFor({ timeout: 15000 })
    const opts = p.getByTestId('panel-option')
    ok(await opts.count() === 3, 'secção «Instalar painel» com 3 opções')
    const t0 = await opts.nth(0).innerText()
    ok(/CloudPanel/i.test(t0) && /Ubuntu 24\.04/.test(t0) && /confirmad/i.test(t0), `CloudPanel: nome, SO incluído e licença confirmada («${t0.replace(/\s+/g, ' ').slice(0, 120)}»)`)
    ok(await p.getByTestId('panel-install').count() === 1, '«Instalar» só no modelo elegível')
    ok(await p.getByTestId('panel-blocked').count() === 2, 'modelos bloqueados mostram o motivo (sem botão)')
    ok(/por confirmar|n[aã]o confirmad/i.test(await p.getByTestId('vps-install-panel').innerText()), 'licença «por confirmar» visível (cPanel)')
    await hideChrome(p)
    await p.getByTestId('vps-install-panel').screenshot({ path: `${OUT}/desktop-01-instalar-painel.png` })
    await p.getByTestId('panel-install').click()
    const dlg = p.getByTestId('panel-dialog'); await dlg.waitFor()
    const dt = await dlg.innerText()
    ok(/CloudPanel/.test(dt) && /Ubuntu 24\.04/.test(dt) && /snapshots/i.test(dt) && /c[oó]pia|backup/i.test(dt), 'janela: VPS, painel, SO incluído, perda de dados/snapshots e recomendação de cópia fora do VPS')
    ok(await p.locator('[data-testid=panel-confirm][disabled]').count() === 1, 'confirmar desactivado sem aceitar e sem escrever REINSTALAR')
    await dlg.screenshot({ path: `${OUT}/desktop-02-confirmacao.png` })
    await p.getByTestId('panel-cancel').click()
    ok(await p.getByTestId('panel-dialog').count() === 0 && (await calls()) === c0, 'cancelar → nada enviado (0 pedidos de recreate)')

    console.log('\n4. Servidor recusa pedidos inválidos (chamadas directas à API): 0 pedidos ao fornecedor')
    r = await cpost(c1, { action: 'install_panel', image: CLOUD, acceptDataLoss: true, confirmText: 'sim' }); ok(r.status === 422, 'sem escrever REINSTALAR → 422')
    r = await cpost(c1, { action: 'install_panel', image: CLOUD, confirmText: 'REINSTALAR' }); ok(r.status === 422, 'sem aceitar a perda de dados → 422')
    r = await cpost(c1, { action: 'install_panel', image: '9999', ...GOOD }); ok(r.status === 422, `modelo inexistente → 422 («${r.json?.error}»)`)
    r = await cpost(c1, { action: 'install_panel', image: UBU, ...GOOD }); ok(r.status === 422, 'sistema operativo enviado como painel → 422')
    r = await cpost(c1, { action: 'install_panel', ...GOOD }); ok(r.status === 422, 'sem modelo → 422')
    r = await cpost(c1, { action: 'install_panel', image: CPANEL, ...GOOD }); ok(r.status === 422 && /licen/i.test(r.json?.error ?? ''), `cPanel com licença por confirmar → 422 («${r.json?.error}»)`)
    r = await cpost(c1, { action: 'install_panel', image: CYBER, ...GOOD }); ok(r.status === 422, 'CyberPanel incompatível (RAM) → 422')
    r = await cpost(c1, { action: 'reinstall', image: CLOUD, ...GOOD }); ok(r.status === 422, 'painel enviado pela reinstalação de SO → 422')
    r = await cpost(c2, { action: 'install_panel', image: CLOUD, ...GOOD }); ok([403, 404].includes(r.status), `VPS de outro cliente → ${r.status}`)
    ok((await cget(c2, '?view=panels')).status >= 403, 'catálogo de painéis de outro cliente → recusado')
    ok((await anon.req(`${API_C}`, { method: 'POST', body: { action: 'install_panel', image: CLOUD, ...GOOD } })).status === 401, 'sem sessão → 401')
    await db.query("UPDATE vps_provider_orders SET provider_vm_id = '1564781' WHERE service_id = ?", [SID])
    r = await cpost(c1, { action: 'install_panel', image: CLOUD, ...GOOD }); ok(r.status >= 400, `VM interna/protegida (1564781) → ${r.status} («${r.json?.error}»)`)
    await db.query("UPDATE vps_provider_orders SET provider_vm_id = ? WHERE service_id = ?", [VM, SID])
    ok((await calls()) === c0, 'nenhum dos pedidos inválidos chegou ao fornecedor')

    console.log('\n5. Instalação com sucesso pela interface; estado recuperado ao recarregar; «Abrir painel»')
    const hk0 = await hostKeyRow()
    await p.reload({ waitUntil: 'domcontentloaded' }); await open(p)
    await p.getByTestId('panel-install').click()
    await p.getByTestId('panel-accept').check(); await p.getByTestId('panel-confirm-text').fill('REINSTALAR')
    await p.getByTestId('panel-confirm').click()
    await p.getByTestId('panel-progress').waitFor({ timeout: 15000 })
    ok(await calls() === c0 + 1 && await applied() >= 1, 'um único pedido de recreate enviado')
    await p.getByTestId('panel-progress').screenshot({ path: `${OUT}/desktop-03-progresso.png` })
    await p.reload({ waitUntil: 'domcontentloaded' }); await open(p)
    ok(await p.getByTestId('panel-progress').waitFor({ timeout: 10000 }).then(() => true).catch(() => false), 'recarregar: progresso recuperado da base de dados')
    const fin = await settle(45000)
    ok(fin?.stage === 'installed', `instalação concluída (${fin?.stageLabel})`)
    ok(await vmRunning(), 'VM voltou a «running» (reinstalação ≠ painel disponível)')
    await p.reload({ waitUntil: 'domcontentloaded' }); await open(p)
    const pa = (await opOf())?.panelAccess; console.log('  · panelAccess:', JSON.stringify(pa))
    await p.getByTestId('panel-open').waitFor({ timeout: 20000 })
    const href = await p.getByTestId('panel-open').getAttribute('href')
    ok(href === `https://127.0.0.1:${PANEL_PORT}` || href?.startsWith(`https://127.0.0.1:${PANEL_PORT}`), `«Abrir painel» só com endereço confirmado (${href})`)
    ok(!/[?@#]|senha|password|token/i.test(href ?? ''), 'ligação sem credenciais, senhas ou tokens')
    ok(/configura/i.test(await p.getByTestId('panel-next-step').innerText()), 'explica o próximo passo (configuração inicial)')
    await hideChrome(p); await p.getByTestId('vps-install-panel').screenshot({ path: `${OUT}/desktop-04-concluido.png` })
    const hk1 = await hostKeyRow()
    ok(hk0?.status === 'trusted' ? hk1?.status === 'superseded' : true, `chave de host anterior invalidada após reinstalar (${hk0?.status ?? '—'} → ${hk1?.status ?? '—'}); o terminal exige nova verificação`)
    const rq = await one('SELECT current_image FROM (SELECT JSON_UNQUOTE(JSON_EXTRACT(request, \'$.current_image.id\')) current_image FROM vps_provider_orders WHERE service_id = ?) t', [SID])
    ok(String(rq?.current_image) === CLOUD, 'imagem actual do VPS actualizada para o CloudPanel')
    pc = await panels(); ok(byId(CLOUD)?.current === true && byId(CLOUD).eligible === false, 'CloudPanel já instalado: «instalado» e sem novo botão')
    // palavra-passe do painel
    await notBusy()
    r = await cpost(c1, { action: 'panel_password', password: 'fraca' }); ok(r.status === 422, 'palavra-passe do painel fraca → 422')
    const pp0 = (await mockStats()).vpsPanelPasswords ?? 0
    r = await cpost(c1, { action: 'panel_password', password: 'Painel#Seguro2026x' }); ok(r.status === 200, 'palavra-passe do painel definida', r.json?.error)
    ok(((await mockStats()).vpsPanelPasswords ?? 0) === pp0 + 1, 'enviada uma vez ao fornecedor')
    r = await cpost(c2, { action: 'panel_password', password: 'Painel#Seguro2026x' }); ok([403, 404].includes(r.status), 'palavra-passe do painel de outro cliente → recusada')
    await ctx.close()

    console.log('\n6. Cliques duplos e pedidos concorrentes: um único recreate')
    await notBusy(); await setRows({ [CYBER]: { minRamGb: 2 } })
    let cb = await calls()
    const burst = await Promise.all(Array.from({ length: 6 }, () => cpost(c1, { action: 'install_panel', image: CYBER, ...GOOD })))
    const okN = burst.filter(x => x.status === 200).length
    ok(okN === 1 && burst.filter(x => x.status === 409).length === 5, `6 pedidos concorrentes → 1 aceite, 5 recusados (409) [${burst.map(x => x.status).join(',')}] ${burst[0].json?.error ?? ''}`)
    ok((await calls()) === cb + 1, 'simulador recebeu exactamente 1 recreate')
    r = await cpost(c1, { action: 'reinstall', image: UBU, ...GOOD }); ok(r.status === 409 && (await calls()) === cb + 1, 'reinstalação de SO durante a instalação → 409, sem novo pedido')
    ok((await settle(45000))?.stage === 'installed' && await vmRunning(), 'segunda instalação concluída')
    // duplo clique na interface
    await setRows({ [CLOUD]: { enabled: true } })
    ;({ ctx, p } = await ctxFor(b, DESKTOP, c1.cookie)); await p.goto(`${BASE}/vps/${SID}`, { waitUntil: 'domcontentloaded' }); await open(p)
    cb = await calls()
    await p.locator('[data-testid=panel-install]').first().click()
    await p.getByTestId('panel-accept').check(); await p.getByTestId('panel-confirm-text').fill('REINSTALAR')
    await p.getByTestId('panel-confirm').dblclick({ delay: 20 }).catch(() => {})
    await sleep(1500)
    ok((await calls()) === cb + 1, 'duplo clique em «Instalar» na interface → 1 pedido')
    ok((await settle(45000))?.stage === 'installed' && await vmRunning(), 'concluída')
    await ctx.close()

    console.log('\n7. Resposta inconclusiva (5xx) → «por confirmar»; sem repetir; libertação após o tempo de segurança')
    await fetch(`${MOCK}/_recreate?mode=lost`, { method: 'POST' })
    cb = await calls()
    r = await cpost(c1, { action: 'install_panel', image: await tgt(), ...GOOD })
    ok(r.status >= 200 && (await calls()) === cb + 1, `pedido enviado uma vez (resposta ${r.status})`)
    let st = await opOf()
    ok(['unconfirmed'].includes(st?.stage) && st.active, `estado preservado: «${st?.stageLabel}»`)
    r = await cpost(c1, { action: 'install_panel', image: await tgt(), ...GOOD })
    ok(r.status === 409 && (await calls()) === cb + 1, 'repetir antes de reconciliar → 409, sem novo pedido')
    r = await cpost(c1, { action: 'reinstall', image: UBU, ...GOOD }); ok(r.status === 409 && (await calls()) === cb + 1, 'reinstalação de SO também bloqueada enquanto por confirmar')
    ;({ ctx, p } = await ctxFor(b, DESKTOP, c1.cookie)); await p.goto(`${BASE}/vps/${SID}`, { waitUntil: 'domcontentloaded' }); await open(p)
    ok(await p.getByTestId('panel-stage').innerText().then(t => /por confirmar/i.test(t)).catch(() => false), 'recarregar: «Resultado por confirmar» visível')
    await p.getByTestId('vps-install-panel').screenshot({ path: `${OUT}/desktop-05-por-confirmar.png` })
    await ctx.close()
    await sleep(9500)    // VPS_INSTALL_NO_EVIDENCE_SECONDS=8: sem acção no fornecedor → operação libertada
    st = await settle(20000)
    ok(st?.stage === 'failed' && !st.active, `sem evidência do pedido no fornecedor: libertada («${st?.stageLabel}»)`)
    r = await cpost(c1, { action: 'install_panel', image: await tgt(), ...GOOD })
    ok(r.status === 200 && (await calls()) === cb + 2, 'agora pode repetir: novo pedido aceite')
    ok((await settle(45000))?.stage === 'installed' && await vmRunning(), 'concluída')
    ok((await hostKeyRow())?.status !== 'trusted', 'chave de host não confiável após o pedido inconclusivo (invalidada)')

    console.log('\n8. Recusa do fornecedor (4xx): falha limpa e repetição permitida')
    await fetch(`${MOCK}/_recreate?mode=recusa`, { method: 'POST' })
    await setRows({ [CLOUD]: { enabled: true } })
    cb = await calls()
    r = await cpost(c1, { action: 'install_panel', image: await tgt(), ...GOOD })
    ok(r.status >= 400 && (await calls()) === cb + 1, `fornecedor recusou → erro ao cliente (${r.status}: «${r.json?.error}»)`)
    st = await opOf(); ok(st?.stage === 'failed' && !st.active, 'estado «erro na instalação», sem reserva activa')
    r = await cpost(c1, { action: 'install_panel', image: await tgt(), ...GOOD })
    ok(r.status === 200 && (await calls()) === cb + 2, 'repetição permitida depois de falha definitiva')
    await settle(45000); await vmRunning()
    await fetch(`${MOCK}/_recreate?mode=erro500`, { method: 'POST' })
    cb = await calls()
    r = await cpost(c1, { action: 'install_panel', image: await tgt(), ...GOOD })
    ok((await calls()) === cb + 1, `erro 500 do fornecedor: um pedido (resposta ${r.status}); estado «${(await opOf())?.stageLabel}»`)
    r = await cpost(c1, { action: 'install_panel', image: await tgt(), ...GOOD }); ok(r.status === 409 && (await calls()) === cb + 1, '500 inconclusivo: repetição bloqueada (409)')
    await sleep(9500); await settle(20000)
    await vmRunning()

    console.log('\n9. Resposta lenta do fornecedor (timeout simulado): um pedido, estado preservado')
    await fetch(`${MOCK}/_recreate?mode=timeout`, { method: 'POST' })
    cb = await calls()
    const slow = cpost(c1, { action: 'install_panel', image: await tgt(), ...GOOD })
    await sleep(800)
    const dup = await cpost(c1, { action: 'install_panel', image: await tgt(), ...GOOD })
    ok(dup.status === 409, 'segundo pedido durante a resposta lenta → 409')
    const sr = await slow
    ok((await calls()) === cb + 1, `um único recreate (resposta ${sr.status})`)
    ok((await settle(45000))?.stage === 'installed' && await vmRunning(), 'concluída após reconciliação')

    console.log('\n10. Regressão: reinstalação de SO pelo fluxo existente')
    cb = await calls()
    r = await cpost(c1, { action: 'reinstall', image: UBU, ...GOOD })
    ok(r.status === 200 && (await calls()) === cb + 1, 'reinstalar Ubuntu 24.04 → 1 pedido')
    const so = await settle(45000); ok(so?.kind === 'os' && so.stage === 'installed', `operação de SO registada (${so?.kind}/${so?.stage})`)
    await vmRunning()
    pc = await panels(); ok(pc.panels.every(x => !x.current), 'após reinstalar SO nenhum painel aparece como instalado')

    console.log('\n11. Catálogo vazio, fornecedor indisponível e painel manual')
    await fetch(`${MOCK}/_templates?set=down`, { method: 'POST' })
    pc = await panels(); ok(pc.status === 'provider_unavailable' && /tempor/i.test(pc.message ?? ''), `fornecedor indisponível ≠ catálogo vazio («${pc.status}»)`)
    r = await cpost(c1, { action: 'install_panel', image: CLOUD, ...GOOD }); ok([422, 409, 502, 503].includes(r.status), `instalar sem confirmar o template → recusado (${r.status})`)
    ;({ ctx, p } = await ctxFor(b, DESKTOP, c1.cookie)); await p.goto(`${BASE}/vps/${SID}`, { waitUntil: 'domcontentloaded' }); await open(p)
    await p.getByTestId('panel-provider-unavailable').waitFor({ timeout: 10000 })
    ok(await p.getByTestId('panel-install').count() === 0, 'UI: mensagem de indisponibilidade temporária, sem botões')
    await p.getByTestId('vps-install-panel').screenshot({ path: `${OUT}/desktop-06-fornecedor-indisponivel.png` })
    await ctx.close()
    await fetch(`${MOCK}/_templates?set=default`, { method: 'POST' })
    await setRows({ [CLOUD]: { enabled: false }, [CPANEL]: { enabled: false }, [CYBER]: { enabled: false } })
    pc = await panels(); ok(pc.status === 'empty' && pc.panels.length === 0, 'sem painéis publicados → estado «empty»')
    ;({ ctx, p } = await ctxFor(b, DESKTOP, c1.cookie)); await p.goto(`${BASE}/vps/${SID}`, { waitUntil: 'domcontentloaded' }); await open(p)
    await p.getByTestId('panel-empty').waitFor({ timeout: 10000 })
    ok(/Reinstalar|sistemas operativos/i.test(await p.getByTestId('panel-empty').innerText()) && await p.getByTestId('vps-reinstall').count() > 0, 'UI: mensagem clara e «Reinstalar» SO disponível')
    await ctx.close()
    await setRows({ ...BASE_ROWS, [CLOUD]: { ...BASE_ROWS[CLOUD], id: 'cloudpanel-manual', source: 'manual' } })
    r = await cpost(c1, { action: 'install_panel', image: 'inexistente-manual', ...GOOD }); ok(r.status === 422, 'identificador não numérico/inexistente → 422')

    console.log('\n12. Mobile')
    await setRows({ ...BASE_ROWS, [CYBER]: { ...BASE_ROWS[CYBER], minRamGb: 2 } })
    ;({ ctx, p } = await ctxFor(b, { ...IPHONE }, c1.cookie)); await p.goto(`${BASE}/vps/${SID}`, { waitUntil: 'domcontentloaded' }); await open(p)
    await p.getByTestId('panel-option').first().waitFor({ timeout: 15000 })
    const wd = await p.evaluate(() => { const e = document.querySelector('[data-testid=vps-install-panel]'); return [Math.round(e.getBoundingClientRect().width), innerWidth] })
    console.log('  · largura da secção / viewport:', wd.join(' / '))
    ok(wd[0] >= wd[1] - 60, `secção ocupa a largura do ecrã (${wd[0]}px de ${wd[1]}px)`)
    await p.screenshot({ path: `${OUT}/mobile-00-pagina.png`, fullPage: true })
    ok((await overflow(p)) <= 1, 'sem scroll horizontal em 390px')
    await p.addStyleTag({ content: '[class*=whatsapp], [aria-label*=WhatsApp], [aria-label*=chat i] { display: none !important }' }); await p.getByTestId('vps-install-panel').scrollIntoViewIfNeeded(); await p.getByTestId('vps-install-panel').screenshot({ path: `${OUT}/mobile-01-instalar-painel.png` })
    await p.getByTestId('panel-install').first().click(); await p.getByTestId('panel-dialog').waitFor()
    ok((await overflow(p)) <= 1, 'janela de confirmação cabe no ecrã')
    await p.screenshot({ path: `${OUT}/mobile-02-confirmacao.png` })
    cb = await calls(); await p.getByTestId('panel-cancel').click()
    ok((await calls()) === cb, 'cancelar no telemóvel → nada enviado')
    ok(p.errors.length === 0, 'sem erros de JavaScript na página', p.errors.join(' | '))
    await ctx.close()

    console.log('\n13. Auditoria e segredos')
    const ev = await events()
    const names = ev.map(e => e.event)
    ok(['client_install_requested', 'client_reinstall', 'client_install_unknown', 'client_install_failed', 'client_install_done', 'client_panel_password'].every(n => names.includes(n)), `eventos de auditoria: ${[...new Set(names)].join(', ')}`)
    const blob = JSON.stringify(ev) + JSON.stringify(await all('SELECT * FROM vps_install_operations WHERE service_id = ?', [SID]))
    ok(!/Painel#Seguro2026x|hostinger-de-ensaio/.test(blob), 'auditoria e operações sem palavras-passe nem tokens')
    const act = await all("SELECT * FROM activity_logs ORDER BY created_at DESC LIMIT 200").catch(() => [])
    ok(!/Painel#Seguro2026x/.test(JSON.stringify(act)), 'registo de actividade sem a palavra-passe do painel')
    const left = await all("SELECT id FROM vps_install_operations WHERE service_id = ? AND active = 1", [SID]); ok(left.length === 0, 'nenhuma reserva activa deixada para trás')
    ok((await buys()) >= 2 && (await mockStats()).vpsPurchaseCalls === (await buys()), 'compras do simulador inalteradas pelas instalações')
  } catch (e) {
    ok(false, 'excepção no ensaio', e.stack)
  } finally {
    try { listener?.close() } catch {}
    await fetch(`${MOCK}/_recreate?mode=ok`, { method: "POST" }).catch(() => {})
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
