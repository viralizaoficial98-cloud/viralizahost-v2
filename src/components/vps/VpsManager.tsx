'use client'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { AlertTriangle, ArrowLeft, Copy, ExternalLink, Eye, EyeOff, KeyRound, LifeBuoy, Loader2, MapPin, Play, Power, RotateCcw, Server, ShieldCheck, Square } from 'lucide-react'
import type { MyVps } from '@/lib/vps/manage'
import type { InstallOption } from '@/lib/vps/install-shared'
import { InstallIcon } from '@/components/purchase/VpsInstallPicker'
import { VPS_TONE } from './tone'
import { InstallPanelSection } from './InstallPanelSection'
import { VpsBackupsCard, VpsDetailsCard, VpsFirewallCard, VpsMetricsCard, VpsPlanActions } from './VpsExtras'
import { AccessPanel, AccessSummary, DnsPanel, DockerPanel, Risk, Unavailable, btn, card, field, get, post, type Caps } from './VpsPanels'

// «Os meus VPS» → detalhe. As operações chamam /api/client/vps/:id (posse verificada no servidor).
// A palavra-passe root só existe neste formulário até ser enviada; nunca é guardada nem mostrada depois.

type TabId = 'overview' | 'access' | 'security' | 'backups' | 'os' | 'dns'
const TABS: [TabId, string][] = [['overview', 'Visão geral'], ['access', 'Acesso'], ['security', 'Segurança'], ['backups', 'Backups e monitorização'], ['os', 'SO e aplicações'], ['dns', 'DNS']]
interface Live { state: string | null; ip: string | null; busy: boolean; actions: { id: number; name: string | null; state: string; at: string | null }[] }
const POWER: Record<string, string> = {
  running: 'Ligado', stopped: 'Desligado', starting: 'A ligar…', stopping: 'A desligar…', recreating: 'A reinstalar…', creating: 'A criar…', initial: 'A configurar…',
  restoring: 'A restaurar…', recovery: 'Modo de recuperação', suspended: 'Suspenso', error: 'Erro',
}
const ACTION: Record<string, string> = { success: 'concluída', error: 'falhou', started: 'em curso', created: 'pedida', sent: 'enviada', delayed: 'adiada', cancelled: 'cancelada' }
const call = post

