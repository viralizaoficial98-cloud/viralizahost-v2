'use client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, Loader2, Power, ShieldAlert, ShieldCheck, Terminal as TerminalIcon } from 'lucide-react'
import '@xterm/xterm/css/xterm.css'
import { btn, card, field, post } from './VpsPanels'

// Terminal SSH no navegador. O navegador só envia o ID do serviço (ao pedir o ticket); o destino é decidido no servidor.
// A palavra-passe SSH é lida de um campo não controlado, enviada UMA vez pelo WSS autenticado e apagada logo a seguir:
// nunca vai para URLs, estado do React, localStorage/sessionStorage nem para o servidor de aplicação.
type S = 'idle' | 'requesting' | 'connecting' | 'verifying_host' | 'authenticating' | 'ready' | 'auth_failed' | 'hostkey_missing' | 'hostkey_changed' | 'refused' | 'busy' | 'closed' | 'error'
const LABEL: Record<S, string> = {
  idle: '', requesting: 'A preparar a ligação…', connecting: 'A ligar ao serviço do terminal…', verifying_host: 'A verificar a identidade do servidor…', authenticating: 'Identidade confirmada. A autenticar…',
  ready: 'Ligado', auth_failed: 'Autenticação recusada', hostkey_missing: 'Identidade do servidor por verificar', hostkey_changed: 'Identidade do servidor diferente da registada',
  refused: 'Ligação recusada', busy: 'Já existe uma sessão aberta neste VPS', closed: 'Sessão encerrada', error: 'Não foi possível ligar',
}
const HELP: Partial<Record<S, string>> = {
  auth_failed: 'O utilizador ou a palavra-passe SSH do VPS não estão certos. Pode tentar de novo. Se não se lembra da palavra-passe, redefina-a acima («Palavra-passe root»).',
  hostkey_missing: 'Por segurança só ligamos depois de a chave do servidor ter sido validada pela equipa por um canal independente. Peça a validação por suporte; entretanto use o PowerShell ou o Terminal. A sua palavra-passe não foi enviada.',
  hostkey_changed: 'A chave que o servidor apresentou não é a registada para este VPS (pode ter sido reinstalado, ou alguém pode estar a intercetar a ligação). A ligação foi cortada ANTES de enviar a palavra-passe. Peça suporte para validar a nova chave.',
  refused: 'Não foi possível autorizar a ligação a este VPS. Atualize a página e tente novamente; se persistir, peça suporte.',
  busy: 'Feche a outra sessão (ou aguarde que expire) antes de abrir uma nova.',
  error: 'Tente novamente dentro de instantes. O acesso por SSH no PowerShell ou no Terminal continua disponível.',
}
const CLOSED: Record<string, string> = { user: 'Desligou a sessão.', idle: 'Sessão encerrada por inatividade.', max_duration: 'Sessão encerrada: atingiu o tempo máximo.', session_expired: 'Sessão encerrada: a sua sessão no portal expirou.', access_revoked: 'Sessão encerrada: o acesso a este VPS foi alterado.', server: 'O servidor fechou a ligação.', timeout: 'Sem resposta do servidor.' }

