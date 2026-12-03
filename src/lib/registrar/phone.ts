// Telefone do titular: indicativo do país + número local. Sem dependências de servidor (testado em scripts/registrar/whois-errors.test.mjs).
// O indicativo vem do país do titular (ISO de 2 letras) ou, se faltar, do prefixo «+NNN» do próprio número.

export const CALLING_CODES: Record<string, string> = {
  AO: '244', PT: '351', BR: '55', MZ: '258', CV: '238', GW: '245', ST: '239', TL: '670', GQ: '240', MO: '853',
  ES: '34', FR: '33', DE: '49', GB: '44', IE: '353', IT: '39', NL: '31', BE: '32', CH: '41', LU: '352', US: '1', CA: '1',
  ZA: '27', NA: '264', ZM: '260', ZW: '263', CD: '243', CG: '242', GA: '241', CM: '237', NG: '234', GH: '233', SN: '221', MA: '212', EG: '20',
  CN: '86', IN: '91', AE: '971', SA: '966', TR: '90', RU: '7', JP: '81', KR: '82', AR: '54', CL: '56', CO: '57', MX: '52', PE: '51', VE: '58', UY: '598',
}
const ALL_CODES = [...new Set(Object.values(CALLING_CODES))].sort((a, b) => b.length - a.length)

export interface PhoneParts { code: string | null; local: string; ok: boolean }
/** «+244 923 000 001» (AO) → { code: '244', local: '923000001' }. Sem indicativo identificável: code = null e ok = false. */
export function splitPhone(raw: string, country?: string | null): PhoneParts {
  const digits = String(raw ?? '').replace(/[^\d]/g, '')
  const hasPlus = String(raw ?? '').trim().startsWith('+') || String(raw ?? '').trim().startsWith('00')
  const d = String(raw ?? '').trim().startsWith('00') ? digits.slice(2) : digits
  const cc = country ? CALLING_CODES[String(country).toUpperCase()] : undefined
  if (cc && d.startsWith(cc) && (hasPlus || d.length > cc.length + 7)) { const local = d.slice(cc.length); return { code: cc, local, ok: local.length >= 6 && local.length <= 12 } }
  if (hasPlus) { const code = ALL_CODES.find(c => d.startsWith(c)); if (code) { const local = d.slice(code.length); return { code, local, ok: local.length >= 6 && local.length <= 12 } } }
  // número local sem indicativo: usa o do país do titular
  if (cc && !hasPlus) return { code: cc, local: d, ok: d.length >= 6 && d.length <= 12 }
  return { code: null, local: d, ok: false }
}
