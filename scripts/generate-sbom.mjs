import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { root } from './packaging-paths.mjs'

const outputDirectory = resolve(root, 'dist')
const output = resolve(outputDirectory, 'sbom.cdx.json')
await mkdir(outputDirectory, { recursive: true })

const cli = resolve(root, 'node_modules/@cyclonedx/cyclonedx-npm/bin/cyclonedx-npm-cli.js')
await new Promise((resolveRun, reject) => {
  const child = spawn(
    process.execPath,
    [cli, '--output-file', output, '--output-format', 'JSON', '--spec-version', '1.6', '--omit', 'dev'],
    { cwd: root, stdio: 'inherit' },
  )
  child.once('error', reject)
  child.once('exit', (code, signal) => {
    if (code === 0) resolveRun()
    else reject(new Error(`cyclonedx-npm terminó con ${signal ?? `código ${code}`}`))
  })
})

console.log(`SBOM CycloneDX: ${output}`)
