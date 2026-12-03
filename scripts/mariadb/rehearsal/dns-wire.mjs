// Servidor DNS UDP mínimo para ENSAIO (nunca usar em produção): responde a consultas NS e SOA, ou REFUSED / NXDOMAIN / sem resposta.
// handler(name, type) → { rcode?: 0|3|5, ns?: string[], soa?: { mname, rname, serial } } | 'drop'
import dgram from 'node:dgram'

const enc = name => Buffer.concat([...name.replace(/\.$/, '').split('.').filter(Boolean).map(l => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])), Buffer.from([0])])
function parseName(buf, off) { const labels = []; for (;;) { const n = buf[off++]; if (!n) break; labels.push(buf.subarray(off, off + n).toString()); off += n } return { name: labels.join('.').toLowerCase(), off } }

export function dnsServer(port, handler, label = 'dns') {
  const sock = dgram.createSocket('udp4')
  sock.on('message', (msg, rinfo) => {
    try {
      const id = msg.subarray(0, 2), { name, off } = parseName(msg, 12), qtype = msg.readUInt16BE(off)
      const question = msg.subarray(12, off + 4)
      const r = handler(name, qtype === 2 ? 'NS' : qtype === 6 ? 'SOA' : String(qtype), rinfo)
      if (r === 'drop') return
      const answers = []
      if (!r.rcode) {
        if (qtype === 2) for (const n of r.ns ?? []) { const d = enc(n); answers.push(Buffer.concat([Buffer.from([0xc0, 0x0c, 0, 2, 0, 1, 0, 0, 0, 60]), Buffer.from([d.length >> 8, d.length & 255]), d])) }
        if (qtype === 6 && r.soa) {
          const rd = Buffer.concat([enc(r.soa.mname), enc(r.soa.rname), Buffer.alloc(20)]); const o = rd.length - 20
          rd.writeUInt32BE(r.soa.serial ?? 1, o); rd.writeUInt32BE(3600, o + 4); rd.writeUInt32BE(600, o + 8); rd.writeUInt32BE(86400, o + 12); rd.writeUInt32BE(300, o + 16)
          answers.push(Buffer.concat([Buffer.from([0xc0, 0x0c, 0, 6, 0, 1, 0, 0, 0, 60]), Buffer.from([rd.length >> 8, rd.length & 255]), rd]))
        }
      }
      const head = Buffer.alloc(12); id.copy(head, 0); head.writeUInt16BE(0x8400 | (r.rcode ?? 0), 2); head.writeUInt16BE(1, 4); head.writeUInt16BE(answers.length, 6)
      sock.send(Buffer.concat([head, question, ...answers]), rinfo.port, rinfo.address)
    } catch { /* pedido inválido: ignora */ }
  })
  sock.bind(port, '127.0.0.1', () => console.log(`${label} (UDP) em 127.0.0.1:${port}`))
  return sock
}
