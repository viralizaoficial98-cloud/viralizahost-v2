// Criação do perfil WHOIS na Hostinger, sem dependências de servidor: usada pelo fluxo «Registar na Hostinger» e pelo teste real só-de-validação
// (scripts/registrar/whois-probe.mjs). Nunca compra: só chama «criar perfil».
import { deriveFixes, parseIssues, splitIssues, type FieldIssue, type FieldMessage, type OwnerLike } from './whois-errors'

export function buildWhoisDetails(o: OwnerLike): Record<string, string> {
  return Object.fromEntries((['first_name', 'last_name', 'company_name', 'email', 'phone', 'address', 'city', 'state', 'zip', 'country'] as const).filter(k => o[k]).map(k => [k, o[k]]))
}
export const entityTypeOf = (o: OwnerLike) => (o.company_name ? 'organization' : 'individual')

/** Erro 422 da API com `errors`; qualquer outro erro é relançado ao chamador (timeout, 5xx, 401…). */
export interface CreateError { status: number; errors?: Record<string, unknown> | null }
export type CreateFn = (body: { tld: string; country: string; entity_type: string; whois_details: Record<string, string> }) => Promise<{ id: number }>

export type CreateOutcome =
  | { ok: true; id: number; sent: Record<string, string>; attempts: number; adapted: boolean }
  | { ok: false; fields: FieldMessage[]; general: string | null; issues: FieldIssue[]; errors: unknown; sent: Record<string, string>; attempts: number; adapted: boolean }

/** Até 3 tentativas (só do perfil, sem custo). Cada uma aplica o que a resposta 422 anterior pediu, SEMPRE com dados guardados do titular:
 *  chave com outro nome (ex.: country_code), chave não permitida (deixa de ser enviada), indicativo e número local à parte. Pára quando a
 *  resposta já não traz nada novo para aplicar. */
export async function createWhoisAdaptive(create: CreateFn, o: OwnerLike, tld: string, maxAttempts = 3): Promise<CreateOutcome> {
  let sent = buildWhoisDetails(o), adapted = false, issues: FieldIssue[] = [], lastErrors: unknown = null, attempts = 0
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    attempts = attempt + 1
    try {
      const w = await create({ tld, country: o.country, entity_type: entityTypeOf(o), whois_details: sent })
      return { ok: true, id: Number(w.id), sent, attempts, adapted }
    } catch (e) {
      const err = e as CreateError
      if (err?.status !== 422) throw e
      lastErrors = err.errors ?? null
      issues = parseIssues(lastErrors ?? {})
      const fix = deriveFixes(issues, sent, o)
      const next = { ...sent, ...fix.patch }
      for (const k of fix.remove) delete next[k]
      if (attempt < maxAttempts - 1 && JSON.stringify(next) !== JSON.stringify(sent)) { sent = next; adapted = true; continue }
      break
    }
  }
  const { fields, general } = splitIssues(issues, { owner: o, sent, adapted })
  return { ok: false, fields, general, issues, errors: lastErrors, sent, attempts, adapted }
}
