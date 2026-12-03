#!/usr/bin/env node
/**
 * Ensaio da entrega automatizada de domínios («Aprovar e entregar domínio») com a Hostinger e o WHM SIMULADOS (zonas e DNS autoritativo incluídos). Base de ENSAIO apenas:
 * cria encomendas, aprova pagamentos e altera a configuração do registrador (reposta no fim).
 * Nenhum domínio real é comprado: o processo Next de ensaio fala só com http://127.0.0.1:12091.
 *
 *   BASE_URL=http://localhost:3000 HOSTINGER_SIM_URL=http://127.0.0.1:12091 APP_LOG=/caminho/next.log OUT=/tmp/hst \
 *     node --env-file=.env.local scripts/mariadb/rehearsal/domain-delivery-e2e.mjs
 * Next de ensaio: REGISTRAR_TEST_PROVISIONING=1 e REGISTRAR_TIMEOUT_MS=2000; mock com --delay=4000.
 */
import mysql from 'mysql2/promise'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'

const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '')
const SIM = process.env.HOSTINGER_SIM_URL || 'http://127.0.0.1:12091'
const TOKEN = process.env.MOCK_HOSTINGER_TOKEN || 'hostinger-de-ensaio'
const OUT = process.env.OUT || './ui-shots-entrega'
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


const WHM = process.env.WHM_SIM_URL || 'https://127.0.0.1:12087'
const whmCtl = async path => (await fetch(`${WHM}/json-api/${path}`)).json()
const whm = { zones: async () => (await whmCtl('_zones')), reset: () => whmCtl('_counters_reset'), dns: (ns1, ns2) => whmCtl(`_dns?${ns1 ? `ns1=${ns1}` : ''}&${ns2 ? `ns2=${ns2}` : ''}`), slow: ms => whmCtl(`_slowzone?ms=${ms}`), failZone: d => whmCtl(`_failzone?domain=${d}`), addZone: d => whmCtl(`_zone_add?domain=${d}`) }
const simPost = path => fetch(`${SIM}${path}`, { method: 'POST' })
const svcOf = id => one('SELECT provisioning_status FROM services WHERE id = ?', [id])
const opOf = id => one("SELECT * FROM registrar_operations WHERE service_id = ? AND operation = 'register'", [id])
const DEST = '203.0.113.10'   // IP público de documentação (RFC 5737): destino indicado pelo administrador
const deliver = (svc, token, extra = {}) => hst('deliver', svc, { confirmToken: token, destinationIp: DEST, ...extra })
const view = async svc => (await adm.req(`/api/admin/registrar/hostinger?serviceId=${svc}`)).json
const setNs = (orderId, ns) => db.query('UPDATE order_items SET nameservers = ? WHERE order_id = ?', [JSON.stringify({ useDefault: false, ns }), orderId])
const zoneRows = async d => (await db.query('SELECT status FROM domain_zones WHERE domain = ?', [d]))[0]

