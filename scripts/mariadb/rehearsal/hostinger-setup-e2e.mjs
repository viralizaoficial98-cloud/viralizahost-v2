#!/usr/bin/env node
/**
 * Ensaio de «Concluir registo na Hostinger» (assinatura existente → POST /portfolio/{domain}/setup) contra a API SIMULADA (mock-hostinger.mjs). Base de ENSAIO apenas:
 * cria encomendas, aprova pagamentos e altera a configuração do registrador (reposta no fim).
 * Nenhum domínio real é comprado: o processo Next de ensaio fala só com http://127.0.0.1:12091.
 *
 *   BASE_URL=http://localhost:3000 HOSTINGER_SIM_URL=http://127.0.0.1:12091 APP_LOG=/caminho/next.log OUT=/tmp/hst \
 *     node --env-file=.env.local scripts/mariadb/rehearsal/hostinger-setup-e2e.mjs
 * Next de ensaio: REGISTRAR_TEST_PROVISIONING=1 e REGISTRAR_TIMEOUT_MS=2000; mock com --delay=4000.
 */
import mysql from 'mysql2/promise'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'

const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '')
const SIM = process.env.HOSTINGER_SIM_URL || 'http://127.0.0.1:12091'
const TOKEN = process.env.MOCK_HOSTINGER_TOKEN || 'hostinger-de-ensaio'
const OUT = process.env.OUT || './ui-shots-hostinger-setup'
mkdirSync(OUT, { recursive: true })
let pass = 0, fail = 0
const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? '✓' : '✗'} ${n}${!c && x ? ' — ' + String(x).slice(0, 400) : ''}`) }

class S {
  cookie = ''
  async req(path, { method = 'GET', body } = {}) {
    const res = await fetch(BASE + path, { method, redirect: 'manual', headers: { ...(this.cookie ? { cookie: this.cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
    for (const c of res.headers.getSetCookie?.() ?? []) { const [k, v] = c.split(';')[0].split('='); if (k === 'vh_session') this.cookie = v ? `vh_session=${v}` : '' }
    const text = await res.text(); let json = null; try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }
  login(email, password) { return this.req('/api/auth/login', { method: 'POST', body: { email, password } }) }
}
const db = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, dateStrings: true })
const one = async (sql, p = []) => (await db.query(sql, p))[0][0]
const rnd = () => randomBytes(3).toString('hex')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const rawStats = async () => (await (await fetch(`${SIM}/_stats`)).json())
let BASE_STATS = null
/** Contadores do simulador desde o início deste ensaio (o simulador pode ter corrido antes). */
const stats = async () => { const s = await rawStats(); return { ...s, purchaseCalls: s.purchaseCalls - BASE_STATS.purchaseCalls, setupCalls: s.setupCalls - BASE_STATS.setupCalls, nsCalls: s.nsCalls - BASE_STATS.nsCalls, reads: s.reads - BASE_STATS.reads } }

const c1 = new S(), c2 = new S(), adm = new S()
ok((await c1.login('cliente1@ensaio.test', 'Cliente#Um2026')).status === 200, 'login cliente 1')
ok((await c2.login('cliente2@ensaio.test', 'Cliente#Dois2026')).status === 200, 'login cliente 2')
ok((await adm.login('admin@ensaio.test', 'Admin#Teste2026')).status === 200, 'login administrador')
const reg = body => adm.req('/api/admin/integrations/registrar', { method: 'POST', body })
const act = body => adm.req('/api/admin/orders', { method: 'POST', body })
const hst = (action, serviceId, extra = {}) => adm.req('/api/admin/registrar/hostinger', { method: 'POST', body: { action, serviceId, ...extra } })
const pv = async serviceId => (await adm.req(`/api/admin/registrar/hostinger?serviceId=${serviceId}`)).json?.preview
const regBefore = await one('SELECT * FROM registrar_settings WHERE id = 1')
const c2Before = await one('SELECT p.country, c.postal_code FROM profiles p LEFT JOIN clients c ON c.profile_id = p.id WHERE p.email = ?', ['cliente2@ensaio.test'])

/** Encomenda de domínio .com do cliente (opcionalmente renomeada depois, para cenários do fornecedor). */
async function order(s, label, { pay = true, rename, ext = '.com' } = {}) {
  const dn = `${label}-${rnd()}${ext}`
  const lines = [{ type: 'domain', domain: dn, operation: 'register', years: 1 }]
  const q = await s.req('/api/checkout/quote', { method: 'POST', body: { lines } })
  if (!q.json?.quote?.valid) return { error: JSON.stringify(q.json?.quote?.lines?.map(l => l.error)) }
  const r = await s.req('/api/checkout/orders', { method: 'POST', body: { idempotencyKey: randomUUID(), lines, acceptedTotal: q.json.quote.total, paymentMethod: 'bank_transfer' } })
  const o = r.json?.order
  if (!o) return { error: r.text }
  let domain = dn
  if (rename) {
    domain = `${rename}-${rnd()}.com`
    await db.query('UPDATE services SET domain = ?, service_name = ? WHERE order_id = ?', [domain, `Registo de domínio ${domain}`, o.id])
    await db.query('UPDATE order_items SET domain_name = ? WHERE order_id = ?', [domain, o.id])
    await db.query('UPDATE orders SET domain_name = ? WHERE id = ?', [domain, o.id])
    await db.query('UPDATE domains SET name = ? WHERE order_id = ?', [domain.replace(/\.com$/, ''), o.id])
  }
  if (pay) await act({ action: 'approve', orderId: o.id })
  const svc = await one("SELECT * FROM services WHERE order_id = ? AND service_type = 'domain'", [o.id])
  return { o, domain, svc }
}


const simPost = path => fetch(`${SIM}${path}`, { method: 'POST' })
const svcOf = id => one('SELECT provisioning_status, activation_source FROM services WHERE id = ?', [id])
const opOf = id => one("SELECT status, provider_status, attempts FROM registrar_operations WHERE service_id = ? AND operation = 'register'", [id])
BASE_STATS = await rawStats()
try {
  let r = await reg({ action: 'save', provider: 'hostinger', mode: 'test', apiUrl: SIM, secret: TOKEN, extensions: ['.com'] })
  r = await reg({ action: 'test' })
  r = await reg({ action: 'save', provider: 'hostinger', mode: 'test', apiUrl: SIM, extensions: ['.com'], enabled: true })
  ok(r.status === 200, 'registrador Hostinger (ensaio) activo para .com', r.text)
  await simPost('/_setup?mode=ok'); await simPost('/_next_domain?mode=ok')
  await db.query("DELETE FROM registrar_contacts WHERE provider = 'hostinger'")   // perfis em cache de simuladores anteriores já não existem

  // ── A. Cenário real: compra devolve HTTP 500 → assinatura existe, não registada → concluir setup → confirmado, sem nova compra ──
  console.log('\nA. Compra HTTP 500 → assinatura não registada → «Concluir registo» → confirmado (0 compras adicionais)')
  const A = await order(c1, 'livre')
  let p = await pv(A.svc.id)
  ok(p?.next === 'purchase' && !!p.confirmToken, `antes da compra: «Confirmar e registar» (${p?.next})`)
  const oldToken = p.confirmToken
  await simPost('/_next_domain?mode=erro500')
  let s0 = await stats()
  r = await hst('purchase', A.svc.id, { confirmToken: p.confirmToken })
  let s1 = await stats()
  ok(r.json?.outcome === 'unknown' && r.json?.purchaseSent === true && s1.purchaseCalls === s0.purchaseCalls + 1, `compra com HTTP 500 → resultado por confirmar, 1 pedido de compra (${r.json?.outcome})`)
  ok((await svcOf(A.svc.id)).provisioning_status !== 'active', 'não fica «Registado» sem confirmação')
  p = await pv(A.svc.id)
  ok(p?.next === 'setup' && p.portfolio?.registered === false && p.blockers.length === 0, `a Hostinger tem a assinatura (portefólio, estado «${p?.portfolio?.status}») → «Concluir registo» (${p?.next})`)
  ok(p?.setup?.profile?.matches === true && p.setup.profile.mismatches.length === 0, 'o perfil WHOIS corresponde ao titular da encomenda')
  const prof = p?.setup?.profile
  ok(!!prof && prof.holder.email === p.owner.email && prof.holder.first_name === p.owner.first_name && prof.holder.last_name === p.owner.last_name && prof.holder.country === p.owner.country, 'o titular do perfil (nome, e-mail, país) é mostrado ao administrador e igual ao da encomenda')
  ok(p?.setup?.contacts && Object.values(p.setup.contacts).every(v => v === prof?.id), 'contactos explícitos: titular, administrativo, técnico e faturação = perfil WHOIS')
  // Compra bloqueada: com o token antigo, nem um pedido directo à API compra de novo
  r = await hst('purchase', A.svc.id, { confirmToken: oldToken })
  s1 = await stats()
  ok(r.json?.ok === false && s1.purchaseCalls === s0.purchaseCalls + 1, `nova compra bloqueada enquanto a assinatura existe (${r.json?.outcome}); continua 1 pedido de compra`)
  r = await hst('reconcile', A.svc.id)
  ok(r.json?.outcome === 'awaiting_setup', `consulta: pago e a aguardar configuração (${r.json?.outcome})`)
  p = await pv(A.svc.id)
  r = await hst('purchase', A.svc.id, { confirmToken: p.confirmToken ?? 'x' })
  ok(r.json?.ok === false && (await stats()).purchaseCalls === s0.purchaseCalls + 1, 'também bloqueada depois da consulta')
  r = await hst('setup', A.svc.id, { confirmToken: p.confirmToken })
  const s2 = await stats()
  ok(r.json?.outcome === 'registered' && s2.setupCalls === s1.setupCalls + 1 && s2.purchaseCalls === s0.purchaseCalls + 1, `setup concluído e CONFIRMADO pela Hostinger; 0 pedidos de compra adicionais (${r.json?.outcome})`)
  ok(JSON.stringify(s2.lastSetup?.contactKeys) === JSON.stringify(['admin_id', 'billing_id', 'owner_id', 'tech_id']) && Object.values(s2.lastSetup.contacts).every(v => v === prof.id), 'o setup enviou os quatro contactos explicitamente (perfil do titular)')
  ok((await svcOf(A.svc.id)).provisioning_status === 'active' && (await opOf(A.svc.id)).status === 'succeeded', 'serviço «Registado» só depois da confirmação')
  r = await hst('setup', A.svc.id, { confirmToken: p.confirmToken })
  ok((await stats()).setupCalls === s2.setupCalls && (await stats()).purchaseCalls === s0.purchaseCalls + 1, 'repetir depois de registado não envia nada')

  // ── B. Perfil incompatível ──
  console.log('\nB. Perfil WHOIS incompatível com o titular → bloqueado, nada enviado')
  const B = await order(c1, 'livre', { rename: 'recupera' })
  const other = await (await fetch(`${SIM}/_whois_seed`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tld: 'com', country: 'PT', entity_type: 'individual', whois_details: { first_name: 'Outra', last_name: 'Pessoa', email: `outra-${rnd()}@exemplo.test`, country: 'PT' } }) })).json()
  const sb0 = await stats()
  r = await adm.req(`/api/admin/registrar/hostinger?serviceId=${B.svc.id}&whoisId=${other.id}`)
  p = r.json?.preview
  ok(p?.next === 'blocked' && p.setup?.profile?.matches === false && p.setup.profile.mismatches.length >= 3 && !p.confirmToken, `pré-visualização: perfil ${other.id} incompatível (${p?.setup?.profile?.mismatches?.join(', ')})`)
  ok(/não corresponde ao titular/.test(p?.blockers?.[0] ?? ''), 'mensagem clara para o administrador')
  ok(!JSON.stringify(p.blockers).includes('Pessoa'), 'a mensagem de bloqueio não repete dados do perfil')
  r = await hst('setup', B.svc.id, { whoisId: other.id, confirmToken: 'qualquer' })
  ok(r.json?.ok === false && r.json?.outcome === 'blocked' && (await stats()).setupCalls === sb0.setupCalls, 'setup recusado com o perfil incompatível; 0 chamadas ao /setup')
  r = await hst('setup', B.svc.id, { whoisId: 99999999, confirmToken: 'qualquer' })
  ok(r.json?.ok === false && (await stats()).setupCalls === sb0.setupCalls, 'perfil inexistente na conta → recusado, 0 chamadas ao /setup')
  p = await pv(B.svc.id)
  ok(p?.next === 'setup', 'sem escolher perfil, o perfil do próprio titular continua a ser usado')

  // ── C. Duplo clique ──
  console.log('\nC. Duplo clique no «Concluir registo» → um só pedido ao /setup')
  const C = await order(c1, 'livre', { rename: 'recupera' })
  await simPost('/_setup?mode=aceita')
  p = await pv(C.svc.id)
  const sc0 = await stats()
  const both = await Promise.all([hst('setup', C.svc.id, { confirmToken: p.confirmToken }), hst('setup', C.svc.id, { confirmToken: p.confirmToken })])
  const sc1 = await stats()
  ok(sc1.setupCalls === sc0.setupCalls + 1 && sc1.purchaseCalls === sc0.purchaseCalls, `dois cliques simultâneos → 1 chamada ao /setup, 0 compras (${both.map(x => x.json?.outcome ?? x.status).join(' / ')})`)
  ok(both.some(x => x.status === 409 || x.json?.outcome === 'busy' || x.json?.outcome === 'pending'), 'o segundo clique é recusado ou só consulta')
  ok((await svcOf(C.svc.id)).provisioning_status !== 'active', 'pedido aceite mas ainda não confirmado → NÃO fica «Registado»')
  p = await pv(C.svc.id)
  ok(p?.next === 'reconcile' && !p.confirmToken, `depois do pedido só se pode consultar (${p?.next})`)
  r = await hst('setup', C.svc.id, { confirmToken: p.confirmToken ?? 'x' })
  ok(r.json?.ok === false && (await stats()).setupCalls === sc1.setupCalls, 'terceiro clique: não repete o pedido')
  r = await hst('reconcile', C.svc.id)
  ok(r.json?.outcome === 'pending' && (await svcOf(C.svc.id)).provisioning_status !== 'active', 'consulta: ainda não registado (inconclusivo)')
  await simPost(`/_setup_finish?domain=${C.domain}`)
  r = await hst('reconcile', C.svc.id)
  ok(r.json?.outcome === 'registered' && (await svcOf(C.svc.id)).provisioning_status === 'active' && (await stats()).setupCalls === sc1.setupCalls, 'quando a Hostinger confirma → «Registado», sem novo setup')

  // ── D. Resposta inconclusiva do setup ──
  console.log('\nD. Resposta inconclusiva do /setup (HTTP 500) → não repete, só consulta')
  const D = await order(c1, 'livre', { rename: 'recupera' })
  await simPost('/_setup?mode=erro500')
  p = await pv(D.svc.id)
  const sd0 = await stats()
  r = await hst('setup', D.svc.id, { confirmToken: p.confirmToken })
  const sd1 = await stats()
  ok(r.json?.ok === false && r.json?.outcome === 'unknown' && sd1.setupCalls === sd0.setupCalls + 1 && sd1.purchaseCalls === sd0.purchaseCalls, `HTTP 500 no setup → resultado por confirmar, 0 compras (${r.json?.outcome})`)
  ok((await opOf(D.svc.id)).provider_status === 'setup_unconfirmed' && (await svcOf(D.svc.id)).provisioning_status !== 'active', 'estado «conclusão pedida — por confirmar»; não fica «Registado»')
  p = await pv(D.svc.id)
  r = await hst('setup', D.svc.id, { confirmToken: p.confirmToken ?? 'x' })
  ok(p?.next === 'reconcile' && r.json?.ok === false && (await stats()).setupCalls === sd1.setupCalls, 'não repete o setup automaticamente; só consulta')
  await simPost(`/_setup_finish?domain=${D.domain}`)
  r = await hst('reconcile', D.svc.id)
  ok(r.json?.outcome === 'registered' && (await svcOf(D.svc.id)).provisioning_status === 'active', 'a consulta confirma o registo depois de a Hostinger concluir')

  // ── E. Setup recusado (422) → nada muda, pode tentar de novo ──
  console.log('\nE. Setup recusado (422): sem efeitos; repetir depois de corrigir')
  const E = await order(c1, 'livre', { rename: 'recupera' })
  await simPost('/_setup?mode=recusa422')
  p = await pv(E.svc.id)
  r = await hst('setup', E.svc.id, { confirmToken: p.confirmToken })
  ok(r.json?.ok === false && r.json?.outcome === 'needs_correction' && r.json?.canRetry === true, `422 → ${r.json?.outcome}`)
  p = await pv(E.svc.id)
  ok(p?.next === 'setup' && (await opOf(E.svc.id)).provider_status !== 'setup_requested', 'estado reposto: pode concluir de novo')
  await simPost('/_setup?mode=ok')
  r = await hst('setup', E.svc.id, { confirmToken: p.confirmToken })
  ok(r.json?.outcome === 'registered' && (await stats()).purchaseCalls === sd1.purchaseCalls, 'depois de corrigido: registado, 0 compras')

  // ── G. Painel no navegador: «Concluir registo na Hostinger» (desktop e telemóvel) ──
  console.log('\nG. Painel: diálogo «Concluir registo na Hostinger»')
  const { chromium, devices } = createRequire(import.meta.url)('playwright')
  const br = await chromium.launch()
  for (const [label, opts] of [['desktop', { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 }], ['telemovel', devices['iPhone 13']]]) {
    const U = await order(c1, 'livre', { rename: 'recupera' })
    const ctx = await br.newContext(opts); const pg = await ctx.newPage()
    const errors = []; pg.on('pageerror', e => errors.push(e.message))
    await pg.request.post(BASE + '/api/auth/login', { data: { email: 'admin@ensaio.test', password: 'Admin#Teste2026' } })
    await pg.goto(`${BASE}/admin/orders?filtro=activacao&encomenda=${U.o.order_number}`, { waitUntil: 'domcontentloaded' })
    await pg.locator(`[id="order-${U.o.order_number}"]`).getByTestId('hostinger-open').click()
    await pg.getByTestId('hostinger-setup-panel').waitFor()
    const txt = await pg.getByTestId('hostinger-dialog').innerText()
    ok(/Assinatura existente na Hostinger/.test(txt) && /não cria nova compra/.test(txt), `${label}: explica que a assinatura já existe e que não há nova compra`)
    ok(/Concluir registo na Hostinger/.test(await pg.getByTestId('hostinger-setup').innerText()), `${label}: botão «Concluir registo na Hostinger»`)
    ok(await pg.getByTestId('hostinger-confirm').count() === 0, `${label}: não há «Confirmar e registar» (sem compra)`)
    ok(await pg.getByTestId('hostinger-setup').isDisabled(), `${label}: exige marcar a confirmação`)
    await pg.getByTestId('hostinger-setup-accept').check()
    const sUi0 = await stats()
    await pg.getByTestId('hostinger-setup').dblclick()
    await pg.getByTestId('hostinger-result').waitFor()
    const sUi1 = await stats()
    ok(sUi1.setupCalls === sUi0.setupCalls + 1 && sUi1.purchaseCalls === sUi0.purchaseCalls, `${label}: duplo clique → 1 chamada ao /setup, 0 compras`)
    ok((await svcOf(U.svc.id)).provisioning_status === 'active' && /confirmado/i.test(await pg.getByTestId('hostinger-result').innerText()), `${label}: «Registado» só com a confirmação da Hostinger`)
    ok(await pg.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${label}: sem deslocamento horizontal`)
    await pg.screenshot({ path: `${OUT}/${label}-concluir-registo.png`, fullPage: true })
    ok(errors.length === 0, `${label}: sem erros JavaScript`, errors.join(' | '))
    await ctx.close()
  }
  await br.close()

  // ── F. Registo/diagnóstico sem dados pessoais ──
  console.log('\nF. Eventos e logs')
  const evs = (await db.query("SELECT e.message FROM registrar_operation_events e JOIN registrar_operations o ON o.id = e.operation_id WHERE o.service_id IN (?, ?)", [A.svc.id, D.svc.id]))[0].map(x => x.message ?? '').join('\n')
  ok(/perfil WHOIS \d+/.test(evs) && !evs.includes('@'), 'os eventos guardam só ids (sem e-mails)')
  if (process.env.APP_LOG) ok(!readFileSync(process.env.APP_LOG, 'utf8').includes(TOKEN), 'token nunca nos logs')
} finally {
  await simPost('/_setup?mode=ok'); await simPost('/_next_domain?mode=ok')
  if (regBefore) await db.query('UPDATE registrar_settings SET provider = ?, mode = ?, enabled = ?, api_url = ?, username = ?, secret_enc = ?, extensions = ? WHERE id = 1',
    [regBefore.provider, regBefore.mode, regBefore.enabled, regBefore.api_url, regBefore.username, regBefore.secret_enc, typeof regBefore.extensions === 'string' ? regBefore.extensions : JSON.stringify(regBefore.extensions ?? [])])
  else await db.query("UPDATE registrar_settings SET provider = 'none', enabled = 0, secret_enc = NULL, extensions = '[]' WHERE id = 1")
  await db.end()
}
console.log(`\n${pass} OK, ${fail} falhadas`)
process.exit(fail ? 1 : 0)