export function VpsTerminal({ id, user, onClose }: { id: string; user: string; onClose?: () => void }) {
  const [state, setState] = useState<S>('idle')
  const [closedMsg, setClosedMsg] = useState('')
  const [err, setErr] = useState('')
  const pwRef = useRef<HTMLInputElement>(null)
  const screen = useRef<HTMLDivElement>(null)
  const ws = useRef<WebSocket | null>(null)
  const term = useRef<{ dispose: () => void; write: (d: Uint8Array) => void; fit: () => void; cols: number; rows: number } | null>(null)
  const cleanup = useRef<(() => void)[]>([])
  const live = state === 'requesting' || state === 'connecting' || state === 'verifying_host' || state === 'authenticating' || state === 'ready'

  const teardown = useCallback(() => {
    for (const f of cleanup.current.splice(0)) { try { f() } catch {} }
    try { ws.current?.close() } catch {}
    ws.current = null
    try { term.current?.dispose() } catch {}
    term.current = null
  }, [])
  useEffect(() => teardown, [teardown])

  const connect = async () => {
    const pw = pwRef.current?.value ?? ''
    if (!pw) return
    teardown()   // uma nova tentativa nunca reutiliza o terminal nem a ligação da anterior
    if (screen.current) screen.current.innerHTML = ''
    setErr(''); setClosedMsg(''); setState('requesting')
    let ticket: string
    try { ticket = (await post(id, { action: 'terminal_ticket' })).ticket } catch (e) {
      if (pwRef.current) pwRef.current.value = ''
      const code = (e as Error & { code?: string }).code
      setErr((e as Error).message); setState(code === 'hostkey_missing' ? 'hostkey_missing' : 'refused'); return
    }
    // xterm só no navegador, quando a sessão começa
    const [{ Terminal }, { FitAddon }] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')])
    const t = new Terminal({ cursorBlink: true, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 14, theme: { background: '#0B0B0D', foreground: '#F5F5F5', cursor: '#F5B700' }, scrollback: 5000 })
    const fit = new FitAddon(); t.loadAddon(fit)
    if (screen.current) { t.open(screen.current); fit.fit() }
    term.current = { dispose: () => t.dispose(), write: d => t.write(d), fit: () => fit.fit(), get cols() { return t.cols }, get rows() { return t.rows } }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    const sock = new WebSocket(`${proto}://${location.host}/ws/vps-terminal`)   // mesma origem; sem parâmetros (nem o ticket) no URL
    sock.binaryType = 'arraybuffer'; ws.current = sock; setState('connecting')
    const enc = new TextEncoder()
    sock.onopen = () => {
      // ÚNICA mensagem com a palavra-passe: segue pelo canal WSS autenticado e o campo é limpo logo a seguir
      sock.send(JSON.stringify({ t: 'auth', ticket, password: pw, cols: t.cols, rows: t.rows }))
      if (pwRef.current) pwRef.current.value = ''
    }
    sock.onmessage = ev => {
      if (typeof ev.data === 'string') {
        let m: { t?: string; s?: string; reason?: string }; try { m = JSON.parse(ev.data) } catch { return }
        if (m.t !== 'state' || !m.s) return
        if (m.s === 'closed') { setState(s => (['auth_failed', 'hostkey_changed', 'hostkey_missing', 'refused', 'busy', 'error'].includes(s) ? s : 'closed')); setClosedMsg(CLOSED[m.reason ?? ''] ?? 'Sessão encerrada.'); return }
        if (m.s in LABEL) { setState(m.s as S); if (m.s === 'ready') { screen.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); t.focus(); sock.send(JSON.stringify({ t: 'resize', cols: t.cols, rows: t.rows })) } }
        return
      }
      t.write(new Uint8Array(ev.data as ArrayBuffer))
    }
    sock.onclose = () => { setState(s => (s === 'ready' || s === 'connecting' || s === 'authenticating' || s === 'verifying_host' ? 'closed' : s)) }
    sock.onerror = () => setState(s => (s === 'connecting' ? 'error' : s))
    const d1 = t.onData(d => { if (sock.readyState === 1) sock.send(enc.encode(d)) })
    const d2 = t.onResize(({ cols, rows }) => { if (sock.readyState === 1) sock.send(JSON.stringify({ t: 'resize', cols, rows })) })
    const onWin = () => { try { fit.fit() } catch {} }
    window.addEventListener('resize', onWin)
    cleanup.current.push(() => d1.dispose(), () => d2.dispose(), () => window.removeEventListener('resize', onWin))
  }
  const disconnect = () => { try { ws.current?.send(JSON.stringify({ t: 'close' })) } catch {}; setClosedMsg(CLOSED.user); setState('closed'); setTimeout(teardown, 200) }

  const bad = state === 'auth_failed' || state === 'hostkey_changed' || state === 'hostkey_missing' || state === 'refused' || state === 'error' || state === 'busy'
  return (
    <section className={card} aria-labelledby="term-title" data-testid="vps-terminal">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <h2 id="term-title" className="font-black text-[#0B0B0D] flex items-center gap-2"><TerminalIcon size={18} className="text-[#B45309]" /> Terminal SSH</h2>
        <div className="flex gap-2">
          {live && <button type="button" className={`${btn} border-red-300 text-red-700 !py-1.5`} onClick={disconnect} data-testid="vps-terminal-disconnect"><Power size={14} /> Desligar</button>}
          {!live && onClose && <button type="button" className={`${btn} border-[#CBD5E1] text-[#334155] !py-1.5`} onClick={() => { teardown(); onClose() }} data-testid="vps-terminal-hide">Fechar</button>}
        </div>
      </div>
      {!live && (
        <form className="grid sm:grid-cols-[160px_1fr_auto] gap-2 items-end mb-3" onSubmit={e => { e.preventDefault(); connect() }} autoComplete="off">
          <label className="text-xs text-[#555]">Utilizador<input className={`${field} mt-1 font-mono bg-[#F8FAFC]`} value={user} readOnly aria-readonly data-testid="vps-terminal-user" /></label>
          <label className="text-xs text-[#555]">Palavra-passe SSH do VPS<input ref={pwRef} className={`${field} mt-1`} type="password" name="vps-ssh-secret" autoComplete="off" data-lpignore="true" data-1p-ignore maxLength={256} data-testid="vps-terminal-password" /></label>
          <button type="submit" className={`${btn} border-[#0B0B0D] bg-[#0B0B0D] text-white`} data-testid="vps-terminal-connect">Ligar</button>
        </form>
      )}
      {!live && <p className="text-xs text-[#64748B] mb-2 flex items-start gap-1.5"><ShieldCheck size={13} className="shrink-0 mt-0.5" />Antes de enviar a palavra-passe verificamos a identidade do servidor (chave de host). A palavra-passe viaja cifrada, só desta vez, e não é guardada. Chaves privadas: use o PowerShell ou o Terminal.</p>}
      <p className={`text-sm font-bold flex items-center gap-2 ${state === 'ready' ? 'text-green-700' : bad ? 'text-red-700' : 'text-[#334155]'}`} role="status" aria-live="polite" data-testid="vps-terminal-status" data-state={state}>
        {live && state !== 'ready' && <Loader2 size={14} className="animate-spin" />}{bad && (state === 'hostkey_changed' ? <ShieldAlert size={15} /> : <AlertTriangle size={15} />)}{LABEL[state]}{state === 'closed' && closedMsg ? ` — ${closedMsg}` : ''}
      </p>
      {HELP[state] && <p className="text-sm text-[#475569] mt-1" data-testid="vps-terminal-help">{state === 'hostkey_missing' && err ? err : HELP[state]}</p>}
      {state === 'refused' && err && <p className="text-xs text-red-700 mt-1">{err}</p>}
      <div ref={screen} className={`mt-3 rounded-xl bg-[#0B0B0D] p-2 overflow-hidden ${live || state === 'closed' ? '' : 'hidden'}`} style={{ height: live || state === 'closed' ? 380 : 0 }} data-testid="vps-terminal-screen" />
    </section>
  )
}
