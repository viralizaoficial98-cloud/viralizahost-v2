// Classificação do DNS: propagação pendente ≠ zona em falta ≠ recusa do servidor.
//   node --test scripts/registrar/dns-probe.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTs } from './load-ts.mjs'

const { classifyDns, codeToProbe } = await loadTs('src/lib/dns/probe.ts')
const W = ['ns1.viralizahost.com', 'ns2.viralizahost.com']
const S = (a, b) => [{ ns: W[0], result: a }, { ns: W[1], result: b }]

test('códigos do Node → resultado', () => {
  assert.equal(codeToProbe('EREFUSED'), 'refused')
  assert.equal(codeToProbe('ECONNREFUSED'), 'refused')
  assert.equal(codeToProbe('ENOTFOUND'), 'nxdomain')
  assert.equal(codeToProbe('ETIMEOUT'), 'timeout')
  assert.equal(codeToProbe('XYZ'), 'unreachable')
})
test('viralizaia.com: delegação publicada + REFUSED nos dois → zona em falta', () => {
  const r = classifyDns('viralizaia.com', W, W, S('refused', 'refused'))
  assert.equal(r.verdict, 'zone_missing'); assert.match(r.message, /ns1.*ns2.*recusam/)
})
test('zona criada e delegação publicada → ok', () => assert.equal(classifyDns('a.com', W, W, S('soa', 'soa')).verdict, 'ok'))
test('servidores respondem mas delegação ainda não visível → propagação', () => assert.equal(classifyDns('a.com', W, [], S('soa', 'soa')).verdict, 'propagating'))
test('servidores respondem mas a delegação aponta para outros → delegação errada', () => assert.equal(classifyDns('a.com', W, ['ns.parking.com'], S('soa', 'soa')).verdict, 'wrong_delegation'))
test('um servidor recusa → zona em falta', () => assert.equal(classifyDns('a.com', W, W, S('soa', 'refused')).verdict, 'zone_missing'))
test('sem resposta → inacessível', () => assert.equal(classifyDns('a.com', W, W, S('timeout', 'soa')).verdict, 'unreachable'))
