'use client'
import { useState } from 'react'
import { Globe, CheckCircle2, Clock, AlertTriangle, Circle, RefreshCw } from 'lucide-react'
import type { DomainProgress } from '@/lib/commerce/domain-progress'

const ICON = { done: CheckCircle2, current: Clock, attention: AlertTriangle, pending: Circle } as const
const COLOR = { done: '#059669', current: '#D9A300', attention: '#DC2626', pending: '#94A3B8' } as const

export default function DomainProgressCard({ item }: { item: DomainProgress }) {
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  async function verify() {
    setBusy(true); setMsg(null)
    try {
      const r = await fetch('/api/client/domains', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'check_dns', serviceId: item.serviceId }) })
      const j = await r.json().catch(() => ({}))
      setMsg(j.message ?? j.error ?? 'Não foi possível verificar.')
      if (r.ok && j.status === 'confirmed') setTimeout(() => location.reload(), 800)
    } catch { setMsg('Não foi possível verificar agora.') } finally { setBusy(false) }
  }
  const exp = item.expiresAt ? new Date(item.expiresAt).toLocaleDateString('pt-PT') : null
  return (
    <div className="px-6 py-5" style={{ borderBottom: '1px solid #F1F5F9' }} data-testid="domain-progress" data-domain={item.domain}>
      <div className="flex items-center gap-3 flex-wrap">
        <Globe size={17} style={{ color: '#D9A300' }} />
        <span className="font-bold text-sm" style={{ color: '#0B0B0D' }}>{item.domain}</span>
        <span className="text-xs font-semibold px-2.5 py-1 rounded-full" data-testid="domain-headline"
          style={{ background: item.dnsActive ? 'rgba(16,185,129,0.08)' : 'rgba(245,183,0,0.10)', color: item.dnsActive ? '#059669' : '#D9A300' }}>{item.headline}</span>
        {item.orderNumber && <a href={`/orders/${item.orderId}`} className="text-xs ml-auto underline" style={{ color: '#64748B' }}>Encomenda {item.orderNumber}</a>}
      </div>
      <ol className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-4" aria-label="Progresso">
        {item.steps.map(s => { const I = ICON[s.state]; return (
          <li key={s.key} className="rounded-xl p-3 text-xs" data-step={s.key} data-state={s.state} style={{ background: '#F8FAFC', border: '1px solid #E5E7EB' }}>
            <div className="flex items-center gap-1.5 font-semibold" style={{ color: COLOR[s.state] }}><I size={13} /> {s.label}</div>
            <p className="mt-1" style={{ color: '#64748B' }}>{s.detail}</p>
          </li>) })}
      </ol>
      {item.contactAction && <p className="mt-3 text-xs font-semibold rounded-lg p-3" data-testid="domain-contact-action" style={{ background: 'rgba(239,68,68,0.06)', color: '#B91C1C' }}>{item.contactAction}</p>}
      {item.registered && (
        <div className="mt-3 flex items-center gap-4 flex-wrap text-xs" style={{ color: '#64748B' }}>
          {item.nameservers.length > 0 && <span data-testid="domain-ns">Nameservers: {item.nameservers.join(', ')}</span>}
          {exp && <span>Expira: {exp}</span>}
          <button onClick={verify} disabled={busy} className="inline-flex items-center gap-1 font-semibold underline" data-testid="domain-check-dns">
            <RefreshCw size={11} /> {busy ? 'A verificar…' : 'Verificar DNS'}
          </button>
          <a href="/dominios/pesquisar" className="font-semibold underline">Renovar</a>
          {msg && <span role="status">{msg}</span>}
        </div>
      )}
    </div>
  )
}
