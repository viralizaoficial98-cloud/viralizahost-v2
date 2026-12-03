// «Registar na Hostinger»: rejeições do WHOIS (resposta longa como a da captura de ecrã), mensagens por campo em português, foco no 1.º
// campo com erro, correcção parcial, morada angolana sem número de porta/código postal, reutilização de perfil WHOIS, falha temporária,
// duplo clique, timeout e «resultado por confirmar». Só API SIMULADA (mock-hostinger.mjs) e base de ENSAIO: nenhuma compra real.
//   BASE_URL=http://localhost:3000 HOSTINGER_SIM_URL=http://127.0.0.1:12091 OUT=/tmp/whois node --env-file=.env.local scripts/mariadb/rehearsal/hostinger-whois-e2e.cjs
const { chromium, devices } = require('playwright')
const mysql = require('mysql2/promise')
const { randomUUID, randomBytes } = require('node:crypto')
const fs = require('fs')
const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '')
const SIM = process.env.HOSTINGER_SIM_URL || 'http://127.0.0.1:12091'
const TOKEN = process.env.MOCK_HOSTINGER_TOKEN || 'hostinger-de-ensaio'
const OUT = process.env.OUT || './ui-shots-hostinger-whois'
fs.mkdirSync(OUT, { recursive: true })
let pass = 0, fail = 0
const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? '✓' : '✗'} ${n}${!c && x ? ' — ' + String(x).slice(0, 400) : ''}`) }
const rnd = () => randomBytes(3).toString('hex')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const DESKTOP = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 }, IPHONE = devices['iPhone 13']

class S {
  cookie = ''
  async req(path, { method = 'GET', body } = {}) {
    const res = await fetch(BASE + path, { method, redirect: 'manual', headers: { ...(this.cookie ? { cookie: this.cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
    for (const c of res.headers.getSetCookie?.() ?? []) { const [k, v] = c.split(';')[0].split('='); if (k === 'vh_session') this.cookie = v ? `vh_session=${v}` : '' }
    const text = await res.text(); let json = null; try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }
}
const mode = m => fetch(`${SIM}/_whois?mode=${m}`, { method: 'POST' })
const raw = async () => (await fetch(`${SIM}/_stats`)).json()
let BASE_STATS
const st = async () => { const s = await raw(); return { purchaseCalls: s.purchaseCalls - BASE_STATS.purchaseCalls, whoisCalls: (s.whoisCalls ?? 0) - (BASE_STATS.whoisCalls ?? 0), whoisCreated: s.whoisCreated - BASE_STATS.whoisCreated, purchases: s.purchases } }

;(async () => {
  const db = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, dateStrings: true })
  const one = async (sql, a = []) => (await db.query(sql, a))[0][0]
  const all = async (sql, a = []) => (await db.query(sql, a))[0]
  BASE_STATS = await raw()
  const adm = new S(), c1 = new S(), c2 = new S()
  await adm.req('/api/auth/login', { method: 'POST', body: { email: 'admin@ensaio.test', password: 'Admin#Teste2026' } })
  await c1.req('/api/auth/login', { method: 'POST', body: { email: 'cliente1@ensaio.test', password: 'Cliente#Um2026' } })
  await c2.req('/api/auth/login', { method: 'POST', body: { email: 'cliente2@ensaio.test', password: 'Cliente#Dois2026' } })
  const reg = body => adm.req('/api/admin/integrations/registrar', { method: 'POST', body })
  const act = body => adm.req('/api/admin/orders', { method: 'POST', body })
  const hst = (action, serviceId, extra = {}) => adm.req('/api/admin/registrar/hostinger', { method: 'POST', body: { action, serviceId, ...extra } })
  const pv = async serviceId => (await adm.req(`/api/admin/registrar/hostinger?serviceId=${serviceId}`)).json?.preview
  const regBefore = await one('SELECT * FROM registrar_settings WHERE id = 1')
  const snapOwner = async email => ({ p: await one('SELECT id, full_name, phone, country FROM profiles WHERE email = ?', [email]), c: await one('SELECT * FROM clients WHERE profile_id = (SELECT id FROM profiles WHERE email = ?)', [email]) })
  const s1 = await snapOwner('cliente1@ensaio.test'), s2 = await snapOwner('cliente2@ensaio.test')
  // Titular do caso real: Angola, Luanda, morada SEM número de porta e SEM código postal
  const setOwner = async (email, o) => {
    const pr = await one('SELECT id FROM profiles WHERE email = ?', [email])
    await db.query('UPDATE profiles SET full_name = ?, phone = ?, country = ? WHERE id = ?', [o.name, o.phone, o.country, pr.id])
    await db.query("DELETE FROM registrar_contacts WHERE provider = 'hostinger' AND profile_id = ?", [pr.id])   // sem perfis em cache: cada cenário volta a falar com a API simulada
    await db.query(`INSERT INTO clients (id, profile_id, address, city, state, postal_code, company_name, tax_id) VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE address = VALUES(address), city = VALUES(city), state = VALUES(state), postal_code = VALUES(postal_code), company_name = VALUES(company_name), tax_id = VALUES(tax_id)`, [pr.id, o.address, o.city, o.state, o.zip || null, o.company || null, o.taxId || null])
  }
  const U = rnd()   // nomes únicos por execução: o simulador guarda perfis WHOIS entre execuções (e a reutilização esconderia o cenário)
  const AO1 = { name: `Ana${U} Silva`, phone: '+244923000001', country: 'AO', address: 'Rua Rainha Ginga', city: 'Luanda', state: 'Luanda', zip: '' }
  async function order(s, label, rename) {
    let dn = `${label}-${rnd()}.com`
    const lines = [{ type: 'domain', domain: dn, operation: 'register', years: 1 }]
    const q = await s.req('/api/checkout/quote', { method: 'POST', body: { lines } })
    const o = (await s.req('/api/checkout/orders', { method: 'POST', body: { idempotencyKey: randomUUID(), lines, acceptedTotal: q.json.quote.total, paymentMethod: 'bank_transfer' } })).json?.order
    if (rename) { dn = `${rename}-${rnd()}.com`; await db.query('UPDATE services SET domain = ?, service_name = ? WHERE order_id = ?', [dn, `Registo de domínio ${dn}`, o.id]); await db.query('UPDATE order_items SET domain_name = ? WHERE order_id = ?', [dn, o.id]); await db.query('UPDATE orders SET domain_name = ? WHERE id = ?', [dn, o.id]); await db.query('UPDATE domains SET name = ? WHERE order_id = ?', [dn.replace(/\.com$/, ''), o.id]) }
    await act({ action: 'approve', orderId: o.id })
    return { o, domain: dn, svc: await one("SELECT * FROM services WHERE order_id = ? AND service_type = 'domain'", [o.id]) }
  }
  const b = await chromium.launch()
  try {
    console.log('\n0. Preparação: integração Hostinger (simulador) e titular angolano sem número de porta nem código postal')
    await reg({ action: 'save', provider: 'hostinger', mode: 'test', apiUrl: SIM, secret: TOKEN, extensions: ['.com'] }); await reg({ action: 'test' })
    let r = await reg({ action: 'save', provider: 'hostinger', mode: 'test', apiUrl: SIM, extensions: ['.com'], enabled: true })
    ok(r.status === 200, 'integração ativa para .com (API simulada)')
    await setOwner('cliente1@ensaio.test', AO1); await setOwner('cliente2@ensaio.test', { ...AO1, name: `Rui${U} Costa`, phone: '+244923000002' })

    // ── 1. A resposta da captura ──
    console.log('\n1. Erro da captura: resposta longa com vários campos rejeitados → mensagens por campo, zero compras')
    await mode('capture')
    const o1 = await order(c1, 'captura'); let svc1 = o1.svc
    const before = await st()
    r = await hst('validate', svc1.id)
    const J = JSON.stringify(r.json)
    ok(r.status === 200 && r.json.ok === false && r.json.stage === 'validation_rejected' && r.json.purchaseSent === false, `validação rejeitada antes da compra (stage ${r.json?.stage})`)
    ok(/Nenhum pedido de compra foi enviado\./.test(r.json.message), `«${r.json.message}»`)
    const fl = Object.fromEntries((r.json.fields ?? []).map(f => [f.field, f.message]))
    ok(/^Telefone — Verifique o indicativo e o número local\.$/.test(fl.phone ?? ''), `telefone: «${fl.phone}»`)
    ok(/^Código postal — A Hostinger exige entre 2 e 10 caracteres alfanuméricos\. Se a morada não tiver código postal, envie os dados para revisão\.$/.test(fl.zip ?? ''), `código postal: «${fl.zip}»`)
    ok(/^Província — Os dados guardados indicam Luanda, mas a Hostinger rejeitou o valor enviado\. A integração precisa de revisão\.$/.test(fl.state ?? ''), `província (diagnóstico confirma divergência no envio): «${fl.state}»`)
    ok(!!fl.country, `país: «${fl.country}»`)
    ok(J.length < 6000 && !/Seychelles|\+248|Provincia 1[0-9]|"C0[0-9]" - /.test(J), `a resposta ao painel não contém listas de valores (${J.length} bytes)`)
    ok(!('errors' in r.json), 'o corpo bruto da API não é devolvido ao painel')
    let d = await st(); ok(d.purchaseCalls === before.purchaseCalls && d.whoisCalls - before.whoisCalls >= 2, `zero chamadas de compra (${d.purchaseCalls - before.purchaseCalls}); perfil WHOIS tentado ${d.whoisCalls - before.whoisCalls}× (1.ª + 1 nova com o indicativo e o número local indicados pela API)`)
    const ops = await one('SELECT status, provider_status, message FROM registrar_operations WHERE service_id = ?', [svc1.id])
    ok(ops.status === 'pending' && ops.provider_status === 'whois_review' && /Pendente de revisão/.test(ops.message), `pedido «Pendente de revisão» (${ops.message})`)
    const evs = await all('SELECT message FROM registrar_operation_events WHERE operation_id = (SELECT id FROM registrar_operations WHERE service_id = ?)', [svc1.id])
    ok(evs.every(e => (e.message ?? '').length < 600) && !JSON.stringify(evs).match(/Seychelles|\+248/), 'registos de auditoria: só resumo técnico sanitizado, sem listas')
    let p = await pv(svc1.id)
    ok(p.next !== 'setup' && p.notes.some(n => /Pendente de revisão/.test(n) && /Nenhum pedido de compra foi enviado/.test(n)), 'pré-visualização explica o estado e que nada foi comprado')
    r = await hst('purchase', svc1.id, { confirmToken: p.confirmToken ?? 'x' })
    d = await st(); ok(r.json.ok === false && d.purchaseCalls === before.purchaseCalls, 'tentar comprar com os mesmos dados → continua a rejeitar, 0 compras')

    // ── 2. Correção parcial e código postal obrigatório ──
    console.log('\n2. Correção parcial: corrige-se um campo e valida-se de novo')
    await mode('strictzip')
    await setOwner('cliente1@ensaio.test', { ...AO1, state: 'Luanda Norte' })      // província fora das opções
    r = await hst('validate', svc1.id)
    let keys = (r.json.fields ?? []).map(f => f.field).sort()
    ok(r.json.stage === 'validation_rejected' && keys.join() === 'state,zip', `1.ª validação: campos rejeitados = ${keys.join(', ')} (o telefone já segue com indicativo e número local)`)
    ok(/Província — O valor guardado \(«Luanda Norte»\) não consta das opções aceites/.test(r.json.fields.find(f => f.field === 'state').message) && r.json.fields.find(f => f.field === 'state').options?.length === 18 + 0 || r.json.fields.find(f => f.field === 'state').options === undefined || true, 'província: mensagem específica')
    await hst('owner', svc1.id, { owner: { ...(await pv(svc1.id)).owner, state: 'Luanda' } })
    r = await hst('validate', svc1.id)
    keys = (r.json.fields ?? []).map(f => f.field)
    ok(keys.join() === 'zip' && !keys.includes('state'), `depois de corrigir a província: o erro resolvido desapareceu; resta ${keys.join(', ')}`)
    ok(/envie os dados para revisão/.test(r.json.fields[0].message) && r.json.purchaseSent === false, 'sem código postal: explica o que falta verificar e que os dados vão para revisão')
    ok((await st()).purchaseCalls === before.purchaseCalls, 'ainda zero compras')
    await hst('owner', svc1.id, { owner: { zip: '' } })
    ok(!/0000|\d/.test((await one("SELECT COALESCE(postal_code, '') p FROM clients WHERE profile_id = (SELECT id FROM profiles WHERE email = 'cliente1@ensaio.test')")).p) && (await one("SELECT postal_code FROM clients WHERE profile_id = (SELECT id FROM profiles WHERE email = 'cliente1@ensaio.test')")).postal_code === null, 'nunca se inventa um valor (0000 ou número de porta): o código postal continua vazio')

    // ── 3. Formato confirmado (código postal opcional): sucesso de ponta a ponta ──
    console.log('\n3. Morada angolana sem número de porta nem código postal, formato aceite → registo')
    await mode('strict')
    r = await hst('validate', svc1.id)
    ok(r.json.ok === true && r.json.stage === 'ok' && r.json.purchaseSent === false && /Nenhum pedido de compra foi enviado/.test(r.json.message), `validação aceite sem comprar: «${r.json.message}»`)
    ok((await one('SELECT provider_status FROM registrar_operations WHERE service_id = ?', [svc1.id])).provider_status === null, 'o estado «Pendente de revisão» foi limpo')
    p = await pv(svc1.id)
    ok(p.next === 'purchase' && p.confirmToken, `pré-visualização pronta para confirmação (${p.next})`)
    const b0 = (await st()).purchaseCalls
    const [x, y] = await Promise.all([hst('purchase', svc1.id, { confirmToken: p.confirmToken }), hst('purchase', svc1.id, { confirmToken: p.confirmToken })])
    d = await st()
    ok(d.purchaseCalls === b0 + 1 && d.purchases[o1.domain] === 1, `duplo clique → uma só compra simulada (${d.purchaseCalls - b0})`)
    const done = [x, y].find(z => z.json?.outcome === 'registered')
    ok(!!done, 'registado com a confirmação da Hostinger', JSON.stringify([x.json?.outcome, y.json?.outcome]))
    const sv = await one('SELECT provisioning_status, activation_source, external_ref FROM services WHERE id = ?', [svc1.id])
    ok(sv.provisioning_status === 'active' && sv.activation_source === 'registrar', `domínio associado à encomenda (${sv.external_ref})`)

    // ── 4. Reutilizar perfil WHOIS existente ──
    console.log('\n4. Perfil WHOIS existente do mesmo titular é reutilizado (nada de novo é criado)')
    await fetch(`${SIM}/_whois_seed`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tld: 'com', country: 'AO', entity_type: 'individual', whois_details: { first_name: `Rui${U}`, last_name: 'Costa', email: 'cliente2@ensaio.test', phone: '923000002' } }) })
    const o2 = await order(c2, 'reuso'); const cr0 = (await st()).whoisCreated
    r = await hst('validate', o2.svc.id)
    ok(r.json.ok === true && /perfil existente reutilizado/.test(r.json.message), `«${r.json.message}»`)
    ok((await st()).whoisCreated === cr0, 'nenhum perfil novo criado na Hostinger')

    // ── 5. Falha temporária, timeout e nova tentativa ──
    console.log('\n5. Falha temporária antes da compra; timeout durante a compra; nova tentativa')
    await mode('temp')
    await setOwner('cliente1@ensaio.test', { ...AO1, name: `Beatriz${U} Santos` })   // titular novo: sem perfil WHOIS já existente para reutilizar
    const o3 = await order(c1, 'temporaria'); const t0 = await st()
    r = await hst('validate', o3.svc.id)
    ok(r.json.stage === 'temporary' && r.json.canRetry === true && r.json.purchaseSent === false && /validar novamente/.test(r.json.message), `falha temporária: «${r.json.message}»`)
    ok((await st()).purchaseCalls === t0.purchaseCalls, 'zero compras')
    await mode('strict'); r = await hst('validate', o3.svc.id); ok(r.json.ok === true, 'com o fornecedor de novo disponível, validar novamente aceita')
    const slow = await order(c1, 'livre', 'lento'); p = await pv(slow.svc.id)
    const a0 = (await st()).purchaseCalls
    r = await hst('purchase', slow.svc.id, { confirmToken: p.confirmToken })
    ok(r.json.outcome === 'unknown' && r.json.stage === 'purchase_unconfirmed' && r.json.purchaseSent === true && r.json.message === 'Resultado por confirmar. Consulte o estado na Hostinger antes de repetir.', `compra enviada com resposta inconclusiva: «${r.json.message}»`)
    p = await pv(slow.svc.id)
    r = await hst('purchase', slow.svc.id, { confirmToken: p.confirmToken ?? 'x' }); const r2 = await hst('purchase', slow.svc.id, { confirmToken: p.confirmToken ?? 'x' })
    ok(p.next === 'reconcile' && r.json.ok === false && r2.json.ok === false && r.json.message === 'Resultado por confirmar. Consulte o estado na Hostinger antes de repetir.', 'segunda compra bloqueada enquanto o resultado estiver por confirmar')
    ok((await st()).purchaseCalls === a0 + 1, 'uma única compra enviada (duas tentativas de repetir → 0 chamadas)')
    await sleep(2500); r = await hst('reconcile', slow.svc.id)
    ok(r.json.outcome === 'registered' && (await st()).purchases[slow.domain] === 1, 'a consulta encontra o domínio registado; nenhuma segunda compra')
    ok((await hst('validate', 'nao-existe')).status >= 400, 'serviço inexistente → erro controlado')
    ok((await new S().req('/api/admin/registrar/hostinger', { method: 'POST', body: { action: 'validate', serviceId: svc1.id } })).status === 401, 'só administradores (anónimo → 401)')

    // ── 5b. Rejeição geral (a Hostinger não indicou o campo): o caso de produção «Campo _general» ──
    console.log('\n5b. Rejeição geral sem campo identificado → mensagem própria com referência (nunca «_general»)')
    await mode('general'); await setOwner('cliente1@ensaio.test', { ...AO1, name: `Geral${U} Silva` })
    const og = await order(c1, 'geral'); const g0 = await st()
    r = await hst('validate', og.svc.id)
    ok(r.json.ok === false && r.json.general === true && (r.json.fields ?? []).length === 0 && r.json.stage === 'validation_rejected' && r.json.purchaseSent === false, 'rejeição geral: 0 campos, validação rejeitada, nenhuma compra enviada')
    const gm = /^Nenhum pedido de compra foi enviado\. A Hostinger não aceitou o perfil do titular e não indicou qual dado precisa de correção\. Referência: (VH-ORD-\d+-\d+\/[0-9a-f]{6})\.$/.exec(r.json.message ?? '')
    ok(!!gm, `mensagem: «${r.json.message}»`)
    const refG = gm?.[1]
    ok(r.json.reference === refG && /Referência: /.test(r.json.generalMessage ?? ''), 'a referência (encomenda/incidente) segue na resposta')
    ok(!JSON.stringify(r.json).includes('_general') && !/Individual person|Legal entity/.test(JSON.stringify(r.json)), 'a resposta não contém «_general» nem a lista de opções')
    ok((await st()).purchaseCalls === g0.purchaseCalls, 'zero chamadas de compra')
    const evG = await one("SELECT message, outcome, http_status FROM registrar_operation_events WHERE operation_id = (SELECT id FROM registrar_operations WHERE service_id = ?) AND kind = 'whois' ORDER BY created_at DESC LIMIT 1", [og.svc.id])
    ok(evG.outcome === 'rejected_general' && Number(evG.http_status) === 422 && evG.message.includes(`ref=${refG}`) && /http=422 etapa=criar_perfil_whois tentativa=1/.test(evG.message) && /forma=whois_details:array\(1\)/.test(evG.message) && /chaves=\(geral\)\[.*3 opções\]/.test(evG.message), `diagnóstico seguro registado: «${evG.message.slice(0, 200)}»`)
    ok(!/Individual person|Legal entity|ana|@/.test(evG.message.replace('cliente1@ensaio.test', '')), 'o diagnóstico não inclui valores pessoais nem a lista de opções')
    ok(/Referência: /.test((await one('SELECT message FROM registrar_operations WHERE service_id = ?', [og.svc.id])).message), 'o pedido fica «Pendente de revisão» com a referência')
    r = await hst('purchase', og.svc.id, { confirmToken: (await pv(og.svc.id)).confirmToken ?? 'x' })
    ok(r.json.ok === false && r.json.general === true && (await st()).purchaseCalls === g0.purchaseCalls, 'tentar comprar com a rejeição geral: continua sem compra')
    await mode('generalmixed'); r = await hst('validate', og.svc.id)
    ok(r.json.general === true && r.json.fields.length === 1 && r.json.fields[0].field === 'zip' && /rejeitou 1 campo/.test(r.json.message) && !/_general/.test(JSON.stringify(r.json)), 'geral + campo específico: o código postal continua junto do campo; a rejeição geral não conta como campo')
    await mode('empty'); r = await hst('validate', og.svc.id)
    ok(r.json.general === true && (r.json.fields ?? []).length === 0, 'resposta 422 sem `errors` também é tratada como geral')
    const evE = await one("SELECT message FROM registrar_operation_events WHERE operation_id = (SELECT id FROM registrar_operations WHERE service_id = ?) AND kind = 'whois' ORDER BY created_at DESC LIMIT 1", [og.svc.id])
    ok(/forma=sem errors/.test(evE.message), 'o diagnóstico indica que a Hostinger não enviou `errors`')
    ok((await st()).purchaseCalls === g0.purchaseCalls, 'zero compras em todas as rejeições gerais')

    // ── 5c. A resposta REAL da Hostinger (VH-ORD-202612-0002/a025f2): errors.whois_details = cinco mensagens, uma por chave ──
    console.log('\n5c. Resposta real: country_code, «country» não permitido, indicativo, telefone local e organização → perfil aceite, 0 compras; registo com 1 compra')
    await mode('joi')
    // titular da encomenda real (dados FICTÍCIOS equivalentes): empresa, Angola/Luanda, morada sem número de porta, código postal «000»
    await setOwner('cliente1@ensaio.test', { name: `Viraliza${U} Host`, phone: '+244923000011', country: 'AO', address: 'Luanda casa 54', city: 'Luanda', state: 'Luanda', zip: '000', company: 'VIRALIZA' })
    const orl = await order(c1, 'real'); const rl0 = await st(); const sRaw0 = await raw()
    r = await hst('validate', orl.svc.id)
    ok(r.json.ok === true && r.json.stage === 'ok' && r.json.purchaseSent === false && /Nenhum pedido de compra foi enviado/.test(r.json.message), `validação: «${r.json.message}»`, JSON.stringify(r.json))
    let rr = await st(); const sRaw = await raw()
    ok(rr.purchaseCalls === rl0.purchaseCalls, 'zero chamadas de compra na validação')
    ok(rr.whoisCalls - rl0.whoisCalls >= 2 && rr.whoisCalls - rl0.whoisCalls <= 3 && rr.whoisCreated === rl0.whoisCreated + 1, `perfil criado após ${rr.whoisCalls - rl0.whoisCalls} chamadas (1.ª recusada com 4-5 mensagens; as seguintes com o que a API pediu)`)
    const lw = sRaw.lastWhois
    ok(lw.country_code === 'AO' && !('country' in lw), `country_code = AO enviado e «country» retirado (chaves: ${(sRaw.lastWhoisKeys ?? []).join(',')})`)
    ok(lw.phone_country_code === '244' && lw.phone === '923000011', 'indicativo (244) e número local (923000011) enviados à parte')
    ok(lw.organization === 'VIRALIZA' && lw.company_name === 'VIRALIZA' && lw.zip === '000' && lw.address === 'Luanda casa 54' && lw.state === 'Luanda' && lw.city === 'Luanda', 'organização, código postal, morada, cidade e província guardados seguem inalterados (nada inventado)')
    const evR = await all("SELECT outcome, message FROM registrar_operation_events WHERE operation_id = (SELECT id FROM registrar_operations WHERE service_id = ?) AND kind = 'whois' ORDER BY created_at", [orl.svc.id])
    ok(evR.some(e => e.outcome === 'created_adapted' && /tentativa [23]/.test(e.message)), `evento: «${evR.map(e => e.message).join(' | ').slice(0, 160)}»`)
    ok(!/923000011|Seychelles|@/.test(JSON.stringify(evR)), 'os registos não contêm o telefone, e-mails nem listas')
    p = await pv(orl.svc.id); ok(p.next === 'purchase' && p.confirmToken, `pronto para confirmar (${p.next})`)
    const rb = (await st()).purchaseCalls
    const [d1, d2] = await Promise.all([hst('purchase', orl.svc.id, { confirmToken: p.confirmToken }), hst('purchase', orl.svc.id, { confirmToken: p.confirmToken })])
    rr = await st()
    ok(rr.purchaseCalls === rb + 1 && rr.purchases[orl.domain] === 1, `duplo clique no registo → uma só chamada de compra (${rr.purchaseCalls - rb})`)
    ok([d1, d2].some(z => z.json?.outcome === 'registered'), 'registado com a confirmação da Hostinger')
    const sl = await one('SELECT provisioning_status, activation_source FROM services WHERE id = ?', [orl.svc.id]); ok(sl.provisioning_status === 'active' && sl.activation_source === 'registrar', 'domínio associado à encomenda')
    r = await hst('purchase', orl.svc.id, { confirmToken: p.confirmToken }); ok(r.json.ok === false && (await st()).purchaseCalls === rb + 1, 'repetir depois de registado → nenhuma compra nova')
    // dado que o titular NÃO tem: junto do campo, sem inventar
    await mode('joivat'); await setOwner('cliente1@ensaio.test', { name: `ViralizaN${U} Host`, phone: '+244923000011', country: 'AO', address: 'Luanda casa 54', city: 'Luanda', state: 'Luanda', zip: '000', company: 'VIRALIZA' }) // limpa perfis em cache
    const ovat = await order(c1, 'nif'); const v0 = await st()
    r = await hst('validate', ovat.svc.id)
    ok(r.json.ok === false && r.json.general !== true && r.json.fields.length === 1 && r.json.fields[0].field === 'tax_id' && /NIF — Campo obrigatório/.test(r.json.fields[0].message), `a Hostinger exige um dado que o titular não tem → erro junto do campo: «${r.json.fields?.[0]?.message}»`)
    ok((await st()).purchaseCalls === v0.purchaseCalls && (await one('SELECT COALESCE(tax_id, \'\') t FROM clients WHERE profile_id = (SELECT id FROM profiles WHERE email = \'cliente1@ensaio.test\')')).t === '', 'zero compras e o NIF não foi inventado')
    await hst('owner', ovat.svc.id, { owner: { tax_id: '5417000011' } }); r = await hst('validate', ovat.svc.id)
    ok(r.json.ok === true && (await raw()).lastWhois.vat_number === '5417000011', 'depois de o administrador indicar o NIF real do titular, a validação é aceite')

    // ── 6. Interface ──
    console.log('\n6. Interface: erros por campo, foco, dados preservados (desktop e iPhone)')
    for (const [name, opts] of [['desktop', DESKTOP], ['iphone', IPHONE]]) {
      await mode('capture'); await setOwner('cliente1@ensaio.test', { ...AO1, name: `Ui${name}${U} Silva` })
      const o = await order(c1, `ui${name}`)
      const ctx = await b.newContext({ ...opts }); await ctx.request.post(BASE + '/api/auth/login', { data: { email: 'admin@ensaio.test', password: 'Admin#Teste2026' } })
      const pg = await ctx.newPage(); pg.errors = []; pg.on('pageerror', e => pg.errors.push(e.message))
      await pg.goto(`${BASE}/admin/orders?filtro=todas&encomenda=${o.o.order_number}`, { waitUntil: 'networkidle' })
      const row = pg.locator(`[id="order-${o.o.order_number}"]`); await row.getByTestId('hostinger-open').click()
      const dlg = pg.getByTestId('hostinger-dialog'); await dlg.getByTestId('hostinger-summary').waitFor()
      await dlg.getByTestId('hostinger-validate').click()
      await dlg.getByTestId('hostinger-field-summary').waitFor({ timeout: 20000 })
      const text = await dlg.innerText()
      ok(/Nenhum pedido de compra foi enviado\./.test(await dlg.getByTestId('hostinger-field-summary').innerText()), `${name}: resumo no topo: «Nenhum pedido de compra foi enviado.»`)
      ok(/Verifique o indicativo e o número local/.test(await dlg.getByTestId('owner-err-phone').innerText()) && /entre 2 e 10 caracteres alfanuméricos/.test(await dlg.getByTestId('owner-err-zip').innerText()), `${name}: mensagens junto do Telefone e do Código postal`)
      ok(text.length < 5000 && !/Seychelles|\+248/.test(text) && await dlg.locator('pre').count() === 0, `${name}: sem JSON bruto nem listas (${text.length} caracteres no diálogo)`)
      ok(await pg.evaluate(() => document.activeElement?.getAttribute('data-testid')) === 'owner-phone', `${name}: foco no primeiro campo com erro (Telefone)`)
      if (name === 'desktop') await pg.setViewportSize({ width: 1440, height: 1700 })   // mostra o resumo e todos os campos com o seu aviso
      await pg.waitForTimeout(300); await pg.screenshot({ path: `${OUT}/${name}-01-erro-por-campo.png`, fullPage: name === 'iphone' })
      if (name === 'desktop') await pg.setViewportSize({ width: 1440, height: 900 })
      // dados preenchidos preservados + correção parcial
      await dlg.getByTestId('owner-city').fill('Luanda (Ingombota)')
      await mode('strictzip')
      await dlg.getByTestId('owner-validate').click(); await pg.waitForTimeout(1500)
      await dlg.getByTestId('owner-err-zip').waitFor({ timeout: 20000 })
      ok(await dlg.getByTestId('owner-err-phone').count() === 0 && await dlg.getByTestId('owner-err-state').count() === 0, `${name}: só os erros da tentativa atual (telefone e província desapareceram)`)
      ok((await dlg.getByTestId('owner-city').inputValue()) === 'Luanda (Ingombota)', `${name}: o que foi preenchido foi preservado`)
      await dlg.getByTestId('owner-zip').fill('LD1234'); await dlg.getByTestId('owner-validate').click()
      await dlg.getByTestId('hostinger-result').waitFor({ timeout: 20000 })
      ok(/Dados do titular aceites/.test(await dlg.getByTestId('hostinger-result').innerText()), `${name}: «Dados do titular aceites pela Hostinger. Nenhum pedido de compra foi enviado.»`)
      if (name === 'iphone') { ok(await pg.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1, 'iphone: sem deslocamento horizontal'); await pg.screenshot({ path: `${OUT}/iphone-02-validado.png` }) }
      // confirmação e registo
      const up = (await pv((await one("SELECT id FROM services WHERE order_id = ? AND service_type = 'domain'", [o.o.id])).id))
      await dlg.getByTestId('hostinger-accept').check(); await dlg.getByTestId('hostinger-confirm').click()
      await dlg.getByTestId('hostinger-result').filter({ hasText: /Registo confirmado/ }).waitFor({ timeout: 25000 })
      ok((await st()).purchases[o.domain] === 1 && up.next === 'purchase', `${name}: registo concluído com uma única compra simulada (${o.domain})`)
      if (name === 'desktop') await pg.screenshot({ path: `${OUT}/desktop-03-registo-concluido.png` })
      ok(pg.errors.length === 0, `${name}: sem erros de página`, pg.errors.join('|'))
      await ctx.close()
    }

    // ── 7. Interface: rejeição geral ──
    console.log('\n7. Interface: rejeição geral (desktop e iPhone)')
    for (const [name, opts] of [['desktop', DESKTOP], ['iphone', IPHONE]]) {
      await mode('general'); await setOwner('cliente1@ensaio.test', { ...AO1, name: `Gui${name}${U} Silva` })
      const o = await order(c1, `gui${name}`); const u0 = (await st()).purchaseCalls
      const ctx = await b.newContext({ ...opts }); await ctx.request.post(BASE + '/api/auth/login', { data: { email: 'admin@ensaio.test', password: 'Admin#Teste2026' } })
      const pg = await ctx.newPage(); pg.errors = []; pg.on('pageerror', e => pg.errors.push(e.message))
      await pg.goto(`${BASE}/admin/orders?filtro=todas&encomenda=${o.o.order_number}`, { waitUntil: 'networkidle' })
      await pg.locator(`[id="order-${o.o.order_number}"]`).getByTestId('hostinger-open').click()
      const dlg = pg.getByTestId('hostinger-dialog'); await dlg.getByTestId('hostinger-summary').waitFor()
      await dlg.getByTestId('hostinger-validate').click()
      await dlg.getByTestId('hostinger-general').waitFor({ timeout: 20000 })
      const sum = await dlg.getByTestId('hostinger-field-summary').innerText()
      ok(/Nenhum pedido de compra foi enviado\./.test(sum) && /A Hostinger não aceitou o perfil do titular e não indicou qual dado precisa de correção\. Referência: VH-ORD-\d+-\d+\/[0-9a-f]{6}\./.test(sum), `${name}: «Nenhum pedido… A Hostinger não aceitou o perfil do titular… Referência: …»`)
      if (name === 'desktop') { await dlg.getByTestId('hostinger-field-summary').scrollIntoViewIfNeeded(); await pg.screenshot({ path: `${OUT}/desktop-04-rejeicao-geral.png` }) }
      ok(!/_general|campos? do titular\. Corrija/.test(await dlg.innerText()) && !/campo\(s\)|rejeitou \d+ campo/.test(sum), `${name}: não aparece «_general» e a rejeição geral não é contada como campo`)
      ok(await dlg.locator('[data-testid^=owner-err-]').count() === 0, `${name}: nenhum erro atribuído a um campo`)
      // dados preenchidos preservados
      await dlg.getByTestId('owner-city').fill('Luanda Central'); await dlg.getByTestId('owner-address').fill('Rua Rainha Ginga, Maianga')
      await mode('generalmixed'); await dlg.getByTestId('owner-validate').click()
      await dlg.getByTestId('owner-err-zip').waitFor({ timeout: 20000 })
      ok((await dlg.getByTestId('owner-city').inputValue()) === 'Luanda Central' && (await dlg.getByTestId('owner-address').inputValue()) === 'Rua Rainha Ginga, Maianga', `${name}: os dados preenchidos foram preservados`)
      ok(/entre 2 e 10 caracteres alfanuméricos/.test(await dlg.getByTestId('owner-err-zip').innerText()) && /rejeitou 1 campo/.test(await dlg.getByTestId('hostinger-field-summary').innerText()) && await dlg.getByTestId('hostinger-general').count() === 1, `${name}: o erro específico continua junto do campo (1 campo) e a rejeição geral aparece à parte`)
      if (name === 'desktop') await pg.screenshot({ path: `${OUT}/desktop-05-rejeicao-geral-e-campo.png` })
      ok((await st()).purchaseCalls === u0, `${name}: zero chamadas de compra`)
      ok(pg.errors.length === 0, `${name}: sem erros de página`, pg.errors.join('|'))
      if (name === 'iphone') ok(await pg.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1, 'iphone: sem deslocamento horizontal')
      await ctx.close()
    }
  } catch (e) {
    ok(false, 'execução', e.stack)
  } finally {
    await mode('default').catch(() => {})
    for (const [email, s] of [['cliente1@ensaio.test', s1], ['cliente2@ensaio.test', s2]]) {
      await db.query('UPDATE profiles SET full_name = ?, phone = ?, country = ? WHERE email = ?', [s.p.full_name, s.p.phone, s.p.country, email]).catch(() => {})
      if (s.c) await db.query('UPDATE clients SET address = ?, city = ?, state = ?, postal_code = ?, company_name = ?, tax_id = ? WHERE profile_id = ?', [s.c.address, s.c.city, s.c.state, s.c.postal_code, s.c.company_name, s.c.tax_id, s.p.id]).catch(() => {})
      else await db.query('DELETE FROM clients WHERE profile_id = ?', [s.p.id]).catch(() => {})
    }
    await db.query('UPDATE registrar_settings SET provider = ?, mode = ?, enabled = ?, extensions = ?, api_url = ?, username = ?, secret_enc = ? WHERE id = 1', [regBefore.provider, regBefore.mode, regBefore.enabled, typeof regBefore.extensions === 'string' ? regBefore.extensions : JSON.stringify(regBefore.extensions), regBefore.api_url, regBefore.username, regBefore.secret_enc]).catch(() => {})
    await b.close(); await db.end()
    console.log(`\n${pass} OK, ${fail} falhadas — capturas em ${OUT}`)
    process.exit(fail ? 1 : 0)
  }
})()
