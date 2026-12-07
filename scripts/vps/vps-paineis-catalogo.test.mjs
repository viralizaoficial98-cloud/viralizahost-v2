// IDs reais dos painéis (confirmados pela sonda de leitura em produção) e protecção contra confusão de IDs.
//   node --test scripts/vps/vps-paineis-catalogo.test.mjs
// Nota: nomes dos templates usados abaixo são os do simulador (a sonda só confirmou os IDs 1096 e 1126); o 1220 é o Nextcloud real.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTs } from '../registrar/load-ts.mjs'

const { classifyTemplate, normalizeRow, panelFamily } = await loadTs('src/lib/vps/install-shared.ts')
const CATALOGO = [
  { id: 1096, name: 'Ubuntu 24.04 with CloudPanel' },       // CloudPanel (ID real)
  { id: 1126, name: 'AlmaLinux 9 with cPanel & WHM' },      // cPanel/WHM (ID real)
  { id: 1220, name: 'Ubuntu 24.04 with Nextcloud' },        // Nextcloud (ID real): aplicação, NÃO painel
]

test('1096 → CloudPanel e 1126 → cPanel/WHM são painéis', () => {
  assert.equal(classifyTemplate(CATALOGO[0].name).category, 'panel')
  assert.equal(classifyTemplate(CATALOGO[1].name).category, 'panel')
  assert.equal(panelFamily(CATALOGO[0].name), 'CloudPanel')
  assert.equal(panelFamily(CATALOGO[1].name), 'cPanel/WHM')
})

test('1220 (Nextcloud) nunca é classificado nem reconhecido como CloudPanel', () => {
  const c = classifyTemplate(CATALOGO[2].name)
  assert.notEqual(c.category, 'panel')
  assert.equal(panelFamily(CATALOGO[2].name), null)
  assert.notEqual(panelFamily(CATALOGO[2].name), panelFamily(CATALOGO[0].name))
  const row = normalizeRow({ id: '1220', label: CATALOGO[2].name, enabled: false })
  assert.notEqual(row.category, 'panel')
  assert.match(String(row.name), /nextcloud/i)
})

test('linhas importadas ficam desactivadas e com licença por confirmar', () => {
  for (const t of CATALOGO) {
    const row = normalizeRow({ id: String(t.id), label: t.name, enabled: false })
    assert.equal(row.enabled, false)
    assert.equal(row.licenseConfirmed, false)
  }
})

test('a família do nome real tem de coincidir com a do painel mapeado', () => {
  // Cenário do erro: o ID 1220 mapeado como «CloudPanel» no catálogo, mas o fornecedor chama-lhe Nextcloud
  const mapeado = panelFamily('CloudPanel'), noFornecedor = panelFamily('Ubuntu 24.04 with Nextcloud')
  assert.equal(mapeado, 'CloudPanel')
  assert.notEqual(noFornecedor, mapeado)
})
