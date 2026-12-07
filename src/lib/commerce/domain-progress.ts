import 'server-only'
import { getPool } from '@/lib/db/pool'

// Progresso da entrega de um domínio para o CLIENTE (Área do Cliente): pagamento → registo → DNS → alojamento.
// Só mensagens simples, sem referências técnicas, credenciais nem dados pessoais. Sempre filtrado pelo dono (profile_id).

/* eslint-disable @typescript-eslint/no-explicit-any */
export type StepState = 'done' | 'current' | 'pending' | 'attention'
export interface ProgressStep { key: 'payment' | 'register' | 'dns' | 'hosting'; label: string; state: StepState; detail: string }
export interface DomainProgress {
  serviceId: string; domain: string; orderId: string; orderNumber: string | null
  registered: boolean; dnsActive: boolean; hostingActive: boolean | null
  steps: ProgressStep[]; headline: string
  contactAction: string | null
  nameservers: string[]; expiresAt: string | null
}

const VERIFY_CLIENT: Record<string, string> = {
  contact_verification: 'Confirme o e-mail de verificação enviado para o contacto do titular do domínio: o registo continua assim que o confirmar.',
  sms_code: 'Introduza o código SMS recebido no telefone do titular do domínio para concluir o registo.',
  manual_review: 'O fornecedor está a rever a encomenda. Não precisa de fazer nada.',
}
const DNS_CLIENT: Record<string, string> = {
  awaiting_destination: 'A nossa equipa está a finalizar a configuração do DNS.',
  waiting_hosting: 'A aguardar a criação do alojamento, que prepara o DNS.',
  applying_ns: 'A aplicar os nameservers escolhidos.',
  zone_created: 'DNS criado: a confirmar nos servidores.',
  propagating: 'A aguardar a propagação do DNS (pode demorar algumas horas).',
  wrong_delegation: 'A aguardar que os nameservers escolhidos fiquem publicados (propagação).',
  refused: 'A nossa equipa está a finalizar a configuração do DNS.', zone_missing: 'A nossa equipa está a finalizar a configuração do DNS.',
  unreachable: 'A nossa equipa está a finalizar a configuração do DNS.', failed: 'A nossa equipa está a finalizar a configuração do DNS.',
}

const parse = (v: unknown): string[] => { try { const x = typeof v === 'string' ? JSON.parse(v) : v; return Array.isArray(x) ? x.map(String) : [] } catch { return [] } }

export async function clientDomainProgress(profileId: string, onlyServiceId?: string): Promise<DomainProgress[]> {
  const db = getPool()
  const [rows] = await db.query(`SELECT s.id, s.domain, s.order_id, s.provisioning_status, o.order_number, o.payment_status, oi.domain_operation,
      ro.status AS op_status, ro.provider_status, ro.dns_status, ro.dns_stage, ro.ns_status, ro.dns_mode,
      d.expires_at, d.nameservers,
      (SELECT h.provisioning_status FROM services h WHERE h.order_id = s.order_id AND h.id <> s.id AND h.service_type IN ('hosting','wordpress','website-builder') AND LOWER(h.domain) = LOWER(s.domain) LIMIT 1) AS hosting_status
    FROM services s JOIN orders o ON o.id = s.order_id LEFT JOIN order_items oi ON oi.id = s.order_item_id
    LEFT JOIN registrar_operations ro ON ro.service_id = s.id AND ro.operation = 'register'
    LEFT JOIN domains d ON d.profile_id = s.profile_id AND CONCAT(d.name, d.extension) = s.domain
    WHERE s.profile_id = ? AND s.service_type = 'domain' AND s.renews_service_id IS NULL AND (oi.domain_operation IS NULL OR oi.domain_operation = 'register') AND s.status <> 'cancelled'
      ${onlyServiceId ? 'AND s.id = ?' : ''} ORDER BY s.created_at DESC`, onlyServiceId ? [profileId, onlyServiceId] : [profileId]) as any
  return rows.map((r: any): DomainProgress => {
    const paid = r.payment_status === 'paid'
    const registered = r.op_status === 'succeeded' || r.provisioning_status === 'active'
    const dnsActive = registered && (r.dns_status === 'confirmed' || (r.dns_status == null && r.provisioning_status === 'active' && !r.op_status))
    const ps: string = r.provider_status ?? ''
    const verification = ps.startsWith('verification_') ? ps.slice('verification_'.length) : null
    const hostingActive = r.hosting_status == null ? null : r.hosting_status === 'active'
    const steps: ProgressStep[] = [
      { key: 'payment', label: 'Pagamento confirmado', state: paid ? 'done' : 'current', detail: paid ? 'Pagamento recebido.' : 'A aguardar a confirmação do pagamento.' },
    ]
    let reg: ProgressStep
    if (registered) reg = { key: 'register', label: 'Domínio registado', state: 'done', detail: 'O registo foi confirmado.' }
    else if (!paid) reg = { key: 'register', label: 'Domínio registado', state: 'pending', detail: 'Começa depois da confirmação do pagamento.' }
    else if (verification) reg = { key: 'register', label: 'Domínio registado', state: 'attention', detail: VERIFY_CLIENT[verification] ?? 'O registo aguarda uma verificação do titular.' }
    else if (ps === 'whois_review') reg = { key: 'register', label: 'Domínio registado', state: 'attention', detail: 'Estamos a validar os dados do titular; poderemos contactá-lo se for preciso corrigir algum.' }
    else if (r.op_status && r.op_status !== 'pending' && r.op_status !== 'failed') reg = { key: 'register', label: 'Domínio registado', state: 'current', detail: 'O registo está em curso e será confirmado em breve.' }
    else reg = { key: 'register', label: 'Domínio registado', state: 'current', detail: 'A nossa equipa está a preparar o registo.' }
    steps.push(reg)
    steps.push({ key: 'dns', label: 'DNS activo', state: dnsActive ? 'done' : registered ? 'current' : 'pending',
      detail: dnsActive ? 'O DNS está activo.' : registered ? (DNS_CLIENT[r.dns_stage ?? ''] ?? 'A configurar o DNS.') : 'Configura-se depois do registo.' })
    if (hostingActive !== null) steps.push({ key: 'hosting', label: 'Alojamento do site configurado', state: hostingActive ? 'done' : 'current', detail: hostingActive ? 'O alojamento está activo.' : 'O alojamento está a ser preparado.' })
    const headline = !paid ? 'A aguardar o pagamento' : !registered ? (reg.state === 'attention' ? 'É necessária uma ação' : 'Registo em curso') : !dnsActive ? 'Domínio registado · DNS pendente' : 'Domínio registado · DNS activo'
    return {
      serviceId: r.id, domain: r.domain, orderId: r.order_id, orderNumber: r.order_number, registered, dnsActive, hostingActive, steps, headline,
      contactAction: reg.state === 'attention' && verification ? reg.detail : null,
      nameservers: parse(r.nameservers), expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
    }
  })
}
