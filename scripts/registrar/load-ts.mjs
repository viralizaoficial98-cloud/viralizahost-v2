// Carrega um módulo TypeScript SEM dependências de servidor (ex.: src/lib/registrar/hostinger-catalog.ts)
// para os testes e consultas em Node, transpilando-o com o typescript do projecto.
import ts from 'typescript'
import { readFile, writeFile, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
export async function loadTs(relPath) {
  const dir = await mkdtemp(join(tmpdir(), 'vh-ts-'))
  const seen = new Map()
  // transpila o módulo e, recursivamente, os irmãos importados por caminho relativo (./x)
  async function emit(rel) {
    if (seen.has(rel)) return seen.get(rel)
    const name = rel.replace(/[^a-z0-9]+/gi, '_') + '.mjs'
    seen.set(rel, name)
    const src = await readFile(join(ROOT, rel), 'utf8')
    let out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
    for (const m of [...out.matchAll(/from\s+['"](\.\/[^'"]+)['"]/g)]) {
      const sibling = join(dirname(rel), m[1].replace(/^\.\//, '') + '.ts')
      out = out.replace(m[0], `from './${await emit(sibling)}'`)
    }
    await writeFile(join(dir, name), out)
    return name
  }
  const main = await emit(relPath)
  return import(pathToFileURL(join(dir, main)).href)
}
