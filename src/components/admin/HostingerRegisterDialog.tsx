'use client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, ShieldAlert, X } from 'lucide-react'

// «Registar na Hostinger»: pré-visualização (só leituras) e acções explícitas do administrador.
// A compra só é enviada depois de o administrador ver domínio, período, titular, nameservers, custo e
// método de pagamento, e confirmar. O cartão fica na Hostinger: aqui só aparece o rótulo do método.

type Owner = Record<string, string>
interface Preview {
  serviceId: string; orderNumber: string; domain: string; years: number; extension: string | null
  owner: Owner; ownerMissing: string[]; nameservers: string[]; nsDefault: boolean
  cost: { amountMinor: number; renewalMinor: number; amount: number; renewal: number; currency: string; itemId: string; label: string; product: string } | null
  paymentMethod: { id: number; label: string } | null
  availability: string | null
  portfolio: { status: string | null; registered: boolean; verification: string | null } | null
  operation: { provider: string; status: string; providerStatus: string | null; providerOrderId: string | null; providerRef: string | null; nsStatus: string | null; nsMessage: string | null; dnsStatus: string | null; attempts: number; message: string | null; authorizedAt: string | null } | null
  setup?: { profile: { id: number; source: string; entity_type: string | null; country: string | null; holder: { first_name: string; last_name: string; company_name: string; email: string; country: string; entity_type: string }; matches: boolean; mismatches: string[] } | null; contacts: { owner_id: number; admin_id: number; tech_id: number; billing_id: number } | null; problems: string[] }
  next: 'purchase' | 'setup' | 'reconcile' | 'link' | 'blocked' | 'done'
  blockers: string[]; notes: string[]; confirmToken: string | null
}
interface Delivery {
  stage: string; stageLabel: string; statusLine: string; registered: boolean
  checks: { key: string; label: string; ok: boolean; blocking: boolean; detail: string }[]; blockers: string[]
  nextAction: { kind: 'approve' | 'resume_dns' | 'none'; label: string; hint: string }
  dns: { modeLabel: string | null; stage: string | null; status: string | null; detail: string | null; needsDestination: boolean; destination: string | null; checkedAt: string | null }
  lastResponse: string | null; history: { kind: string; outcome: string | null; message: string | null; at: string }[]
}
interface FieldMsg { field: string; key: string; message: string; options?: { value: string; label: string }[] }
interface Result { ok: boolean; message: string; general?: boolean; generalMessage?: string; stage?: string; purchaseSent?: boolean; canRetry?: boolean; reference?: string | null; fields?: FieldMsg[] }
const OWNER_FIELDS = ['first_name', 'last_name', 'company_name', 'email', 'phone', 'address', 'city', 'state', 'zip', 'country', 'tax_id']
const money = (n: number, c: string) => `${n.toLocaleString('pt-PT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${c}`
const OP_STATUS: Record<string, string> = { pending: 'Por enviar', submitted: 'Pedido enviado', succeeded: 'Registado', failed: 'Recusado / por repetir', unknown: 'Inconclusivo — revisão manual' }
const PROVIDER_STATUS: Record<string, string> = { whois_review: 'Pendente de revisão (dados do titular)', payment_pending: 'Pagamento ao fornecedor pendente (HTTP 202)', awaiting_setup: 'Pago — a aguardar configuração', setup_requested: 'Conclusão pedida', setup_unconfirmed: 'Conclusão pedida — resposta por confirmar', registered: 'Registado', requested: 'Compra pedida', no_response: 'Sem resposta (timeout)', released: 'Libertado após revisão' }

