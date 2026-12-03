// Rejeições do WHOIS da Hostinger → mensagens por campo (sem listas); indicativo e número local; correcções derivadas da própria API.
//   node --test scripts/registrar/whois-errors.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTs } from './load-ts.mjs'

const { parseIssues, parseAllowed, deriveFixes, friendly, fieldOf, sanitizedSummary, splitIssues, attributeGeneral, diagnosticLine, shapeOf, keyOfMessage, ruleOfMessage, describeSent } = await loadTs('src/lib/registrar/whois-errors.ts')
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

test('rejeição geral: nunca vira um campo «_general»', () => {
  const ctx = { owner, sent: {}, adapted: false }
  const gen = parseIssues({ whois_details: ['The whois details are invalid. Allowed profile types: "individual" - Individual, "organization" - Legal, "other" - Other.'] })
  assert.equal(gen[0].key, '_general'); assert.equal(gen[0].allowedCount, 3)
  assert.throws(() => friendly(gen[0], ctx), /não é um campo/)
  const sp = splitIssues(gen, ctx)
  assert.deepEqual(sp.fields, []); assert.match(sp.general, /^A Hostinger não aceitou o perfil do titular e não indicou qual dado precisa de correção\.$/)
  for (const e of [undefined, null, {}]) assert.ok(splitIssues(parseIssues(e ?? {}), ctx).general, 'errors vazio também é geral')
  // geral + campo específico: o campo continua junto do campo; a geral não conta como campo
  const mix = splitIssues(parseIssues({ whois_details: ['The whois details are invalid.'], 'whois_details.zip': ['The zip field is required.'] }), ctx)
  assert.equal(mix.fields.length, 1); assert.equal(mix.fields[0].field, 'zip'); assert.ok(mix.general)
  assert.ok(!JSON.stringify(sp).includes('_general') && !JSON.stringify(mix).includes('_general'))
})
test('uma rejeição geral só é atribuída a um campo se citar UM só campo conhecido', () => {
  const one = parseIssues({ whois_details: ['The whois_details.state must be one of: "LUA" - Luanda, "BGO" - Bengo, "BGU" - Benguela'] })[0]
  assert.equal(attributeGeneral(one), 'state')
  assert.equal(splitIssues([one], { owner, sent: {}, adapted: false }).fields[0].field, 'state')
  const two = parseIssues({ whois_details: ['Check the state and the zip fields.'] })[0]
  assert.equal(attributeGeneral(two), null)
  assert.equal(attributeGeneral(parseIssues({ whois_details: ['The whois details are invalid. Allowed profile types: "a" - A, "b" - B, "c" - C'] })[0]), null)
})
test('diagnóstico seguro: HTTP, etapa e forma; sem e-mails, números longos nem listas', () => {
  const errors = { whois_details: ['The phone +244923000001 of ana@exemplo.ao is invalid. Allowed: "individual" - Individual, "organization" - Legal, "other" - Other'] }
  const issues = parseIssues(errors)
  const d = diagnosticLine({ ref: 'VH-ORD-1/abc123', http: 422, stage: 'criar_perfil_whois', attempt: 2, adapted: true, errors, issues })
  assert.match(d, /ref=VH-ORD-1\/abc123 http=422 etapa=criar_perfil_whois tentativa=2 \(campos ajustados\)/)
  assert.match(d, /forma=whois_details:array\(1\)/); assert.match(d, /chaves=\(geral\)\[/); assert.match(d, /3 opções/)
  assert.ok(!/ana@exemplo|923000001|Individual|Legal/.test(d), d)
  assert.equal(shapeOf(null), 'sem errors'); assert.match(shapeOf({ a: { b: ['x'] } }), /a\.b:array\(1\)/)
})

// ── Resposta REAL da Hostinger (ref. VH-ORD-202612-0002/a025f2): errors.whois_details = lista de mensagens estilo Joi, uma por chave ──
const real = { whois_details: [
  '"country_code" must be country',
  '"country" is not allowed',
  '"phone_country_code" must be one of: "244" - +244 (Angola), "351" - +351 (Portugal), "55" - +55 (Brazil), "248" - +248 (Seychelles)',
  '"phone" with value "+244973581978" fails to match the required pattern: /^[0-9]{6,12}$/',
  '"organization" is required',
] }
const ownerReal = { first_name: 'Viraliza', last_name: 'Host', company_name: 'VIRALIZA', email: 'comercial@viralizahost.com', phone: '+244973581978', address: 'Luanda casa 54', city: 'Luanda', state: 'Luanda', zip: '000', country: 'AO', tax_id: '' }
const sentReal = { first_name: 'Viraliza', last_name: 'Host', company_name: 'VIRALIZA', email: 'comercial@viralizahost.com', phone: '+244973581978', address: 'Luanda casa 54', city: 'Luanda', state: 'Luanda', zip: '000', country: 'AO' }

test('Hostinger real: cada mensagem de whois_details identifica a sua chave (nada fica «geral»)', () => {
  assert.equal(keyOfMessage('"country_code" must be country'), 'country_code')
  assert.equal(ruleOfMessage('"country_code" must be country', 'country_code'), 'must be country')
  const issues = parseIssues(real)
  assert.deepEqual(issues.map(i => i.key), ['country_code', 'country', 'phone_country_code', 'phone', 'organization'])
  assert.ok(!issues.some(i => i.key === '_general'))
  assert.deepEqual(issues.map(i => i.rules[0].split(' ').slice(0, 3).join(' ')), ['must be country', 'is not allowed', 'must be one', 'with value "[valor]"', 'is required'])
  assert.equal(issues[2].allowedCount, 4)
  const all = JSON.stringify(issues.map(i => [i.messages, i.rules])); assert.ok(!all.includes('973581978') && !/Seychelles|\+248/.test(all), 'sem dados pessoais nem listas')
})
test('Hostinger real: country_code (e as outras chaves citadas) são preenchidos com os dados GUARDADOS do titular', () => {
  const { patch, remove } = deriveFixes(parseIssues(real), sentReal, ownerReal)
  assert.deepEqual(patch, { country_code: 'AO', phone_country_code: '244', phone: '973581978', organization: 'VIRALIZA' })
  assert.deepEqual(remove, ['country'])
  assert.equal(patch.zip, undefined, 'o código postal guardado não é alterado nem inventado')
  const next = { ...sentReal, ...patch }; for (const k of remove) delete next[k]
  assert.equal(next.country_code, 'AO'); assert.equal('country' in next, false)
  assert.equal(describeSent(next).includes('973581978'), false, 'o diagnóstico descreve a forma, nunca o valor')
  assert.match(describeSent(next), /country_code=2·letras/); assert.match(describeSent(next), /phone=9·dígitos/)
  assert.equal(friendly(parseIssues({ whois_details: ['"country_code" must be country'] })[0], { owner: ownerReal, sent: next, adapted: true }).message, 'País — Indique o código ISO de 2 letras (ex.: AO).')
})
test('cinco mensagens com a mesma chave não se perdem; chave sem equivalente guardado vira erro junto do campo', () => {
  const sp = splitIssues(parseIssues({ whois_details: ['"vat_number" is required', '"zip" is required', '"zip" length must be at least 2 characters long'] }), { owner: { ...ownerReal, tax_id: '' }, sent: {}, adapted: true })
  assert.deepEqual(sp.fields.map(f => f.field).sort(), ['tax_id', 'zip']); assert.equal(sp.general, null)
  assert.deepEqual(deriveFixes(parseIssues({ whois_details: ['"vat_number" is required'] }), {}, { ...ownerReal, tax_id: '' }).patch, {}, 'sem NIF guardado não se inventa')
  assert.deepEqual(deriveFixes(parseIssues({ whois_details: ['"vat_number" is required'] }), {}, { ...ownerReal, tax_id: '5417123456' }).patch, { vat_number: '5417123456' })
})
test('Hostinger real (validação de VH-ORD-202612-0002): country_code, phone_cc, phone_number, zip_general e state_ao são preenchidos com os dados GUARDADOS', () => {
  const issues = parseIssues({ whois_details: ['"country_code" is required', '"phone_cc" is required', '"phone_number" is required', '"zip_general" is required', '"state_ao" is required'] })
  assert.deepEqual(issues.map(i => i.key).sort(), ['country_code', 'phone_cc', 'phone_number', 'state_ao', 'zip_general'])
  const { patch, remove } = deriveFixes(issues, { country: 'AO', phone: '+244973581978', zip: '000' }, ownerReal)
  assert.equal(patch.country_code, 'AO'); assert.equal(patch.phone_cc, '244'); assert.equal(patch.phone_number, '973581978')
  assert.equal(patch.state_ao, ownerReal.state); assert.equal(patch.zip_general, ownerReal.zip)
  assert.equal(JSON.stringify(sanitizedSummary(issues)).includes('973581978'), false)
  assert.ok(Array.isArray(remove))
})
