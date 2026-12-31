import { execFile } from 'node:child_process'
import { lstat, open, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { root } from './packaging-paths.mjs'
import { verifyPreparedRelease } from './release-archive-policy.mjs'

const execFileAsync = promisify(execFile)
const MAX_COMMAND_OUTPUT = 4 * 1024 * 1024
const dist = resolve(root, 'dist')
const stage = resolve(dist, 'mac-arm64')
const app = resolve(stage, 'fi.app')
const entitlements = resolve(root, 'apps/estacion/build/entitlements.mac.plist')
const inheritedEntitlements = resolve(root, 'apps/estacion/build/entitlements.mac.inherit.plist')
const dictadoEntitlements = resolve(root, 'apps/estacion/build/entitlements.dictado.plist')
const dictado = resolve(app, 'Contents/Resources/dictado/fi-dictado')
const MACH_O_MAGICS = new Set([
  'feedface',
  'feedfacf',
  'cefaedfe',
  'cffaedfe',
  'cafebabe',
  'bebafeca',
  'cafebabf',
  'bfbafeca',
])

function required(name) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`firma bloqueada: falta ${name}`)
  return value
}

function assertContained(parent, candidate, label) {
  const path = relative(parent, candidate)
  if (path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path))) return
  throw new Error(`${label} escapó de ${parent}`)
}

async function run(command, args, options = {}) {
  return execFileAsync(command, args, {
    timeout: 10 * 60 * 1_000,
    maxBuffer: MAX_COMMAND_OUTPUT,
    ...options,
  })
}

async function walk(path, files, bundles) {
  const entries = await readdir(path, { withFileTypes: true })
  for (const entry of entries) {
    const child = resolve(path, entry.name)
    assertContained(app, child, 'entrada de la aplicación')
    if (entry.isSymbolicLink()) {
      const target = await realpath(child)
      assertContained(app, target, `symlink ${child}`)
      continue
    }
    if (entry.isDirectory()) {
      if (/\.(?:app|framework|xpc|appex)$/.test(entry.name)) bundles.push(child)
      await walk(child, files, bundles)
      continue
    }
    if (!entry.isFile()) throw new Error(`entrada no regular dentro de la aplicación: ${child}`)
    files.push(child)
  }
}

async function isMachO(path) {
  const handle = await open(path, 'r')
  const header = Buffer.allocUnsafe(4)
  let hasMachOMagic = false
  try {
    const { bytesRead } = await handle.read(header, 0, header.length, 0)
    hasMachOMagic = bytesRead === header.length && MACH_O_MAGICS.has(header.toString('hex'))
  } finally {
    await handle.close()
  }
  if (!hasMachOMagic) return false
  const { stdout } = await run('/usr/bin/file', ['-b', path], { timeout: 30_000 })
  return stdout.includes('Mach-O')
}

async function assertArm64(path) {
  const { stdout } = await run('/usr/bin/lipo', ['-archs', path], { timeout: 30_000 })
  if (stdout.trim() !== 'arm64') throw new Error(`Mach-O no es arm64 puro: ${path} (${stdout.trim()})`)
}

async function sign(path, entitlementPath) {
  await run('/usr/bin/codesign', [
    '--force',
    '--sign',
    identity,
    '--timestamp',
    '--options',
    'runtime',
    '--entitlements',
    entitlementPath,
    path,
  ])
}

async function submit(path, label) {
  const { stdout } = await run(
    '/usr/bin/xcrun',
    [
      'notarytool',
      'submit',
      path,
      '--wait',
      '--key',
      apiKey,
      '--key-id',
      apiKeyId,
      '--issuer',
      apiIssuer,
      '--output-format',
      'json',
    ],
    { timeout: 30 * 60 * 1_000 },
  )
  const result = JSON.parse(stdout)
  if (result.status !== 'Accepted' || typeof result.id !== 'string' || result.id === '') {
    throw new Error(`Apple rechazó ${label}: ${result.status ?? 'sin estado'} (${result.id ?? 'sin id'})`)
  }
  return result.id
}

if (process.platform !== 'darwin' || process.arch !== 'arm64') {
  throw new Error(`firma macOS soportada únicamente en arm64; recibido ${process.platform}/${process.arch}`)
}

const identity = required('ESTACION_MAC_IDENTITY')
const teamId = required('APPLE_TEAM_ID')
const apiKeyInput = required('APPLE_API_KEY')
const apiKeyId = required('APPLE_API_KEY_ID')
const apiIssuer = required('APPLE_API_ISSUER')
const expectedArchiveSha256 = required('EXPECTED_ARCHIVE_SHA256')
const expectedManifestSha256 = required('EXPECTED_PREPARED_MANIFEST_SHA256')
if (
  !/^[A-Z0-9]{10}$/.test(teamId) ||
  !/^Developer ID Application: .+ \([A-Z0-9]{10}\)$/.test(identity) ||
  !identity.endsWith(`(${teamId})`)
) {
  throw new Error('la identidad Developer ID no coincide con APPLE_TEAM_ID')
}
if (
  !/^[A-Z0-9]{10}$/.test(apiKeyId) ||
  !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(apiIssuer)
) {
  throw new Error('APPLE_API_KEY_ID o APPLE_API_ISSUER tienen formato inválido')
}