export function VpsManager({ initial }: { initial: MyVps }) {
  const [vps, setVps] = useState(initial)
  const [installs, setInstalls] = useState<InstallOption[]>([])
  const [live, setLive] = useState<Live | null>(null)
  const [liveErr, setLiveErr] = useState('')
  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const poll = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [tab, setTab] = useState<TabId>(initial.accessPending ? 'access' : 'overview')
  const [caps, setCaps] = useState<Caps | null>(null)
  const [accessVer, setAccessVer] = useState(0)

  const load = useCallback(async () => {
    const r = await fetch(`/api/client/vps/${initial.id}`, { cache: 'no-store' })
    const j = await r.json().catch(() => ({}))
    if (r.ok) { setVps(j.vps); setInstalls(j.installs ?? []) }
  }, [initial.id])
  const loadLive = useCallback(async (): Promise<Live | null> => {
    const r = await fetch(`/api/client/vps/${initial.id}?live=1`, { cache: 'no-store' })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) { setLiveErr(j.error ?? 'Estado indisponível.'); return null }
    setLiveErr(''); setLive(j); return j
  }, [initial.id])
  // eslint-disable-next-line react-hooks/set-state-in-effect -- carregamento inicial
  useEffect(() => { load() }, [load])
  // eslint-disable-next-line react-hooks/set-state-in-effect -- carregamento inicial
  useEffect(() => { if (vps.manageable) loadLive() }, [vps.manageable, loadLive])
  useEffect(() => { if (vps.manageable) get<{ capabilities: Caps }>(initial.id, 'capabilities').then(j => setCaps(j.capabilities)).catch(() => setCaps({})) }, [vps.manageable, initial.id])
  useEffect(() => () => { if (poll.current) clearTimeout(poll.current) }, [])

  // Acompanha uma operação até terminar (estado da VM e acções da Hostinger)
  const follow = useCallback((label: string) => {
    let n = 0
    const tick = async () => {
      const l = await loadLive()
      n++
      if (l && !l.busy && !['starting', 'stopping', 'recreating', 'creating', 'initial'].includes(String(l.state))) {
        const failed = l.actions[0]?.state === 'error'
        setMsg({ ok: !failed, text: failed ? `${label}: a Hostinger indicou um erro. Tente novamente ou peça suporte.` : `${label}: concluído. Estado actual: ${POWER[l.state ?? ''] ?? l.state}.` })
        setBusy(''); load(); return
      }
      if (n > 100) { setMsg({ ok: false, text: `${label}: ainda em curso. Actualize a página dentro de alguns minutos.` }); setBusy(''); return }
      poll.current = setTimeout(tick, 2500)
    }
    poll.current = setTimeout(tick, 1500)
  }, [loadLive, load])

  const run = async (key: string, label: string, body: Record<string, unknown>, track = true, after?: () => void) => {
    setBusy(key); setMsg(null)
    try {
      await call(vps.id, body)
      setAccessVer(v => v + 1)
      after?.()
      if (track) { setMsg({ ok: true, text: `${label}: pedido aceite, em curso…` }); follow(label) }
      else { setMsg({ ok: true, text: `${label}: concluído.` }); setBusy(''); load() }
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); setBusy('') }
  }

  const [reveal, setReveal] = useState<{ password: string; user: string; host: string | null } | null>(null)
  const [revealing, setRevealing] = useState(false)
  const support = `/tickets?assunto=${encodeURIComponent(`VPS ${vps.plan} — ${vps.reference}`)}`
  const state = live?.state ?? vps.power
  const working = !!busy || !!live?.busy

  const details = (
    <section className={card}>
      <h2 className="font-black text-[#0B0B0D] mb-3 flex items-center gap-2"><Server size={18} className="text-[#B45309]" /> Detalhes</h2>
      <dl className="grid sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-3 text-sm">
        <div><dt className="text-[#64748B]">Plano</dt><dd className="font-semibold">{vps.plan}</dd></div>
        <div><dt className="text-[#64748B]">Estado</dt><dd className="font-semibold">{vps.stateLabel}{vps.state === 'ready' && state ? ` · ${POWER[state] ?? state}` : ''}</dd></div>
        <div><dt className="text-[#64748B]">Localização</dt><dd className="font-semibold inline-flex items-center gap-1">{vps.location ? <><MapPin size={13} />{vps.location}</> : '—'}</dd></div>
        <div><dt className="text-[#64748B]">{vps.install?.category === 'panel' ? 'Painel' : vps.install?.category === 'app' ? 'Aplicação' : 'Sistema operativo'}</dt>
          <dd className="font-semibold" data-testid="vps-install">{vps.install ? vps.install.label : vps.awaitingChoice ? 'Por escolher' : '—'}</dd></div>
        {vps.install?.includedOs && <div><dt className="text-[#64748B]">Sistema operativo</dt><dd className="font-semibold" data-testid="vps-os">{vps.install.includedOs}</dd></div>}
        {vps.nextDue && <div><dt className="text-[#64748B]">Próximo vencimento</dt><dd className="font-semibold">{new Date(vps.nextDue).toLocaleDateString('pt-PT')}</dd></div>}
        {vps.state !== 'ready' && <div><dt className="text-[#64748B]">Endereço IP</dt><dd className="font-mono" data-testid="vps-ip">{vps.ip ?? '—'}</dd></div>}
      </dl>
      {vps.accessUrl && vps.state === 'ready' && <a href={vps.accessUrl} target="_blank" rel="noopener noreferrer" className={`${btn} mt-3 border-[#F5B700] bg-[#F5B700] text-black`} data-testid="vps-open-panel"><ExternalLink size={15} /> Abrir {vps.install?.category === 'app' ? 'a aplicação' : 'o painel'}</a>}
    </section>
  )
  const power: ReactNode = vps.manageable ? (
    <section className={card} aria-labelledby="power-title" data-testid="vps-power">
      <h2 id="power-title" className="font-black text-[#0B0B0D] mb-1 flex items-center gap-2"><Power size={18} className="text-[#B45309]" /> Energia</h2>
      <p className="text-sm text-[#64748B] mb-3" data-testid="vps-power-state">{liveErr ? `Estado indisponível: ${liveErr}` : live ? `Estado actual: ${POWER[live.state ?? ''] ?? live.state ?? '—'}${live.busy ? ' — operação em curso…' : ''}` : 'A consultar o estado…'}</p>
      <div className="flex flex-wrap gap-2">
        <button className={`${btn} border-green-600 text-green-700`} disabled={working || !live || live.state !== 'stopped'} onClick={() => run('start', 'Ligar', { action: 'start' })} data-testid="vps-start">{busy === 'start' ? <Loader2 size={15} className="animate-spin" /> : <Play size={15} />} Ligar</button>
        <button className={`${btn} border-[#CBD5E1] text-[#334155]`} disabled={working || !live || live.state !== 'running'} onClick={() => { if (window.confirm('Desligar o VPS? Os serviços ficam indisponíveis até o voltar a ligar.')) run('stop', 'Desligar', { action: 'stop' }) }} data-testid="vps-stop">{busy === 'stop' ? <Loader2 size={15} className="animate-spin" /> : <Square size={15} />} Desligar</button>
        <button className={`${btn} border-[#CBD5E1] text-[#334155]`} disabled={working || !live || live.state !== 'running'} onClick={() => { if (window.confirm('Reiniciar o VPS? Os serviços ficam indisponíveis durante alguns instantes.')) run('restart', 'Reiniciar', { action: 'restart' }) }} data-testid="vps-restart">{busy === 'restart' ? <Loader2 size={15} className="animate-spin" /> : <RotateCcw size={15} />} Reiniciar</button>
      </div>
      <p className="text-xs text-[#64748B] mt-2">Desligar e reiniciar interrompem os serviços; não têm custos adicionais.</p>
      {live && live.actions.length > 0 && (
        <ul className="mt-3 text-xs text-[#64748B] space-y-0.5" data-testid="vps-actions">{live.actions.map(a => <li key={a.id}>{(a.name ?? 'acção').replace(/_/g, ' ')} — {ACTION[a.state] ?? a.state}{a.at ? ` · ${new Date(a.at).toLocaleString('pt-PT')}` : ''}</li>)}</ul>
      )}
    </section>
  ) : null

  return (
    <div className="max-w-5xl space-y-4">
      <Link href="/vps" className="inline-flex items-center gap-1 text-sm text-[#555] underline"><ArrowLeft size={14} /> Os meus VPS</Link>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-black text-[#0B0B0D]">{vps.plan}</h1>
          <p className="text-sm text-[#64748B]">Referência: <span className="font-mono" data-testid="vps-reference">{vps.reference}</span> · {vps.cycleLabel}</p>
        </div>
        <span className={`text-xs font-bold px-2.5 py-1 rounded-full ${VPS_TONE[vps.state]}`} data-testid="vps-state">{vps.stateLabel}</span>
      </div>

      {msg && <p role={msg.ok ? 'status' : 'alert'} data-testid="vps-msg" className={`p-3 rounded-xl text-sm ${msg.ok ? 'bg-green-50 text-green-800 border border-green-200' : 'bg-red-50 text-red-700 border border-red-200'}`}>{msg.text}</p>}

      {(vps.credentials?.available || reveal) && (
        <div className="rounded-2xl border-2 border-[#F5B700] bg-[#FFF8E1] p-4 text-sm" role="status" data-testid="vps-credentials">
          <p className="font-black text-[#0B0B0D] flex items-center gap-2"><KeyRound size={16} /> As credenciais iniciais do seu VPS estão prontas</p>
          <p className="text-[#334155] mt-1">A senha root definida para o seu servidor é mostrada <strong>uma única vez</strong> (depois é apagada). Copie-a já para um gestor de senhas e altere-a após o primeiro acesso. Nunca enviamos senhas por e-mail.</p>
          {reveal ? (
            <div className="mt-3 space-y-1" data-testid="vps-credentials-value">
              <p>Utilizador: <span className="font-mono font-bold">{reveal.user}</span>{reveal.host ? <> · Servidor: <span className="font-mono font-bold">{reveal.host}</span></> : null}</p>
              <p>Senha: <span className="font-mono font-bold break-all select-all" data-testid="vps-credentials-password">{reveal.password}</span></p>
              <button type="button" className={`${btn} border-[#CBD5E1] bg-white mt-1`} onClick={() => navigator.clipboard?.writeText(reveal.password).catch(() => {})}><Copy size={14} /> Copiar senha</button>
              <p className="text-xs text-[#92400E]">Já não será possível ver esta senha novamente. Se a perder, defina uma nova no separador «Acesso».</p>
            </div>
          ) : (
            <button type="button" className={`${btn} border-[#0B0B0D] bg-[#0B0B0D] text-white mt-3`} disabled={revealing} data-testid="vps-credentials-reveal" onClick={async () => {
              setRevealing(true); setMsg(null)
              try { const j = await call(vps.id, { action: 'reveal_access' }); setReveal(j); load() } catch (e) { setMsg({ ok: false, text: (e as Error).message }) } finally { setRevealing(false) }
            }}>{revealing ? <Loader2 size={14} className="animate-spin" /> : <Eye size={14} />} Mostrar a senha (uma vez)</button>
          )}
        </div>
      )}

      {vps.accessPending && vps.manageable && (
        <div className="rounded-2xl border-2 border-[#F5B700] bg-[#FFF8E1] p-4 text-sm" role="status" data-testid="vps-access-pending">
          <p className="font-black text-[#0B0B0D]">Defina o acesso ao seu VPS</p>
          <p className="text-[#334155] mt-1">O VPS está criado. Por segurança a senha gerada pelo fornecedor não é conhecida por ninguém: defina a sua senha root ou adicione a sua chave SSH no separador «Acesso» para começar a usar o servidor.</p>
        </div>
      )}

      {vps.state !== 'ready' && (
        <div className={card} data-testid="vps-status-help">
          <p className="text-sm text-[#334155]">{vps.stateHelp}</p>
          {vps.message && <p className="text-sm text-[#334155] mt-1">{vps.message}</p>}
          <p className="text-sm mt-2"><Link href={`/orders/${vps.orderId}`} className="underline">Ver encomenda {vps.orderNumber}</Link></p>
        </div>
      )}

      {vps.awaitingChoice && (
        <section className={card} aria-labelledby="choose-title" data-testid="vps-choose">
          <h2 id="choose-title" className="font-black text-[#0B0B0D] mb-1">Escolha o que instalar</h2>
          <p className="text-sm text-[#64748B] mb-3">{vps.location ? <>Localização: <strong>{vps.location}</strong>. </> : null}Só aparecem opções compatíveis com o seu plano e localização (licença incluída).</p>
          <ChooseInstall installs={installs} busy={busy === 'choose'} onChoose={img => run('choose', 'Instalação escolhida', { action: 'choose_install', image: img }, false)} />
        </section>
      )}

      {vps.manageable && vps.state === 'ready' ? (
        <>
          <div role="tablist" aria-label="Secções do VPS" className="flex gap-1 overflow-x-auto border-b border-[#E5E7EB]" data-testid="vps-tabs">
            {TABS.map(([id, label]) => (
              <button key={id} type="button" role="tab" id={`tab-${id}`} aria-selected={tab === id} aria-controls={`panel-${id}`} onClick={() => setTab(id)} data-testid={`vps-tab-${id}`}
                className={`px-3.5 py-2.5 text-sm font-bold whitespace-nowrap border-b-2 -mb-px ${tab === id ? 'border-[#F5B700] text-[#0B0B0D]' : 'border-transparent text-[#64748B] hover:text-[#0B0B0D]'}`}>{label}</button>
            ))}
          </div>

          <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} className="space-y-4" data-testid={`vps-panel-${tab}`}>
            {tab === 'overview' && (
              <>
                <AccessSummary ip={vps.ip} user={vps.sshUser} onManage={() => setTab('access')} />
                {details}
                <VpsDetailsCard vps={vps} />
                {power}
                <VpsPlanActions vps={vps} />
              </>
            )}
            {tab === 'access' && (
              <AccessPanel id={vps.id} ip={vps.ip} user={vps.sshUser} pwSet={vps.accessMethod === 'password'} version={accessVer} onChanged={load}
                secure={keysList => <SecureAccess busy={busy} keysList={keysList} disabled={working}
                  onPassword={pw => run('pw', 'Palavra-passe root', { action: 'root_password', password: pw })}
                  onKey={k => run('key', 'Chave SSH', { action: 'ssh_key', key: k })} />} />
            )}
            {tab === 'security' && (
              <>
                <Risk kind="free">Regras de firewall não têm custo. Uma regra errada pode bloquear o seu próprio acesso por SSH: mantenha a porta 22 permitida para o seu IP.</Risk>
                {caps && !caps.firewall?.available ? <Unavailable cap={caps.firewall} title="Firewall" /> : <VpsFirewallCard id={vps.id} />}
                <section className={card} data-testid="vps-security-tips">
                  <h2 className="font-black text-[#0B0B0D] mb-2 flex items-center gap-2"><ShieldCheck size={18} className="text-[#B45309]" /> Boas práticas</h2>
                  <ul className="text-sm text-[#334155] list-disc pl-5 space-y-1"><li>Prefira chaves SSH e desative a entrada por palavra-passe quando a chave funcionar.</li><li>Altere a palavra-passe root inicial no separador Acesso.</li><li>Mantenha o sistema atualizado e só abra as portas de que precisa.</li></ul>
                </section>
              </>
            )}
            {tab === 'backups' && (
              <>
                <Risk kind="destructive">Restaurar uma cópia ou um snapshot substitui os dados atuais do VPS. Criar um snapshot substitui o snapshot existente. Estas operações pedem confirmação e não geram custos adicionais.</Risk>
                {caps && !caps.backups?.available && !caps.snapshots?.available ? <Unavailable cap={caps.backups} title="Backups e snapshots" /> : <VpsBackupsCard id={vps.id} />}
                {caps && !caps.metrics?.available ? <Unavailable cap={caps.metrics} title="Monitorização" /> : <VpsMetricsCard id={vps.id} />}
              </>
            )}
            {tab === 'os' && (
              <>
                <Risk kind="destructive">Reinstalar apaga todos os dados do VPS (também snapshots). Exige confirmação; faça antes uma cópia de segurança.</Risk>
                <InstallPanelSection vpsId={vps.id} vpsName={vps.plan} reference={vps.reference} onChanged={load} />
                <Reinstall installs={installs} current={vps.install?.id ?? null} busy={busy === 'reinstall'} disabled={working}
                  onReinstall={(img, confirmText) => run('reinstall', 'Reinstalação', { action: 'reinstall', image: img, acceptDataLoss: true, confirmText })} />
                <DockerPanel id={vps.id} cap={caps?.docker} />
              </>
            )}
            {tab === 'dns' && <DnsPanel id={vps.id} />}
          </div>
        </>
      ) : (
        <>
          {details}
          {vps.state === 'ready' && vps.ip && <AccessSummary ip={vps.ip} user={vps.sshUser} />}
          {vps.state === 'ready' && !vps.manageable && (
            <p className={`${card} text-sm text-[#334155]`} data-testid="vps-manual-note">Este VPS foi entregue pela nossa equipa: a gestão (energia, palavra-passe, reinstalação) é feita através do suporte. <Link href={support} className="underline font-bold">Pedir suporte</Link></p>
          )}
          {vps.manageable && <>{power}<VpsDetailsCard vps={vps} /></>}
          {vps.state === 'ready' && <VpsPlanActions vps={vps} />}
        </>
      )}

      <section className={card} data-testid="vps-support">
        <h2 className="font-black text-[#0B0B0D] mb-1 flex items-center gap-2"><LifeBuoy size={18} className="text-[#B45309]" /> Precisa de ajuda?</h2>
        <p className="text-sm text-[#64748B] mb-3">A consola no navegador não existe na API do fornecedor (o acesso é por SSH) e o modo de recuperação não está disponível no portal. A equipa ajuda com acesso, rede, cópias de segurança ou qualquer problema.</p>
        <Link href={support} className={`${btn} border-[#F5B700] text-[#0B0B0D]`} data-testid="vps-support-link"><LifeBuoy size={15} /> Pedir suporte</Link>
      </section>
    </div>
  )
}

