'use client'
import { useState } from 'react'
import { AlertTriangle, Check, KeyRound, Loader2, Play, RefreshCw, ShieldCheck, Wrench } from 'lucide-react'
import { CountryFlag } from '@/components/ui/CountryFlag'
import { VPS_STAGE_LABEL, type VpsStage } from '@/lib/vps/stages'

/* eslint-disable @typescript-eslint/no-explicit-any */
// Pedidos → Encomendas: painel de um VPS vendido pelo checkout. Mostra a configuração escolhida pelo cliente, o pagamento,
// os estados SEPARADOS da compra e da configuração e as acções: «Iniciar ativação» (só depois de validar o pagamento),
// «Concluir configuração» (VM já comprada) e aprovação expressa de divergências. O servidor volta a validar tudo.

const TONE: Record<VpsStage, string> = {
  awaiting_payment: 'bg-gray-100 text-gray-700', awaiting_activation: 'bg-amber-100 text-amber-900', purchasing: 'bg-blue-100 text-blue-800', purchase_unconfirmed: 'bg-red-100 text-red-800',
  subscription_pending: 'bg-amber-100 text-amber-900', needs_setup: 'bg-amber-100 text-amber-900', configuring: 'bg-blue-100 text-blue-800', divergence: 'bg-red-100 text-red-800',
  blocked: 'bg-red-100 text-red-800', awaiting_choice: 'bg-gray-100 text-gray-700', ready: 'bg-green-100 text-green-800',
}
const PURCHASE: Record<string, string> = { pending: 'por enviar', submitting: 'a enviar', submitted: 'comprada', payment_processing: 'pagamento ao fornecedor em processamento', unknown: 'resultado por confirmar', failed: 'recusada (nada comprado)', active: 'concluída' }
const SETUP: Record<string, string> = { pending: 'por concluir', sending: 'a enviar', sent: 'enviada (a instalar)', included: 'enviada com a compra', done: 'concluída', failed: 'falhou' }
const when = (v?: string | null) => v ? new Date(String(v).replace(' ', 'T').slice(0, 23) + 'Z').toLocaleString('pt-PT') : '—'
const strict = (pw: string) => pw.length >= 12 && pw.length <= 50 && !/[^A-Za-z0-9#+?@]/.test(pw) && /[A-Z]/.test(pw) && /[a-z]/.test(pw) && /\d/.test(pw) && /[#+?@]/.test(pw)
const inp = 'border border-[#E2E2E2] rounded-lg px-2.5 py-1.5 text-sm w-full'

export function VpsActivationPanel({ s, order, act, acting }: { s: any; order: any; act: (key: string, body: Record<string, unknown>, confirmText?: string) => Promise<void>; acting: string | null }) {
  const v = s.vps; const op = s.vps_op
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<'generate' | 'set' | 'none'>('generate')
  const [pw, setPw] = useState(''), [ssh, setSsh] = useState(''), [monarx, setMonarx] = useState(false), [ok, setOk] = useState(false)
  const [dvNote, setDvNote] = useState(''), [dvText, setDvText] = useState(''), [dvTpl, setDvTpl] = useState('')
  const [cs, setCs] = useState(false)
  const [hk, setHk] = useState({ fp: '', channel: 'hpanel_console', note: '', text: '' })
  if (!v) return null
  const c = v.config, stage: VpsStage = v.stage
  const paid = order.payment_status === 'paid'
  const busy = !!acting
  const payMethod = order.payment_method === 'bank_transfer' ? 'Transferência bancária' : order.payment_method ?? '—'
  const pwOk = mode !== 'set' || strict(pw)
  const start = () => act(s.id + 'sa', { action: 'vps_start_activation', serviceId: s.id, confirm: true, generate: mode === 'generate', password: mode === 'set' ? pw : undefined, sshKey: ssh.trim() || undefined, monarx }).then(() => { setOpen(false); setPw('') })

  return (
    <section className="mt-4 rounded-2xl border-2 border-[#E8E8E8] bg-[#FAFAFA] p-4 text-sm" data-testid="vps-panel" data-stage={stage}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-black text-[#0A0A0A]">Entrega do VPS «{c.plan.name}»</h3>
        <span className={`text-xs font-bold px-2.5 py-1 rounded-full ${TONE[stage]}`} data-testid="vps-stage">{VPS_STAGE_LABEL[stage]}</span>
      </div>

      <div className="grid md:grid-cols-2 gap-x-6 gap-y-1.5 mt-3" data-testid="vps-config">
        <p><span className="text-[#666]">Plano:</span> <strong>{c.plan.name}</strong> <span className="font-mono text-xs text-[#777]">({c.plan.slug})</span></p>
        <p><span className="text-[#666]">Duração:</span> <strong>{c.cycle.label}</strong></p>
        <p><span className="text-[#666]">Produto / item Hostinger:</span> <span className="font-mono text-xs" data-testid="vps-item">{c.plan.providerProductId ?? '—'} · {c.plan.providerItemId ?? '—'}</span></p>
        <p className="flex items-center gap-1.5"><span className="text-[#666]">Localização:</span> {c.location ? <><CountryFlag code={c.location.country} /><strong data-testid="vps-location">{c.location.label}</strong><span className="font-mono text-xs text-[#777]">id {c.location.id}</span></> : '—'}</p>
        <p><span className="text-[#666]">Sistema:</span> {c.image ? <><strong data-testid="vps-image">{c.image.label}</strong> <span className="font-mono text-xs text-[#777]">template {c.image.id}</span></> : c.later ? <em>o cliente escolhe depois</em> : '—'}</p>
        <p><span className="text-[#666]">Hostname:</span> <strong>{c.hostname ?? '—'}</strong> · <span className="text-[#666]">Chave SSH do cliente:</span> <strong>{c.sshKey ? 'sim' : 'não'}</strong></p>
        {c.addons.length > 0 && <p className="md:col-span-2"><span className="text-[#666]">Extras:</span> <strong>{c.addons.map((a: any) => a.label).join(', ')}</strong></p>}
      </div>

      <div className="mt-3 grid md:grid-cols-2 gap-x-6 gap-y-1 text-xs text-[#444]" data-testid="vps-payment">
        <p><strong>Pagamento:</strong> {payMethod}{order.transfer_ref ? ` · ref. ${order.transfer_ref}` : ''} · {order.currency && order.currency !== 'AKZ' ? `${order.currency} ${order.amount}` : `${Number(order.amount).toLocaleString('pt-PT')} Kz`}</p>
        <p>{paid ? <>Validado por <strong>{v.paymentValidatedBy ?? '—'}</strong> em {when(v.paymentValidatedAt)}</> : 'Por validar: use «Validar pagamento» (não inicia a compra).'}</p>
        <p><strong>Ativação:</strong> {v.startedAt ? <>iniciada por <strong>{v.startedBy ?? '—'}</strong> em {when(v.startedAt)}</> : 'ainda não iniciada'}</p>
        <p><strong>Compra:</strong> <span data-testid="vps-purchase-status">{v.purchaseStatus ? PURCHASE[v.purchaseStatus] ?? v.purchaseStatus : '—'}</span> · <strong>Configuração:</strong> <span data-testid="vps-setup-status">{v.setupStatus ? SETUP[v.setupStatus] ?? v.setupStatus : '—'}</span>{v.setupMessage ? ` (${v.setupMessage})` : ''}</p>
      </div>

      {v.planCheck && (
        <p className={`mt-3 text-xs rounded-lg p-2 ${v.planCheck.ok ? 'bg-green-50 text-green-800' : 'bg-red-50 text-red-800'}`} data-testid="vps-plan-check">
          {v.planCheck.ok ? <><ShieldCheck size={12} className="inline mr-1" />Mapeamento verificado: {v.planCheck.product?.name} ({v.planCheck.product?.specs}), {v.planCheck.period}.</> : v.planCheck.message}
        </p>
      )}

      {v.divergence.pending && (
        <div className="mt-3 rounded-xl border border-red-300 bg-red-50 p-3 text-xs text-[#7F1D1D]" data-testid="vps-divergence" data-kind={v.divergence.pending.kind}>
          <p className="font-bold flex items-center gap-1"><AlertTriangle size={13} /> Divergência por aprovar ({v.divergence.pending.kind === 'template' ? 'sistema operativo' : 'recursos / duração'})</p>
          <p className="mt-1">{v.divergence.pending.message}</p>
          {v.divergence.pending.kind === 'template' && (
            <label className="block mt-2">Template que substitui o contratado
              <select className={inp} value={dvTpl} onChange={e => setDvTpl(e.target.value)} data-testid="vps-divergence-template"><option value="">— escolher —</option>
                {(v.divergence.pending.options ?? []).map((o: any) => <option key={o.id} value={o.id}>{o.label} (id {o.id})</option>)}</select></label>
          )}
          <div className="grid sm:grid-cols-2 gap-2 mt-2">
            <input className={inp} placeholder="Motivo da aprovação (fica no histórico)" value={dvNote} onChange={e => setDvNote(e.target.value)} data-testid="vps-divergence-note" />
            <input className={inp} placeholder="Escreva: ACEITO A DIVERGENCIA" value={dvText} onChange={e => setDvText(e.target.value)} data-testid="vps-divergence-confirm" />
          </div>
          <button disabled={busy} data-testid="vps-divergence-approve" onClick={() => act(s.id + 'dv', { action: 'vps_approve_divergence', serviceId: s.id, kind: v.divergence.pending.kind, templateId: dvTpl || undefined, notes: dvNote, confirmText: dvText })}
            className="mt-2 px-3 py-1.5 rounded-lg bg-red-700 text-white font-bold disabled:opacity-50">Aprovar divergência e continuar</button>
        </div>
      )}
      {v.divergence.approved.length > 0 && <p className="mt-2 text-[11px] text-[#666]" data-testid="vps-divergence-approved">Divergências aprovadas: {v.divergence.approved.map((a: any) => `${a.kind}${a.templateLabel ? ` → ${a.templateLabel}` : ''} (${a.note})`).join('; ')}</p>}

      {v.accessSecret?.available && <p className="mt-2 text-[11px] text-[#666]" data-testid="vps-access-secret"><KeyRound size={11} className="inline mr-1" />Senha inicial guardada cifrada, por mostrar ao cliente (expira {when(v.accessSecret.expiresAt)}). A equipa não a vê.</p>}

      <div className="flex flex-wrap items-center gap-2 mt-4">
        {!paid && <span className="text-xs text-[#666]" data-testid="vps-hint">«Iniciar ativação» fica disponível depois de validar o pagamento.</span>}
        {paid && (v.canStart || stage === 'awaiting_activation' || stage === 'blocked') && (
          <button disabled={busy || !v.canStart} onClick={() => setOpen(o => !o)} data-testid="vps-start" className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#0A0A0A] text-white font-bold disabled:opacity-50"><Play size={14} /> {stage === 'blocked' ? 'Voltar a iniciar a ativação' : 'Iniciar ativação'}</button>
        )}
        {v.canComplete && (
          <button disabled={busy} onClick={() => setCs(c => !c)} data-testid="vps-complete" className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#F5B700] text-black font-bold disabled:opacity-50"><Wrench size={14} /> Concluir configuração</button>
        )}
        {op && stage !== 'ready' && <button disabled={busy} onClick={() => act(s.id + 'vr', { action: 'vps_reconcile', serviceId: s.id })} data-testid="vps-reconcile-2" className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-[#1D4ED8] text-[#1D4ED8] text-xs font-bold"><RefreshCw size={13} /> Consultar Hostinger</button>}
        {acting?.startsWith(s.id) && <Loader2 size={15} className="animate-spin" />}
      </div>

      {cs && v.canComplete && (
        <div className="mt-3 rounded-xl border border-[#F5B700] bg-[#FFFBEB] p-3 text-xs" data-testid="vps-complete-dialog">
          <p>A VM <strong>{op?.provider_vm_id}</strong> já está comprada e por configurar. Será configurada <strong>com os dados da encomenda</strong>: {c.image?.label ?? 'sistema escolhido'} (template {c.image?.id}), {c.location?.label} (centro {c.location?.id}){c.hostname ? `, hostname ${c.hostname}` : ''}. Nada é comprado de novo.</p>
          <button disabled={busy} data-testid="vps-complete-go" onClick={() => act(s.id + 'cs', { action: 'vps_complete_setup', serviceId: s.id, confirm: true }).then(() => setCs(false))} className="mt-2 px-3 py-1.5 rounded-lg bg-[#0A0A0A] text-white font-bold disabled:opacity-50">Configurar a VM com os dados da encomenda</button>
        </div>
      )}

      {open && v.canStart && (
        <div className="mt-3 rounded-xl border-2 border-[#0A0A0A] bg-white p-4 text-xs space-y-3" data-testid="vps-start-dialog">
          <p className="font-bold text-sm">Iniciar a ativação</p>
          <p>Será comprado o item <span className="font-mono">{c.plan.providerItemId ?? '—'}</span> e configurado com <strong>{c.image?.label}</strong> em <strong>{c.location?.label}</strong>{c.hostname ? <> (hostname <strong>{c.hostname}</strong>)</> : null}. Antes da compra o sistema verifica o plano/SKU/recursos/duração, o limite de custo, o centro de dados e o template. O cliente não volta a preencher nada.</p>
          <fieldset className="space-y-1.5">
            <legend className="font-bold">Acesso inicial (senha root)</legend>
            <label className="flex items-start gap-2"><input type="radio" name={`m-${s.id}`} checked={mode === 'generate'} onChange={() => setMode('generate')} data-testid="vps-pw-generate" /><span><strong>Gerar senha forte</strong> (recomendado): fica cifrada e o cliente vê-a uma única vez na Área do Cliente. A equipa não a vê.</span></label>
            <label className="flex items-start gap-2"><input type="radio" name={`m-${s.id}`} checked={mode === 'set'} onChange={() => setMode('set')} data-testid="vps-pw-set" /><span><strong>Definir senha</strong> (12–50 caracteres, maiúscula, minúscula, número e um de # + ? @)</span></label>
            {mode === 'set' && <><input type="password" autoComplete="new-password" className={inp} value={pw} onChange={e => setPw(e.target.value)} placeholder="Senha inicial" data-testid="vps-pw-input" />{pw && !strict(pw) && <p className="text-red-700">Não cumpre as regras da Hostinger (só letras, números e # + ? @).</p>}</>}
            <label className="flex items-start gap-2"><input type="radio" name={`m-${s.id}`} checked={mode === 'none'} onChange={() => setMode('none')} /><span>Sem senha: o cliente define a senha ou a chave SSH depois (a Hostinger não devolve a senha gerada).</span></label>
          </fieldset>
          <label className="block">Chave SSH pública adicional (opcional)<textarea className={`${inp} font-mono`} rows={2} value={ssh} onChange={e => setSsh(e.target.value)} placeholder="ssh-ed25519 AAAA… nome" data-testid="vps-ssh-input" /></label>
          <label className="flex items-start gap-2"><input type="checkbox" checked={monarx} onChange={e => setMonarx(e.target.checked)} data-testid="vps-monarx" /><span>Instalar Monarx (scanner de malware), se o sistema escolhido o suportar</span></label>
          <label className="flex items-start gap-2"><input type="checkbox" checked={ok} onChange={e => setOk(e.target.checked)} data-testid="vps-start-confirm" /><span>Confirmo que verifiquei o pagamento e <strong>autorizo a compra no fornecedor</strong> (custo e limites verificados pelo sistema).</span></label>
          <button disabled={busy || !ok || !pwOk} onClick={start} data-testid="vps-start-go" className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#0A0A0A] text-white font-bold disabled:opacity-50"><Check size={14} /> Iniciar ativação e comprar</button>
        </div>
      )}
      {stage === 'ready' && (
        <div className="mt-4 rounded-xl border border-[#E2E2E2] bg-white p-3 text-xs" data-testid="vps-hostkey">
          <p className="font-bold flex items-center gap-1.5"><ShieldCheck size={14} /> Terminal SSH: chave de host do servidor</p>
          {v.hostKey?.trusted
            ? <p className="mt-1" data-testid="vps-hostkey-current">Validada ({v.hostKey.channel}) em {when(v.hostKey.at)}: <span className="font-mono break-all">{v.hostKey.fingerprint}</span></p>
            : <p className="mt-1 text-amber-800" data-testid="vps-hostkey-missing">{v.hostKey?.needsRevalidation ? 'A chave foi invalidada (reinstalação): o terminal está bloqueado até nova validação.' : 'Sem chave registada: o terminal SSH do cliente está bloqueado.'}</p>}
          <p className="mt-2 text-[#555]">Obtenha a impressão digital por um canal <strong>independente</strong> do SSH (consola do hPanel: <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code>) e registe-a. Nunca copie a impressão digital de uma ligação feita a partir do portal.</p>
          <div className="grid sm:grid-cols-[1fr_180px] gap-2 mt-2">
            <input className={`${inp} font-mono`} placeholder="SHA256:…" value={hk.fp} onChange={e => setHk({ ...hk, fp: e.target.value })} data-testid="vps-hostkey-fp" />
            <select className={inp} value={hk.channel} onChange={e => setHk({ ...hk, channel: e.target.value })} data-testid="vps-hostkey-channel"><option value="hpanel_console">Consola do hPanel</option><option value="support_ticket">Suporte do fornecedor</option><option value="in_person">Presencial</option><option value="other">Outro canal</option></select>
          </div>
          <div className="flex flex-wrap gap-2 items-center mt-2">
            <input className={`${inp} max-w-[160px]`} placeholder="Escreva VALIDEI" value={hk.text} onChange={e => setHk({ ...hk, text: e.target.value })} data-testid="vps-hostkey-confirm" />
            <button disabled={busy || hk.text.trim().toUpperCase() !== 'VALIDEI' || !hk.fp.trim()} onClick={() => act(s.id + 'hk', { action: 'vps_hostkey_register', serviceId: s.id, fingerprint: hk.fp.trim(), channel: hk.channel, confirmText: hk.text.trim() }).then(() => setHk({ ...hk, fp: '', text: '' }))} data-testid="vps-hostkey-save" className="px-3 py-1.5 rounded-lg bg-[#0A0A0A] text-white font-bold disabled:opacity-50">Registar chave validada</button>
            {v.hostKey?.trusted && <button disabled={busy} onClick={() => act(s.id + 'hkr', { action: 'vps_hostkey_revoke', serviceId: s.id })} data-testid="vps-hostkey-revoke" className="px-3 py-1.5 rounded-lg border border-red-300 text-red-700 font-bold">Revogar</button>}
          </div>
        </div>
      )}
    </section>
  )
}
