// Substituto do Apache/cPanel no ensaio: uma só origem (http://localhost:3200) que encaminha
//   /ws/vps-terminal (WebSocket)  → serviço do terminal (127.0.0.1:3101)
//   tudo o resto                  → aplicação Next (127.0.0.1:3000), acrescentando X-Forwarded-* como o Apache faz.
import http from 'node:http'
import net from 'node:net'
const PORT = Number(process.env.EDGE_PORT || 3200), APP = 3000, TERM = Number(process.env.TERMINAL_PORT || 3101)
// o Apache põe o IP REAL do cliente no X-Forwarded-For: aqui, um endereço de documentação (nunca loopback)
const hdrs = req => ({ ...req.headers, 'x-forwarded-for': '203.0.113.77', 'x-forwarded-proto': 'http', 'x-forwarded-host': req.headers.host })
const server = http.createServer((req, res) => {
  const up = http.request({ host: '127.0.0.1', port: APP, path: req.url, method: req.method, headers: hdrs(req) }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res) })
  up.on('error', () => { res.writeHead(502); res.end() }); req.pipe(up)
})
server.on('upgrade', (req, socket, head) => {
  if (!req.url.startsWith('/ws/vps-terminal')) { socket.destroy(); return }
  const up = net.connect(TERM, '127.0.0.1', () => {
    up.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(hdrs(req)).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`); if (head?.length) up.write(head); socket.pipe(up); up.pipe(socket)
  })
  up.on('error', () => socket.destroy()); socket.on('error', () => up.destroy())
})
server.listen(PORT, '127.0.0.1', () => console.log('edge', PORT))