BASE_STATS = await rawStats()
try {
  let r = await reg({ action: 'save', provider: 'hostinger', mode: 'test', apiUrl: SIM, secret: TOKEN, extensions: ['.com'] })
  r = await reg({ action: 'test' })
  r = await reg({ action: 'save', provider: 'hostinger', mode: 'test', apiUrl: SIM, extensions: ['.com'], enabled: true })
  ok(r.status === 200, 'registrador Hostinger (ensaio) activo para .com', r.text)
  await db.query("DELETE FROM registrar_contacts WHERE provider = 'hostinger'")
  await simPost('/_next_domain?mode=ok'); await simPost('/_setup?mode=ok'); await whm.dns('ok', 'ok'); await whm.reset()
  const wz0 = (await whm.zones()).zones.length

  // ── 1. Domínio novo pago: uma aprovação → registado, zona criada, DNS activo, na conta certa ──
  console.log('\n1. Domínio novo pago → «Aprovar e entregar» (1 aprovação)')
  const A = await order(c1, 'livre')
  let v = await view(A.svc.id)
  ok(v.delivery?.stage === 'not_approved' && v.delivery.nextAction.kind === 'approve' && v.delivery.nextAction.label === 'Aprovar e entregar domínio', `painel: «${v.delivery?.nextAction?.label}» disponível com o pagamento confirmado`)
  ok(['payment', 'domain', 'price', 'owner', 'whois', 'nameservers'].every(k => v.delivery.checks.some(c => c.key === k)) && v.delivery.checks.filter(c => c.blocking).every(c => c.ok), 'validação prévia: pagamento, domínio, preço, titular, WHOIS e nameservers')
  const p0 = await stats()
  r = await deliver(A.svc.id, v.preview.confirmToken)
  const p1 = await stats(), w1 = await whm.zones()
  ok(r.json?.outcome === 'delivered' && r.json?.delivery?.statusLine === 'Domínio registado · DNS activo', `entrega concluída com uma aprovação (${r.json?.outcome})`, JSON.stringify(r.json?.steps))
  ok(p1.purchaseCalls === p0.purchaseCalls + 1 && p1.purchases[A.domain] === 1, 'um único pedido de compra ao registrador')
  ok(w1.zones.includes(A.domain) && w1.counters.adddns === 1, 'zona criada no WHM (a única criação)')
  const opA = await opOf(A.svc.id)
  ok(opA.status === 'succeeded' && opA.dns_status === 'confirmed' && opA.delivery_stage === 'delivered' && opA.dns_mode === 'viraliza' && opA.approved_by, 'estado persistido: registado, DNS confirmado, aprovação auditada')
  ok(/ns1\.viralizahost\.com:soa/.test((await db.query("SELECT message FROM registrar_operation_events WHERE operation_id = ? AND kind = 'dns' ORDER BY created_at DESC LIMIT 1", [opA.id]))[0][0]?.message ?? ''), 'verificação: ns1 e ns2 com SOA autoritativo')
  ok((await svcOf(A.svc.id)).provisioning_status === 'active' && (await one('SELECT COUNT(*) n FROM services WHERE order_id = ?', [A.o.id])).n === 1, 'serviço activo, sem duplicados')
  const own = await one('SELECT p.email FROM services s JOIN profiles p ON p.id = s.profile_id WHERE s.id = ?', [A.svc.id])
  ok(own.email === 'cliente1@ensaio.test', 'aparece na conta certa (cliente 1)')
  r = await deliver(A.svc.id, v.preview.confirmToken)
  ok(r.json?.ok !== undefined && (await stats()).purchaseCalls === p1.purchaseCalls && (await whm.zones()).counters.adddns === 1, 'repetir a aprovação depois de entregue não compra nem cria zona')

  // ── 2. Compra com HTTP 500 → assinatura pending_setup → retoma o setup, sem segunda compra ──
  console.log('\n2. Compra HTTP 500 → assinatura pending_setup → setup retomado, sem 2.ª compra')
  const B = await order(c1, 'livre')
  v = await view(B.svc.id)
  await simPost('/_next_domain?mode=erro500')
  const b0 = await stats()
  r = await deliver(B.svc.id, v.preview.confirmToken)
  const b1 = await stats()
  ok(r.json?.outcome === 'delivered', `entrega concluída (${r.json?.outcome})`, JSON.stringify(r.json?.steps))
  ok(b1.purchaseCalls === b0.purchaseCalls + 1 && b1.setupCalls === b0.setupCalls + 1 && b1.purchases[B.domain] === 1, 'um pedido de compra (HTTP 500) + um setup; nenhuma segunda compra')
  ok(r.json?.steps?.some(x => /inconclusiva/.test(x)) && r.json?.steps?.some(x => /setup/.test(x)), 'o progresso mostra: resposta inconclusiva → consulta → setup')
  ok((await svcOf(B.svc.id)).provisioning_status === 'active', '«Registado» só após a confirmação da Hostinger')

  // ── 3. viralizaia.com: registado, delegação publicada, ns1/ns2 REFUSED (zona em falta) → zona criada e verificada ──
  console.log('\n3. Situação viralizaia.com: registado + delegação publicada + REFUSED nos dois servidores')
  const C = await order(c1, 'livre', { rename: 'viralizaia' })
  const z0 = await whm.zones()
  ok(!z0.zones.includes(C.domain), 'a zona não existe no WHM')
  v = await view(C.svc.id)
  ok(v.preview.next === 'link', `o domínio já está registado na conta Hostinger (${v.preview.next})`)
  const dnsBefore = await hst('dns', C.svc.id)
  ok(dnsBefore.json?.ok === false && /pendente/i.test(dnsBefore.json?.message ?? ''), 'verificação inicial: DNS pendente (os dois servidores recusam)')
  const c0 = await stats()
  r = await deliver(C.svc.id, v.preview.confirmToken)
  const c1s = await stats(), w3 = await whm.zones()
  ok(r.json?.outcome === 'delivered' && c1s.purchaseCalls === c0.purchaseCalls && c1s.setupCalls === c0.setupCalls, `associado, zona criada e DNS liberado; 0 compras e 0 setups (${r.json?.outcome})`, JSON.stringify(r.json?.steps))
  const ev = (await db.query("SELECT e.message FROM registrar_operation_events e JOIN registrar_operations o ON o.id = e.operation_id WHERE o.service_id = ? AND e.kind = 'dns' ORDER BY e.created_at", [C.svc.id]))[0].map(x => x.message).join(' | ')
  ok(w3.zones.includes(C.domain) && /zona de .* criada/.test(ev) && /ns1\.viralizahost\.com:soa ns2\.viralizahost\.com:soa/.test(ev), 'zona criada e ambos os servidores verificados com SOA')
  ok((await opOf(C.svc.id)).dns_status === 'confirmed' && (await svcOf(C.svc.id)).provisioning_status === 'active', 'estado DNS liberado; serviço activo')
  ok((await opOf(C.svc.id)).dns_target_ip === DEST && /destino 203\.0\.113\.10/.test(ev), 'a zona usa apenas o destino indicado pelo administrador (nenhum IP inventado)')

  // ── 4. Zona já existente ──
  console.log('\n4. Zona já existente → não cria outra')
  const D = await order(c1, 'livre')
  await whm.addZone(D.domain); await whm.reset()
  v = await view(D.svc.id)
  r = await deliver(D.svc.id, v.preview.confirmToken)
  ok(r.json?.outcome === 'delivered' && (await whm.zones()).counters.adddns === 0, `entregue com a zona existente; 0 criações (${r.json?.outcome})`)
  ok((await zoneRows(D.domain)).length === 1 && (await zoneRows(D.domain))[0].status === 'existing', 'zona registada como existente')

  // ── 5. Nameservers externos ──
  console.log('\n5. Nameservers externos: aplica e verifica a delegação; a zona é do fornecedor externo')
  const E = await order(c1, 'livre')
  await setNs(E.o.id, ['ana.ns.cloudflare.com', 'bob.ns.cloudflare.com']); await whm.reset()
  v = await view(E.svc.id)
  ok(v.preview.nameservers?.join() === 'ana.ns.cloudflare.com,bob.ns.cloudflare.com', 'pré-visualização mostra os nameservers externos escolhidos')
  r = await deliver(E.svc.id, v.preview.confirmToken)
  const opE = await opOf(E.svc.id)
  ok(r.json?.outcome === 'delivered' && opE.dns_mode === 'external' && opE.dns_stage === 'external_confirmed' && opE.ns_status === 'applied' && (await whm.zones()).counters.adddns === 0, `delegação aplicada e confirmada; nenhuma zona criada no WHM (${r.json?.outcome})`)
  ok(/gerida no fornecedor externo/.test(opE.dns_detail ?? ''), 'mensagem: zona gerida pelo fornecedor externo')

  // ── 6. Domínio + alojamento na mesma encomenda ──
  console.log('\n6. Domínio + alojamento: espera a zona do WHM, sem zona paralela')
  const dom6 = `conjunto-${rnd()}.com`
  const lines6 = [{ type: 'product', slug: 'hosting-start', cycle: '1year', domain: dom6, domainMode: 'register' }, { type: 'domain', domain: dom6, operation: 'register', years: 1 }]
  const q6 = await c1.req('/api/checkout/quote', { method: 'POST', body: { lines: lines6 } })
  const o6 = (await c1.req('/api/checkout/orders', { method: 'POST', body: { idempotencyKey: randomUUID(), lines: lines6, acceptedTotal: q6.json?.quote?.total, paymentMethod: 'bank_transfer' } })).json?.order
  ok(!!o6, 'encomenda conjunta criada', JSON.stringify(q6.json?.quote?.lines?.map(l => l.error)))
  await db.query("UPDATE services SET provisioning_status = 'manual_required' WHERE order_id = ? AND service_type <> 'domain'", [o6.id])   // o alojamento ainda não está activo
  await act({ action: 'approve', orderId: o6.id })
  await db.query("UPDATE services SET provisioning_status = 'manual_required' WHERE order_id = ? AND service_type <> 'domain'", [o6.id])
  const dsvc = await one("SELECT * FROM services WHERE order_id = ? AND service_type = 'domain'", [o6.id]), hsvc = await one("SELECT * FROM services WHERE order_id = ? AND service_type <> 'domain'", [o6.id])
  await db.query("DELETE FROM hosting_accounts WHERE service_id = ?", [hsvc.id])
  await whm.reset()
  v = await view(dsvc.id)
  r = await deliver(dsvc.id, v.preview.confirmToken)
  const op6 = await opOf(dsvc.id)
  ok(op6.dns_mode === 'hosting' && op6.dns_stage === 'waiting_hosting' && op6.status === 'succeeded' && (await whm.zones()).counters.adddns === 0, `registado; DNS a aguardar o alojamento; zona NÃO criada pela entrega (${op6.dns_stage})`)
  ok(/Domínio registado · DNS pendente/.test(r.json?.delivery?.statusLine ?? '') && r.json?.delivery?.nextAction?.kind === 'resume_dns', 'painel: «Domínio registado · DNS pendente» e «Retomar configuração DNS»')
  await db.query("UPDATE services SET provisioning_status = 'pending' WHERE id = ?", [hsvc.id])
  r = await act({ action: 'provision', serviceId: hsvc.id })
  const op6b = await opOf(dsvc.id), w6 = await whm.zones()
  ok(op6b.dns_status === 'confirmed' && w6.zones.includes(dom6) && w6.counters.adddns === 0 && (await zoneRows(dom6)).length <= 1, `alojamento aprovisionado → o WHM criou a zona → DNS verificado automaticamente; 0 criações de zona pela entrega (${op6b.dns_stage}/${op6b.dns_status}; adddns=${w6.counters.adddns} createacct=${w6.counters.createacct}; ${op6b.dns_detail})`)
  ok((await one('SELECT COUNT(*) n FROM services WHERE order_id = ?', [o6.id])).n === 2 && (await zoneRows(dom6)).length <= 1, 'sem serviços nem zonas duplicados')

  // ── 7. Falha após a criação da zona, DNS recusado e retoma ──
  console.log('\n7. Falha após criar a zona → retoma sem duplicar; servidor a recusar → «DNS pendente» → retomar')
  const F = await order(c1, 'livre')
  await whm.failZone(F.domain); await whm.reset()
  v = await view(F.svc.id)
  r = await deliver(F.svc.id, v.preview.confirmToken)
  const w7 = await whm.zones()
  ok(r.json?.outcome === 'delivered' && w7.counters.adddns === 1 && (await zoneRows(F.domain)).length === 1, `o WHM criou a zona mas respondeu com erro: confirmada e não duplicada (adddns=${w7.counters.adddns})`)
  const G = await order(c1, 'livre')
  await whm.dns('ok', 'refuse'); await whm.reset()
  v = await view(G.svc.id)
  r = await deliver(G.svc.id, v.preview.confirmToken)
  const g0 = await stats()
  const opG = await opOf(G.svc.id)
  ok(r.json?.outcome === 'registered_dns_pending' && /Domínio registado · DNS pendente/.test(r.json?.delivery?.statusLine ?? '') && opG.dns_stage === 'refused', `ns2 recusa mesmo com a zona: «${r.json?.delivery?.statusLine}» (${opG.dns_stage})`)
  ok(r.json?.delivery?.nextAction?.label === 'Retomar configuração DNS' && /ns2\.viralizahost\.com/.test(opG.dns_detail ?? ''), 'oferece «Retomar configuração DNS» e indica o servidor que recusa')
  await whm.dns('ok', 'ok')
  r = await hst('resume_dns', G.svc.id)
  const g1 = await stats()
  ok(r.json?.outcome === 'delivered' && g1.purchaseCalls === g0.purchaseCalls && g1.setupCalls === g0.setupCalls && (await whm.zones()).counters.adddns === 1, `retoma: DNS activo; 0 compras, 0 setups, nenhuma zona nova (${r.json?.outcome}; purchases ${g0.purchaseCalls}->${g1.purchaseCalls} setups ${g0.setupCalls}->${g1.setupCalls} adddns=${(await whm.zones()).counters.adddns}; ${r.json?.message})`)
  // propagação pendente: delegação ainda não publicada
  const H = await order(c1, 'livre')
  const hdom = H.domain
  v = await view(H.svc.id)
  await simPost(`/_hold?domain=${hdom}`)
  r = await deliver(H.svc.id, v.preview.confirmToken)
  ok((await opOf(H.svc.id)).dns_stage === 'wrong_delegation' && r.json?.outcome === 'registered_dns_pending', 'delegação ainda a apontar para outros servidores → «propagação/delegação pendente» (≠ zona em falta)')
  await simPost(`/_hold?domain=${hdom}&off=1`)
  r = await hst('resume_dns', H.svc.id)
  ok(r.json?.outcome === 'delivered', 'delegação publicada → retoma confirma')
  await whm.dns('ok', 'drop')
  const I = await order(c1, 'livre'); v = await view(I.svc.id)
  r = await deliver(I.svc.id, v.preview.confirmToken)
  ok((await opOf(I.svc.id)).dns_stage === 'unreachable', 'servidor sem resposta distingue-se de recusa')
  await whm.dns('ok', 'ok')

  // ── 8. Duplo clique e reinício ──
  console.log('\n8. Duplo clique e reinício do processo')
  const J = await order(c1, 'livre'); v = await view(J.svc.id); await whm.reset()
  const j0 = await stats()
  const both = await Promise.all([deliver(J.svc.id, v.preview.confirmToken), deliver(J.svc.id, v.preview.confirmToken)])
  const j1 = await stats(), wj = await whm.zones()
  ok(j1.purchaseCalls === j0.purchaseCalls + 1 && wj.counters.adddns <= 1 && (await zoneRows(J.domain)).length === 1, `dois cliques → 1 compra e 1 zona (${both.map(x => x.json?.outcome ?? x.status).join(' / ')})`)
  ok(both.some(x => x.json?.outcome === 'delivered') && (await one('SELECT COUNT(*) n FROM services WHERE order_id = ?', [J.o.id])).n === 1, 'uma entrega concluída; sem serviços duplicados na Área do Cliente')
  // reinício: operação registada, DNS a meio (zona já criada no WHM, bloqueio expirado) → retoma sem criar outra
  const K = await order(c1, 'livre'); v = await view(K.svc.id)
  await whm.dns('ok', 'refuse'); await deliver(K.svc.id, v.preview.confirmToken); await whm.dns('ok', 'ok'); await whm.reset()
  await db.query("UPDATE registrar_operations SET locked_until = NULL, dns_stage = 'zone_created', dns_status = 'pending' WHERE service_id = ?", [K.svc.id])
  const k0 = await stats()
  r = await hst('resume_dns', K.svc.id)
  ok(r.json?.outcome === 'delivered' && (await whm.zones()).counters.adddns === 0 && (await stats()).purchaseCalls === k0.purchaseCalls && (await zoneRows(K.domain)).length === 1, 'após «reinício»: a retoma encontra a zona e não cria outra, nem compra')

  // ── 9. Por pagar e contas ──
  console.log('\n9. Encomenda por pagar e cliente de outra conta')
  const U = await order(c1, 'livre', { pay: false })
  r = await deliver(U.svc.id, 'x')
  ok(r.status === 409 && (await stats()).purchases?.[U.domain] === undefined, `por pagar: «Aprovar e entregar» bloqueado (HTTP ${r.status})`)
  r = await hst('resume_dns', U.svc.id)
  ok(r.status === 409, 'por pagar: «Retomar DNS» bloqueado')
  r = await c1.req('/api/admin/registrar/hostinger', { method: 'POST', body: { action: 'deliver', serviceId: A.svc.id, confirmToken: 'x' } })
  ok(r.status === 401 || r.status === 403, `cliente não pode usar as ações de entrega (HTTP ${r.status})`)
  r = await c2.req('/api/client/domains', { method: 'POST', body: { action: 'check_dns', serviceId: A.svc.id } })
  ok(r.status === 404, `cliente de outra conta não gere o domínio (HTTP ${r.status})`)
  r = await c1.req('/api/client/domains', { method: 'POST', body: { action: 'check_dns', serviceId: A.svc.id } })
  ok(r.status === 200 && r.json?.status === 'confirmed' && !JSON.stringify(r.json).includes('cliente1@'), `o dono verifica o DNS (só leitura): ${r.json?.status}`)
  r = await c1.req('/api/client/domains', { method: 'POST', body: { action: 'check_dns', serviceId: U.svc.id } })
  ok(r.status === 409, 'domínio ainda não registado: gestão bloqueada')
  const none = await c2.req('/domains'); const mine = await c1.req('/domains')
  ok(!none.text?.includes(A.domain) && mine.text?.includes(A.domain), 'a lista «Os meus domínios» só mostra o domínio ao dono')

  // ── 10. Mensagens sem dados pessoais ──
  console.log('\n10. Mensagens e histórico')
  const all = (await db.query("SELECT e.message FROM registrar_operation_events e WHERE e.created_at > NOW() - INTERVAL 1 HOUR"))[0].map(x => x.message ?? '').join('\n') + JSON.stringify((await view(A.svc.id)).delivery)
  ok(!/@ensaio\.test|Bearer|token-de-ensaio|hostinger-de-ensaio/.test(all), 'eventos e vista sem e-mails, tokens nem credenciais')
  if (process.env.APP_LOG) ok(!readFileSync(process.env.APP_LOG, 'utf8').includes(TOKEN), 'token nunca nos logs')

  // ── 12. Contrato do adddns (IP obrigatório) e expiração do bloqueio com a 1.ª operação em curso ──
  console.log('\n12. Sem destino: estado acionável · bloqueio expirado com operação em curso')
  const expireLock = svcId => db.query("UPDATE registrar_operations SET locked_until = CURRENT_TIMESTAMP(6) - INTERVAL 1 SECOND WHERE service_id = ?", [svcId])
  const N = await order(c1, 'livre')
  await whm.reset()
  v = await view(N.svc.id)
  const n0 = await stats()
  r = await deliver(N.svc.id, v.preview.confirmToken, { destinationIp: undefined })
  const opN = await opOf(N.svc.id), wN = await whm.zones()
  const n1 = await stats()
  ok(r.json?.outcome === 'registered_dns_pending' && opN.dns_stage === 'awaiting_destination' && opN.status === 'succeeded', `sem IP de alojamento: registado, DNS em «awaiting_destination» (${opN.dns_stage})`)
  ok(wN.counters.adddns === 0 && wN.counters.adddnsNoIp === 0 && !wN.zones.includes(N.domain), 'o adddns NÃO foi enviado sem IP (0 chamadas) e a zona não foi criada')
  ok(r.json?.delivery?.dns?.needsDestination === true && r.json?.delivery?.nextAction?.kind === 'resume_dns' && /IP público/.test(r.json?.delivery?.nextAction?.hint ?? ''), 'estado acionável: pede o IP e oferece «Retomar configuração DNS»')
  ok(n1.purchaseCalls - n0.purchaseCalls === 1, 'uma única compra até aqui')
  r = await hst('resume_dns', N.svc.id, { destinationIp: '10.0.0.5' })
  ok(r.status === 400 && (await whm.zones()).counters.adddns === 0, `IP privado recusado (HTTP ${r.status}); nada enviado ao WHM`)
  r = await hst('resume_dns', N.svc.id)
  ok((await opOf(N.svc.id)).dns_stage === 'awaiting_destination' && (await whm.zones()).counters.adddns === 0, 'retomar sem IP continua à espera, sem tocar no WHM')
  r = await hst('resume_dns', N.svc.id, { destinationIp: DEST })
  const n2 = await stats(), wN2 = await whm.zones()
  ok(r.json?.outcome === 'delivered' && wN2.counters.adddns === 1 && wN2.counters.adddnsNoIp === 0 && n2.purchaseCalls === n1.purchaseCalls && n2.setupCalls === n1.setupCalls, 'com IP válido: só o DNS é retomado (1 adddns com IP; 0 compras, 0 registos novos)')
  ok((await zoneRows(N.domain)).length === 1 && (await one("SELECT COUNT(*) n FROM services WHERE order_id = ?", [N.o.id])).n === 1, 'uma zona e um serviço, sem duplicados')

  // 12b. Bloqueio expirado com a COMPRA ainda em curso (resposta lenta do fornecedor): a 2.ª operação consulta, não compra de novo
  const Lz = await order(c1, 'lento')
  v = await view(Lz.svc.id)
  const l0 = await stats()
  const first = deliver(Lz.svc.id, v.preview.confirmToken)
  await sleep(900); await expireLock(Lz.svc.id)
  const v2 = await view(Lz.svc.id)
  const second = deliver(Lz.svc.id, v2.preview.confirmToken)
  const [fr, sr] = await Promise.all([first, second])
  v = await view(Lz.svc.id); if (v.preview.next !== 'done') await deliver(Lz.svc.id, v.preview.confirmToken)
  const l1 = await stats()
  ok(l1.purchaseCalls - l0.purchaseCalls === 1, `bloqueio expirado com a compra em curso: ${l1.purchaseCalls - l0.purchaseCalls} compra (HTTP ${fr.status}/${sr.status})`)
  const opL = await opOf(Lz.svc.id), nL = (await one("SELECT COUNT(*) n FROM services WHERE order_id = ?", [Lz.o.id])).n
  ok(opL.status === 'succeeded' && nL === 1 && (await zoneRows(Lz.domain)).length <= 1, `registado uma vez; um só serviço; no máximo uma zona (op=${opL.status}/${opL.provider_status} serviços=${nL} next=${v.preview.next} 1.ª=${fr.json?.outcome} 2.ª=${sr.json?.outcome ?? sr.json?.error})`)

  // 12c. Bloqueio expirado com a CRIAÇÃO DA ZONA ainda em curso: a 2.ª operação não chama o adddns
  const Mz = await order(c1, 'livre')
  v = await view(Mz.svc.id); await deliver(Mz.svc.id, v.preview.confirmToken, { destinationIp: undefined })
  await whm.reset(); await whm.slow(4000)
  const z1 = hst('resume_dns', Mz.svc.id, { destinationIp: DEST })
  await sleep(900); await expireLock(Mz.svc.id)
  const z2r = await hst('resume_dns', Mz.svc.id, { destinationIp: DEST })
  const mid = await whm.zones()
  const opMid = await opOf(Mz.svc.id)
  ok(mid.counters.adddns === 1 && /em curso/.test(z2r.json?.message ?? opMid.dns_detail ?? ''), `2.ª operação com o bloqueio expirado não cria outra zona (adddns=${mid.counters.adddns}; ${opMid.dns_detail?.slice(0, 80)})`)
  await z1; await whm.slow(0)
  r = await hst('resume_dns', Mz.svc.id)
  const endZ = await whm.zones()
  ok(r.json?.outcome === 'delivered' && endZ.counters.adddns === 1 && (await zoneRows(Mz.domain)).length === 1, `acabada a 1.ª, a retoma confirma o DNS: 1 adddns, 1 zona (${r.json?.outcome})`)
  const unl = await one("SELECT locked_until, lock_token FROM registrar_operations WHERE service_id = ?", [Mz.svc.id])
  ok(unl.locked_until === null && unl.lock_token === null, 'bloqueio libertado no fim (só o dono o liberta)')

  // ── 11. Navegador: painel (janela «Registar na Hostinger») e Área do Cliente, computador e telemóvel ──
  console.log('\n11. Navegador: painel e Área do Cliente')
  const { chromium } = (await import('node:module')).createRequire(import.meta.url)('playwright')
  const OUT = process.env.OUT || './ui-shots-entrega-dominios'
  mkdirSync(OUT, { recursive: true })
  const HH = await order(c1, 'livre'), PP = await order(c1, 'livre')
  await whm.dns('ok', 'refuse'); await whm.reset()
  v = await view(HH.svc.id); await deliver(HH.svc.id, v.preview.confirmToken)       // HH: registado · DNS pendente
  await whm.dns('ok', 'ok')
  const browser = await chromium.launch()
  try {
    const shot = (page, name) => page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true })
    const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
    await adminCtx.request.post(BASE + '/api/auth/login', { data: { email: 'admin@ensaio.test', password: 'Admin#Teste2026' } })
    const ap = await adminCtx.newPage(); const errs = []; ap.on('pageerror', e => errs.push(e.message))
    // Pendente de entrega: validação, aprovação única
    await ap.goto(`${BASE}/admin/orders?filtro=todas&encomenda=${PP.o.order_number}`, { waitUntil: 'networkidle' })
    await ap.locator(`[id="order-${PP.o.order_number}"]`).getByTestId('hostinger-open').click()
    await ap.getByTestId('delivery-panel').waitFor()
    ok(await ap.getByTestId('delivery-checks').count() === 1 && await ap.getByTestId('delivery-approve').isDisabled(), 'painel: validações visíveis e «Aprovar e entregar domínio» desactivado até confirmar')
    await shot(ap, 'admin-aprovar')
    await ap.getByTestId('delivery-accept').check()
    await ap.getByTestId('delivery-approve').click()
    await ap.getByTestId('delivery-status').filter({ hasText: 'Domínio registado · DNS pendente' }).waitFor({ timeout: 60000 })
    ok(await ap.getByTestId('delivery-destination-ip').count() === 1 && await ap.getByTestId('delivery-resume-dns').isDisabled(), 'sem destino: «Domínio registado · DNS pendente» pede o IP e «Retomar» fica desactivado')
    await shot(ap, 'admin-sem-destino')
    await ap.getByTestId('delivery-destination-ip').fill(DEST)
    await ap.getByTestId('delivery-resume-dns').click()
    await ap.getByTestId('delivery-status').filter({ hasText: 'Domínio registado · DNS activo' }).waitFor({ timeout: 60000 })
    ok(/DNS activo/.test(await ap.getByTestId('delivery-status').innerText()) && await ap.getByTestId('delivery-history').count() === 1, 'IP indicado → retoma só o DNS → «Domínio registado · DNS activo», com histórico')
    await shot(ap, 'admin-entregue')
    await ap.keyboard.press('Escape')
    // DNS pendente → Retomar
    const ap2 = await adminCtx.newPage()
    await ap2.goto(`${BASE}/admin/orders?filtro=todas&encomenda=${HH.o.order_number}`, { waitUntil: 'networkidle' })
    ok(await ap2.getByTestId('dns-pending').first().innerText().then(t => /Domínio registado · DNS pendente/.test(t)), 'lista de encomendas: «Domínio registado · DNS pendente»')
    await ap2.locator(`[id="order-${HH.o.order_number}"]`).getByTestId('hostinger-open').click()
    await ap2.getByTestId('delivery-resume-dns').waitFor()
    await shot(ap2, 'admin-dns-pendente')
    const b0 = await stats()
    await ap2.getByTestId('delivery-resume-dns').click()
    await ap2.getByTestId('delivery-status').filter({ hasText: 'DNS activo' }).waitFor({ timeout: 60000 })
    const b1 = await stats()
    ok(b1.purchaseCalls === b0.purchaseCalls && b1.setupCalls === b0.setupCalls, '«Retomar configuração DNS» não repete compra nem registo')
    ok(errs.length === 0, 'sem erros de JavaScript no painel', errs[0])
    // Cliente: progresso, produto e separação visual
    await db.query("UPDATE registrar_operations SET dns_status = 'pending', dns_stage = 'refused' WHERE service_id = ?", [HH.svc.id])
    for (const [label, vp] of [['desktop', { width: 1440, height: 900 }], ['telemovel', { width: 390, height: 844 }]]) {
      const cc = await browser.newContext({ viewport: vp, deviceScaleFactor: 2 })
      await cc.request.post(BASE + '/api/auth/login', { data: { email: 'cliente1@ensaio.test', password: 'Cliente#Um2026' } })
      const cp = await cc.newPage(); const ce = []; cp.on('pageerror', e => ce.push(e.message))
      await cp.goto(`${BASE}/domains`, { waitUntil: 'networkidle' })
      const card = cp.locator(`[data-testid="domain-progress"][data-domain="${HH.domain}"]`)
      ok(await card.count() === 1, `${label}: «Os meus domínios» lista o domínio uma só vez`)
      ok(await card.locator('[data-step="register"][data-state="done"]').count() === 1 && await card.locator('[data-step="dns"][data-state="current"]').count() === 1, `${label}: domínio registado e DNS pendente aparecem separados`)
      ok(await card.getByTestId('domain-ns').count() === 1 && await card.getByTestId('domain-check-dns').count() === 1, `${label}: nameservers e «Verificar DNS» disponíveis`)
      ok(await cp.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${label}: sem scroll horizontal`)
      await shot(cp, `cliente-dominios-${label}`)
      await card.getByTestId('domain-check-dns').click()
      await cp.waitForTimeout(1500)
      await cp.goto(`${BASE}/orders/${HH.o.id}`, { waitUntil: 'networkidle' })
      ok(await cp.getByTestId('order-domain-progress').count() === 1, `${label}: a encomenda mostra o progresso do domínio`)
      await shot(cp, `cliente-encomenda-${label}`)
      ok(ce.length === 0, `${label}: sem erros de JavaScript`, ce[0])
      await cc.close()
    }
  } finally { await browser.close() }
} finally {
  await simPost('/_setup?mode=ok'); await simPost('/_next_domain?mode=ok'); await whm.dns('ok', 'ok')
  if (regBefore) await db.query('UPDATE registrar_settings SET provider = ?, mode = ?, enabled = ?, api_url = ?, username = ?, secret_enc = ?, extensions = ? WHERE id = 1',
    [regBefore.provider, regBefore.mode, regBefore.enabled, regBefore.api_url, regBefore.username, regBefore.secret_enc, typeof regBefore.extensions === 'string' ? regBefore.extensions : JSON.stringify(regBefore.extensions ?? [])])
  else await db.query("UPDATE registrar_settings SET provider = 'none', enabled = 0, secret_enc = NULL, extensions = '[]' WHERE id = 1")
  await db.end()
}
console.log(`\n${pass} OK, ${fail} falhadas`)
process.exit(fail ? 1 : 0)
