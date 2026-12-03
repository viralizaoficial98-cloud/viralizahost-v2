// Rejeições da Hostinger ao criar um perfil WHOIS (422 → errors.whois_details) convertidas em avisos curtos, em português, junto de cada campo.
// A API devolve, por chave, a restrição e — quando o campo tem um conjunto fixo de valores — TODAS as opções (centenas de países, províncias,
// indicativos). Nunca mostramos nem registamos essas listas: ficam aqui só para sugerir/corrigir o valor. Sem dependências de servidor.
import { splitPhone } from './phone'

export interface AllowedOpt { value: string; label: string }
export interface FieldIssue { key: string; messages: string[]; allowed: AllowedOpt[]; allowedCount: number }

const MAX_OPTS = 400
const strip = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '')
/** Extrai opções do formato `"248" - +248 (Seychelles), "249" - +249 (Sudan)` (também com aspas escapadas). */
export function parseAllowed(text: string): AllowedOpt[] {
  const t = String(text).replace(/\\"/g, '"')
  if (!/"[^"]{1,24}"\s*-\s*\S/.test(t)) return []
  const out: AllowedOpt[] = []
  for (const piece of t.split(/,\s*(?=\s*"[^"]{1,24}"\s*-)/)) {
    const m = piece.match(/"([^"]{1,24})"\s*-\s*([\s\S]{1,90}?)\s*$/)
    if (m) out.push({ value: m[1], label: m[2].replace(/[.;]+$/, '').trim() })
    if (out.length >= MAX_OPTS) break
  }
  return out.length >= 3 ? out : []
}
const firstSentence = (s: string) => String(s).replace(/\\"/g, '"').split(/\s*(?:Allowed values|allowed values|Valid values|must be one of|one of the following)[:\s]/i)[0].replace(/\s*(?:allowed[^:]*|one of[^:]*)?:?\s*"[^"]{1,24}"\s*-\s[\s\S]*$/i, '').replace(/\s+/g, ' ').trim().slice(0, 140)

/** Normaliza as formas possíveis de `errors`: {whois_details:{k:[..]}}, {'whois_details.k':[..]}, {whois_details:[..]}, {country:[..]}. */
export function parseIssues(errors: unknown): FieldIssue[] {
  const map = new Map<string, string[]>()
  const add = (key: string, v: unknown) => { const arr = (Array.isArray(v) ? v : [v]).map(x => typeof x === 'string' ? x : JSON.stringify(x)); map.set(key, [...(map.get(key) ?? []), ...arr]) }
  const walk = (o: unknown, prefix: string) => {
    if (!o || typeof o !== 'object') return
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      const key = prefix ? `${prefix}.${k}` : k
      if (v && typeof v === 'object' && !Array.isArray(v)) walk(v, key); else add(key, v)
    }
  }
  walk(errors, '')
  return [...map.entries()].map(([k, msgs]) => {
    const key = k.replace(/^(whois_details|tld_details)\./, '').replace(/^whois_details$/, '_general')
    const allowed = msgs.flatMap(parseAllowed).slice(0, MAX_OPTS)
    const messages = msgs.map(firstSentence).filter(Boolean)
    return { key, messages: [...new Set(messages)], allowed, allowedCount: allowed.length }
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

/** Valores que a própria API indica: com base nos dados guardados, escolhe o valor aceite (indicativo, província, país). Sem inventar nada. */
export function deriveFixes(issues: FieldIssue[], details: Record<string, string>, owner: OwnerLike): { patch: Record<string, string>; notes: string[] } {
  const patch: Record<string, string> = {}, notes: string[] = []
  const parts = splitPhone(owner.phone, owner.country)
  for (const i of issues) {
    if (i.key === '_general') continue
    const f = fieldOf(i.key)
    if (isCodeKey(i.key)) {
      if (!parts.code) continue
      const opt = i.allowed.find(o => o.value === parts.code || o.value === `+${parts.code}`) ?? i.allowed.find(o => new RegExp(`\\+${parts.code}(\\D|$)`).test(o.label))
      if (i.allowed.length && !opt) continue
      patch[i.key] = opt ? opt.value : parts.code
      if (parts.local) patch.phone = parts.local
      notes.push('indicativo')
    } else if (i.allowed.length && ['state', 'country', 'city'].includes(f)) {
      const stored = f === 'country' ? owner.country : (owner as unknown as Record<string, string>)[f]
      const n = strip(stored)
      if (!n) continue
      const hits = i.allowed.filter(o => strip(o.value) === n || strip(o.label) === n)   // só igualdade (sem acentos/maiúsculas): nunca «adivinha» uma província parecida
      const uniq = [...new Map(hits.map(h => [h.value, h])).values()]
      if (uniq.length === 1 && details[i.key] !== uniq[0].value) { patch[i.key] = uniq[0].value; notes.push(f) }
    }
  }
  return { patch, notes }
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

/** Linha de diagnóstico SEGURA: código HTTP, etapa, tentativa, forma da resposta (nomes de chaves) e resumo curto sem valores pessoais nem listas. */
export function diagnosticLine(d: { ref: string; http: number; stage: string; attempt: number; adapted: boolean; errors: unknown; issues: FieldIssue[] }): string {
  const mask = (t: string) => t.replace(/\s*(?:allowed[^:]*|one of)?:?\s*"[^"]{1,24}"\s*-\s[\s\S]*$/i, ' […opções omitidas]').replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[e-mail]').replace(/\d{5,}/g, '[nº]')
  const kname = (k: string) => (k === '_general' ? '(geral)' : k)
  const keys = d.issues.map(i => `${kname(i.key)}${i.allowedCount ? `(${i.allowedCount} opções)` : ''}`).join(',') || '—'
  const msgs = d.issues.slice(0, 4).map(i => `${kname(i.key)}: ${mask(i.messages[0] ?? '').slice(0, 80)}`).join(' / ')
  return `ref=${d.ref} http=${d.http} etapa=${d.stage} tentativa=${d.attempt}${d.adapted ? ' (campos ajustados)' : ''} chaves=${keys} forma=${shapeOf(d.errors)} msgs=${msgs}`.slice(0, 700)
}

/** Texto técnico curto e sem listas, para registos (nunca o corpo da API). */
export function sanitizedSummary(issues: FieldIssue[]): string {
  return issues.slice(0, 12).map(i => `${i.key === '_general' ? '(geral)' : i.key}: ${(i.messages[0] ?? 'rejeitado').slice(0, 80)}${i.allowedCount ? ` [${i.allowedCount} opções]` : ''}`).join(' | ').slice(0, 480)
}
