// Rejeições do WHOIS da Hostinger → mensagens por campo (sem listas); indicativo e número local; correcções derivadas da própria API.
//   node --test scripts/registrar/whois-errors.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTs } from './load-ts.mjs'

const { parseIssues, parseAllowed, deriveFixes, friendly, fieldOf, sanitizedSummary } = await loadTs('src/lib/registrar/whois-errors.ts')
const { splitPhone } = await loadTs('src/lib/registrar/phone.ts')

const codes = ['244:Angola', '248:Seychelles', '249:Sudan', '351:Portugal', '1264:Anguilla'].map(x => { const [c, n] = x.split(':'); return `"${c}" - +${c} (${n})` })
const longList = `The phone_country_code must be one of: ${[...Array(60)].flatMap(() => codes).join(', ')}`
const owner = { first_name: 'Ana', last_name: 'Silva', company_name: '', email: 'a@b.ao', phone: '+244923000001', address: 'Rua Rainha Ginga', city: 'Luanda', state: 'Luanda', zip: '', country: 'AO', tax_id: '' }

test('indicativo e número local', () => {
  assert.deepEqual(splitPhone('+244 923 000 001', 'AO'), { code: '244', local: '923000001', ok: true })
  assert.deepEqual(splitPhone('+351912345678', 'PT'), { code: '351', local: '912345678', ok: true })
  assert.deepEqual(splitPhone('923000001', 'AO'), { code: '244', local: '923000001', ok: true })
  assert.equal(splitPhone('12', 'AO').ok, false)
  assert.equal(splitPhone('+99912345678', null).code, null)
})
test('as opções são lidas do formato da captura (aspas escapadas incluídas)', () => {
  assert.equal(parseAllowed(longList).length >= 100 && parseAllowed(longList)[0].value, '244')
  assert.equal(parseAllowed('"AO" - Angola, "PT" - Portugal, "BR" - Brazil, "MZ" - Mozambique').length, 4)
  assert.equal(parseAllowed('The zip must be between 2 and 10 characters.').length, 0)
  assert.equal(parseAllowed(longList.replace(/"/g, '\\"')).length >= 100, true)
  // vírgulas dentro do rótulo não partem a opção
  assert.equal(parseAllowed('"290" - +290 (Saint Helena, Ascension and Tristan Da Cunha), "291" - +291 (Eritrea), "297" - +297 (Aruba)')[0].label, '+290 (Saint Helena, Ascension and Tristan Da Cunha)')
})
test('formas de `errors` aceites: plana, aninhada e só mensagens', () => {
  for (const e of [{ 'whois_details.zip': ['The zip field is required.'] }, { whois_details: { zip: ['The zip field is required.'] } }]) {
    const i = parseIssues(e); assert.equal(i.length, 1); assert.equal(i[0].key, 'zip')
  }
  assert.equal(parseIssues({ whois_details: ['The whois details field is invalid.'] })[0].key, '_general')
})
test('mapeamento de chaves da API para campos do formulário', () => {
  for (const [k, f] of [['phone', 'phone'], ['phone_country_code', 'phone'], ['zip', 'zip'], ['zip_lt', 'zip'], ['postal_code', 'zip'], ['state', 'state'], ['state_lt', 'state'], ['address', 'address'], ['city', 'city'], ['country', 'country'], ['xyz', '_other']]) assert.equal(fieldOf(k), f, k)
})
test('mensagens por campo, em português e sem listas', () => {
  const ctx = { owner, sent: { phone: '+244923000001', state: 'Luanda' }, adapted: false }
  const msgs = parseIssues({ 'whois_details.zip': ['The zip must be between 2 and 10 characters. Only alphanumeric.'], 'whois_details.phone_country_code': [longList], 'whois_details.phone': ['The phone format is invalid.'] }).map(i => friendly(i, ctx))
  const by = Object.fromEntries(msgs.map(m => [m.key, m.message]))
  assert.equal(by.zip, 'Código postal — A Hostinger exige entre 2 e 10 caracteres alfanuméricos. Se a morada não tiver código postal, envie os dados para revisão.')
  assert.equal(by.phone_country_code, 'Telefone — Verifique o indicativo e o número local.')
  for (const m of msgs) { assert.ok(m.message.length < 200, m.message); assert.ok(!/Seychelles|\+248/.test(m.message)) }
})
test('província: «divergência no envio» só quando o valor guardado consta das opções aceites e foi adaptado', () => {
  const provs = '"Luanda" - Luanda, "Benguela" - Benguela, "Huambo" - Huambo, "Bie" - Bie'
  const issue = parseIssues({ 'whois_details.state': [`The state must be one of: ${provs}`] })[0]
  const a = friendly(issue, { owner, sent: { state: 'Luanda' }, adapted: true })
  assert.match(a.message, /Os dados guardados indicam Luanda, mas a Hostinger rejeitou o valor enviado\. A integração precisa de revisão\./)
  const b = friendly(issue, { owner: { ...owner, state: 'Luanda Norte' }, sent: { state: 'Luanda Norte' }, adapted: false })
  assert.match(b.message, /não consta das opções aceites/); assert.equal(b.options.length, 4)
  assert.ok(friendly(parseIssues({ 'whois_details.country': [`must be one of: ${longList.slice(30)}`] })[0], { owner, sent: {}, adapted: false }).options === undefined, 'listas longas nunca vão para a interface')
})
test('correcções derivadas da API: indicativo, número local e província (sem inventar valores)', () => {
  const issues = parseIssues({ 'whois_details.phone_country_code': [longList], 'whois_details.state': ['The state must be one of: "LUA" - Luanda, "BGO" - Bengo, "BGU" - Benguela'], 'whois_details.zip': ['The zip field is required.'] })
  const { patch } = deriveFixes(issues, { phone: '+244923000001', state: 'Luanda' }, owner)
  assert.deepEqual(patch, { phone_country_code: '244', phone: '923000001', state: 'LUA' })
  assert.equal(patch.zip, undefined, 'código postal em falta nunca é inventado')
  assert.deepEqual(deriveFixes(parseIssues({ 'whois_details.state': ['must be one of: "LUA" - Luanda, "BGO" - Bengo, "X" - Y'] }), {}, { ...owner, state: 'Narnia' }).patch, {})
  assert.deepEqual(deriveFixes(parseIssues({ 'whois_details.state': ['must be one of: "LUA" - Luanda, "BGO" - Bengo, "X" - Y'] }), {}, { ...owner, state: 'Luanda Norte' }).patch, {}, '«Luanda Norte» não é «Luanda»: não se escolhe por aproximação')
})
test('o resumo para registos não contém listas', () => {
  const s = sanitizedSummary(parseIssues({ 'whois_details.phone_country_code': [longList] })); assert.ok(s.length < 300 && !s.includes('Seychelles') && /opções/.test(s), s)
})
