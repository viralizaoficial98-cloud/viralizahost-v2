// Mostra a impressão digital da chave de host que um servidor SSH APRESENTA (sem autenticar, sem enviar credenciais).
//   node scripts/vps/hostkey-scan.mjs <ip> [porta]
// ATENÇÃO: isto NÃO valida nada. A impressão digital obtida por rede só serve para COMPARAR com a obtida por um canal independente
// (consola do hPanel: ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub). Só depois de coincidirem se regista no painel.
import { Client } from 'ssh2'
const [host, port = '22'] = process.argv.slice(2)
if (!host) { console.error('uso: node scripts/vps/hostkey-scan.mjs <ip> [porta]'); process.exit(2) }
const c = new Client()
let done = false
c.on('error', e => { if (!done) { console.error('erro:', e.level ?? '', e.message); process.exit(1) } })
c.connect({ host, port: Number(port), username: 'hostkey-scan', readyTimeout: 10000, hostHash: 'sha256', tryKeyboard: false,
  hostVerifier: hash => { done = true; process.stdout.write(`SHA256:${Buffer.from(hash, 'hex').toString('base64').replace(/=+$/, '')}\n`, () => { console.error('(algoritmo negociado: o preferido pelo cliente, normalmente ssh-ed25519)'); process.exit(0) }); return false } })
