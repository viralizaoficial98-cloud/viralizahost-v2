// Servidor SSH DESCARTÁVEL para o ensaio do terminal (nunca para produção): chave de host efémera, uma conta/palavra-passe
// de ensaio e um «shell» minúsculo (whoami, echo, size, exit). Regista só metadados da sessão para os testes.
const { Server, utils } = require('ssh2')
const { createHash } = require('node:crypto')

function newHostKey() {
  const { private: pem } = utils.generateKeyPairSync('ed25519')
  const parsed = utils.parseKey(pem); if (parsed instanceof Error) throw parsed
  const fingerprint = 'SHA256:' + createHash('sha256').update(parsed.getPublicSSH()).digest('base64').replace(/=+$/, '')
  return { pem, fingerprint }
}
function startFakeSsh({ port = 22022, user = 'root', password = 'senha-de-ensaio', hostKey } = {}) {
  const hk = hostKey ?? newHostKey()
  const state = { conns: 0, authAttempts: 0, logins: 0, failed: 0, shells: 0, resizes: [], size: null, closed: 0, active: 0, lastUser: null }
  const server = new Server({ hostKeys: [hk.pem] }, client => {
    state.active++; state.conns++
    client.on('authentication', ctx => {
      state.authAttempts++
      state.lastUser = ctx.username
      if (ctx.method === 'password' && ctx.username === user && ctx.password === password) { state.logins++; return ctx.accept() }
      if (ctx.method === 'password') state.failed++
      ctx.reject(['password'])
    })
    client.on('ready', () => client.on('session', accept => {
      const session = accept()
      let pty = { cols: 80, rows: 24 }
      session.on('pty', (acc, rej, info) => { pty = { cols: info.cols, rows: info.rows }; state.size = pty; acc && acc() })
      session.on('window-change', (acc, rej, info) => { pty = { cols: info.cols, rows: info.rows }; state.size = pty; state.resizes.push(pty); acc && acc() })
      session.on('shell', acc => {
        const stream = acc(); state.shells++
        let line = ''
        const prompt = () => stream.write('\r\n$ ')
        stream.write(`Bem-vindo ao VPS de ensaio (${user})\r\n$ `)
        stream.on('data', d => {
          for (const ch of d.toString('utf8')) {
            if (ch === '\r' || ch === '\n') {
              const c = line.trim(); line = ''
              if (c === 'whoami') stream.write(`\r\n${user}`)
              else if (c.startsWith('echo ')) stream.write(`\r\n${c.slice(5)}`)
              else if (c === 'size') stream.write(`\r\n${pty.cols}x${pty.rows}`)
              else if (c === 'exit') { stream.write('\r\nlogout\r\n'); stream.exit(0); stream.end(); return }
              else if (c) stream.write('\r\ncomando desconhecido')
              prompt()
            } else if (ch === '\x7f') { if (line) { line = line.slice(0, -1); stream.write('\b \b') } } else { line += ch; stream.write(ch) }
          }
        })
      })
    }))
    client.on('close', () => { state.active--; state.closed++ })
    client.on('error', () => {})
  })
  return new Promise(res => server.listen(port, '127.0.0.1', () => res({ fingerprint: hk.fingerprint, hostKey: hk, state, port, close: () => new Promise(r => { server.close(() => r()) }) })))
}
module.exports = { startFakeSsh, newHostKey }