export function HostingerRegisterDialog({ serviceId, onClose }: { serviceId: string; onClose: (changed: boolean) => void }) {
  const [p, setP] = useState<Preview | null>(null)
  const [delivery, setDelivery] = useState<Delivery | null>(null)
  const [approve, setApprove] = useState(false)
  const [destIp, setDestIp] = useState('')
  const [labels, setLabels] = useState<Record<string, string>>({})
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [result, setResult] = useState<Result | null>(null)
  // Rejeições da tentativa ATUAL (limpas a cada nova tentativa): mensagem junto de cada campo + resumo no topo
  const [fields, setFields] = useState<FieldMsg[]>([])
  const focusTick = useRef(0)
  const [accept, setAccept] = useState(false)
  const [owner, setOwner] = useState<Owner | null>(null)
  const [changed, setChanged] = useState(false)

  const load = useCallback(async () => {
    setErr('')
    try {
      const r = await fetch(`/api/admin/registrar/hostinger?serviceId=${encodeURIComponent(serviceId)}`, { cache: 'no-store' })
      const j = await r.json()
      if (!r.ok) { setErr(j.error ?? `HTTP ${r.status}`); return }
      setP(j.preview); setDelivery(j.delivery ?? null); setLabels(j.labels ?? {}); setAccept(false); setApprove(false)
    } catch { setErr('Falha de rede.') }
  }, [serviceId])
  // eslint-disable-next-line react-hooks/set-state-in-effect -- carregamento inicial
  useEffect(() => { load() }, [load])

  async function act(action: string, extra: Record<string, unknown> = {}): Promise<Result | null> {
    setBusy(action); setResult(null); setFields([])
    try {
      const r = await fetch('/api/admin/registrar/hostinger', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, serviceId, ...extra }) })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) { const res: Result = { ok: false, message: j.error ?? `Falha (HTTP ${r.status}). Referência: ${p?.orderNumber ?? serviceId.slice(0, 8)}.`, reference: j.reference ?? null }; setResult(res); return res }
      const res: Result = { ok: j.ok, message: j.message, general: j.general, generalMessage: j.generalMessage, stage: j.stage, purchaseSent: j.purchaseSent, canRetry: j.canRetry, reference: j.reference, fields: j.fields }
      setResult(res); setFields(Array.isArray(j.fields) ? j.fields : []); if (j.preview) setP(j.preview); if (j.delivery) setDelivery(j.delivery); setChanged(true)
      if (j.fields?.length) focusTick.current++
      else if (j.general) setTimeout(() => (document.querySelector('[data-testid="hostinger-field-summary"]') as HTMLElement | null)?.focus(), 30)
      return res
    } catch { const res: Result = { ok: false, message: 'Falha de rede. Se tiver havido um pedido de compra, consulte o estado antes de repetir.' }; setResult(res); return res }
    finally { setBusy(null); setAccept(false); setApprove(false) }
  }
  // Foco no primeiro campo com erro (na ordem do formulário), depois de cada validação com rejeições
  useEffect(() => {
    if (!fields.length) return
    const first = OWNER_FIELDS.find(f => fields.some(x => x.field === f))
    if (first) setTimeout(() => (document.querySelector(`[data-testid="owner-${first}"]`) as HTMLElement | null)?.focus(), 30)
  }, [fields])
  const errOf = (f: string) => fields.find(x => x.field === f)
  const other = fields.filter(x => !OWNER_FIELDS.includes(x.field))
  const saveAndValidate = async () => {
    if (owner) { const sv = await act('owner', { owner }); if (!sv?.ok) return; setOwner(null) }
    await act('validate'); await load()
  }

  const op = p?.operation
  const btn = 'inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl text-sm font-bold disabled:opacity-50'
  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-end sm:items-center justify-center p-0 sm:p-4" role="dialog" aria-modal="true" aria-labelledby="hst-title" data-testid="hostinger-dialog">
      <div className="bg-white w-full sm:max-w-2xl max-h-[92vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl shadow-xl">
        <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-[#EEE] sticky top-0 bg-white">
          <h2 id="hst-title" className="font-black text-[#0B0B0D]">Registar na Hostinger{p ? ` — ${p.domain}` : ''}</h2>
          <button onClick={() => onClose(changed)} aria-label="Fechar" className="p-1 rounded-lg hover:bg-[#F5F5F5]"><X size={18} /></button>
        </div>
        <div className="p-5 space-y-4 text-sm">
          {err && <p className="p-3 rounded-xl bg-red-50 text-red-700" role="alert">{err}</p>}
          {!p && !err && <div className="flex justify-center py-10"><Loader2 className="animate-spin text-[#F5B700]" /></div>}
          {p && (
            <>
              <dl className="grid grid-cols-1 sm:grid-cols-[150px_1fr] gap-x-4 gap-y-2" data-testid="hostinger-summary">
                <dt className="text-[#64748B]">Encomenda</dt><dd className="font-semibold">{p.orderNumber}</dd>
                <dt className="text-[#64748B]">Domínio</dt><dd className="font-semibold">{p.domain}</dd>
                <dt className="text-[#64748B]">Período</dt><dd>{p.years} {p.years === 1 ? 'ano' : 'anos'}</dd>
                <dt className="text-[#64748B]">Titular</dt>
                <dd data-testid="hostinger-owner">{[`${p.owner.first_name} ${p.owner.last_name}`.trim(), p.owner.company_name].filter(Boolean).join(' · ')}<span className="block text-xs text-[#555]">{[p.owner.email, p.owner.phone].filter(Boolean).join(' · ')}</span><span className="block text-xs text-[#555]">{[p.owner.address, p.owner.city, p.owner.state, p.owner.zip, p.owner.country].filter(Boolean).join(', ')}</span></dd>
                <dt className="text-[#64748B]">Nameservers</dt><dd className="font-mono text-xs" data-testid="hostinger-ns">{p.nameservers.join(', ')}{p.nsDefault ? ' (padrão ViralizaHost)' : ' (do cliente)'}</dd>
                <dt className="text-[#64748B]">Custo na Hostinger</dt>
                <dd data-testid="hostinger-cost">{p.cost ? <><strong>{money(p.cost.amount, p.cost.currency)}</strong> <span className="text-xs text-[#555]">(sem IVA; renovação {money(p.cost.renewal, p.cost.currency)}) · {p.cost.product} · {p.cost.itemId}</span></> : p.next === 'purchase' || p.next === 'blocked' ? <span className="text-amber-800">Não confirmado</span> : <span className="text-[#888]">Sem nova compra</span>}</dd>
                <dt className="text-[#64748B]">Pagamento</dt><dd data-testid="hostinger-payment">{p.paymentMethod ? `${p.paymentMethod.label} (predefinido na conta Hostinger)` : '—'}</dd>
              </dl>

              {op && (
                <div className="p-3 rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] space-y-1" data-testid="hostinger-operation">
                  <p><strong>Estado:</strong> {OP_STATUS[op.status] ?? op.status}{op.providerStatus && op.providerStatus !== 'registered' ? ` · ${PROVIDER_STATUS[op.providerStatus] ?? op.providerStatus}` : ''}</p>
                  {op.providerOrderId && <p className="text-xs">Encomenda Hostinger: {op.providerOrderId}</p>}
                  {op.message && op.providerStatus !== 'whois_review' && <p className="text-xs text-[#555]">{op.message}</p>}
                  {op.nsStatus && <p className={`text-xs ${op.nsStatus === 'failed' ? 'text-red-700' : 'text-[#555]'}`} data-testid="hostinger-ns-status">Nameservers: {op.nsStatus === 'applied' ? 'aplicados' : op.nsStatus === 'failed' ? 'falha ao aplicar' : 'por aplicar'}{op.nsMessage ? ` — ${op.nsMessage}` : ''}</p>}
                  {op.status === 'succeeded' && <p className={`text-xs font-bold ${op.dnsStatus === 'confirmed' ? 'text-green-700' : 'text-amber-800'}`} data-testid="hostinger-dns-status">{op.dnsStatus === 'confirmed' ? 'DNS confirmado' : 'DNS pendente'}</p>}
                  <p className="text-[11px] text-[#888]">{op.attempts} pedido(s) de compra{op.authorizedAt ? ` · autorizado em ${op.authorizedAt.slice(0, 16)}` : ''}</p>
                </div>
              )}

              {p.notes.filter(n => !((fields.length > 0 || result?.general) && /^Pendente de revisão/.test(n))).map(n => <p key={n} className="p-3 rounded-xl bg-blue-50 text-blue-900 border border-blue-200">{n}</p>)}
              {p.blockers.length > 0 && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900" role="alert" data-testid="hostinger-blockers">
                  <p className="font-bold flex items-center gap-1"><AlertTriangle size={15} /> Revisão manual — nada será comprado</p>
                  <ul className="list-disc pl-5 mt-1">{p.blockers.map(b => <li key={b}>{b}</li>)}</ul>
                </div>
              )}

              {/* Resumo curto das rejeições da tentativa atual (nunca o corpo da API) */}
              {(fields.length > 0 || result?.general) && (
                <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-900" role="alert" tabIndex={-1} data-testid="hostinger-field-summary">
                  <p className="font-bold flex items-center gap-1"><AlertTriangle size={15} /> {result?.purchaseSent === false || !result ? 'Nenhum pedido de compra foi enviado.' : 'Dados do titular rejeitados.'}</p>
                  {fields.length > 0 && <p className="text-sm mt-0.5">A Hostinger rejeitou {fields.length} {fields.length === 1 ? 'campo' : 'campos'} do titular. Corrija-os abaixo e valide novamente:{' '}
                    {fields.filter(x => OWNER_FIELDS.includes(x.field)).map((x, i, a) => <span key={x.key}><button type="button" className="underline font-semibold" onClick={() => (document.querySelector(`[data-testid="owner-${x.field}"]`) as HTMLElement | null)?.focus()}>{(labels[x.field] ?? x.field)}</button>{i < a.length - 1 ? ', ' : ''}</span>)}.</p>}
                  {result?.general && <p className="text-sm mt-1" data-testid="hostinger-general">{result.generalMessage}</p>}
                  {other.map(x => <p key={x.key} className="text-sm mt-1" data-testid="hostinger-other-error">{x.message}</p>)}
                </div>
              )}

              {(p.ownerMissing.length > 0 || owner || fields.length > 0 || result?.general || p.operation?.providerStatus === 'whois_review') && (
                <div className="p-3 rounded-xl border border-[#E2E8F0] space-y-2" data-testid="hostinger-owner-form">
                  <p className="font-bold">Corrigir dados do titular</p>
                  <div className="grid sm:grid-cols-2 gap-2">
                    {OWNER_FIELDS.map(f => {
                      const e = errOf(f), value = (owner ?? p.owner)[f] ?? '', missing = p.ownerMissing.includes(f)
                      const cls = `w-full mt-0.5 rounded-lg border px-2 py-1.5 text-sm ${e ? 'border-red-500 bg-red-50/40' : missing ? 'border-amber-400' : 'border-[#E2E8F0]'}`
                      const set = (v: string) => setOwner({ ...(owner ?? p.owner), [f]: v })
                      return (
                        <label key={f} className="text-xs text-[#555]">{labels[f] ?? f}{missing ? ' *' : ''}
                          {e?.options && e.options.length ? (
                            <select className={cls} name={f} value={e.options.some(o => o.value === value) ? value : ''} onChange={ev => set(ev.target.value)} aria-invalid="true" aria-describedby={`err-${f}`} data-testid={`owner-${f}`}>
                              <option value="">— escolha —</option>{e.options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                            </select>
                          ) : (
                            <input className={cls} name={f} value={value} onChange={ev => set(ev.target.value)} aria-invalid={e ? 'true' : undefined} aria-describedby={e ? `err-${f}` : undefined} data-testid={`owner-${f}`} />
                          )}
                          {e && <span id={`err-${f}`} className="block mt-0.5 text-[11px] leading-snug text-red-700" data-testid={`owner-err-${f}`}>{e.message}</span>}
                        </label>
                      )
                    })}
                  </div>
                  <p className="text-[11px] text-[#666]">Morada: pode ficar sem número de porta. Se o titular não tiver código postal, deixe o campo vazio: nunca se envia um valor inventado.</p>
                  <div className="flex flex-wrap gap-2">
                    <button disabled={!!busy} className={`${btn} bg-[#0B0B0D] text-white`} onClick={saveAndValidate} data-testid="owner-validate">{(busy === 'validate' || busy === 'owner') && <Loader2 size={14} className="animate-spin" />} Guardar e validar na Hostinger</button>
                    <button disabled={!!busy || !owner} className={`${btn} border border-[#E2E8F0] text-[#555]`} onClick={async () => { await act('owner', { owner }); setOwner(null); await load() }} data-testid="owner-save">Só guardar</button>
                  </div>
                </div>
              )}

              {delivery && (
                <div className="p-3 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] space-y-2" data-testid="delivery-panel" data-stage={delivery.stage}>
                  <p className="font-bold text-[#0B0B0D]" data-testid="delivery-status">{delivery.statusLine}</p>
                  <p className="text-xs text-[#555]" data-testid="delivery-stage">Fase: {delivery.stageLabel}{delivery.dns.modeLabel ? ` · DNS: ${delivery.dns.modeLabel}` : ''}</p>
                  {delivery.lastResponse && <p className="text-xs text-[#334155]" data-testid="delivery-last-response">Última resposta útil: {delivery.lastResponse}</p>}
                  {delivery.dns.detail && <p className="text-xs text-[#334155]" data-testid="delivery-dns-detail">DNS: {delivery.dns.detail}</p>}
                  {!delivery.registered && delivery.checks.length > 0 && (
                    <ul className="text-xs space-y-0.5" data-testid="delivery-checks">
                      {delivery.checks.map(c => <li key={c.key} data-ok={c.ok ? '1' : '0'} className={c.ok ? 'text-green-700' : c.blocking ? 'text-red-700' : 'text-amber-800'}>{c.ok ? '✓' : c.blocking ? '✗' : '•'} {c.label}: {c.detail}</li>)}
                    </ul>
                  )}
                  {delivery.blockers.length > 0 && <div className="text-xs text-red-800" role="alert" data-testid="delivery-blockers">{delivery.blockers.map((b, i) => <p key={i}>Bloqueio: {b}</p>)}</div>}
                  {delivery.nextAction.kind !== 'none' && <p className="text-xs text-[#555]" data-testid="delivery-next">Próxima ação: {delivery.nextAction.hint}</p>}
                  {delivery.nextAction.kind === 'approve' && p.confirmToken && delivery.blockers.length === 0 && (
                    <div className="space-y-2">
                      <label className="flex items-start gap-2"><input type="checkbox" checked={approve} onChange={e => setApprove(e.target.checked)} className="mt-1" data-testid="delivery-accept" /> Confirmo a validação acima e autorizo a entrega de {p.domain}{p.next === 'purchase' ? ' (inclui uma compra na Hostinger)' : ' (sem nova compra)'}.</label>
                      <button disabled={!approve || !!busy} onClick={() => act('deliver', { confirmToken: p.confirmToken })} className={`${btn} bg-[#0B0B0D] text-white`} data-testid="delivery-approve">{busy === 'deliver' && <Loader2 size={14} className="animate-spin" />} {delivery.nextAction.label}</button>
                    </div>
                  )}
                  {delivery.nextAction.kind === 'resume_dns' && delivery.dns.needsDestination && (
                    <label className="block text-xs" data-testid="delivery-destination">Destino do site e e-mail (IPv4 público do servidor de alojamento)
                      <input value={destIp} onChange={e => setDestIp(e.target.value)} inputMode="decimal" placeholder="ex.: 203.0.113.10" className="mt-1 block w-full sm:w-64 border border-[#E2E8F0] rounded-lg px-2 py-1.5 font-mono text-sm" data-testid="delivery-destination-ip" />
                    </label>
                  )}
                  {delivery.nextAction.kind === 'resume_dns' && <button disabled={!!busy || (delivery.dns.needsDestination && !destIp.trim())} onClick={() => act('resume_dns', destIp.trim() ? { destinationIp: destIp.trim() } : {})} className={`${btn} bg-[#F5B700] text-black`} data-testid="delivery-resume-dns">{busy === 'resume_dns' && <Loader2 size={14} className="animate-spin" />} {delivery.nextAction.label}</button>}
                  {delivery.history.length > 0 && (
                    <details className="text-xs" data-testid="delivery-history"><summary className="cursor-pointer font-semibold">Histórico ({delivery.history.length})</summary>
                      <ul className="mt-1 space-y-0.5">{delivery.history.map((h, i) => <li key={i}>{new Date(h.at).toLocaleString('pt-PT')} · {h.kind}{h.outcome ? ` (${h.outcome})` : ''}{h.message ? ` — ${h.message}` : ''}</li>)}</ul>
                    </details>
                  )}
                </div>
              )}

              {result && !(result.fields && result.fields.length) && !result.general && (
                <div className={`p-3 rounded-xl border ${result.ok ? 'bg-green-50 border-green-200 text-green-800' : result.stage === 'purchase_unconfirmed' ? 'bg-amber-50 border-amber-300 text-amber-900' : 'bg-red-50 border-red-200 text-red-800'}`} role="status" data-testid="hostinger-result" data-stage={result.stage ?? ''}>
                  {result.ok ? <CheckCircle2 size={15} className="inline mr-1" /> : <AlertTriangle size={15} className="inline mr-1" />}{result.message}
                  {result.stage === 'temporary' && <span className="block text-xs mt-1">Falha temporária antes da compra: {result.canRetry ? 'pode validar novamente.' : 'consulte o estado antes de repetir.'}</span>}
                </div>
              )}

              {p.next === 'purchase' && (
                <div className="p-3 rounded-xl bg-red-50 border border-red-200 space-y-2" data-testid="hostinger-purchase">
                  <p className="text-red-900 flex gap-2"><ShieldAlert size={16} className="shrink-0 mt-0.5" /><span>Ao confirmar, a Hostinger cria a encomenda e pode <strong>debitar o método de pagamento predefinido da conta Hostinger</strong> ({p.paymentMethod?.label}) em {p.cost && money(p.cost.amount, p.cost.currency)} (mais IVA, se aplicável). A ViralizaHost não guarda nem pede dados do cartão.</span></p>
                  <label className="flex items-start gap-2"><input type="checkbox" checked={accept} onChange={e => setAccept(e.target.checked)} className="mt-1" data-testid="hostinger-accept" /> Confirmo o registo de {p.domain} por {p.years} {p.years === 1 ? 'ano' : 'anos'} com os dados acima.</label>
                  <button disabled={!accept || !!busy} onClick={() => act('purchase', { confirmToken: p.confirmToken })} className={`${btn} bg-red-600 text-white`} data-testid="hostinger-confirm">
                    {busy === 'purchase' ? <Loader2 size={14} className="animate-spin" /> : null} Confirmar e registar na Hostinger
                  </button>
                </div>
              )}

              {p.next === 'setup' && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 space-y-2" data-testid="hostinger-setup-panel">
                  <p className="text-amber-900"><strong>Assinatura existente na Hostinger</strong>{p.portfolio?.status ? ` (estado «${p.portfolio.status}»)` : ''}: {p.domain} já está no portefólio da conta e aguarda configuração. «Concluir registo na Hostinger» usa <code>POST /portfolio/{'{domínio}'}/setup</code> e <strong>não cria nova compra</strong>.</p>
                  {p.setup?.profile ? (
                    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[13px]" data-testid="hostinger-setup-holder">
                      <dt className="text-[#555]">Perfil WHOIS</dt><dd data-testid="hostinger-setup-profile">{p.setup.profile.id} · {p.setup.profile.entity_type === 'organization' ? 'empresa' : 'particular'} · {p.setup.profile.country}</dd>
                      <dt className="text-[#555]">Titular</dt><dd>{[p.setup.profile.holder.first_name, p.setup.profile.holder.last_name].filter(Boolean).join(' ')}{p.setup.profile.holder.company_name ? ` · ${p.setup.profile.holder.company_name}` : ''}</dd>
                      <dt className="text-[#555]">E-mail</dt><dd>{p.setup.profile.holder.email}</dd>
                      <dt className="text-[#555]">Contactos enviados</dt><dd data-testid="hostinger-setup-contacts">titular, administrativo, técnico e faturação = perfil {p.setup.profile.id}</dd>
                      <dt className="text-[#555]">Confere com a encomenda</dt><dd className="text-green-800">Sim (nome, e-mail, país, tipo{p.setup.profile.holder.company_name ? ' e empresa' : ''})</dd>
                    </dl>
                  ) : <p className="text-[13px]">Ainda não existe um perfil WHOIS deste titular: será criado (sem custo) com os dados acima e enviado nos quatro contactos.</p>}
                  <label className="flex items-start gap-2"><input type="checkbox" checked={accept} onChange={e => setAccept(e.target.checked)} className="mt-1" data-testid="hostinger-setup-accept" /> Confirmo concluir o registo de {p.domain} com o titular indicado (sem nova compra).</label>
                </div>
              )}
              {p.next === 'blocked' && p.setup?.profile && !p.setup.profile.matches && (
                <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-800" data-testid="hostinger-setup-mismatch">O perfil WHOIS {p.setup.profile.id} não corresponde ao titular da encomenda ({p.setup.profile.mismatches.join(', ')}). Nada foi enviado.</div>
              )}

              <div className="flex flex-wrap gap-2">
                {p.next === 'setup' && <button disabled={!accept || !!busy} onClick={() => act('setup', { confirmToken: p.confirmToken })} className={`${btn} bg-[#F5B700] text-black`} data-testid="hostinger-setup">{busy === 'setup' && <Loader2 size={14} className="animate-spin" />} Concluir registo na Hostinger</button>}
                {p.next === 'link' && <button disabled={!!busy} onClick={() => act('link')} className={`${btn} bg-[#F5B700] text-black`} data-testid="hostinger-link">{busy === 'link' && <Loader2 size={14} className="animate-spin" />} Associar domínio já registado (sem nova compra)</button>}
                {(p.next === 'reconcile' || ((op?.status === 'unknown' || op?.status === 'submitted') && op?.provider === 'hostinger')) && <button disabled={!!busy} onClick={() => act('reconcile')} className={`${btn} border border-[#E2E8F0]`} data-testid="hostinger-reconcile">{busy === 'reconcile' ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} Consultar estado na Hostinger</button>}
                {op?.status === 'succeeded' && op.nsStatus !== 'applied' && <button disabled={!!busy} onClick={() => act('nameservers')} className={`${btn} border border-[#E2E8F0]`} data-testid="hostinger-apply-ns">Aplicar nameservers</button>}
                {op?.status === 'succeeded' && op.dnsStatus !== 'confirmed' && <button disabled={!!busy} onClick={() => act('dns')} className={`${btn} border border-[#E2E8F0]`} data-testid="hostinger-check-dns">Verificar DNS</button>}
                {(op?.status === 'unknown' || (op && op.provider !== 'hostinger' && op.status === 'submitted')) && <button disabled={!!busy} onClick={() => { const note = window.prompt(op?.provider !== 'hostinger' ? `Confirme que no fornecedor «${op?.provider}» não houve registo de ${p.domain}:` : 'Confirme o que verificou no hPanel (ex.: «sem encomenda nem domínio na conta»):'); if (note) act('release', { note }) }} className={`${btn} border border-amber-400 text-amber-900`} data-testid="hostinger-release">Libertar nova tentativa…</button>}
                {(p.next === 'purchase' || p.next === 'blocked') && (!op || ['pending', 'failed'].includes(op.status)) && <button disabled={!!busy} onClick={async () => { await act('validate'); await load() }} className={`${btn} border border-[#E2E8F0]`} data-testid="hostinger-validate">{busy === 'validate' && <Loader2 size={14} className="animate-spin" />} Validar dados do titular (sem comprar)</button>}
                {p.ownerMissing.length === 0 && !owner && <button onClick={() => setOwner({ ...p.owner })} className={`${btn} border border-[#E2E8F0] text-[#555]`}>Editar titular</button>}
                <button disabled={!!busy} onClick={load} className={`${btn} border border-[#E2E8F0] text-[#555]`}><RefreshCw size={14} /> Actualizar</button>
              </div>
              <p className="text-[11px] text-[#888]">«Registado» só depois de a Hostinger o confirmar. Em caso de timeout, a consulta de estado é obrigatória antes de qualquer nova compra. Para registos feitos fora daqui continue a usar «Marcar como registado…» (nunca gera cobrança).</p>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
