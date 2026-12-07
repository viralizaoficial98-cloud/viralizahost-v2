// SONDA DE LEITURA — catálogo de painéis da Hostinger + dados de uma VM (por omissão a 2225125).
//   node --env-file=.env.local scripts/vps/sonda-catalogo-paineis.mjs [--vm=2225125] [--json]
// Garantias (verificáveis no código abaixo):
//  • só faz pedidos HTTP GET, a 3 caminhos fixos (templates, VM, acções da VM); qualquer outro método/caminho lança erro antes de sair da máquina;
//  • o token é lido da base de dados da própria integração (Cloud VPS → Integrações → Hostinger VPS, ou o do Registrador), desencriptado em memória
//    com WHM_ENCRYPTION_KEY, usado só no cabeçalho Authorization e NUNCA impresso;
//  • na base de dados só faz SELECT; não reinstala, não compra licenças, não altera o catálogo nem nenhuma configuração;
//  • a saída é sanitizada: sem token, sem hostname, IP mascarado, sem palavras-passe, sem dados de clientes.
import { createDecipheriv } from 'node:crypto'
import mysql from 'mysql2/promise'

const arg = n => (process.argv.find(a => a.startsWith(`--${n}=`)) ?? '').split('=')[1]
const VM = String(arg('vm') || '2225125').replace(/\D/g, '')
const AS_JSON = process.argv.includes('--json')
const HOSTINGER_API = 'https://developers.hostinger.com'
const PANEL_RE = /cloudpanel|c-panel|cpanel|whm|plesk|cyberpanel|directadmin|webmin|hestia|virtualmin|vestacp|panel/i
if (!/^\d{3,12}$/.test(VM)) { console.error('VM inválida'); process.exit(2) }

function decrypt(v) {
  if (!v || !v.startsWith('enc:')) return v ?? ''
  const hex = process.env.WHM_ENCRYPTION_KEY
  if (!hex || hex.length < 64) throw new Error('WHM_ENCRYPTION_KEY em falta no ambiente (use --env-file=.env.local no servidor)')
  const [, iv, tag, data] = v.split(':')
  const d = createDecipheriv('aes-256-gcm', Buffer.from(hex.slice(0, 64), 'hex'), Buffer.from(iv, 'hex')); d.setAuthTag(Buffer.from(tag, 'hex'))
  return Buffer.concat([d.update(Buffer.from(data, 'hex')), d.final()]).toString('utf8')
}
const maskIp = ip => (ip ? String(ip).replace(/(\d+\.\d+)\.\d+\.\d+/, '$1.x.x') : null)
let gets = 0
const ALLOWED = [/^\/api\/vps\/v1\/templates$/, new RegExp(`^/api/vps/v1/virtual-machines/${VM}$`), new RegExp(`^/api/vps/v1/virtual-machines/${VM}/actions$`)]

