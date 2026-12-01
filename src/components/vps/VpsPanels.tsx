'use client'
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { VpsTerminal } from './VpsTerminal'
import { AlertTriangle, Check, Container, Copy, Globe, Info, KeyRound, Loader2, Terminal, Trash2 } from 'lucide-react'

// Painéis do detalhe «Os meus VPS»: Acesso, Docker Manager e DNS. Todos chamam /api/client/vps/:id (posse verificada no servidor);
// o navegador nunca recebe a chave completa de outras chaves, palavras-passe, tokens ou a sessão da conta do fornecedor.

export const card = 'rounded-2xl border border-[#E5E7EB] bg-white shadow-sm p-4 sm:p-5'
export const btn = 'inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl text-sm font-bold border disabled:opacity-50 disabled:cursor-not-allowed'
export const field = 'w-full border border-[#E2E2E2] rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:border-[#F5B700] focus:ring-2 focus:ring-[#F5B700]/20'

export interface Capability { available: boolean; reason: string | null }
export type Caps = Record<string, Capability>

export async function post(id: string, body: Record<string, unknown>) {
  const r = await fetch(`/api/client/vps/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw Object.assign(new Error(j.error ?? 'Operação indisponível de momento.'), { code: j.code as string | undefined })
  return j
}
export async function get<T>(id: string, view: string): Promise<T> {
  const r = await fetch(`/api/client/vps/${id}?view=${view}`, { cache: 'no-store' })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error ?? 'Indisponível de momento.')
  return j as T
}

export function CopyButton({ text, label, dark }: { text: string; label: string; dark?: boolean }) {
  const [ok, setOk] = useState(false)
  return <button type="button" className={`inline-flex items-center gap-1 text-xs font-bold underline ${dark ? 'text-[#F5B700]' : 'text-[#555]'}`} aria-label={label}
    onClick={() => { navigator.clipboard?.writeText(text).then(() => { setOk(true); setTimeout(() => setOk(false), 1500) }).catch(() => {}) }}>{ok ? <Check size={12} /> : <Copy size={12} />}{ok ? 'Copiado' : 'Copiar'}</button>
}

/** Aviso de uma operação: destrutiva (apaga/substitui dados) ou que implica custos. */
export function Risk({ kind, children }: { kind: 'destructive' | 'cost' | 'free'; children: ReactNode }) {
  const t = kind === 'destructive' ? 'bg-red-50 border-red-200 text-red-800' : kind === 'cost' ? 'bg-amber-50 border-amber-200 text-amber-900' : 'bg-[#F8FAFC] border-[#E2E8F0] text-[#475569]'
  return <p className={`text-xs rounded-lg border px-2.5 py-1.5 flex gap-1.5 items-start ${t}`} data-testid={`risk-${kind}`}>{kind === 'destructive' ? <AlertTriangle size={13} className="shrink-0 mt-0.5" /> : <Info size={13} className="shrink-0 mt-0.5" />}<span>{children}</span></p>
}
export function Unavailable({ cap, title }: { cap?: Capability; title: string }) {
  return <section className={card} data-testid="cap-unavailable"><h2 className="font-black text-[#0B0B0D] mb-1">{title}</h2><p className="text-sm text-[#64748B]">{cap?.reason ?? 'Não disponível para este VPS.'}</p></section>
}

// ───────────── Acesso ─────────────
export interface AccessKey { type: string; fingerprint: string; comment: string | null; origin: 'client' | 'order' | 'team' | 'provider'; removable: boolean }
export interface AccessInfo { host: string | null; user: string; port: number; hostname: string | null; sshCommand: string | null; passwordSet: boolean; keys: AccessKey[]; console: { available: boolean; reason: string } }
const ORIGIN: Record<AccessKey['origin'], { label: string; tone: string }> = {
  client: { label: 'Adicionada por si', tone: 'bg-green-50 text-green-800 border-green-200' },
  order: { label: 'Do seu pedido', tone: 'bg-green-50 text-green-800 border-green-200' },
  team: { label: 'Equipa ViralizaHost', tone: 'bg-[#FFF8E1] text-[#92400E] border-[#F5B700]' },
  provider: { label: 'Gerida pelo fornecedor', tone: 'bg-slate-100 text-slate-700 border-slate-300' },
}

export function AccessSummary({ ip, user, onManage, terminalId }: { ip: string | null; user: string; onManage?: () => void; terminalId?: string }) {
  const cmd = ip ? `ssh ${user}@${ip}` : null
  const [term, setTerm] = useState(false)
  return (
    <section className={`${card} border-[#F5B700]/60`} aria-labelledby="access-sum-title" data-testid="vps-access">
      <h2 id="access-sum-title" className="font-black text-[#0B0B0D] mb-3 flex items-center gap-2"><Terminal size={18} className="text-[#B45309]" /> Acesso ao VPS</h2>
      <dl className="grid sm:grid-cols-3 gap-3 text-sm mb-3">
        <div><dt className="text-[#64748B]">Endereço IP</dt><dd className="font-mono font-semibold flex items-center gap-2" data-testid="vps-ip">{ip ?? '—'}{ip && <CopyButton text={ip} label="Copiar IP" />}</dd></div>
        <div><dt className="text-[#64748B]">Utilizador</dt><dd className="font-mono font-semibold" data-testid="vps-user">{user}</dd></div>
        <div><dt className="text-[#64748B]">Porta</dt><dd className="font-mono font-semibold">22</dd></div>
      </dl>
      {cmd && <div className="flex flex-wrap items-center gap-3 p-3 rounded-xl bg-[#0B0B0D] text-[#F5F5F5] font-mono text-sm overflow-x-auto"><code data-testid="vps-ssh">{cmd}</code><CopyButton dark text={cmd} label="Copiar comando SSH" />
        {terminalId && !term && <button type="button" className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#F5B700] text-black font-sans font-bold text-sm" onClick={() => setTerm(true)} data-testid="vps-terminal-open"><Terminal size={14} /> Abrir terminal SSH</button>}</div>}
      {terminalId && term && <div className="mt-3"><VpsTerminal id={terminalId} user={user} onClose={() => setTerm(false)} /></div>}
      {terminalId && <p className="text-xs text-[#64748B] mt-2">O PowerShell ou o Terminal continuam disponíveis (e são a forma de usar uma chave privada).</p>}
      {onManage && <button type="button" className="mt-3 text-sm font-bold underline text-[#0B0B0D]" onClick={onManage} data-testid="vps-go-access">Gerir chaves SSH e palavra-passe root</button>}
    </section>
  )
}

export function AccessPanel({ id, ip, user, pwSet, version, onChanged, secure }: { id: string; ip: string | null; user: string; pwSet: boolean; version: number; onChanged: () => void; secure: (keysList: ReactNode) => ReactNode }) {
  const [info, setInfo] = useState<AccessInfo | null>(null)
  const [err, setErr] = useState('')
  const [rm, setRm] = useState<AccessKey | null>(null)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)
  const refresh = useCallback(async () => { try { setInfo(await get<AccessInfo>(id, 'access')); setErr('') } catch (e) { setErr((e as Error).message) } }, [id])
  // eslint-disable-next-line react-hooks/set-state-in-effect -- carregamento inicial
  useEffect(() => { refresh() }, [refresh, version])
  const remove = async () => {
    if (!rm) return
    setBusy(true); setNote(null)
    try {
      const j = await post(id, { action: 'ssh_key_remove', fingerprint: rm.fingerprint, confirmText: text })
      setNote({ ok: true, text: `Chave removida.${j.lockoutRisk ? ' Atenção: já não há chaves nem palavra-passe definida; defina a palavra-passe root para não perder o acesso.' : ''}` })
      setRm(null); setText(''); await refresh(); onChanged()
    } catch (e) { setNote({ ok: false, text: (e as Error).message }) } finally { setBusy(false) }
  }
  const keysList = (
    <div data-testid="ssh-keys" className="mb-3">
      {err && <p className="text-xs text-red-700">{err}</p>}
      {info && info.keys.length === 0 && <p className="text-xs text-[#64748B]" data-testid="ssh-keys-empty">Ainda não há chaves públicas neste VPS.</p>}
      <ul className="space-y-2">
        {info?.keys.map(k => (
          <li key={k.fingerprint} className="rounded-xl border border-[#E5E7EB] p-2.5 text-xs" data-testid="ssh-key-row" data-origin={k.origin}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono font-bold">{k.type}</span>
              <span className={`px-2 py-0.5 rounded-full border font-bold ${ORIGIN[k.origin].tone}`} data-testid="ssh-key-origin">{ORIGIN[k.origin].label}</span>
              {k.removable ? <button type="button" className="ml-auto inline-flex items-center gap-1 text-red-700 font-bold underline" onClick={() => { setRm(k); setText(''); setNote(null) }} data-testid="ssh-key-remove"><Trash2 size={12} /> Remover</button>
                : <span className="ml-auto text-[#64748B]" data-testid="ssh-key-locked">Protegida: não removível aqui</span>}
            </div>
            <p className="font-mono break-all text-[#334155] mt-1">{k.fingerprint}{k.comment ? ` · ${k.comment}` : ''}</p>
          </li>
        ))}
      </ul>
      {rm && (
        <div className="mt-2 p-3 rounded-xl bg-red-50 border border-red-200 text-sm text-red-800 space-y-2" role="alert" data-testid="ssh-key-remove-confirm">
          <p className="font-bold flex items-center gap-2"><AlertTriangle size={15} /> Remover a chave {rm.fingerprint.slice(0, 18)}…?</p>
          <p>Quem usa esta chave deixa de conseguir entrar por SSH. Se não houver outra chave nem palavra-passe, perde o acesso ao servidor.</p>
          <label className="block">Para confirmar, escreva <strong>REMOVER</strong><input className={`${field} mt-1 bg-white max-w-xs`} value={text} onChange={e => setText(e.target.value)} autoComplete="off" data-testid="ssh-key-remove-text" /></label>
          <div className="flex gap-2">
            <button type="button" className={`${btn} border-red-600 bg-red-600 text-white`} disabled={busy || text.trim().toUpperCase() !== 'REMOVER'} onClick={remove} data-testid="ssh-key-remove-go">{busy && <Loader2 size={14} className="animate-spin" />} Remover chave</button>
            <button type="button" className={`${btn} border-[#CBD5E1] text-[#334155]`} onClick={() => setRm(null)}>Cancelar</button>
          </div>
        </div>
      )}
      {note && <p role={note.ok ? 'status' : 'alert'} className={`mt-2 text-xs p-2 rounded-lg ${note.ok ? 'bg-green-50 text-green-800' : 'bg-red-50 text-red-700'}`} data-testid="ssh-key-note">{note.text}</p>}
    </div>
  )
  const cmd = ip ? `ssh ${user}@${ip}` : null
  return (
    <div className="space-y-4">
      <AccessSummary ip={ip} user={user} terminalId={id} />
      <section className={card} aria-labelledby="guide-title" data-testid="vps-guide">
        <h2 id="guide-title" className="font-black text-[#0B0B0D] mb-3">Primeiro acesso, passo a passo</h2>
        <ol className="space-y-3 text-sm text-[#334155] list-decimal pl-5">
          <li><strong>Defina como vai entrar.</strong> {pwSet ? 'Já definiu uma palavra-passe root.' : 'Ainda não há palavra-passe root definida por si.'} Use uma chave SSH (recomendado) ou defina a palavra-passe root mais abaixo. A senha inicial, se existir, aparece uma única vez no topo da página.</li>
          <li><strong>Abra um terminal.</strong> No Windows 10/11 use o PowerShell; no macOS e no Linux use o Terminal. Não precisa de instalar nada.</li>
          <li><strong>Ligue-se.</strong> Cole o comando{cmd ? <> <code className="font-mono bg-[#F1F5F9] px-1 rounded">{cmd}</code></> : ''} e carregue em Enter.</li>
          <li><strong>Confirme o servidor.</strong> Na primeira ligação o SSH mostra a impressão digital do servidor e pergunta se confia. Confirme que o endereço é <span className="font-mono">{ip ?? 'o IP indicado acima'}</span> e responda <code className="font-mono">yes</code>. Se mais tarde o aviso «host identification has changed» aparecer sem ter reinstalado o VPS, pare e peça suporte.</li>
          <li><strong>Proteja o servidor.</strong> Atualize o sistema, crie um utilizador sem privilégios, ative a firewall (separador Segurança) e, com chave SSH a funcionar, desative a entrada por palavra-passe.</li>
        </ol>
        <p className="text-xs text-[#64748B] mt-3">Para criar uma chave: <code className="font-mono bg-[#F1F5F9] px-1 rounded">ssh-keygen -t ed25519</code> e cole aqui o conteúdo do ficheiro <code className="font-mono">.pub</code>. Nunca partilhe o ficheiro sem <code className="font-mono">.pub</code> (chave privada).</p>
      </section>
      {secure(keysList)}
      <section className={card} data-testid="vps-console-note">
        <h2 className="font-black text-[#0B0B0D] mb-1 flex items-center gap-2"><Terminal size={18} className="text-[#B45309]" /> Consola no navegador</h2>
        <p className="text-sm text-[#64748B]">{info?.console.reason ?? 'A API da Hostinger não disponibiliza consola web para VPS.'} O acesso faz-se por SSH, com o comando acima. Se perder o acesso, defina uma nova palavra-passe root ou peça suporte.</p>
      </section>
    </div>
  )
}

// ───────────── Docker Manager ─────────────
interface DockerProject { name: string; status: string | null; containers: { name: string | null; image: string | null; status: string | null }[] }
export function DockerPanel({ id, cap }: { id: string; cap?: Capability }) {
  const [projects, setProjects] = useState<DockerProject[] | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState('')
  const [down, setDown] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [msg, setMsg] = useState<string | null>(null)
  const refresh = useCallback(async () => { try { setProjects((await get<{ projects: DockerProject[] }>(id, 'docker')).projects); setErr('') } catch (e) { setErr((e as Error).message) } }, [id])
  // eslint-disable-next-line react-hooks/set-state-in-effect -- carregamento inicial
  useEffect(() => { if (cap?.available) refresh() }, [cap?.available, refresh])
  if (!cap?.available) return <Unavailable cap={cap} title="Docker Manager" />
  const run = async (op: string, project: string) => {
    setBusy(`${op}:${project}`); setMsg(null)
    try { const j = await post(id, { action: 'docker_op', op, project, confirmText: op === 'down' ? text : undefined }); setProjects(j.projects); setDown(null); setText(''); setMsg(`${project}: ${op === 'down' ? 'removido' : 'pedido aceite'}.`) } catch (e) { setErr((e as Error).message) } finally { setBusy('') }
  }
  return (
    <section className={card} aria-labelledby="docker-title" data-testid="vps-docker">
      <h2 id="docker-title" className="font-black text-[#0B0B0D] mb-1 flex items-center gap-2"><Container size={18} className="text-[#B45309]" /> Docker Manager</h2>
      <p className="text-sm text-[#64748B] mb-3">Projetos Docker Compose já existentes neste VPS. Pode ligar, parar e reiniciar; remover apaga os contentores do projeto. A criação de projetos faz-se por SSH.</p>
      {err && <p role="alert" className="text-sm text-red-700 mb-2">{err}</p>}
      {msg && <p role="status" className="text-sm text-green-800 mb-2" data-testid="docker-msg">{msg}</p>}
      {projects && projects.length === 0 && <p className="text-sm text-[#64748B]">Sem projetos Docker neste VPS.</p>}
      <ul className="space-y-2">
        {projects?.map(p => (
          <li key={p.name} className="rounded-xl border border-[#E5E7EB] p-3 text-sm" data-testid="docker-project">
            <div className="flex flex-wrap items-center gap-2"><strong className="font-mono">{p.name}</strong><span className="text-xs px-2 py-0.5 rounded-full bg-[#F1F5F9]" data-testid="docker-status">{p.status ?? '—'}</span>
              <span className="ml-auto flex gap-2">
                <button type="button" className={`${btn} border-green-600 text-green-700 !py-1.5`} disabled={!!busy} onClick={() => run('start', p.name)} data-testid="docker-start">Ligar</button>
                <button type="button" className={`${btn} border-[#CBD5E1] text-[#334155] !py-1.5`} disabled={!!busy} onClick={() => run('stop', p.name)} data-testid="docker-stop">Parar</button>
                <button type="button" className={`${btn} border-[#CBD5E1] text-[#334155] !py-1.5`} disabled={!!busy} onClick={() => run('restart', p.name)} data-testid="docker-restart">Reiniciar</button>
                <button type="button" className={`${btn} border-red-300 text-red-700 !py-1.5`} disabled={!!busy} onClick={() => { setDown(p.name); setText('') }} data-testid="docker-down">Remover…</button>
              </span></div>
            {p.containers.length > 0 && <p className="text-xs text-[#64748B] mt-1">{p.containers.map(c => `${c.name ?? '?'} (${c.image ?? '?'}) ${c.status ?? ''}`).join(' · ')}</p>}
            {down === p.name && (
              <div className="mt-2 p-3 rounded-xl bg-red-50 border border-red-200 text-sm text-red-800 space-y-2" role="alert" data-testid="docker-down-confirm">
                <p>Remover o projeto <strong>{p.name}</strong> para e apaga os contentores. Os volumes e os dados podem perder-se.</p>
                <label className="block">Escreva <strong>REMOVER</strong><input className={`${field} mt-1 bg-white max-w-xs`} value={text} onChange={e => setText(e.target.value)} autoComplete="off" data-testid="docker-down-text" /></label>
                <button type="button" className={`${btn} border-red-600 bg-red-600 text-white`} disabled={text.trim().toUpperCase() !== 'REMOVER' || !!busy} onClick={() => run('down', p.name)} data-testid="docker-down-go">Remover projeto</button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

// ───────────── DNS ─────────────
interface DnsInfo { hostname: string | null; ips: { id: number | null; address: string; version: number; ptr: string | null }[] }
export function DnsPanel({ id }: { id: string }) {
  const [d, setD] = useState<DnsInfo | null>(null)
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState('')
  const [host, setHost] = useState('')
  const [ptr, setPtr] = useState<Record<string, string>>({})
  const [ns, setNs] = useState(['', '', ''])
  const [nsText, setNsText] = useState('')
  const refresh = useCallback(async () => { try { const x = await get<DnsInfo>(id, 'dns'); setD(x); setHost(x.hostname ?? ''); setErr('') } catch (e) { setErr((e as Error).message) } }, [id])
  // eslint-disable-next-line react-hooks/set-state-in-effect -- carregamento inicial
  useEffect(() => { refresh() }, [refresh])
  const run = async (key: string, body: Record<string, unknown>, ok: string) => {
    setBusy(key); setErr(''); setMsg('')
    try { const j = await post(id, { action: 'dns_op', ...body }); setD(j); setHost(j.hostname ?? ''); setMsg(ok) } catch (e) { setErr((e as Error).message) } finally { setBusy('') }
  }
  return (
    <div className="space-y-4" data-testid="vps-dns">
      <section className={card}>
        <h2 className="font-black text-[#0B0B0D] mb-1 flex items-center gap-2"><Globe size={18} className="text-[#B45309]" /> Hostname e DNS inverso</h2>
        <p className="text-sm text-[#64748B] mb-3">Alterar o hostname não atualiza o DNS inverso (PTR) automaticamente. Defina o PTR de cada IP para o nome com que o servidor se apresenta (importante para e-mail).</p>
        {err && <p role="alert" className="text-sm text-red-700 mb-2" data-testid="dns-err">{err}</p>}
        {msg && <p role="status" className="text-sm text-green-800 mb-2" data-testid="dns-msg">{msg}</p>}
        <div className="flex flex-wrap gap-2 items-end mb-4">
          <label className="text-xs text-[#555] flex-1 min-w-[220px]">Hostname<input className={`${field} mt-1 font-mono`} value={host} onChange={e => setHost(e.target.value)} data-testid="dns-hostname" /></label>
          <button type="button" className={`${btn} border-[#0B0B0D] text-[#0B0B0D]`} disabled={!host.trim() || !!busy} onClick={() => run('host', { op: 'hostname-set', hostname: host }, 'Hostname atualizado.')} data-testid="dns-hostname-save">{busy === 'host' && <Loader2 size={14} className="animate-spin" />} Guardar hostname</button>
        </div>
        <ul className="space-y-2">
          {d?.ips.map(ip => (
            <li key={ip.address} className="rounded-xl border border-[#E5E7EB] p-3 text-sm" data-testid="dns-ip">
              <p className="font-mono font-semibold">{ip.address} <span className="text-xs font-sans text-[#64748B]">IPv{ip.version} · PTR: <span data-testid="dns-ptr">{ip.ptr ?? 'não definido'}</span></span></p>
              {ip.id != null && (
                <div className="flex flex-wrap gap-2 items-end mt-2">
                  <input className={`${field} flex-1 min-w-[200px] font-mono`} placeholder="servidor.exemplo.pt" value={ptr[ip.address] ?? ''} onChange={e => setPtr({ ...ptr, [ip.address]: e.target.value })} aria-label={`PTR de ${ip.address}`} data-testid="dns-ptr-input" />
                  <button type="button" className={`${btn} border-[#0B0B0D] text-[#0B0B0D]`} disabled={!(ptr[ip.address] ?? '').trim() || !!busy} onClick={() => run(`ptr${ip.id}`, { op: 'ptr-set', ipId: ip.id, domain: ptr[ip.address] }, `PTR de ${ip.address} atualizado.`)} data-testid="dns-ptr-save">Definir PTR</button>
                  {ip.ptr && <button type="button" className={`${btn} border-red-300 text-red-700`} disabled={!!busy} onClick={() => { if (window.confirm(`Remover o PTR de ${ip.address}?`)) run(`ptrd${ip.id}`, { op: 'ptr-delete', ipId: ip.id, confirmText: 'REMOVER' }, `PTR de ${ip.address} removido.`) }} data-testid="dns-ptr-delete">Remover PTR</button>}
                </div>
              )}
            </li>
          ))}
        </ul>
        <div className="mt-3"><button type="button" className="text-xs underline text-red-700 font-bold" onClick={() => { if (window.confirm('Repor o hostname e o PTR para o valor por omissão do fornecedor?')) run('hreset', { op: 'hostname-reset', confirmText: 'REPOR' }, 'Hostname e PTR repostos.') }} data-testid="dns-hostname-reset">Repor hostname e PTR por omissão</button></div>
      </section>
      <section className={card} data-testid="dns-nameservers">
        <h2 className="font-black text-[#0B0B0D] mb-1">Servidores de nomes (resolvedores) do VPS</h2>
        <Risk kind="destructive">Servidores de nomes errados impedem o VPS de resolver nomes (sem internet útil). Use resolvedores públicos fiáveis, por exemplo 1.1.1.1 e 8.8.8.8.</Risk>
        <div className="grid sm:grid-cols-3 gap-2 mt-3">{ns.map((v, i) => <label key={i} className="text-xs text-[#555]">Servidor {i + 1}{i === 0 ? ' *' : ''}<input className={`${field} mt-1 font-mono`} value={v} onChange={e => setNs(ns.map((x, j) => j === i ? e.target.value : x))} placeholder={['1.1.1.1', '8.8.8.8', ''][i]} data-testid={`dns-ns${i + 1}`} /></label>)}</div>
        <div className="flex flex-wrap gap-2 items-end mt-3">
          <label className="text-xs text-[#555]">Escreva <strong>ALTERAR</strong><input className={`${field} mt-1 max-w-[160px]`} value={nsText} onChange={e => setNsText(e.target.value)} autoComplete="off" data-testid="dns-ns-confirm" /></label>
          <button type="button" className={`${btn} border-[#0B0B0D] text-[#0B0B0D]`} disabled={!ns[0].trim() || nsText.trim().toUpperCase() !== 'ALTERAR' || !!busy} onClick={() => run('ns', { op: 'nameservers-set', ns1: ns[0], ns2: ns[1], ns3: ns[2], confirmText: nsText }, 'Servidores de nomes atualizados.')} data-testid="dns-ns-save">Aplicar</button>
        </div>
      </section>
      <p className="text-xs text-[#64748B] flex items-center gap-1.5"><KeyRound size={12} /> A gestão da zona DNS dos seus domínios (registos A, MX…) faz-se na área de Domínios.</p>
    </div>
  )
}
