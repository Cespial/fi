import { execFile } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { root } from './packaging-paths.mjs'

const execFileAsync = promisify(execFile)

function required(name) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`notarización DMG bloqueada: falta ${name}`)
  return value
}

const key = required('APPLE_API_KEY')
const keyId = required('APPLE_API_KEY_ID')
const issuer = required('APPLE_API_ISSUER')
const manifest = JSON.parse(await readFile(resolve(root, 'apps/estacion/package.json'), 'utf8'))
const dmg = resolve(root, `dist/fi-${manifest.version}-macos-arm64.dmg`)
await access(dmg)

const { stdout } = await execFileAsync(
  '/usr/bin/xcrun',
  [
    'notarytool',
    'submit',
    dmg,
    '--wait',
    '--key',
    key,
    '--key-id',
    keyId,
    '--issuer',
    issuer,
    '--output-format',
    'json',
  ],
  { timeout: 30 * 60 * 1_000, maxBuffer: 1024 * 1024 },
)
const submission = JSON.parse(stdout)
if (submission.status !== 'Accepted' || typeof submission.id !== 'string') {
  throw new Error(`Apple rechazó el DMG: ${submission.status ?? 'estado ausente'} (${submission.id ?? 'sin id'})`)
}
await execFileAsync('/usr/bin/xcrun', ['stapler', 'staple', dmg], { timeout: 5 * 60 * 1_000 })
await execFileAsync('/usr/bin/xcrun', ['stapler', 'validate', dmg])
console.log(`DMG aceptado y stapled por Apple; submission ${submission.id}`)