const db = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME })
try {
  const [[s]] = await db.query('SELECT mode, api_url, secret_enc, options FROM vps_provider_settings WHERE id = 1')
  if (!s) throw new Error('Integração Hostinger VPS por configurar')
  let token = s.secret_enc ? decrypt(s.secret_enc) : null, tokenFrom = 'integração Hostinger VPS'
  if (!token) { const [[r]] = await db.query("SELECT secret_enc FROM registrar_settings WHERE id = 1 AND provider = 'hostinger'"); token = r?.secret_enc ? decrypt(r.secret_enc) : null; tokenFrom = 'token do Registrador Hostinger' }
  if (!token) throw new Error('Sem token da Hostinger configurado')
  const mode = s.mode === 'live' ? 'live' : 'test'
  const base = (mode === 'live' ? HOSTINGER_API : s.api_url || '').replace(/\/+$/, '')
  if (!base) throw new Error('Sem endereço da API')
  const options = typeof s.options === 'string' ? JSON.parse(s.options) : (s.options ?? {})
  const catalog = Array.isArray(options.images) ? options.images : []

  async function get(path) {
    if (!ALLOWED.some(re => re.test(path))) throw new Error(`Caminho não permitido pela sonda: ${path}`)
    gets++
    const res = await fetch(base + path, { method: 'GET', cache: 'no-store', signal: AbortSignal.timeout(20000), headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } })
    const j = await res.json().catch(() => null)
    return { status: res.status, json: j }
  }
  const list = j => (Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : [])

  const out = { sonda: 'catalogo-paineis', versao: 1, quando: new Date().toISOString(), modo_integracao: mode, token_origem: tokenFrom, vm: String(VM) }
  const t = await get('/api/vps/v1/templates')
  out.catalogo_fornecedor = { http: t.status, total_templates: list(t.json).length }
  const templates = t.status === 200 ? list(t.json) : []

  const v = await get(`/api/vps/v1/virtual-machines/${VM}`)
  const vm = v.status === 200 ? (v.json?.data ?? v.json) : null
  const a = vm ? await get(`/api/vps/v1/virtual-machines/${VM}/actions`) : { status: null, json: null }
  const acts = list(a.json)
  const ramGb = vm?.memory ? Math.round((Number(vm.memory) / 1024) * 10) / 10 : null
  out.vm_fornecedor = vm ? {
    http: v.status, estado: vm.state ?? null, acoes_bloqueadas: vm.actions_lock ?? null, plano: vm.plan ?? null, cpus: vm.cpus ?? null, ram_gb: ramGb, disco_gb: vm.disk ? Math.round(Number(vm.disk) / 1024) : null,
    centro_de_dados: vm.data_center_id ?? null, imagem_actual: vm.template ? { id: vm.template.id, nome: vm.template.name } : null, ipv4: maskIp(vm.ipv4?.[0]?.address), ipv6: vm.ipv6?.length ? 'sim' : 'não',
    acoes_recentes: acts.slice(0, 5).map(x => ({ nome: x.name ?? null, estado: x.state, quando: x.created_at ?? null })), acoes_pendentes: acts.filter(x => ['created', 'sent', 'started', 'delayed'].includes(String(x.state))).length,
  } : { http: v.status, erro: 'VM não obtida (token sem acesso a esta VM, id errado ou VM de outra conta)' }

  const byId = new Map(catalog.map(r => [String(r.id), r]))
  const panels = templates.filter(x => PANEL_RE.test(`${x.name} ${x.description ?? ''}`)).map(x => {
    const c = byId.get(String(x.id))
    const m = /^(.*?)\s+with\s+(.+)$/i.exec(String(x.name))      // «AlmaLinux 9 with cPanel» → SO inferido do nome
    const minRam = c?.minRamGb ?? null
    return {
      familia: /cloudpanel/i.test(x.name) ? 'CloudPanel' : /cpanel|whm/i.test(x.name) ? 'cPanel/WHM' : (String(x.name).match(PANEL_RE)?.[0] ?? 'outro'),
      id: x.id, nome: x.name, descricao: x.description ?? null, documentacao: x.documentation ?? null,
      so_incluido: m ? { valor: m[1], origem: 'inferido do nome do template (a API não tem este campo)' } : { valor: null, origem: 'não indicado pela API' },
      licenca_requisitos_fornecedor: 'NÃO publicados pela API (templates só têm id, nome, descrição, documentação)',
      catalogo_viralizahost: c ? { activo: !!c.enabled, categoria: c.category ?? null, so_incluido: c.includedOs ?? null, licenca: c.license?.type ?? null, licenca_mensal_kz: c.license?.monthlyKz ?? null, licenca_confirmada: c.licenseConfirmed === true, ram_minima_gb: minRam, endereco_acesso: c.accessUrl ? 'definido' : 'por definir', planos: c.plans?.length ? c.plans : 'todos' } : 'sem linha no catálogo (por importar/activar pelo administrador)',
      compatibilidade_com_vm: minRam == null ? 'por validar (RAM mínima não definida pelo administrador)' : ramGb == null ? 'não verificável (RAM da VM desconhecida)' : ramGb >= minRam ? `RAM ok (${ramGb} GB ≥ ${minRam} GB, mínimo definido pelo administrador)` : `RAM insuficiente (${ramGb} GB < ${minRam} GB)`,
      precisa_validacao_administrativa: [
        ...(c ? [] : ['importar/activar a imagem no catálogo']), ...(c?.licenseConfirmed === true ? [] : ['confirmar licença/requisitos']), ...(minRam == null ? ['definir RAM mínima'] : []),
        ...(c?.accessUrl ? [] : ['definir endereço/porta de acesso do painel']), 'confirmar SO incluído e compatibilidade com o plano',
      ],
    }
  })
  out.paineis_encontrados = panels
  out.resumo = {
    cloudpanel: panels.filter(p => p.familia === 'CloudPanel').map(p => `${p.id} ${p.nome}`), cpanel_whm: panels.filter(p => p.familia === 'cPanel/WHM').map(p => `${p.id} ${p.nome}`),
    outros_paineis: panels.filter(p => !['CloudPanel', 'cPanel/WHM'].includes(p.familia)).map(p => `${p.id} ${p.nome}`),
    nota_cloudpanel_cpanel: ['CloudPanel', 'cPanel/WHM'].map(f => (panels.some(p => p.familia === f) ? null : `${f}: NENHUM template com este nome no catálogo devolvido pelo fornecedor`)).filter(Boolean),
  }
  out.so_disponiveis_fornecedor = templates.filter(x => !PANEL_RE.test(`${x.name} ${x.description ?? ''}`)).map(x => `${x.id} ${x.name}`)
  out.origem_dos_dados = {
    do_fornecedor: ['ids, nomes, descrições e documentação dos templates', 'estado, recursos, imagem actual e acções da VM'],
    da_base_de_dados_viralizahost: ['linhas do catálogo (activo, categoria, SO incluído, licença, licença confirmada, RAM mínima, endereço de acesso)'],
    inferido: ['SO incluído (a partir de «X with Y» no nome)'],
    precisa_validacao_administrativa: ['licença exigida e custo', 'requisitos mínimos oficiais de cada painel', 'compatibilidade painel × plano × localização', 'endereço/porta de acesso do painel', 'categorização correcta (a API não classifica)'],
  }
  out.garantias = { pedidos_get: gets, outros_metodos: 0, escritas_na_base_de_dados: 0, reinstalacoes: 0, compras: 0 }

  if (AS_JSON) console.log(JSON.stringify(out, null, 2))
  else {
    console.log(`SONDA DE LEITURA — ${out.quando}\nIntegração: modo ${mode}${mode !== 'live' ? '  ⚠ NÃO é a API real (modo de ensaio)' : ''}; token: ${tokenFrom} (não impresso)\n`)
    console.log(`Catálogo do fornecedor: HTTP ${t.status}, ${out.catalogo_fornecedor.total_templates} templates`)
    console.log(`VM ${VM}:`, JSON.stringify(out.vm_fornecedor))
    console.log(`\nResumo — CloudPanel: ${out.resumo.cloudpanel.join('; ') || 'nenhum'} | cPanel/WHM: ${out.resumo.cpanel_whm.join('; ') || 'nenhum'} | outros painéis: ${out.resumo.outros_paineis.join('; ') || 'nenhum'}`)
    for (const p of panels) console.log(`\n• [${p.familia}] ${p.id} «${p.nome}»\n  SO incluído: ${p.so_incluido.valor ?? '—'} (${p.so_incluido.origem})\n  Licença/requisitos (fornecedor): ${p.licenca_requisitos_fornecedor}\n  Catálogo ViralizaHost: ${JSON.stringify(p.catalogo_viralizahost)}\n  Compatibilidade com a VM: ${p.compatibilidade_com_vm}\n  Validação administrativa: ${p.precisa_validacao_administrativa.join('; ')}`)
    console.log(`\nSistemas operativos no fornecedor: ${out.so_disponiveis_fornecedor.join(' | ')}`)
    console.log(`\nGarantias: ${gets} pedidos GET, 0 escritas, 0 reinstalações, 0 compras.\nOrigem: FORNECEDOR = ids/nomes/descrições/documentação dos templates e dados da VM; ADMIN/BD = linhas do catálogo; PRECISA VALIDAÇÃO = licença, requisitos, compatibilidade, acesso.`)
  }
} finally { await db.end() }