function ChooseInstall({ installs, busy, onChoose }: { installs: InstallOption[]; busy: boolean; onChoose: (id: string) => void }) {
  const [sel, setSel] = useState('')
  if (!installs.length) return <p className="text-sm text-[#64748B]">Sem opções disponíveis de momento. <Link href="/tickets" className="underline">Peça suporte</Link>.</p>
  return (
    <>
      <div role="radiogroup" aria-label="O que instalar" className="grid sm:grid-cols-2 gap-2 mb-3">
        {installs.map(i => (
          <button key={i.id} type="button" role="radio" aria-checked={sel === i.id} onClick={() => setSel(i.id)} data-testid={`choose-image-${i.id}`}
            className={`text-left p-3 rounded-xl border-2 flex gap-3 items-center ${sel === i.id ? 'border-[#F5B700] bg-[#FFFBEB]' : 'border-[#EEE]'}`}>
            <InstallIcon icon={i.icon} name={i.name} size={32} /><span className="text-sm"><strong className="block">{i.name}{i.version ? ` ${i.version}` : ''}</strong>{i.includedOs && <span className="text-xs text-[#666]">inclui {i.includedOs}</span>}</span>
          </button>
        ))}
      </div>
      <button className={`${btn} border-[#F5B700] bg-[#F5B700] text-black`} disabled={!sel || busy} onClick={() => onChoose(sel)} data-testid="choose-confirm">{busy && <Loader2 size={15} className="animate-spin" />} Instalar e preparar o VPS</button>
    </>
  )
}

