import { spawn } from 'node:child_process'
import { readFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { root } from './packaging-paths.mjs'

if (process.platform !== 'darwin' || process.arch !== 'arm64') {
  throw new Error('release macOS requiere un host Apple Silicon')
}

function run(command, args, options = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd: root, stdio: 'inherit', ...options })
    child.once('error', rejectRun)
    child.once('exit', (code, signal) => {
      if (code === 0) resolveRun()
      else rejectRun(new Error(`${command} terminó con ${signal ?? `código ${code}`}`))
    })
  })
}

const manifest = JSON.parse(await readFile(resolve(root, 'apps/estacion/package.json'), 'utf8'))
const releaseArtifacts = [
  resolve(root, `dist/fi-${manifest.version}-macos-arm64.dmg`),
  resolve(root, `dist/fi-${manifest.version}-macos-arm64.zip`),
  resolve(root, 'dist/SHA256SUMS'),
  resolve(root, 'dist/release-provenance.intoto.json'),
]

const environment = {
  ...process.env,
  CSC_IDENTITY_AUTO_DISCOVERY: 'false',
  ESTACION_RELEASE_STARTED_AT: new Date().toISOString(),
}

await run(process.execPath, [resolve(root, 'scripts/release-macos-preflight.mjs')], { env: environment })
for (const artifact of releaseArtifacts) await rm(artifact, { force: true })
await run('npm', ['run', 'check'], { env: environment })
await run('npm', ['run', 'build'], { env: environment })

const builder = resolve(root, 'node_modules/electron-builder/out/cli/cli.js')
await run(
  process.execPath,
  [builder, '--config', 'electron-builder.release.yml', '--mac', '--arm64', '--publish', 'never'],
  { cwd: resolve(root, 'apps/estacion'), env: environment },
)
await run(process.execPath, [resolve(root, 'scripts/notarize-release-dmg.mjs')], { env: environment })
await run(process.execPath, [resolve(root, 'scripts/inspect-bundle.mjs')], { env: environment })
await run(process.execPath, [resolve(root, 'scripts/smoke-packaged-daemon.mjs')], { env: environment })
await run(process.execPath, [resolve(root, 'scripts/smoke-packaged-gui.mjs')], { env: environment })
await run(process.execPath, [resolve(root, 'scripts/verify-release-macos.mjs')], { env: environment })
await run(process.execPath, [resolve(root, 'scripts/generate-sbom.mjs')], { env: environment })
await run(process.execPath, [resolve(root, 'scripts/release-evidence.mjs')], { env: environment })
await run(process.execPath, [resolve(root, 'scripts/verify-release-evidence.mjs')], { env: environment })

console.log('release macOS arm64 construida y verificada; no se publicó ningún artefacto')
