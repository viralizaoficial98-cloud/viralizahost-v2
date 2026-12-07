'use client'
import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { AlertTriangle, CheckCircle2, ExternalLink, Loader2, LayoutGrid, ShieldAlert, X } from 'lucide-react'
import type { PanelCatalog, PanelOption, InstallOpView } from '@/lib/vps/manage'
import { InstallIcon } from '@/components/purchase/VpsInstallPicker'
import { btn, card, field, get, post } from './VpsPanels'

// «Instalar painel» (SO e aplicações). O servidor revalida tudo no pedido: esta lista só apresenta o que a API devolve.
// Nada é enviado antes da confirmação explícita (REINSTALAR). Palavras-passe nunca são guardadas nem mostradas.

const STEPS: { key: InstallOpView['stage'][]; label: string }[] = [
  { key: ['sending', 'accepted'], label: 'Pedido aceite' }, { key: ['running', 'unconfirmed'], label: 'Instalação em curso' }, { key: ['installed'], label: 'Instalação concluída' },
]

export function InstallPanelSection({ vpsId, vpsName, reference, onChanged }: { vpsId: string; vpsName: string; reference: string; onChanged?: () => void }) {
  const [cat, setCat] = useState<PanelCatalog | null>(null)
  const [err, setErr] = useState('')
  const [pick, setPick] = useState<PanelOption | null>(null)
  const [accept, setAccept] = useState(false)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [formErr, setFormErr] = useState('')
  const [pw, setPw] = useState('')
  const [pwMsg, setPwMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const load = useCallback(async () => {
    try { setCat(await get<PanelCatalog>(vpsId, 'panels')); setErr('') } catch (e) { setErr((e as Error).message) }
  }, [vpsId])
  // eslint-disable-next-line react-hooks/set-state-in-effect -- carregamento inicial
  useEffect(() => { load() }, [load])
  const op = cat?.operation ?? null
  const active = !!op?.active
  // Recupera e acompanha o estado (também depois de recarregar a página)
  useEffect(() => {
    if (!active && !(op?.stage === 'installed' && op.panelAccess?.state === 'starting')) return
    timer.current = setTimeout(() => { load(); if (!active) onChanged?.() }, 3000)
    return () => { if (timer.current) clearTimeout(timer.current) }
  }, [active, op, load, onChanged])

  function close() { setPick(null); setAccept(false); setText(''); setFormErr('') }
  async function confirm() {
    if (!pick) return
    setBusy(true); setFormErr('')
    try {
      await post(vpsId, { action: 'install_panel', image: pick.id, acceptDataLoss: true, confirmText: text.trim() })
      close(); await load(); onChanged?.()
    } catch (e) { setFormErr((e as Error).message) } finally { setBusy(false) }
  }
  async function savePw() {
    setPwMsg(null)
    try { await post(vpsId, { action: 'panel_password', password: pw }); setPw(''); setPwMsg({ ok: true, text: 'Palavra-passe do painel definida.' }); load() } catch (e) { setPwMsg({ ok: false, text: (e as Error).message }) }
  }

  const stageIdx = op ? (op.stage === 'installed' ? 2 : op.stage === 'running' || op.stage === 'unconfirmed' ? 1 : 0) : -1
  return (
    <section className={card} aria-labelledby="panel-title" data-testid="vps-install-panel">
      <h2 id="panel-title" className="font-black text-[#0B0B0D] mb-1 flex items-center gap-2"><LayoutGrid size={18} className="text-[#B45309]" /> Instalar painel</h2>
      <p className="text-sm text-[#64748B] mb-3">Instale um painel de alojamento a partir de uma imagem oficial. A instalação reinstala o VPS e apaga os dados.</p>
      {err && <p className="text-sm text-red-700" role="alert" data-testid="panel-error">{err}</p>}
      {!cat && !err && <p className="text-sm text-[#64748B]"><Loader2 size={14} className="inline animate-spin" /> A consultar o catálogo…</p>}

      {op && (
        <div className="mb-4 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] p-3 sm:p-4" data-testid="panel-progress" data-stage={op.stage} role="status" aria-live="polite">
          <p className="font-bold text-sm text-[#0B0B0D]">{op.kind === 'panel' ? `Painel: ${op.panel ?? op.label}` : `Instalação: ${op.label}`}{op.includedOs ? ` · ${op.includedOs}` : ''}</p>
          {op.stage === 'failed' ? (
            <p className="text-sm text-red-700 mt-1 flex gap-1.5" data-testid="panel-stage"><AlertTriangle size={15} className="mt-0.5 shrink-0" /><span><strong>{op.stageLabel}.</strong> {op.help}</span></p>
          ) : (
            <ol className="mt-2 grid sm:grid-cols-3 gap-2" aria-label="Progresso da instalação">
              {STEPS.map((s, i) => {
                const done = i < stageIdx || (i === 2 && stageIdx === 2), cur = i === stageIdx && stageIdx < 2
                return <li key={s.label} data-step-state={done ? 'done' : cur ? 'current' : 'pending'} className={`rounded-lg border px-3 py-2 text-xs font-semibold ${done ? 'border-green-200 bg-green-50 text-green-800' : cur ? 'border-amber-300 bg-amber-50 text-amber-900' : 'border-[#E2E8F0] bg-white text-[#94A3B8]'}`}>
                  {done ? <CheckCircle2 size={13} className="inline mr-1" /> : cur ? <Loader2 size={13} className="inline mr-1 animate-spin" /> : null}{op.stage === 'unconfirmed' && i === 1 ? 'Resultado por confirmar' : s.label}</li>
              })}
            </ol>
          )}
          {op.stage !== 'failed' && <p className="text-xs text-[#475569] mt-2" data-testid="panel-stage"><strong>{op.stageLabel}.</strong> {op.help}</p>}
          {op.stage === 'installed' && op.panelAccess && (
            <div className="mt-3 space-y-2" data-testid="panel-access" data-state={op.panelAccess.state}>
              <p className="text-xs font-semibold text-[#0B0B0D]">{op.panelAccess.state === 'available' ? 'Painel disponível' : op.panelAccess.state === 'starting' ? 'Painel ainda a arrancar' : 'Endereço do painel por confirmar'}</p>
              {op.panelAccess.nextStep && <p className="text-xs text-[#475569]" data-testid="panel-next-step">{op.panelAccess.nextStep}</p>}
              {op.panelAccess.url && <a href={op.panelAccess.url} target="_blank" rel="noopener noreferrer" className={`${btn} border-[#F5B700] bg-[#F5B700] text-black`} data-testid="panel-open"><ExternalLink size={14} /> Abrir painel</a>}
              {op.panelAccess.passwordPending && op.panelAccess.state !== 'unknown_address' && (
                <div className="flex flex-wrap items-end gap-2" data-testid="panel-password">
                  <label className="text-xs">Palavra-passe do painel (12–50, símbolos # % + : ? @)<input type="password" autoComplete="new-password" className={`${field} block mt-1 w-64 max-w-full`} value={pw} onChange={e => setPw(e.target.value)} data-testid="panel-password-input" /></label>
                  <button className={`${btn} border-[#E2E8F0]`} disabled={!pw} onClick={savePw} data-testid="panel-password-save">Definir</button>
                </div>
              )}
              {pwMsg && <p className={`text-xs ${pwMsg.ok ? 'text-green-700' : 'text-red-700'}`} role="status">{pwMsg.text}</p>}
            </div>
          )}
        </div>
      )}

      {cat?.vm && (
        <p className="text-xs text-[#64748B] mb-3" data-testid="panel-vm-specs">VPS no fornecedor: {[cat.vm.providerPlan, cat.vm.cpus ? `${cat.vm.cpus} vCPU` : null, cat.vm.ramGb ? `${cat.vm.ramGb} GB RAM` : null, cat.vm.diskGb ? `${cat.vm.diskGb} GB` : null, cat.vm.currentImage].filter(Boolean).join(' · ')}</p>
      )}
      {cat?.vm?.divergence && <p className="text-sm rounded-xl border border-amber-300 bg-amber-50 text-amber-900 p-3 mb-3" role="status" data-testid="panel-vm-divergence">{cat.vm.divergence}</p>}
      {cat?.status === 'provider_unavailable' && <p className="text-sm rounded-xl border border-amber-300 bg-amber-50 text-amber-900 p-3 mb-3" role="status" data-testid="panel-provider-unavailable">{cat.message}</p>}
      {cat?.status === 'empty' && <p className="text-sm rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] text-[#334155] p-3" data-testid="panel-empty">{cat.message} <Link href={`/tickets?assunto=${encodeURIComponent(`Painel no VPS — ${reference}`)}`} className="underline">Pedir suporte</Link>.</p>}

      {cat && cat.panels.length > 0 && (
        <ul className="grid gap-3 lg:grid-cols-2" data-testid="panel-list">
          {cat.panels.map(p => (
            <li key={p.id} className="rounded-xl border border-[#E2E8F0] p-3 sm:p-4 flex flex-col gap-2" data-testid="panel-option" data-panel-id={p.id} data-eligible={p.eligible ? '1' : '0'}>
              <div className="flex items-start gap-3">
                <InstallIcon icon={p.panel.toLowerCase().replace(/[^a-z0-9]/g, '')} name={p.panel} size={32} />
                <div className="min-w-0">
                  <p className="font-black text-[#0B0B0D]">{p.panel}{p.version ? ` ${p.version}` : ''}</p>
                  <p className="text-xs text-[#64748B]" data-testid="panel-os">Sistema operativo da imagem: {p.includedOs ?? 'não indicado'}</p>
                </div>
              </div>
              <p className={`text-xs font-semibold ${p.license.confirmed ? 'text-green-700' : 'text-amber-800'}`} data-testid="panel-license">Licença: {p.license.text}</p>
              {p.manual && <p className="text-xs text-amber-800" data-testid="panel-manual">Instalação manual pela equipa (não automatizada).</p>}
              {p.eligible
                ? <p className="text-xs text-green-700 font-semibold" data-testid="panel-availability">Disponível para este VPS</p>
                : <div className="text-xs text-red-700" data-testid="panel-blocked"><p className="font-semibold">Indisponível para este VPS</p>{p.reasons.map(r => <p key={r}>{r}</p>)}</div>}
              {p.limitations.length > 0 && <ul className="text-[11px] text-[#64748B] list-disc pl-4" data-testid="panel-limitations">{p.limitations.map(l => <li key={l}>{l}</li>)}</ul>}
              {p.eligible && <button className={`${btn} border-[#F5B700] bg-[#F5B700] text-black self-start mt-1`} disabled={active} onClick={() => setPick(p)} data-testid="panel-install">Instalar</button>}
            </li>
          ))}
        </ul>
      )}

      {pick && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-end sm:items-center justify-center p-0 sm:p-4" role="dialog" aria-modal="true" aria-labelledby="panel-dlg-title" data-testid="panel-dialog">
          <div className="bg-white w-full sm:max-w-lg rounded-t-2xl sm:rounded-2xl p-4 sm:p-6 max-h-[92vh] overflow-y-auto space-y-3">
            <div className="flex items-start justify-between gap-2">
              <h3 id="panel-dlg-title" className="font-black text-lg text-[#0B0B0D] flex items-center gap-2"><ShieldAlert size={18} className="text-red-600" /> Instalar {pick.panel}</h3>
              <button onClick={close} aria-label="Fechar" className="p-1" data-testid="panel-cancel-x"><X size={18} /></button>
            </div>
            <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1 text-sm" data-testid="panel-summary">
              <dt className="text-[#64748B]">VPS</dt><dd className="font-semibold">{vpsName} · {reference}</dd>
              <dt className="text-[#64748B]">Painel</dt><dd className="font-semibold">{pick.panel}{pick.version ? ` ${pick.version}` : ''}</dd>
              <dt className="text-[#64748B]">Sistema</dt><dd className="font-semibold">{pick.includedOs ?? 'não indicado'}</dd>
              <dt className="text-[#64748B]">Licença</dt><dd className="font-semibold">{pick.license.text}</dd>
            </dl>
            <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-sm text-red-800 space-y-1" role="alert" data-testid="panel-warning">
              <p className="font-bold">Todos os dados do VPS serão apagados, incluindo os snapshots.</p>
              <p>Faça uma cópia de segurança <strong>fora do VPS</strong> antes de continuar (os backups e snapshots do próprio VPS também são afetados). A chave de host SSH muda: a ligação pelo terminal web volta a exigir a verificação da identidade do servidor.</p>
            </div>
            <label className="flex gap-2 items-start text-sm"><input type="checkbox" className="mt-1" checked={accept} onChange={e => setAccept(e.target.checked)} data-testid="panel-accept" /> Compreendo que todos os dados serão perdidos e quero instalar «{pick.label}».</label>
            <label className="block text-sm">Escreva <strong>REINSTALAR</strong> para confirmar
              <input className={`${field} mt-1 w-full max-w-xs`} value={text} onChange={e => setText(e.target.value)} autoComplete="off" data-testid="panel-confirm-text" /></label>
            {formErr && <p className="text-sm text-red-700" role="alert" data-testid="panel-form-error">{formErr}</p>}
            <div className="flex flex-wrap gap-2 justify-end">
              <button className={`${btn} border-[#E2E8F0]`} onClick={close} data-testid="panel-cancel">Cancelar</button>
              <button className={`${btn} border-red-600 bg-red-600 text-white`} disabled={!accept || text.trim().toUpperCase() !== 'REINSTALAR' || busy} onClick={confirm} data-testid="panel-confirm">{busy && <Loader2 size={14} className="animate-spin" />} Apagar dados e instalar</button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
