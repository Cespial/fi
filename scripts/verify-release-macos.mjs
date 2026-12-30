import { execFile } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { findPackagedApp, root } from './packaging-paths.mjs'

const execFileAsync = promisify(execFile)
const identity = process.env.ESTACION_MAC_IDENTITY?.trim()
const teamId = process.env.APPLE_TEAM_ID?.trim()
if (!identity || !teamId) throw new Error('verificación firmada requiere ESTACION_MAC_IDENTITY y APPLE_TEAM_ID')

const manifest = JSON.parse(await readFile(resolve(root, 'apps/estacion/package.json'), 'utf8'))
const app = await findPackagedApp()
const dmg = resolve(root, `dist/fi-${manifest.version}-macos-arm64.dmg`)
const zip = resolve(root, `dist/fi-${manifest.version}-macos-arm64.zip`)
await Promise.all([access(dmg), access(zip)])

await execFileAsync('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=4', app])
const { stderr: details } = await execFileAsync('/usr/bin/codesign', ['--display', '--verbose=4', app])
if (!details.includes(`Authority=${identity}`) || !details.includes(`TeamIdentifier=${teamId}`)) {
  throw new Error('la firma de la aplicación no coincide con la identidad y Team ID esperados')
}
if (!/flags=.*runtime/.test(details)) throw new Error('la firma no declara hardened runtime')

const { stdout: entitlements } = await execFileAsync('/usr/bin/codesign', ['--display', '--entitlements', ':-', app])
if (!entitlements.includes('com.apple.security.cs.allow-jit')) {
  throw new Error('la aplicación firmada no conserva los entitlements de Electron')
}

await execFileAsync('/usr/sbin/spctl', ['--assess', '--type', 'execute', '--verbose=4', app])
await execFileAsync('/usr/bin/xcrun', ['stapler', 'validate', app])
await execFileAsync('/usr/bin/xcrun', ['stapler', 'validate', dmg])
await execFileAsync('/usr/sbin/spctl', [
  '--assess',
  '--type',
  'open',
  '--context',
  'context:primary-signature',
  '--verbose=4',
  dmg,
])

console.log(`release firmada, notarizada, stapled y aceptada por Gatekeeper: ${app}`)