const manifestInput = process.argv[2]
if (!manifestInput) throw new Error('uso: sign-notarize-release-artifact.mjs <prepared-manifest.json>')
if (!isAbsolute(manifestInput)) throw new Error('el manifest preparado debe usar una ruta absoluta')
const manifestInputStats = await lstat(manifestInput)
if (!manifestInputStats.isFile() || manifestInputStats.isSymbolicLink()) {
  throw new Error('el manifest preparado debe ser regular, no simbólico')
}
const manifestPath = await realpath(manifestInput)
if (manifestPath !== resolve(dist, 'release-archive-manifest.json')) {
  throw new Error('el manifest preparado no está en la ruta confiable esperada')
}
await verifyPreparedRelease({ stage, manifestPath, expectedArchiveSha256, expectedManifestSha256 })

if (!isAbsolute(apiKeyInput)) throw new Error('APPLE_API_KEY debe usar una ruta absoluta')
const apiKey = await realpath(apiKeyInput)
const keyStats = await lstat(apiKeyInput)
if (
  !keyStats.isFile() ||
  keyStats.isSymbolicLink() ||
  (keyStats.mode & 0o077) !== 0 ||
  keyStats.size < 100 ||
  keyStats.size > 64 * 1024 ||
  basename(apiKey) !== `AuthKey_${apiKeyId}.p8`
) {
  throw new Error('APPLE_API_KEY debe ser un P8 regular 0600, acotado y con nombre coherente')
}
if (!(await readFile(apiKey, 'utf8')).slice(0, 128).includes('-----BEGIN PRIVATE KEY-----')) {
  throw new Error('APPLE_API_KEY no parece una clave privada P8')
}

const { stdout: identities } = await run('/usr/bin/security', [
  'find-identity',
  '-v',
  '-p',
  'codesigning',
  ...(process.env.CSC_KEYCHAIN?.trim() ? [process.env.CSC_KEYCHAIN.trim()] : []),
])
if (identities.split('\n').filter((line) => line.includes(`"${identity}"`)).length !== 1) {
  throw new Error(`se esperaba exactamente una identidad instalada para ${identity}`)
}
await run('/usr/bin/xcrun', [
  'notarytool',
  'history',
  '--key',
  apiKey,
  '--key-id',
  apiKeyId,
  '--issuer',
  apiIssuer,
  '--output-format',
  'json',
])

const stageEntries = await readdir(stage)
if (stageEntries.length !== 1 || stageEntries[0] !== 'fi.app') {
  throw new Error('el ZIP unsigned debe contener únicamente fi.app en su raíz')
}
const appStats = await lstat(app)
if (!appStats.isDirectory() || appStats.isSymbolicLink()) throw new Error('el ZIP no contiene fi.app regular')
const canonicalApp = await realpath(app)
if (canonicalApp !== app) throw new Error('fi.app no coincide con su ruta canónica de staging')

const manifest = JSON.parse(await readFile(resolve(root, 'apps/estacion/package.json'), 'utf8'))
const { stdout: packagedVersion } = await run('/usr/bin/plutil', [
  '-extract',
  'CFBundleShortVersionString',
  'raw',
  resolve(app, 'Contents/Info.plist'),
])
if (packagedVersion.trim() !== manifest.version) {
  throw new Error(`versión del artefacto ${packagedVersion.trim()} no coincide con ${manifest.version}`)
}

const files = []
const bundles = []
await walk(app, files, bundles)
const machOFiles = []
for (const file of files) if (await isMachO(file)) machOFiles.push(file)
if (machOFiles.length === 0) throw new Error('el artefacto no contiene ejecutables Mach-O')
if (!machOFiles.includes(resolve(app, 'Contents/MacOS/fi'))) {
  throw new Error('el ejecutable principal fi no es Mach-O')
}
for (const file of machOFiles.sort((left, right) => right.length - left.length)) {
  await assertArm64(file)
  // El único que abre el micrófono, y sin las excepciones que necesita Electron.
  await sign(file, file === dictado ? dictadoEntitlements : inheritedEntitlements)
}
for (const bundle of bundles.sort((left, right) => right.split(sep).length - left.split(sep).length)) {
  await sign(bundle, inheritedEntitlements)
}
await sign(app, entitlements)
await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=4', app])

const notaryZip = resolve(dist, 'fi-notary-upload.zip')
const releaseZip = resolve(dist, `fi-${manifest.version}-macos-arm64.zip`)
const dmg = resolve(dist, `fi-${manifest.version}-macos-arm64.dmg`)
await Promise.all([notaryZip, releaseZip, dmg].map((path) => rm(path, { force: true })))
await run('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, notaryZip])
const appSubmission = await submit(notaryZip, 'la aplicación')
await run('/usr/bin/xcrun', ['stapler', 'staple', app])
await run('/usr/bin/xcrun', ['stapler', 'validate', app])
await run('/usr/sbin/spctl', ['--assess', '--type', 'execute', '--verbose=4', app])
await run('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, releaseZip])

await run('/usr/bin/hdiutil', ['create', '-volname', 'fi', '-srcfolder', stage, '-ov', '-format', 'UDZO', dmg])
await run('/usr/bin/codesign', ['--force', '--sign', identity, '--timestamp', dmg])
const dmgSubmission = await submit(dmg, 'el DMG')
await run('/usr/bin/xcrun', ['stapler', 'staple', dmg])
await run('/usr/bin/xcrun', ['stapler', 'validate', dmg])
await run('/usr/sbin/spctl', [
  '--assess',
  '--type',
  'open',
  '--context',
  'context:primary-signature',
  '--verbose=4',
  dmg,
])
await rm(notaryZip, { force: true })

console.log(
  `release firmada y notarizada sin ejecutar dependencias del candidato; app=${appSubmission}, dmg=${dmgSubmission}`,
)
