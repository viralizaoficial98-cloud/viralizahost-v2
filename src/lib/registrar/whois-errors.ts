// Rejeições da Hostinger ao criar um perfil WHOIS (422 → errors.whois_details) convertidas em avisos curtos, em português, junto de cada campo.
// A API devolve, por chave, a restrição e — quando o campo tem um conjunto fixo de valores — TODAS as opções (centenas de países, províncias,
// indicativos). Nunca mostramos nem registamos essas listas: ficam aqui só para sugerir/corrigir o valor. Sem dependências de servidor.
import { splitPhone } from './phone'

export interface AllowedOpt { value: string; label: string }
export interface FieldIssue { key: string; messages: string[]; /** regra de cada mensagem, sem a chave, sem valores e sem listas (ex.: «must be country», «is required») */ rules: string[]; allowed: AllowedOpt[]; allowedCount: number }

const MAX_OPTS = 400
const strip = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '')
/** Extrai opções do formato `"248" - +248 (Seychelles), "249" - +249 (Sudan)` (também com aspas escapadas). */
export function parseAllowed(text: string): AllowedOpt[] {
  const t = String(text).replace(/\\"/g, '"')
  // «must be one of [AO, PT, BR, …]» (valores simples entre parênteses rectos)
  const br = t.match(/one of\s*\[([^\]]{12,})\]/i)
  if (br) { const vals = br[1].split(/\s*,\s*/).map(x => x.replace(/^['"]|['"]$/g, '').trim()).filter(Boolean); if (vals.length >= 3) return vals.slice(0, MAX_OPTS).map(v => ({ value: v, label: v })) }
  if (!/"[^"]{1,24}"\s*-\s*\S/.test(t)) return []
  const out: AllowedOpt[] = []
  for (const piece of t.split(/,\s*(?=\s*"[^"]{1,24}"\s*-)/)) {
    const m = piece.match(/"([^"]{1,24})"\s*-\s*([\s\S]{1,90}?)\s*$/)
    if (m) out.push({ value: m[1], label: m[2].replace(/[.;]+$/, '').trim() })
    if (out.length >= MAX_OPTS) break
  }
  return out.length >= 3 ? out : []
}
/** Dados pessoais que a API pode repetir nas mensagens (valores entre aspas a seguir a «with value», e-mails, números longos) nunca saem daqui. */
const maskPII = (t: string) => t.replace(/with value\s+"[^"]*"/gi, 'with value "[valor]"').replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[e-mail]').replace(/\d{5,}/g, '[nº]')
/** Mensagem sem a lista de opções (a lista só serve para sugerir o valor), já sem dados pessoais. */
const firstSentence = (s: string) => maskPII(String(s).replace(/\\"/g, '"')
  .replace(/\s*:?\s*"[^"]{1,24}"\s*-\s[\s\S]*$/i, ' […opções omitidas]')   // «"244" - +244 (Angola), …»
  .replace(/(one of)\s*\[[\s\S]*$/i, '$1 […opções omitidas]')                                           // «must be one of [AO, PT, …]»
  .replace(/\s+/g, ' ').trim()).slice(0, 160)

/** Chave citada no início de uma mensagem do estilo Joi: «"country_code" must be country» → country_code (sem prefixo whois_details.). */
export function keyOfMessage(msg: string): string | null {
  const t = String(msg).replace(/\\"/g, '"')
  const m = t.match(/^\s*(?:child\s+)?"([A-Za-z0-9_.\[\]]{1,60})"/) ?? t.match(/(?:whois_details|tld_details)\.([A-Za-z0-9_]{1,60})/)
  return m ? m[1].replace(/^(whois_details|tld_details)\./, '') : null
}
/** Regra da mensagem sem a chave, sem valores e sem listas: «must be country», «is required», «is not allowed». */
export function ruleOfMessage(msg: string, key: string | null): string {
  let t = firstSentence(msg)
  if (key) t = t.replace(new RegExp(`^\\s*(?:child\\s+)?"?${key.replace(/[.\[\]]/g, '\\$&')}"?\\s*`, 'i'), '')
  return t.replace(/\s*\[…opções omitidas\]/, ' […]').replace(/\s*…opções omitidas/, ' […]').trim().slice(0, 90)
}

/** Normaliza as formas possíveis de `errors`: {whois_details:{k:[..]}}, {'whois_details.k':[..]}, {country:[..]} e, como na Hostinger real,
 *  {whois_details:[«"country_code" must be country», «"phone_country_code" must be one of […]», …]}: UMA mensagem por chave citada. */
export function parseIssues(errors: unknown): FieldIssue[] {
  const raw = new Map<string, string[]>()
  const add = (key: string, v: unknown) => {
    const arr = (Array.isArray(v) ? v : [v]).map(x => typeof x === 'string' ? x : JSON.stringify(x))
    raw.set(key, [...(raw.get(key) ?? []), ...arr])
  }
  const walk = (o: unknown, prefix: string) => {
    if (!o || typeof o !== 'object') return
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      const key = prefix ? `${prefix}.${k}` : k
      if (v && typeof v === 'object' && !Array.isArray(v)) walk(v, key); else add(key, v)
    }
  }
  walk(errors, '')
  const byKey = new Map<string, { msgs: string[] }>()
  const push = (key: string, msg: string) => { const e = byKey.get(key) ?? { msgs: [] }; e.msgs.push(msg); byKey.set(key, e) }
  for (const [k, msgs] of raw) {
    const stripped = k.replace(/^(whois_details|tld_details)\./, '')
    if (stripped === 'whois_details' || stripped === 'tld_details' || /^(whois_details|tld_details)\.\d+$/.test(k) || /^\d+$/.test(stripped)) {
      for (const m of msgs) push(keyOfMessage(m) ?? '_general', m)        // cada mensagem identifica a sua chave
    } else for (const m of msgs) push(stripped, m)
  }
  return [...byKey.entries()].map(([key, { msgs }]) => {
    const allowed = msgs.flatMap(parseAllowed).slice(0, MAX_OPTS)
    return { key, messages: [...new Set(msgs.map(firstSentence).filter(Boolean))], rules: [...new Set(msgs.map(m => ruleOfMessage(m, key === '_general' ? null : key)).filter(Boolean))], allowed, allowedCount: allowed.length }
  })
}

/** Chave da API → campo do formulário do titular. */
export function fieldOf(key: string): string {
  const k = key.toLowerCase()
  if (/phone|tel|dial|calling/.test(k)) return 'phone'
  if (/^(zip|postal|post_code|postcode)/.test(k) || /zip|postal/.test(k)) return 'zip'
  if (/^state|province|region/.test(k)) return 'state'
  if (/^address|street/.test(k)) return 'address'
  if (/^city|town/.test(k)) return 'city'
  if (/^country/.test(k)) return 'country'
  if (/^first_?name/.test(k)) return 'first_name'
  if (/^last_?name|surname/.test(k)) return 'last_name'
  if (/^company|organi[sz]ation/.test(k)) return 'company_name'
  if (/^email/.test(k)) return 'email'
  if (/tax|vat|nif|id_number/.test(k)) return 'tax_id'
  return '_other'
}
const isCodeKey = (k: string) => /(phone|tel).*(code|cc|prefix|country|dial)|(code|cc|dial|calling).*(phone|tel)|calling/i.test(k)

/** Forma da resposta (só nomes de chaves e tipos, nunca valores): para diagnóstico seguro. Ex.: «whois_details:array(1) | whois_details.zip:array(1)». */
export function shapeOf(errors: unknown): string {
  const out: string[] = []
  const walk = (o: unknown, prefix: string, depth: number) => {
    if (out.length >= 20) return
    if (Array.isArray(o)) { out.push(`${prefix || '(raiz)'}:array(${o.length})`); return }
    if (o && typeof o === 'object' && depth < 4) { for (const [k, v] of Object.entries(o as Record<string, unknown>)) walk(v, prefix ? `${prefix}.${k}` : k, depth + 1); return }
    out.push(`${prefix || '(raiz)'}:${o === null ? 'null' : typeof o}`)
  }
  if (errors === null || errors === undefined) return 'sem errors'
  walk(errors, '', 0)
  return out.length ? out.join(' | ').slice(0, 300) : 'errors vazio'
}

const KNOWN = ['first_name', 'last_name', 'company_name', 'email', 'phone', 'address', 'city', 'state', 'zip', 'country', 'tax_id']
/** Uma rejeição sem chave própria (ex.: errors.whois_details = «…») só é atribuída a um campo se a mensagem citar UM só campo conhecido
 *  (`whois_details.state`, «state», «zip»…). Caso contrário continua geral. Nunca se adivinha. */
export function attributeGeneral(issue: FieldIssue): string | null {
  const text = issue.messages.join(' ').toLowerCase()
  const hits = new Set<string>()
  for (const m of text.matchAll(/(?:whois_details|tld_details)\.([a-z_0-9]+)/g)) hits.add(m[1])
  for (const k of KNOWN) if (new RegExp(`(^|[^a-z_])${k.replace('_', '[_ ]')}([^a-z_]|$)`).test(text)) hits.add(k)
  const fields = new Set([...hits].map(k => fieldOf(k)).filter(f => f !== '_other'))
  return fields.size === 1 ? [...fields][0] : null
}

export interface OwnerLike { first_name: string; last_name: string; company_name: string; email: string; phone: string; address: string; city: string; state: string; zip: string; country: string; tax_id: string }

const OWNER_VALUE = (owner: OwnerLike, f: string): string => {
  switch (f) {
    case 'country': return owner.country.toUpperCase()
    case 'state': return owner.state; case 'city': return owner.city; case 'address': return owner.address; case 'zip': return owner.zip
    case 'email': return owner.email; case 'first_name': return owner.first_name; case 'last_name': return owner.last_name
    case 'company_name': return owner.company_name; case 'tax_id': return owner.tax_id
    default: return ''
  }
}
export interface Fixes { patch: Record<string, string>; remove: string[]; notes: string[] }
/** O que a própria API pede, aplicado com os dados GUARDADOS do titular (nunca inventados):
 *  - «"x" is required» / «"x" must be country» para uma chave com nome diferente do nosso (ex.: country_code) → valor do campo equivalente;
 *  - «"x" is not allowed» para uma chave que enviámos → deixa de ser enviada;
 *  - indicativo do telefone à parte + número local; província/país/cidade só por igualdade com as opções devolvidas. */
export function deriveFixes(issues: FieldIssue[], details: Record<string, string>, owner: OwnerLike): Fixes {
  const patch: Record<string, string> = {}, remove: string[] = [], notes: string[] = []
  const parts = splitPhone(owner.phone, owner.country)
  for (const i of issues) {
    if (i.key === '_general') continue
    const f = fieldOf(i.key), rules = i.rules.join(' ').toLowerCase()
    if (/is not allowed(?! to be empty)|is not a valid key|unknown (key|field)/.test(rules) && i.key in details) { remove.push(i.key); notes.push(`sem ${i.key}`); continue }
    if (isCodeKey(i.key)) {
      if (!parts.code) continue
      const opt = i.allowed.find(o => o.value === parts.code || o.value === `+${parts.code}`) ?? i.allowed.find(o => new RegExp(`\\+${parts.code}(\\D|$)`).test(o.label))
      if (i.allowed.length && !opt) continue
      patch[i.key] = opt ? opt.value : parts.code
      if (parts.local) patch.phone = parts.local
      notes.push('indicativo'); continue
    }
    if (i.allowed.length && ['state', 'country', 'city'].includes(f)) {
      const n = strip(OWNER_VALUE(owner, f))
      if (!n) continue
      const hits = i.allowed.filter(o => strip(o.value) === n || strip(o.label) === n)   // só igualdade (sem acentos/maiúsculas): nunca «adivinha» uma província parecida
      const uniq = [...new Map(hits.map(h => [h.value, h])).values()]
      if (uniq.length === 1 && details[i.key] !== uniq[0].value) { patch[i.key] = uniq[0].value; notes.push(f) }
      continue
    }
    // chave que a API cita e que não enviámos (ou enviámos com outro formato): preenche-a com o campo equivalente guardado
    if (f !== '_other' && f !== 'phone') {
      const v = OWNER_VALUE(owner, f)
      if (v && details[i.key] !== v && (!(i.key in details) || /must be country|must be a valid|is required|not allowed to be empty|is empty/.test(rules))) { patch[i.key] = v; notes.push(i.key) }
    } else if (f === 'phone' && !(i.key in details) && parts.local && /required|must be/.test(rules)) { patch[i.key] = parts.local; notes.push(i.key) }
  }
  return { patch, remove, notes }
}

export interface FieldMessage { field: string; key: string; message: string; options?: AllowedOpt[] }
const LABEL: Record<string, string> = { first_name: 'Nome', last_name: 'Apelido', company_name: 'Empresa', email: 'E-mail', phone: 'Telefone', address: 'Morada', city: 'Cidade', state: 'Província', zip: 'Código postal', country: 'País', tax_id: 'NIF' }
const range = (msgs: string[]) => { for (const m of msgs) { const r = m.match(/between\s+(\d+)\s+and\s+(\d+)/i) ?? m.match(/(\d+)\s*(?:-|to)\s*(\d+)\s+characters/i); if (r) return [Number(r[1]), Number(r[2])] as const } return null }
const isRequired = (msgs: string[]) => msgs.some(m => /required|obrigat|must be provided|is missing/i.test(m))

export interface DiagCtx { owner: OwnerLike; sent: Record<string, string>; adapted: boolean }
/** Mensagem em português para uma rejeição, específica do motivo devolvido pela API. */
export function friendly(i: FieldIssue, ctx: DiagCtx): FieldMessage {
  if (i.key === '_general') throw new Error('rejeição geral não é um campo: use splitIssues')
  const field = fieldOf(i.key), label = LABEL[field] ?? `Campo «${i.key}»`
  const base = { field, key: i.key }
  if (field === 'phone') return { ...base, message: `Telefone — Verifique o indicativo e o número local.` }
  if (field === 'zip') {
    const r = range(i.messages)
    const need = r ? `A Hostinger exige entre ${r[0]} e ${r[1]} caracteres alfanuméricos.` : isRequired(i.messages) ? 'A Hostinger exige este campo (código postal alfanumérico).' : 'A Hostinger rejeitou o valor indicado.'
    return { ...base, message: `Código postal — ${need} Se a morada não tiver código postal, envie os dados para revisão.` }
  }
  if (i.allowed.length) {
    const stored = ((): string => { switch (field) { case 'state': return ctx.owner.state; case 'country': return ctx.owner.country; case 'city': return ctx.owner.city; default: return '' } })()
    const sent = ctx.sent[i.key] ?? ''
    const inList = stored && i.allowed.some(o => strip(o.value) === strip(stored) || strip(o.label) === strip(stored))
    const options = i.allowed.length <= 40 ? i.allowed : undefined
    if (stored && inList && ctx.adapted) return { ...base, options, message: `${label} — Os dados guardados indicam ${stored}, mas a Hostinger rejeitou o valor enviado. A integração precisa de revisão.` }
    if (stored) return { ...base, options, message: `${label} — O valor guardado («${stored}») não consta das opções aceites pela Hostinger.${options ? ' Escolha uma das opções.' : ' Corrija o valor e valide novamente.'}` }
    return { ...base, options, message: `${label} — Escolha um valor aceite pela Hostinger.${sent ? '' : ''}` }
  }
  if (isRequired(i.messages)) return { ...base, message: `${label} — Campo obrigatório para a Hostinger. Preencha-o ou envie os dados para revisão.` }
  if (field === 'email') return { ...base, message: 'E-mail — Endereço inválido para a Hostinger.' }
  if (field === 'country') return { ...base, message: 'País — Indique o código ISO de 2 letras (ex.: AO).' }
  if (field === '_other') return { ...base, message: `Campo «${i.key}» — A Hostinger rejeitou este valor e a ViralizaHost ainda não o trata. Envie os dados para revisão.` }
  const r = range(i.messages)
  return { ...base, message: `${label} — ${r ? `Use entre ${r[0]} e ${r[1]} caracteres.` : 'Valor inválido. Corrija e valide novamente.'}` }
}

export interface SplitResult { fields: FieldMessage[]; general: string | null }
/** Separa rejeições com campo das gerais. Uma rejeição geral NUNCA é um campo («_general» nunca chega à interface). */
export function splitIssues(issues: FieldIssue[], ctx: DiagCtx): SplitResult {
  const fields: FieldMessage[] = []
  let general: string | null = null
  for (const i of issues) {
    if (i.key === '_general') {
      const f = attributeGeneral(i)
      if (f) fields.push(friendly({ ...i, key: f }, ctx))
      else general = 'A Hostinger não aceitou o perfil do titular e não indicou qual dado precisa de correção.'
    } else fields.push(friendly(i, ctx))
  }
  if (!issues.length) general = 'A Hostinger não aceitou o perfil do titular e não indicou qual dado precisa de correção.'
  return { fields, general }
}

/** O que foi enviado, SEM valores: nome da chave, tipo e forma (ex.: «country_code=txt2·letras», «phone=txt12·dígitos+»). */
export function describeSent(details: Record<string, string>): string {
  const shape = (v: string) => `${/^\+/.test(v) ? '+' : ''}${/^[A-Za-z]+$/.test(v) ? 'letras' : /^\d+$/.test(v.replace(/^\+/, '')) ? 'dígitos' : /^[A-Za-z0-9]+$/.test(v) ? 'alfanum' : 'texto'}`
  return Object.entries(details).map(([k, v]) => `${k}=${String(v).length}·${shape(String(v))}`).join(',').slice(0, 400)
}

/** Linha de diagnóstico SEGURA: código HTTP, etapa, tentativa, regra de cada chave rejeitada, forma da resposta e do que foi enviado (nunca valores). */
export function diagnosticLine(d: { ref: string; http: number; stage: string; attempt: number; adapted: boolean; errors: unknown; issues: FieldIssue[]; sent?: Record<string, string> }): string {
  const kname = (k: string) => (k === '_general' ? '(geral)' : k)
  const keys = d.issues.map(i => `${kname(i.key)}[${i.rules.slice(0, 2).map(r => r.slice(0, 50)).join('; ') || '—'}${i.allowedCount ? ` ${i.allowedCount} opções` : ''}]`).join(' ') || '—'
  return `ref=${d.ref} http=${d.http} etapa=${d.stage} tentativa=${d.attempt}${d.adapted ? ' (campos ajustados)' : ''} mensagens=${d.issues.length} chaves=${keys} forma=${shapeOf(d.errors)}${d.sent ? ` enviado=${describeSent(d.sent)}` : ''}`.slice(0, 1200)
}

/** Texto técnico curto e sem listas, para registos (nunca o corpo da API). */
export function sanitizedSummary(issues: FieldIssue[]): string {
  return issues.slice(0, 12).map(i => `${i.key === '_general' ? '(geral)' : i.key}: ${(i.messages[0] ?? 'rejeitado').slice(0, 80)}${i.allowedCount ? ` [${i.allowedCount} opções]` : ''}`).join(' | ').slice(0, 480)
}
