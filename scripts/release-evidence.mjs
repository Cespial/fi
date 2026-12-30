import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { root } from './packaging-paths.mjs'

const execFileAsync = promisify(execFile)
const manifest = JSON.parse(await readFile(resolve(root, 'apps/estacion/package.json'), 'utf8'))
const artifacts = [
  resolve(root, `dist/fi-${manifest.version}-macos-arm64.dmg`),
  resolve(root, `dist/fi-${manifest.version}-macos-arm64.zip`),
  resolve(root, 'dist/sbom.cdx.json'),
]

async function sha256(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

const subjects = []
for (const path of artifacts) subjects.push({ name: basename(path), digest: { sha256: await sha256(path) } })
const commit = (await execFileAsync('/usr/bin/git', ['-C', root, 'rev-parse', 'HEAD'])).stdout.trim()
const repository =
  process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}`
    : (await execFileAsync('/usr/bin/git', ['-C', root, 'remote', 'get-url', 'origin'])).stdout.trim()
const provenance = {
  _type: 'https://in-toto.io/Statement/v1',
  subject: subjects,
  predicateType: 'https://slsa.dev/provenance/v1',
  predicate: {
    buildDefinition: {
      buildType: `${repository.replace(/\.git$/, '')}/.github/workflows/release-macos.yml@v1`,
      externalParameters: { version: manifest.version, architecture: 'arm64', publish: false },
      internalParameters: { node: process.version, electronBuilder: '26.15.3' },
      resolvedDependencies: [{ uri: `git+${repository}`, digest: { gitCommit: commit } }],
    },
    runDetails: {
      builder: { id: process.env.GITHUB_WORKFLOW_REF ?? 'local:release-macos.mjs' },
      metadata: {
        invocationId: process.env.GITHUB_RUN_ID ?? `local-${process.pid}`,
        startedOn: process.env.ESTACION_RELEASE_STARTED_AT ?? null,
        finishedOn: new Date().toISOString(),
      },
    },
  },
}
const provenancePath = resolve(root, 'dist/release-provenance.intoto.json')
await writeFile(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`, { mode: 0o600 })
const checksumEntries = [
  ...subjects,
  { name: basename(provenancePath), digest: { sha256: await sha256(provenancePath) } },
]
await writeFile(
  resolve(root, 'dist/SHA256SUMS'),
  `${checksumEntries.map((subject) => `${subject.digest.sha256}  ${subject.name}`).join('\n')}\n`,
  { mode: 0o600 },
)
console.log('evidencia local: SHA256SUMS, CycloneDX SBOM y provenance in-toto')
