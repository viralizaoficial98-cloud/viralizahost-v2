import { Resolver } from 'node:dns/promises'

// Verificação do DNS de um domínio entregue: 1) delegação pública (NS) 2) SOA autoritativo em cada servidor (ns1/ns2).
// Distingue propagação pendente de zona em falta ou recusa dos servidores. Só consultas DNS: nada é escrito.
// Ensaio: DNS_TEST_RESOLVER=127.0.0.1:porta (resolvedor «público») e DNS_TEST_SERVERS={"ns1.exemplo":"127.0.0.1:porta",…} (servidores autoritativos).
// Estas variáveis só são lidas fora de produção real (NODE_ENV !== 'production' ou VH_DNS_TEST=1).

export type NsProbe = 'soa' | 'refused' | 'nxdomain' | 'nodata' | 'servfail' | 'timeout' | 'unreachable'
export type DnsVerdict = 'ok' | 'propagating' | 'zone_missing' | 'refused' | 'wrong_delegation' | 'unreachable'
export interface DnsCheck { verdict: DnsVerdict; delegation: string[]; wanted: string[]; delegationOk: boolean; servers: { ns: string; result: NsProbe }[]; message: string }

const norm = (h: string) => h.toLowerCase().replace(/\.$/, '')
const testOn = () => process.env.NODE_ENV !== 'production' || process.env.VH_DNS_TEST === '1'

export function codeToProbe(code: string | undefined): NsProbe {
  switch (code) {
    case 'EREFUSED': case 'ECONNREFUSED': return 'refused'   // c-ares: rcode REFUSED (EREFUSED; ECONNREFUSED = porta fechada)
    case 'ENOTFOUND': case 'ENXDOMAIN': return 'nxdomain'
    case 'ENODATA': return 'nodata'
    case 'ESERVFAIL': return 'servfail'
    case 'ETIMEOUT': case 'ETIMEDOUT': return 'timeout'
    default: return 'unreachable'
  }
}

/** Pura: junta a delegação pública e as respostas autoritativas num veredicto em português. */
export function classifyDns(domain: string, wanted: string[], delegation: string[], servers: { ns: string; result: NsProbe }[]): DnsCheck {
  const want = wanted.map(norm), del = delegation.map(norm)
  const delegationOk = want.length > 0 && want.every(n => del.includes(n))
  const answering = servers.filter(s => s.result === 'soa').length
  const missing = servers.filter(s => s.result === 'refused' || s.result === 'nxdomain' || s.result === 'nodata' || s.result === 'servfail')
  const silent = servers.filter(s => s.result === 'timeout' || s.result === 'unreachable')
  const base = { delegation: del, wanted: want, delegationOk, servers }
  if (answering === servers.length && servers.length > 0) {
    return delegationOk ? { ...base, verdict: 'ok', message: `Delegação publicada e ${servers.map(s => s.ns).join(' e ')} respondem com SOA autoritativo para ${domain}.` }
      : { ...base, verdict: del.length ? 'wrong_delegation' : 'propagating', message: del.length ? `Os servidores ViralizaHost respondem, mas a delegação pública de ${domain} aponta para outros servidores. Confirme os nameservers no registrador.` : `Os servidores respondem, mas a delegação de ${domain} ainda não é visível publicamente: propagação pendente.` }
  }
  if (missing.length) return { ...base, verdict: 'zone_missing', message: `${missing.map(s => s.ns).join(' e ')} recusam ou não conhecem ${domain} (zona em falta nos servidores).` }
  if (silent.length) return { ...base, verdict: 'unreachable', message: `${silent.map(s => s.ns).join(' e ')} não responderam: verifique os servidores DNS.` }
  return { ...base, verdict: 'propagating', message: 'Sem resposta conclusiva: propagação pendente.' }
}

async function publicNs(domain: string): Promise<string[]> {
  const res = new Resolver({ timeout: 4000, tries: 1 })
  if (testOn() && process.env.DNS_TEST_RESOLVER) res.setServers([process.env.DNS_TEST_RESOLVER])
  try { return (await res.resolveNs(domain)).map(norm) } catch { return [] }
}

async function probeServer(domain: string, nsHost: string): Promise<NsProbe> {
  const res = new Resolver({ timeout: 3000, tries: 1 })
  try {
    let server: string | undefined
    if (testOn() && process.env.DNS_TEST_SERVERS) { try { server = JSON.parse(process.env.DNS_TEST_SERVERS)[norm(nsHost)] } catch { /* ignora */ } }
    if (!server) { const a = await new Resolver({ timeout: 3000, tries: 1 }).resolve4(nsHost); server = a[0] }
    res.setServers([server])
    const soa = await res.resolveSoa(domain)
    return soa?.nsname ? 'soa' : 'nodata'
  } catch (e) { return codeToProbe((e as { code?: string }).code) }
}

/** Consulta a delegação pública e o SOA em cada nameserver pedido. */
export async function checkDns(domain: string, wanted: string[]): Promise<DnsCheck> {
  const [delegation, servers] = await Promise.all([publicNs(domain), Promise.all(wanted.map(async ns => ({ ns: norm(ns), result: await probeServer(domain, ns) })))])
  return classifyDns(domain, wanted, delegation, servers)
}

/** Nameservers externos: só a delegação pública (a zona é gerida pelo fornecedor externo; não se consultam os servidores dele). */
export async function checkDelegation(domain: string, wanted: string[]): Promise<DnsCheck> {
  const delegation = await publicNs(domain)
  const want = wanted.map(norm), delegationOk = want.length > 0 && want.every(n => delegation.includes(n))
  return { verdict: delegationOk ? 'ok' : delegation.length ? 'wrong_delegation' : 'propagating', delegation, wanted: want, delegationOk, servers: [],
    message: delegationOk ? `Delegação publicada para os nameservers escolhidos (${want.join(', ')}); a zona é gerida no fornecedor externo.` : delegation.length ? `A delegação pública de ${domain} ainda aponta para outros servidores: propagação pendente ou nameservers por aplicar.` : `A delegação de ${domain} ainda não é visível publicamente: propagação pendente.` }
}
