#!/usr/bin/env node
// Comprueba que los perfiles que distribuye Digital Nexo siguen sin ningun servicio de DeepSeek.
//
// Compone cada perfil con `dsh --profile <p> --dump-default-config` y falla si:
// (el de escritorio, que solo crea la aplicacion Electron, se compone con sus mismos
// paquetes de perfil, `dsh-base`, `dsh-web-app` y el paquete privado `dsh-desktop-host`)
//   - una fila que la capa Digital Nexo desactiva vuelve a estar activa o ya no existe
//     (el proyecto original la renombro: hay que actualizar `digitalnexo.patch.yml`);
//   - aparece activa una fila de DeepSeek, telemetria, analitica o comentarios que no
//     este en la lista de permitidas de abajo;
//   - el perfil web pierde la marca, el modelo por defecto vuelve a ser de DeepSeek,
//     o la busqueda web deja de ocultarse cuando no hay proveedor;
//   - la composicion escribe avisos (un parche que no encuentra su fila).
// Ademas compara las filas con `digitalnexo/composition-baseline.json` y lista las
// que entran o salen, para revisarlas, y avisa cuando el original cambia la
// configuracion de una fila que la capa reemplaza entera (un parche sustituye toda la
// `config` de su fila: un campo nuevo del original se perderia sin avisar).
// `--write` regenera esa referencia.
//
// Uso:  node digitalnexo/tools/check-composition.mjs [--write]

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const write = process.argv.includes('--write')
const PROFILES = ['web', 'headless', 'acp', 'sdk', 'sdk-minimal', 'desktop']
const LAYERS = [
  ...['base', 'web-app', 'acp-app', 'sdk-minimal'].map((b) => `packages/bundle/${b}/digitalnexo.patch.yml`),
  'apps/desktop-host/digitalnexo.patch.yml',
]
// La orden `dsh` reserva el nombre `desktop` a la aplicacion Electron: se compone con otro nombre.
const DESKTOP_PROFILE = 'dn-desktop'
const DESKTOP_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-desktop-host']
const BASELINE = join(root, 'digitalnexo', 'composition-baseline.json')
const SUSPECT = /deepseek|account|otel|telemetry|analytics|feedback/
// Filas activas cuyo nombre coincide con SUSPECT pero no hablan con DeepSeek. Cada una con su motivo.
const ALLOWED = new Map(Object.entries(JSON.parse(readFileSync(join(root, 'digitalnexo', 'tools', 'allowed-rows.json'), 'utf8'))))

/** Filas (`- id:` a cualquier profundidad) del volcado, con su estado y su configuracion en texto. */
function rows(dump) {
  const found = []
  let current = null
  for (const line of dump.split('\n')) {
    const start = /^(\s*)- id: (\S+)\s*$/.exec(line)
    if (start) {
      current = { id: start[2].replaceAll("'", ''), indent: start[1].length, name: '', state: 'activa', body: '' }
      found.push(current)
      continue
    }
    if (!current) continue
    const field = new RegExp(`^ {${current.indent + 2}}(name|disabled): (.*)$`).exec(line)
    if (field?.[1] === 'name') current.name = field[2].replaceAll("'", '')
    else if (field?.[1] === 'disabled') current.state = field[2].trim() === 'true' ? 'desactivada' : field[2].trim() === 'false' ? 'activa' : 'condicional'
    else current.body += `${line}\n`
  }
  return found
}

const mustBeOff = new Set()
for (const layer of LAYERS) {
  const text = readFileSync(join(root, layer), 'utf8')
  for (const m of text.matchAll(/^- id: (\S+)\n {2}disabled: true$/gm)) mustBeOff.add(m[1])
}

/** La `config` que el original da a una fila en un `cordis.patch.yml`, sin comentarios ni lineas vacias. */
function originalConfig(text, id) {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => new RegExp(`^\\s*- id: ${id}\\s*$`).test(line))
  if (start < 0) return null
  const indent = lines[start].indexOf('-') + 2
  const body = []
  let inside = false
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    const depth = line.length - line.trimStart().length
    if (depth < indent) break
    if (depth === indent) { inside = line.trim() === 'config:'; continue }
    if (inside) body.push(line.slice(indent + 2))
  }
  return body.join('\n')
}

const overridden = {}
for (const layer of LAYERS) {
  const bundle = dirname(layer)
  for (const match of readFileSync(join(root, layer), 'utf8').matchAll(/^- id: (\S+)\n(?: {2}(?!config:).*\n)*? {2}config:\n/gm)) {
    overridden[`${bundle}: ${match[1]}`] = originalConfig(readFileSync(join(root, bundle, 'cordis.patch.yml'), 'utf8'), match[1]) ?? '(el original ya no define esta fila aqui)'
  }
}

