import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { root } from './packaging-paths.mjs'

async function sha256(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

const checksumPath = resolve(root, 'dist/SHA256SUMS')
const lines = (await readFile(checksumPath, 'utf8')).trim().split('\n')
const checksums = new Map()
for (const line of lines) {
  const match = /^([0-9a-f]{64}) {2}([A-Za-z0-9._-]+)$/.exec(line)
  if (!match || checksums.has(match[2])) throw new Error(`línea SHA256 inválida o duplicada: ${line}`)
  checksums.set(match[2], match[1])
}
const appManifest = JSON.parse(await readFile(resolve(root, 'apps/estacion/package.json'), 'utf8'))
const expectedNames = new Set([
  `fi-${appManifest.version}-macos-arm64.dmg`,
  `fi-${appManifest.version}-macos-arm64.zip`,
  'sbom.cdx.json',
  'release-provenance.intoto.json',
])
if (checksums.size !== expectedNames.size || [...expectedNames].some((name) => !checksums.has(name))) {
  throw new Error('SHA256SUMS no contiene exactamente DMG, ZIP, SBOM y provenance')
}
for (const [name, expected] of checksums) {
  const actual = await sha256(resolve(root, 'dist', name))
  if (actual !== expected) throw new Error(`checksum inválido para ${name}`)
}

const provenanceName = 'release-provenance.intoto.json'
const provenance = JSON.parse(await readFile(resolve(root, 'dist', provenanceName), 'utf8'))
if (
  provenance._type !== 'https://in-toto.io/Statement/v1' ||
  provenance.predicateType !== 'https://slsa.dev/provenance/v1'
) {
  throw new Error('provenance no es una declaración in-toto/SLSA v1')
}
for (const subject of provenance.subject ?? []) {
  if (basename(subject.name) !== subject.name || checksums.get(subject.name) !== subject.digest?.sha256) {
    throw new Error(`subject de provenance no coincide con SHA256SUMS: ${subject.name}`)
  }
}
const expectedSubjects = new Set([...expectedNames].filter((name) => name !== provenanceName))
if (
  provenance.subject?.length !== expectedSubjects.size ||
  provenance.subject.some((subject) => !expectedSubjects.has(subject.name))
) {
  throw new Error('provenance no contiene exactamente DMG, ZIP y SBOM')
}
const sbom = JSON.parse(await readFile(resolve(root, 'dist/sbom.cdx.json'), 'utf8'))
if (sbom.bomFormat !== 'CycloneDX' || !String(sbom.specVersion).startsWith('1.')) {
  throw new Error('SBOM CycloneDX inválida')
}
console.log(
  `evidencia release verificada localmente: ${checksums.size} checksums y ${provenance.subject.length} subjects`,
)
