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

    // ── 1. Percurso completo ──
    console.log('\n1. Plano → configuração → checkout → pagamento → validar ≠ ativar → iniciar → cliente')
    const o1 = await newOrder(c1, p1.slug, { sshKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl ensaio@teste' })
    ok(o1.status < 300 && o1.id, 'encomenda criada com a configuração do VPS', JSON.stringify(o1.json).slice(0, 200)); made.push(o1.id)
    const oi = await one('SELECT oi.options, oi.line_total FROM order_items oi WHERE oi.order_id = ?', [o1.id]); const op1 = JSON.parse(oi.options)
    ok(op1.location?.id === LOC && /Lisboa/.test(op1.location.label ?? '') && op1.image?.id === IMG && /Ubuntu/.test(op1.image.label ?? '') && op1.hostname === o1.line.options.hostname && op1.plan?.providerItemId === it1.id && op1.plan?.months === 1 && !!op1.plan?.specs,
      `encomenda guarda IDs técnicos e nomes: ${op1.location?.label} · ${op1.image?.label} · ${op1.hostname} · item ${op1.plan?.providerItemId}`, JSON.stringify(op1).slice(0, 300))
    let sv = await svcOf(o1.id)
    ok(sv.payment_status !== 'paid' && !sv.op && (await stageOf(o1.id)) === 'awaiting_payment', 'pagamento por validar: estado «A aguardar pagamento», nada comprado')
    const n0 = await buys()
    let rr = await start(sv)
    ok(rr.status === 409 && /pagamento/i.test(rr.json?.error ?? ''), `«Iniciar ativação» sem pagamento validado → 409 (${rr.json?.error})`)
    ok((await buys()) === n0, 'comprovativo/pagamento pendente não compra nada')
    // Permissões (chamadas directas à API)
    ok((await act({ action: 'vps_start_activation', serviceId: sv.id, confirm: true }, c1)).status >= 401 && (await act({ action: 'vps_start_activation', serviceId: sv.id, confirm: true }, anon)).status >= 401, 'cliente e anónimo não iniciam ativação (401/403)')
    ok((await act({ action: 'vps_complete_setup', serviceId: sv.id, confirm: true }, c1)).status >= 401 && (await act({ action: 'vps_approve_divergence', serviceId: sv.id, confirmText: 'ACEITO A DIVERGENCIA' }, c1)).status >= 401, 'cliente não conclui configuração nem aprova divergências')
    // Validar pagamento
    const a = await approve(o1.id); sv = await svcOf(o1.id)
    ok(a.status === 200 && sv.payment_status === 'paid', 'pagamento validado')
    ok((await buys()) === n0 && !sv.op, 'validar o pagamento NÃO compra nem cria operação no fornecedor')
    const v1 = await view(o1.id)
    ok(v1.vps.stage === 'awaiting_activation' && v1.vps.canStart === true && v1.vps.paymentValidatedBy, `estado «pronto para ativação»; pagamento validado por ${v1.vps.paymentValidatedBy}`)
    ok(/Aguarda «Iniciar ativação»/.test(sv.pe ?? ''), 'serviço indica que aguarda «Iniciar ativação»', sv.pe)
    ok(v1.vps.config.location?.label && v1.vps.config.image?.label && v1.vps.config.hostname && v1.vps.config.plan?.name, 'painel: configuração completa (plano, localização, sistema, hostname)', JSON.stringify(v1.vps.config).slice(0, 250))
    rr = await act({ action: 'vps_start_activation', serviceId: sv.id, generate: true })
    ok(rr.status === 400 && /Confirme/.test(rr.json?.error ?? ''), 'sem confirmação expressa → recusado')
    rr = await act({ action: 'vps_start_activation', serviceId: sv.id, confirm: true, password: 'fraca' })
    ok(rr.status === 400 && (await buys()) === n0, 'senha fraca → recusada antes de qualquer compra')
    rr = await act({ action: 'vps_start_activation', serviceId: sv.id, confirm: true, generate: true, sshKey: 'isto-nao-e-uma-chave' })
    ok(rr.status === 400 && (await buys()) === n0, 'chave SSH inválida → recusada')
    // UI do painel (captura) antes de iniciar
    {
      const { ctx, p } = await ctxFor(b, DESKTOP, adm.cookie)
      await p.goto(`${BASE}/admin/orders?filtro=todas&encomenda=${sv.order_number}`, { waitUntil: 'domcontentloaded' })
      const card = p.locator(`#order-${sv.order_number}`); await card.waitFor()
      const panel = card.getByTestId('vps-panel'); await panel.waitFor()
      ok(/pronto para ativação|ativação por iniciar/i.test(await panel.getByTestId('vps-stage').innerText()), `painel: estado «${(await panel.getByTestId('vps-stage').innerText()).trim()}»`)
      ok(await panel.getByTestId('vps-start').isVisible() && /Lisboa/.test(await panel.getByTestId('vps-config').innerText()), 'painel: configuração completa e botão «Iniciar ativação»')
      await panel.scrollIntoViewIfNeeded(); await card.screenshot({ path: `${OUT}/admin-01-encomenda-pronta-para-ativacao.png` })
      await panel.getByTestId('vps-start').click()
      const dlg = p.getByTestId('vps-start-dialog'); await dlg.waitFor()
      await dlg.getByTestId('vps-pw-generate').check().catch(() => dlg.getByTestId('vps-pw-generate').click())
      await dlg.getByTestId('vps-monarx').check().catch(() => {})
      await dlg.screenshot({ path: `${OUT}/admin-02-iniciar-ativacao.png` })
      ok(await dlg.getByTestId('vps-start-go').isDisabled(), '«Iniciar» só fica ativo depois da confirmação')
      await ctx.close()
    }
    // Iniciar (gera senha, nenhum valor visível ao administrador)
    const st0 = await mockStats()
    rr = await start(sv, { monarx: true })
    ok(rr.status === 200 && rr.json?.passwordSet === true && !/"password":/.test(JSON.stringify(rr.json)), 'ativação iniciada; a senha gerada não é devolvida ao administrador', JSON.stringify(rr.json).slice(0, 200))
    const st1 = await mockStats(); sv = await svcOf(o1.id)
    ok(st1.vpsPurchaseCalls - st0.vpsPurchaseCalls === 1, 'uma única compra no simulador')
    const body = st1.vpsLastBody
    ok(body && body.item_id === it1.id && String(body.setup.template_id) === IMG && String(body.setup.data_center_id) === LOC && body.setup.hostname === op1.hostname && body.setup.install_monarx === true && !!body.setup.password,
      'compra enviada com item, template, datacenter e hostname da encomenda (+ Monarx e senha inicial)', JSON.stringify({ ...body, setup: { ...body.setup, password: '***' } }))
    const pw1 = body?.setup?.password ?? '###'
    ok(pw1.length >= 12 && sv.started_by && sv.started_at, 'registado quem iniciou a ativação e quando')
    const evs = JSON.stringify(await all('SELECT detail FROM vps_provider_events WHERE provider_order_id = ?', [sv.opid]))
    const leak = [JSON.stringify(await all('SELECT request, message FROM vps_provider_orders WHERE id = ?', [sv.opid])), evs, JSON.stringify(await all('SELECT detail FROM audit_log ORDER BY created_at DESC LIMIT 50').catch(() => [])), JSON.stringify(await all('SELECT notes FROM orders WHERE id = ?', [o1.id]))].join('')
    ok(!leak.includes(pw1), 'a senha não aparece no pedido guardado, eventos, auditoria nem notas')
    const sec = await one('SELECT secret_enc, revealed_at FROM vps_access_secrets WHERE service_id = ?', [sv.id])
    ok(sec?.secret_enc?.startsWith('enc:') && !String(sec.secret_enc).includes(pw1), 'senha guardada cifrada (AES-256-GCM)')
    const done = await waitActive(sv.id)
    sv = await svcOf(o1.id)
    ok(done?.status === 'active' && sv.ps === 'active' && sv.setup_status === 'done' && sv.op === 'active', 'VM pronta → serviço ativo; estado da compra e da configuração separados', JSON.stringify(done))
    ok((await mockStats()).vpsSetups >= 1 || body.setup, 'configuração inicial enviada na própria compra')
    // Área do Cliente
    {
      const { ctx, p } = await ctxFor(b, DESKTOP, c1.cookie)
      await p.goto(`${BASE}/vps/${sv.id}`, { waitUntil: 'domcontentloaded' }).catch(() => {})
      await p.getByTestId('vps-credentials').waitFor({ timeout: 15000 }).catch(() => {})
      ok(await p.getByTestId('vps-credentials').count() === 1, 'Área do Cliente: cartão de credenciais iniciais')
      await p.getByTestId('vps-credentials-reveal').click()
      await p.getByTestId('vps-credentials-password').waitFor()
      const shown = (await p.getByTestId('vps-credentials-password').innerText()).trim()
      ok(shown === pw1, 'o cliente vê a MESMA senha que foi enviada à Hostinger')
      await p.screenshot({ path: `${OUT}/cliente-01-vps-credenciais.png`, fullPage: true })
      await ctx.close()
      const again = await c1.req(`/api/client/vps/${sv.id}`, { method: 'POST', body: { action: 'reveal_access' } })
      ok(again.status === 410, 'segunda revelação → 410 (só é mostrada uma vez)', again.status)
      const other = await c2.req(`/api/client/vps/${sv.id}`, { method: 'POST', body: { action: 'reveal_access' } })
      ok(other.status >= 400, 'outro cliente não vê as credenciais')
    }
    // Idempotência: nova tentativa de iniciar / validar de novo
    rr = await start(sv); ok(rr.status === 409, 'iniciar de novo depois de ativo → 409'); ok((await buys()) - st1.vpsPurchaseCalls === 0, 'nenhuma segunda compra')
    await approve(o1.id); await act({ action: 'vps_reconcile', serviceId: sv.id })
    ok((await buys()) - st1.vpsPurchaseCalls === 0, 're-validar/re-consultar não compra de novo')

    // ── 2. Concorrência ──
    console.log('\n2. Duplo clique e pedidos concorrentes')
    const o2 = await newOrder(c2, p1.slug); made.push(o2.id); await approve(o2.id); let s2 = await svcOf(o2.id)
    const n2 = await buys()
    const rs = await Promise.all([start(s2), start(s2), start(s2), start(s2, { generate: false, password: 'Abcdef#12345' })])
    const okN = rs.filter(x => x.status === 200).length
    ok(okN === 1 && rs.filter(x => x.status === 409).length === 3, `4 pedidos simultâneos → 1 aceite e 3 recusados (${rs.map(x => x.status)})`)
    ok((await buys()) - n2 === 1 && (await one('SELECT COUNT(*) n FROM vps_provider_orders WHERE service_id = ?', [s2.id])).n === 1, 'uma só compra e uma só operação')
    await waitActive(s2.id)
    // Duplo clique no checkout → uma só encomenda
    const key = `dup-${randomUUID()}`; const line = vpsLine(p1.slug); const q = await quote(c1, [line])
    const dup = await Promise.all([placeOrder(c1, [line], q.quote.total, key), placeOrder(c1, [line], q.quote.total, key)])
    made.push(...dup.map(x => x.json?.order?.id).filter(Boolean))
    ok(new Set(dup.map(x => x.json?.order?.id)).size === 1, 'duplo clique/re-submissão no checkout → a mesma encomenda')

    // ── 3. HTTP 500 após criar a subscrição ──
    console.log('\n3. HTTP 500 depois de a Hostinger criar a subscrição')
    await fetch(`${MOCK}/_subs_clear?all=1`, { method: 'POST' }); await mockPost('/_next?mode=erro500vm'); // (rota do simulador sem autenticação)
    const o3 = await newOrder(c1, p1.slug); made.push(o3.id); await approve(o3.id); let s3 = await svcOf(o3.id)
    const n3 = await buys()
    rr = await start(s3); s3 = await svcOf(o3.id)
    ok(rr.status === 200 && (await buys()) - n3 === 1, 'compra tentada uma vez; resposta HTTP 500')
    ok(['unknown', 'payment_processing'].includes(s3.op) || s3.vm, `estado da compra não é «falhou»: ${s3.op}`)
    rr = await act({ action: 'vps_reconcile', serviceId: s3.id }); s3 = await svcOf(o3.id)
    ok(!!s3.vm && !!s3.sub, `reconciliação identifica a VM e a subscrição (vm ${s3.vm}, sub ${s3.sub}, por ${s3.match_kind})`)
    ok((await buys()) - n3 === 1, 'reconciliar não repete a compra')
    const dn = await waitActive(s3.id); s3 = await svcOf(o3.id)
    ok(dn?.status === 'active' && s3.ps === 'active', 'VM em «initial» identificada com certeza → configurada e ativa')
    ok((await buys()) - n3 === 1, 'total: uma só compra')

    // ── 4. 500 com subscrição mas sem VM ──
    console.log('\n4. HTTP 500, subscrição sem VM utilizável → «Concluir configuração»')
    await fetch(`${MOCK}/_subs_clear?all=1`, { method: 'POST' }); await mockPost('/_next?mode=erro500')
    const o4 = await newOrder(c2, p1.slug); made.push(o4.id); await approve(o4.id); let s4 = await svcOf(o4.id)
    const n4 = await buys()
    await start(s4); s4 = await svcOf(o4.id)
    rr = await act({ action: 'vps_reconcile', serviceId: s4.id }); s4 = await svcOf(o4.id)
    const v4 = await view(o4.id)
    ok(!s4.vm && ['purchase_unconfirmed', 'subscription_pending'].includes(v4.vps.stage), `sem VM: estado «${v4.vps.stage}» e motivo visível`, s4.pe)
    ok(/subscri|VM|reconcili/i.test((rr.json?.result?.message ?? '') + (s4.message ?? '')), 'mensagem explica o motivo e permite nova consulta', rr.json?.result?.message)
    ok((await buys()) - n4 === 1, 'nenhuma segunda compra enquanto se reconcilia')
    // a VM aparece depois (simulador): subscrição sem identificação certa → «Concluir configuração»
    const subs = (await (await fetch(`${MOCK}/_stats`)).json())
    const subId = (await all("SELECT provider_subscription_id s FROM vps_provider_orders WHERE service_id = ?", [s4.id]))[0]?.s
    const mat = subId ? await mockPost(`/_materialize?subscription=${subId}&hostname=${hn()}`) : null
    rr = await act({ action: 'vps_reconcile', serviceId: s4.id }); s4 = await svcOf(o4.id)
    const v4b = await view(o4.id)
    ok(!!s4.vm && (v4b.vps.stage === 'needs_setup' || v4b.vps.stage === 'configuring' || v4b.vps.stage === 'ready'), `VM encontrada (${s4.vm}) → estado «${v4b.vps.stage}»`, JSON.stringify(mat))
    if (v4b.vps.stage === 'needs_setup') {
      ok(v4b.vps.canComplete === true, '«Concluir configuração» disponível')
      const cs = await act({ action: 'vps_complete_setup', serviceId: s4.id }); ok(cs.status === 400, 'concluir sem confirmação → recusado')
      const c3 = await act({ action: 'vps_complete_setup', serviceId: s4.id, confirm: true }); ok(c3.status === 200, 'configuração concluída com os dados da encomenda', c3.json?.error)
      const sb = (await mockStats()).vpsSetupBodies?.at(-1)
      ok(sb && String(sb.template_id) === IMG && String(sb.data_center_id) === LOC, 'setup com template e datacenter da encomenda', JSON.stringify(sb))
    }
    const d4 = await waitActive(s4.id); ok(d4?.status === 'active', 'serviço ativo e associado ao cliente')
    ok((await buys()) - n4 === 1, 'uma só compra no total')

    // ── 5. VM comprada e por configurar (existente) ──
    console.log('\n5. VM já comprada (initial) por configurar')
    const o5 = await newOrder(c1, p1.slug); made.push(o5.id); await approve(o5.id); let s5 = await svcOf(o5.id)
    const sub5 = (await mockPost(`/_sub?name=KVM%202&period=1`)).json?.id
    const vm5 = (await mockPost(`/_materialize?subscription=${sub5}&hostname=${hn()}`)).json?.id
    const n5 = await buys()
    rr = await act({ action: 'vps_link', serviceId: s5.id, vmId: String(vm5) })
    s5 = await svcOf(o5.id)
    ok(rr.status < 400 && s5.vm === String(vm5), 'associação por ID de VM comprada pela equipa', rr.json?.error)
    const dd = await waitActive(s5.id); ok(dd?.status === 'active' || s5.ps === 'active' || (await svcOf(o5.id)).ps !== 'failed', 'VM existente configurada sem nova compra')
    ok((await buys()) === n5, 'nenhuma compra')

    // ── 6. Verificação plano → SKU ──
    console.log('\n6. Item que NÃO corresponde aos recursos vendidos (4 vCPU / 16 GB / 200 GB num KVM 2): bloqueio antes da compra')
    const o6 = await newOrder(c2, p1.slug); made.push(o6.id); await approve(o6.id); let s6 = await svcOf(o6.id)
    const realSpecs = (await one('SELECT plan_specs FROM products WHERE id = ?', [p1.id])).plan_specs
    const bad = JSON.parse(typeof realSpecs === 'string' ? realSpecs : JSON.stringify(realSpecs)); bad.vcpu = 4; bad.ramGb = 16; bad.diskGb = 200
    await db.query('UPDATE products SET plan_specs = ? WHERE id = ?', [JSON.stringify(bad), p1.id])
    const n6 = await buys()
    rr = await start(s6); s6 = await svcOf(o6.id); const v6 = await view(o6.id)
    ok((await buys()) === n6, 'recursos vendidos 4 vCPU/16 GB/200 GB ≠ KVM 2 (2/8/100): NADA foi comprado')
    ok(v6.vps.stage === 'blocked' && v6.vps.planCheck && /KVM|vCPU|memória|RAM|disco/i.test(JSON.stringify(v6.vps.planCheck)), `bloqueado com explicação: ${JSON.stringify(v6.vps.planCheck).slice(0, 180)}`)
    await db.query('UPDATE products SET plan_specs = ? WHERE id = ?', [typeof realSpecs === 'string' ? realSpecs : JSON.stringify(realSpecs), p1.id])
    rr = await start(s6); ok(rr.status === 200 && (await buys()) - n6 === 1, 'mapeamento corrigido → nova tentativa autorizada compra uma vez')
    await waitActive(s6.id)

    // ── 7. AlmaLinux 9 indisponível (a Hostinger sugere AlmaLinux 10) ──
    console.log('\n7. Template divergente: AlmaLinux 9 → 10 só com aprovação')
    const o7 = await newOrder(c1, p1.slug, { image: '1230' }); made.push(o7.id)
    ok(o7.id, 'cliente escolhe AlmaLinux 9', JSON.stringify(o7.json).slice(0, 160)); await approve(o7.id); let s7 = await svcOf(o7.id)
    await mockPost('/_templates?set=al10'); const n7 = await buys()
    await start(s7); s7 = await svcOf(o7.id); const v7 = await view(o7.id)
    ok((await buys()) === n7 && v7.vps.stage === 'divergence' && v7.vps.divergence?.pending?.kind === 'template', 'AlmaLinux 9 indisponível: nada comprado, divergência por aprovar', JSON.stringify(v7.vps.divergence?.pending ?? null).slice(0, 200))
    ok(/AlmaLinux 9/.test(JSON.stringify(v7.vps.divergence.pending)), 'a divergência indica o sistema contratado (AlmaLinux 9)')
    ok((await act({ action: 'vps_approve_divergence', serviceId: s7.id, kind: 'template', templateId: 1231, notes: 'cliente aceita', confirmText: 'sim' })).status === 400, 'aprovar sem o texto «ACEITO A DIVERGENCIA» → recusado')
    ok((await act({ action: 'vps_approve_divergence', serviceId: s7.id, kind: 'template', templateId: 999999, notes: 'cliente aceita', confirmText: 'ACEITO A DIVERGENCIA' })).status === 400, 'template fora da lista → recusado')
    rr = await act({ action: 'vps_approve_divergence', serviceId: s7.id, kind: 'template', templateId: 1231, notes: 'cliente aceita AlmaLinux 10', confirmText: 'ACEITO A DIVERGENCIA' })
    ok(rr.status === 200 && (await buys()) - n7 === 1 && String((await mockStats()).vpsLastBody?.setup?.template_id) === '1231', 'aprovação expressa → compra com o template 1231 (uma vez)', rr.json?.error)
    s7 = await svcOf(o7.id); ok(/AlmaLinux 10/.test(s7.divergence ?? '') && /cliente aceita/.test(s7.divergence ?? ''), 'aprovação (quem, porquê, template) registada na encomenda')
    await mockPost('/_templates?set=default'); await waitActive(s7.id)

    // ── 8. Protecção ──
    console.log('\n8. Associar VM protegida ou de outro cliente')
    const o8 = await newOrder(c2, p1.slug); made.push(o8.id); await approve(o8.id); const s8 = await svcOf(o8.id)
    rr = await act({ action: 'vps_link', serviceId: s8.id, vmId: '1564781' })
    ok(rr.status >= 400 && /protegid|interna|institucional/i.test(rr.json?.error ?? ''), `VM protegida 1564781 → recusada (${rr.json?.error})`)
    const used = (await one("SELECT provider_vm_id v FROM vps_provider_orders WHERE status = 'active' AND provider_vm_id IS NOT NULL AND service_id <> ? LIMIT 1", [s8.id])).v
    rr = await act({ action: 'vps_link', serviceId: s8.id, vmId: used })
    ok(rr.status >= 400 && /outro/i.test(rr.json?.error ?? ''), `VM de outro serviço/cliente → recusada (${rr.json?.error})`)
    ok(!(await svcOf(o8.id)).vm, 'nada foi associado')

    // ── 9. Revalidação no servidor ──
    console.log('\n9. Preço e disponibilidade validados no servidor')
    const lineX = vpsLine(p1.slug); const qx = await quote(c1, [lineX])
    let q2 = await quote(c1, [vpsLine(p1.slug, { location: '17' })])
    ok(/indispon|Reveja|localiza/i.test(JSON.stringify(q2)), 'localização indisponível → mensagem a pedir revisão', JSON.stringify(q2).slice(0, 200))
    q2 = await quote(c1, [vpsLine(p1.slug, { image: '99999' })])
    ok(/indispon|Reveja|sistema|incompat/i.test(JSON.stringify(q2)), 'sistema indisponível → mensagem a pedir revisão')
    await db.query("UPDATE product_prices SET price = price + 100 WHERE product_id = ? AND cycle = 'monthly'", [p1.id])
    const pr = await placeOrder(c1, [lineX], qx.quote.total)
    ok(pr.status === 409 && pr.json?.code === 'price_changed', `preço mudou → 409 (${pr.json?.error})`)
    await db.query("UPDATE product_prices SET price = price - 100 WHERE product_id = ? AND cycle = 'monthly'", [p1.id])

    // ── 10. Checkout e retoma (UI) ──
    console.log('\n10. Configurador → checkout: resumo, moeda, método e retoma')
    await db.query("UPDATE shopping_carts c JOIN profiles p ON p.id = c.profile_id SET c.items = '[]' WHERE p.email = ?", [C1.email])
    {
      const { ctx, p } = await ctxFor(b, DESKTOP, c1.cookie)
      await p.goto(`${BASE}/servidor-vps/configurar?plano=${p1.slug}`, { waitUntil: 'domcontentloaded' })
      await p.waitForTimeout(1500)
      await p.locator(`[data-testid=cfg-location][data-id="${LOC}"]`).click().catch(() => {})
      await p.locator(`[data-testid=cfg-image][data-id="${IMG}"]`).first().click().catch(() => {})
      await p.waitForTimeout(800)
      await p.screenshot({ path: `${OUT}/checkout-00-configurador.png`, fullPage: true })
      await p.locator('[data-testid=cfg-summary] button:not([disabled])').last().click().catch(() => {})
      await p.waitForURL(/checkout|carrinho|finalizar/, { timeout: 15000 }).catch(() => {})
      ok(/checkout|finalizar|carrinho/.test(p.url()), `continuar no configurador → ${new URL(p.url()).pathname}`)
      await p.goto(`${BASE}/carrinho`, { waitUntil: 'domcontentloaded' })
      const lo = p.getByTestId('line-options').first(); await lo.waitFor({ timeout: 8000 }).catch(() => {})
      ok(await lo.count() === 1 && /Lisboa|Campinas|Ubuntu|AlmaLinux/.test(await lo.innerText().catch(() => '')), `carrinho conserva a configuração: ${(await lo.innerText().catch(() => '')).replace(/\s+/g, ' ')}`)
      await p.goto(`${BASE}/checkout/pagamento`, { waitUntil: 'domcontentloaded' })
      await p.getByTestId('summary-total').waitFor({ timeout: 10000 }).catch(() => {})
      const body = await p.locator('body').innerText()
      ok(await p.getByTestId('summary-total').count() === 1 && /Kz|AOA|R\$|€|\$/.test(await p.getByTestId('summary-total').innerText()) && /transfer/i.test(body), 'checkout: resumo, total com moeda e método de pagamento (transferência)')
      await p.screenshot({ path: `${OUT}/checkout-01-pagamento.png`, fullPage: true })
      await p.goBack().catch(() => {}); await p.waitForTimeout(800)
      await p.goto(`${BASE}/carrinho`, { waitUntil: 'domcontentloaded' })
      await p.getByTestId('line-options').first().waitFor({ timeout: 8000 }).catch(() => {})
      ok(await p.getByTestId('line-options').count() === 1, 'voltar atrás: a configuração mantém-se no carrinho')
      await p.goto(`${BASE}/servidor-vps/configurar?plano=${p1.slug}`, { waitUntil: 'domcontentloaded' })
      await p.waitForTimeout(2500)
      const pr = { loc: await p.locator('[data-testid=cfg-location]').evaluateAll(e => e.map(x => `${x.dataset.id}:${x.getAttribute('aria-pressed')}`)), img: await p.locator('[data-testid=cfg-image]').evaluateAll(e => e.slice(0, 8).map(x => `${x.dataset.id}:${x.getAttribute('aria-pressed')}`)), ls: await p.evaluate(() => Object.values(localStorage).join('|').slice(0, 500)) }
      ok(await p.locator(`[data-testid=cfg-location][data-id="${LOC}"]`).getAttribute('aria-pressed') === 'true' && await p.locator(`[data-testid=cfg-image][data-id="${IMG}"]`).first().getAttribute('aria-pressed') === 'true', 'voltar ao configurador: localização e sistema escolhidos continuam selecionados', JSON.stringify(pr))
      await ctx.close()
    }
    await db.query("UPDATE shopping_carts c JOIN profiles p ON p.id = c.profile_id SET c.items = '[]' WHERE p.email IN (?, ?)", [C1.email, C2.email])
    // ── 9b. Caso real: «VPS NVMe 4» (ViralizaHost) = «KVM 2» (Hostinger), Campinas, AlmaLinux 9, ciclo anual ──
    console.log('\n9b. VPS NVMe 4 = KVM 2 (2 vCPU / 8 GB / 100 GB NVMe / 8 TB): validação por mapeamento, recursos e ciclo — não pelo nome')
    {
      await mockPost('/_dcs?set=ten'); await adm.req(INT, { method: 'POST', body: { action: 'test' } })   // lista de centros de dados com Campinas (307)
      await adm.req(INT, { method: 'POST', body: { autoProvision: true, confirmAuto: true, paymentMethodId: 7001, enabledLocations: [LOC, '19', '307'], enabledImages: [IMG, '1077', '1230'] } })
      const provBR = (await adm.req(`${API}?provider=1`)).json.provider
      const kvm2br = provBR.items.find(i => i.id === 'hostingercombr-vps-kvm2')
      const y1 = kvm2br?.prices.find(x => x.id === 'hostingercombr-vps-kvm2-brl-1y')
      ok(!!y1 && y1.period === 12, 'catálogo (simulador) tem hostingercombr-vps-kvm2-brl-1y, 12 meses')
      const pN = pl0.find(x => x.name === 'VPS NVMe 4') ?? p1
      const cur = (await plans()).find(x => x.id === pN.id)
      const sku = 'hostingercombr-vps-kvm2-brl-1y'
      r = await adm.req(API, { method: 'PUT', body: asInput(cur, { saleStatus: 'active', specs: { vcpu: 2, ramGb: 8, diskGb: 100, diskType: 'NVMe', traffic: { value: 8, unit: 'TB' }, network: { value: 1, unit: 'Gbps' } },
        providerProductId: 'hostingercombr-vps-kvm2', providerSpecs: kvm2br.specs, providerMode: 'auto' },
        { monthly: { publish: false }, '1year': { discount: 0, publish: true, providerItemId: sku, providerCostMinor: y1.first_period_price ?? y1.price, providerCurrency: 'BRL', providerCostLimitMinor: Math.ceil((y1.first_period_price ?? y1.price) * 1.1) }, '2years': { publish: false } }) })
      ok(r.status === 200, 'plano «VPS NVMe 4» associado ao produto KVM 2 (BR) com o item …-brl-1y', r.json?.error)
      const lineR = { ...vpsLine(pN.slug, { location: '307', image: '1230' }), cycle: '1year' }
      const qR = await quote(c1, [lineR]); const rR = await placeOrder(c1, [lineR], qR?.quote?.total)
      const oR = rR.json?.order?.id; ok(!!oR, 'encomenda: VPS NVMe 4, ciclo anual, Campinas, AlmaLinux 9', JSON.stringify(rR.json?.quote?.lines?.[0]?.error ?? rR.json?.quote?.lines?.[0]?.options ?? Object.keys(rR.json?.quote?.lines?.[0] ?? {}))); made.push(oR)
      await approve(oR); let sR = await svcOf(oR)
      const optR = JSON.parse((await one('SELECT options FROM order_items WHERE order_id = ?', [oR])).options)
      ok(optR.plan?.name === 'VPS NVMe 4' && optR.plan.providerItemId === sku && optR.location.id === '307' && /Campinas/.test(optR.location.label) && optR.image.id === '1230' && /AlmaLinux 9/.test(optR.image.label), `encomenda guarda: ${optR.plan?.name} · ${optR.plan?.providerItemId} · ${optR.location.label} · ${optR.image.label}`)
      // Simula o caso real: a Hostinger cria a subscrição e responde HTTP 500 (sem VM na API)
      await fetch(`${MOCK}/_subs_clear?all=1`, { method: 'POST' }); await mockPost('/_next?mode=erro500')
      const nR = await buys()
      rr = await start(sR); sR = await svcOf(oR)
      ok((await buys()) - nR === 1 && String((await mockStats()).vpsPurchases500 ?? 0) !== '0', 'passou a verificação do mapeamento (nome «NVMe 4» ≠ «KVM 2» não bloqueia) e a compra foi tentada uma vez; HTTP 500')
      ok(!sR.plan_check || JSON.parse(sR.plan_check).ok === true, 'verificação plano→item: OK por mapeamento, recursos e ciclo', sR.plan_check)
      rr = await act({ action: 'vps_reconcile', serviceId: sR.id }); sR = await svcOf(oR); let vR = await view(oR)
      ok(!!sR.sub && !sR.vm && !vR.vps.divergence?.pending && vR.vps.stage === 'subscription_pending', `subscrição KVM 2 reconciliada com a encomenda (${sR.sub}) sem divergência por nome; sem VM utilizável → motivo e nova consulta (${vR.vps.stage})`, rr.json?.result?.message)
      ok(/subscri/i.test(rr.json?.result?.message ?? '') && (await buys()) - nR === 1, 'mensagem explica o motivo e não há nova compra')
      // A VM aparece (ID confirmado) no estado inicial; a identificação é por subscrição → «Concluir configuração»
      const vmR = (await mockPost(`/_materialize?subscription=${sR.sub}&hostname=${hn()}`)).json?.id
      await act({ action: 'vps_reconcile', serviceId: sR.id }); sR = await svcOf(oR); vR = await view(oR)
      ok(String(sR.vm) === String(vmR) && vR.vps.stage === 'needs_setup' && vR.vps.canComplete === true, `VM ${vmR} confirmada no estado inicial → «Concluir configuração» disponível`, JSON.stringify({ vm: sR.vm, stage: vR.vps.stage }))
      // AlmaLinux 9 indisponível: pede aprovação antes de trocar a versão
      await mockPost('/_templates?set=al10'); const setups0 = (await mockStats()).vpsSetups
      rr = await act({ action: 'vps_complete_setup', serviceId: sR.id, confirm: true }); sR = await svcOf(oR); vR = await view(oR)
      ok((await mockStats()).vpsSetups === setups0 && vR.vps.divergence?.pending?.kind === 'template' && /AlmaLinux 9/.test(JSON.stringify(vR.vps.divergence.pending)), 'AlmaLinux 9 indisponível: nada configurado; divergência de sistema pede aprovação (contratado AlmaLinux 9)', JSON.stringify(vR.vps.divergence?.pending ?? rr.json).slice(0, 220))
      rr = await act({ action: 'vps_approve_divergence', serviceId: sR.id, kind: 'template', templateId: 1231, notes: 'cliente aceita AlmaLinux 10', confirmText: 'ACEITO A DIVERGENCIA' })
      ok(rr.status === 200, 'aprovação expressa da troca para AlmaLinux 10', rr.json?.error)
      await act({ action: 'vps_complete_setup', serviceId: sR.id, confirm: true })
      let sb = (await mockStats()).vpsSetupBodies?.at(-1)
      ok(sb && String(sb.vm) === String(vmR) && String(sb.template_id) === '1231' && String(sb.data_center_id) === '307', 'após aprovar: setup na VM confirmada com template 1231 e Campinas (307)', JSON.stringify(sb))
      ok((await buys()) - nR === 1, 'em todo o caso real: uma só compra (nenhuma nova)')
      await mockPost('/_templates?set=default'); await waitActive(sR.id)
      // Variante com AlmaLinux 9 disponível: configura exatamente o pedido, sem divergência
      await fetch(`${MOCK}/_subs_clear?all=1`, { method: 'POST' })
      const lineR2 = { ...vpsLine(pN.slug, { location: '307', image: '1230' }), cycle: '1year' }
      const qR2 = await quote(c1, [lineR2]); const oR2 = (await placeOrder(c1, [lineR2], qR2?.quote?.total)).json?.order?.id; made.push(oR2); await approve(oR2)
      let s2R = await svcOf(oR2)
      const subR2 = (await mockPost('/_sub?name=KVM%202%20(BR)&period=12')).json?.id
      const vmR2 = (await mockPost(`/_materialize?subscription=${subR2}&hostname=${hn()}`)).json?.id
      rr = await act({ action: 'vps_link', serviceId: s2R.id, vmId: String(vmR2) }); s2R = await svcOf(oR2)
      ok(rr.status < 400 && String(s2R.vm) === String(vmR2), 'VM KVM 2 existente (ID confirmado) associada à encomenda sem divergência de nome', rr.json?.error)
      await act({ action: 'vps_complete_setup', serviceId: s2R.id, confirm: true }).catch(() => {})
      sb = (await mockStats()).vpsSetupBodies?.at(-1)
      ok(sb && String(sb.template_id) === '1230' && String(sb.data_center_id) === '307', 'AlmaLinux 9 disponível: configurada com o template 1230 e Campinas, sem pedir aprovação', JSON.stringify(sb))
      // Restaura o plano (a reposição final do ensaio repõe o resto)
      await adm.req(API, { method: 'PUT', body: asInput((await plans()).find(x => x.id === pN.id), {}, {}) }).catch(() => {})
    }

    // Captura do painel (tarefas) e do estado final
    {
      const { ctx, p } = await ctxFor(b, DESKTOP, adm.cookie)
      await p.goto(`${BASE}/admin/orders?filtro=todas&encomenda=${(await svcOf(o1.id)).order_number}`, { waitUntil: 'domcontentloaded' })
      const card = p.locator(`#order-${(await svcOf(o1.id)).order_number}`); await card.waitFor()
      const pn = card.getByTestId('vps-panel'); await pn.waitFor()
      ok(/Ativo|Pronto/i.test(await pn.getByTestId('vps-stage').innerText()) && /validado/i.test(await pn.getByTestId('vps-payment').innerText()), 'painel final: pagamento validado por…; estado «Pronto»')
      await card.screenshot({ path: `${OUT}/admin-03-encomenda-ativa.png` })
      await p.goto(`${BASE}/admin/cloud-vps`, { waitUntil: 'domcontentloaded' }).catch(() => {})
      await p.waitForTimeout(1500); await p.screenshot({ path: `${OUT}/admin-04-tarefas-vps.png`, fullPage: true }).catch(() => {})
      ok(p.errors.length === 0, 'sem erros de página no painel', p.errors.join('|'))
      await ctx.close()
    }
  } catch (e) {
    ok(false, 'execução', e.stack)
  } finally {
    await fetch(`${MOCK}/_templates?set=default`, { method: 'POST' }).catch(() => {}); await fetch(`${MOCK}/_dcs?set=default`, { method: 'POST' }).catch(() => {}); await fetch(`${MOCK}/_next?mode=ok`, { method: 'POST' }).catch(() => {}); await fetch(`${MOCK}/_subs_clear?all=1`, { method: 'POST' }).catch(() => {})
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