function SecureAccess({ busy, keysList, disabled, onPassword, onKey }: { busy: string; keysList: ReactNode; disabled: boolean; onPassword: (pw: string) => void; onKey: (k: string) => void }) {
  const [pw, setPw] = useState('')
  const [pw2, setPw2] = useState('')
  const [show, setShow] = useState(false)
  const [key, setKey] = useState('')
  const rules = [[pw.length >= 12 && pw.length <= 50, '12 a 50 caracteres'], [/[A-Z]/.test(pw) && /[a-z]/.test(pw), 'maiúsculas e minúsculas'], [/\d/.test(pw), 'um número'], [/[-().&@?'#;/,+]/.test(pw) && !/[^A-Za-z0-9\-().&@?'#;/,+]/.test(pw), "um símbolo de - ( ) . & @ ? ' # ; / , +"]] as const
  const ok = rules.every(r => r[0]) && pw === pw2
  return (
    <section className="rounded-2xl border border-[#E5E7EB] bg-white shadow-sm p-4 sm:p-5" aria-labelledby="secure-title" data-testid="vps-secure">
      <h2 id="secure-title" className="font-black text-[#0B0B0D] mb-1 flex items-center gap-2"><ShieldCheck size={18} className="text-[#B45309]" /> Palavra-passe root e chaves SSH</h2>
      <p className="text-sm text-[#64748B] mb-4">Recomendamos chaves SSH. A palavra-passe é enviada directamente para o servidor por ligação cifrada e não fica guardada na ViralizaHost.</p>
      <div className="grid lg:grid-cols-2 gap-6">
        <form onSubmit={e => { e.preventDefault(); if (ok) { onPassword(pw); setPw(''); setPw2('') } }} autoComplete="off">
          <p className="text-sm font-bold mb-2">Palavra-passe root</p>
          <label className="block text-xs text-[#555] mb-2">Nova palavra-passe
            <span className="relative block mt-1"><input className={`${field} pr-10`} type={show ? 'text' : 'password'} value={pw} onChange={e => setPw(e.target.value)} autoComplete="new-password" data-testid="root-pw" maxLength={50} />
              <button type="button" className="absolute right-3 top-1/2 -translate-y-1/2 text-[#888]" onClick={() => setShow(!show)} aria-label={show ? 'Esconder' : 'Mostrar'}>{show ? <EyeOff size={16} /> : <Eye size={16} />}</button></span>
          </label>
          <label className="block text-xs text-[#555] mb-2">Repetir
            <input className={`${field} mt-1`} type={show ? 'text' : 'password'} value={pw2} onChange={e => setPw2(e.target.value)} autoComplete="new-password" data-testid="root-pw2" maxLength={50} /></label>
          <ul className="text-xs space-y-0.5 mb-3">{rules.map(([v, t]) => <li key={t} className={v ? 'text-green-700' : 'text-[#888]'}>{v ? '✓' : '•'} {t}</li>)}{pw2 && pw !== pw2 && <li className="text-red-700">As palavras-passe não coincidem</li>}</ul>
          <button className={`${btn} border-[#0B0B0D] text-[#0B0B0D]`} disabled={!ok || disabled} data-testid="root-pw-save">{busy === 'pw' ? <Loader2 size={15} className="animate-spin" /> : <KeyRound size={15} />} Definir palavra-passe</button>
        </form>
        <form onSubmit={e => { e.preventDefault(); if (key.trim()) { onKey(key.trim()); setKey('') } }}>
          <p className="text-sm font-bold mb-2">Chaves SSH ({'root'})</p>
          {keysList}
          <label className="block text-xs text-[#555] mb-2">Chave pública (ex.: conteúdo de ~/.ssh/id_ed25519.pub)
            <textarea className={`${field} mt-1 font-mono text-xs`} rows={3} value={key} onChange={e => setKey(e.target.value)} placeholder="ssh-ed25519 AAAA… nome@computador" data-testid="ssh-key" /></label>
          <p className="text-[11px] text-[#888] mb-2">Nunca cole a chave privada.</p>
          <button className={`${btn} border-[#0B0B0D] text-[#0B0B0D]`} disabled={!key.trim() || disabled} data-testid="ssh-key-add">{busy === 'key' ? <Loader2 size={15} className="animate-spin" /> : <KeyRound size={15} />} Adicionar chave</button>
        </form>
      </div>
    </section>
  )
}

function Reinstall({ installs, current, busy, disabled, onReinstall }: { installs: InstallOption[]; current: string | null; busy: boolean; disabled: boolean; onReinstall: (img: string, confirmText: string) => void }) {
  const [img, setImg] = useState(current ?? '')
  const [step, setStep] = useState(false)
  const [accept, setAccept] = useState(false)
  const [text, setText] = useState('')
  const chosen = installs.find(i => i.id === img)
  return (
    <section className="rounded-2xl border border-red-200 bg-white shadow-sm p-4 sm:p-5" aria-labelledby="reinstall-title" data-testid="vps-reinstall">
      <h2 id="reinstall-title" className="font-black text-[#0B0B0D] mb-1 flex items-center gap-2"><RotateCcw size={18} className="text-red-600" /> Reinstalar</h2>
      <p className="text-sm text-[#64748B] mb-3">Instala de novo o sistema, painel ou aplicação escolhidos.</p>
      <label className="block text-xs text-[#555] mb-3 max-w-md">Instalação
        <select className={`${field} mt-1`} value={img} onChange={e => { setImg(e.target.value); setStep(false); setAccept(false); setText('') }} data-testid="reinstall-image">
          <option value="">— escolha —</option>
          {installs.map(i => <option key={i.id} value={i.id}>{i.label}{i.includedOs ? ` (inclui ${i.includedOs})` : ''}{i.id === current ? ' — actual' : ''}</option>)}
        </select>
      </label>
      {!step ? (
        <button className={`${btn} border-red-300 text-red-700`} disabled={!chosen || disabled} onClick={() => setStep(true)} data-testid="reinstall-start">Reinstalar…</button>
      ) : (
        <div className="p-4 rounded-xl bg-red-50 border border-red-200 text-sm text-red-800 space-y-3" role="alert" data-testid="reinstall-warning">
          <p className="font-bold flex items-center gap-2"><AlertTriangle size={16} /> Todos os dados do VPS serão apagados</p>
          <p>A reinstalação apaga definitivamente ficheiros, bases de dados, configurações e cópias instantâneas (snapshots) deste VPS. Não é possível desfazer. Faça uma cópia de segurança antes de continuar.</p>
          <label className="flex gap-2 items-start"><input type="checkbox" className="mt-1" checked={accept} onChange={e => setAccept(e.target.checked)} data-testid="reinstall-accept" /> Compreendo que todos os dados serão perdidos e quero reinstalar com «{chosen?.label}».</label>
          <label className="block">Para confirmar, escreva <strong>REINSTALAR</strong>
            <input className={`${field} mt-1 bg-white max-w-xs`} value={text} onChange={e => setText(e.target.value)} autoComplete="off" data-testid="reinstall-confirm-text" /></label>
          <div className="flex gap-2">
            <button className={`${btn} border-red-600 bg-red-600 text-white`} disabled={!accept || text.trim().toUpperCase() !== 'REINSTALAR' || busy || disabled} onClick={() => { onReinstall(img, text.trim()); setStep(false); setAccept(false); setText('') }} data-testid="reinstall-confirm">{busy && <Loader2 size={15} className="animate-spin" />} Apagar dados e reinstalar</button>
            <button className={`${btn} border-[#CBD5E1] text-[#334155]`} onClick={() => { setStep(false); setAccept(false); setText('') }}>Cancelar</button>
          </div>
        </div>
      )}
    </section>
  )
}