const problems = []
const notes = []
const seenOff = new Set()
const snapshot = {}
const home = mkdtempSync(join(tmpdir(), 'dn-composition-'))
/** Perfil de escritorio como lo crea la aplicacion, con el paquete privado del Host enlazado desde el repositorio. */
function desktopProfile(dshHome) {
  const dir = join(dshHome, 'profiles', DESKTOP_PROFILE)
  mkdirSync(join(dir, 'node_modules', '@deepseek-ai'), { recursive: true })
  symlinkSync(join(root, 'apps', 'desktop-host'), join(dir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host'), 'dir')
  const version = JSON.parse(readFileSync(join(root, 'apps', 'desktop-host', 'package.json'), 'utf8')).version
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name: `dsh-profile-${DESKTOP_PROFILE}`, private: true, version: '0.0.0',
    dependencies: { '@deepseek-ai/dsh-desktop-host': version }, dsh: { profile: { bundles: DESKTOP_BUNDLES } },
  }, null, 2)}\n`)
  return ['--profile', DESKTOP_PROFILE, '--dump-config']
}

for (const profile of PROFILES) {
  const dshHome = join(home, profile)
  const args = profile === 'desktop' ? desktopProfile(dshHome) : ['--profile', profile, '--dump-default-config']
  const run = spawnSync(process.execPath, ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, DSH_HOME: dshHome }, maxBuffer: 64 * 1024 * 1024,
  })
  if (run.status !== 0) { problems.push(`${profile}: no se pudo componer (salida ${run.status}): ${run.stderr.trim().split('\n').at(-1)}`); continue }
  if (run.stderr.trim()) problems.push(`${profile}: la composicion escribio avisos:\n${run.stderr.trim()}`)
  const list = rows(run.stdout)
  snapshot[profile] = list.map((r) => `${r.id}  ${r.name}  ${r.state}`).sort()
  for (const row of list) {
    if (mustBeOff.has(row.id)) {
      seenOff.add(row.id)
      if (row.state !== 'desactivada') problems.push(`${profile}: la fila "${row.id}" deberia estar desactivada y esta ${row.state}`)
    }
    else if (row.state !== 'desactivada' && SUSPECT.test(`${row.id} ${row.name.replace(/^@[^/]+\//, '')}`) && !ALLOWED.has(row.id)) {
      problems.push(`${profile}: fila sospechosa ${row.state}: "${row.id}" (${row.name}). Desactivarla en digitalnexo.patch.yml o justificarla en digitalnexo/tools/allowed-rows.json`)
    }
  }
  const model = list.find((r) => r.id === 'agent-default-model')
  if (model && /provider: deepseek/.test(model.body)) problems.push(`${profile}: el modelo por defecto vuelve a apuntar a DeepSeek`)
  if (profile === 'desktop' && list.find((r) => r.id === 'remote-config')?.state !== 'desactivada') problems.push('desktop: la fila remote-config (configuracion remota de DeepSeek) no esta desactivada')
  if (profile === 'web' || profile === 'desktop') {
    if (list.find((r) => r.id === 'ui-brand-digitalnexo')?.state !== 'activa') problems.push(`${profile}: falta la fila de marca ui-brand-digitalnexo`)
    if (!/readyRequiresProvider: true/.test(list.find((r) => r.id === 'web')?.body ?? '')) problems.push(`${profile}: la fila "web" ha perdido readyRequiresProvider: true`)
  }
}
rmSync(home, { recursive: true, force: true })
for (const id of mustBeOff) if (!seenOff.has(id)) problems.push(`la fila "${id}" que desactiva la capa Digital Nexo ya no existe en ningun perfil (renombrada o eliminada en el original)`)

if (write) writeFileSync(BASELINE, `${JSON.stringify({ ...snapshot, configuracionOriginal: overridden }, null, 1)}\n`)
else if (existsSync(BASELINE)) {
  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'))
  for (const [row, config] of Object.entries(overridden)) {
    const before = baseline.configuracionOriginal?.[row]
    if (before !== undefined && before !== config) notes.push(`! ${row}: el original cambio la configuracion de una fila que la capa reemplaza. Antes:\n${before.replace(/^/gm, '      ')}\n    Ahora:\n${config.replace(/^/gm, '      ')}\n    Revisar si la capa debe conservar algo de lo nuevo.`)
  }
  for (const profile of PROFILES) {
    const before = new Set(baseline[profile] ?? [])
    const after = new Set(snapshot[profile] ?? [])
    for (const row of after) if (!before.has(row)) notes.push(`+ ${profile}: ${row}`)
    for (const row of before) if (!after.has(row)) notes.push(`- ${profile}: ${row}`)
  }
}

if (notes.length) console.log(`Cambios de composicion respecto a la referencia (${notes.length}):\n${notes.join('\n')}\n`)
if (problems.length) {
  console.error(`COMPOSICION INCORRECTA (${problems.length}):\n${problems.map((p) => `  - ${p}`).join('\n')}`)
  process.exit(1)
}
console.log(`Composicion correcta: ${PROFILES.map((p) => `${p} ${snapshot[p].length} filas`).join(', ')}; ${mustBeOff.size} filas de DeepSeek desactivadas.${write ? ' Referencia regenerada.' : ''}`)
