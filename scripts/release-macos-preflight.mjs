import { execFile } from 'node:child_process'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { root } from './packaging-paths.mjs'

const execFileAsync = promisify(execFile)
const configOnly = process.argv.includes('--config-only')

function required(name) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`release bloqueada: falta ${name}`)
  return value
}

if (process.platform !== 'darwin' || process.arch !== 'arm64') {
  throw new Error(`release soportada únicamente desde macOS arm64; recibido ${process.platform}/${process.arch}`)
}

const appManifest = JSON.parse(await readFile(resolve(root, 'apps/estacion/package.json'), 'utf8'))
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(appManifest.version)) {
  throw new Error(`versión de aplicación no publicable: ${appManifest.version}`)
}
const releaseTag =
  process.env.ESTACION_RELEASE_TAG?.trim() ||
  (process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : undefined)
if (releaseTag !== undefined && releaseTag !== `v${appManifest.version}`) {
  throw new Error(`el tag ${releaseTag} no coincide con v${appManifest.version}`)
}
if (process.env.GITHUB_ACTIONS === 'true' && releaseTag === undefined) {
  throw new Error('el workflow de release necesita un tag verificado e inmutable')
}
if (process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch') {
  throw new Error('el workflow de release solo admite workflow_dispatch desde main')
}

const baseConfigPath = resolve(root, 'apps/estacion/electron-builder.yml')
const releaseConfigPath = resolve(root, 'apps/estacion/electron-builder.release.yml')
const [baseConfig, releaseConfig, releaseWorkflow, signerSource, archivePolicySource] = await Promise.all([
  readFile(baseConfigPath, 'utf8'),
  readFile(releaseConfigPath, 'utf8'),
  readFile(resolve(root, '.github/workflows/release-macos.yml'), 'utf8'),
  readFile(resolve(root, 'scripts/sign-notarize-release-artifact.mjs'), 'utf8'),
  readFile(resolve(root, 'scripts/release-archive-policy.mjs'), 'utf8'),
])
const [{ getConfig, validateConfiguration }, { DebugLogger }] = await Promise.all([
  import(pathToFileURL(resolve(root, 'node_modules/app-builder-lib/out/util/config/config.js')).href),
  import('builder-util'),
])
const effectiveConfig = await getConfig(resolve(root, 'apps/estacion'), releaseConfigPath, null)
await validateConfiguration(effectiveConfig, new DebugLogger(false))
const effectiveTargets = effectiveConfig.mac?.target ?? []
const targetNames = new Set(effectiveTargets.map((target) => (typeof target === 'string' ? target : target.target)))
if (
  effectiveConfig.mac?.hardenedRuntime !== true ||
  effectiveConfig.mac?.notarize !== true ||
  effectiveConfig.dmg?.sign !== true ||
  !targetNames.has('dmg') ||
  !targetNames.has('zip')
) {
  throw new Error('la configuración efectiva no conserva firma, notarización, hardened runtime y DMG+ZIP')
}
for (const [condition, message] of [
  [baseConfig.includes('identity: null'), 'la configuración de desarrollo debe permanecer unsigned'],
  [baseConfig.includes('notarize: false'), 'la configuración de desarrollo debe desactivar notarización'],
  [releaseConfig.includes('identity: ${env.ESTACION_MAC_IDENTITY}'), 'release debe fijar una identidad explícita'],
  [releaseConfig.includes('hardenedRuntime: true'), 'release debe activar hardened runtime'],
  [releaseConfig.includes('notarize: true'), 'release debe exigir notarización'],
  [releaseConfig.includes('entitlements: build/entitlements.mac.plist'), 'faltan entitlements principales'],
  [
    releaseConfig.includes('entitlementsInherit: build/entitlements.mac.inherit.plist'),
    'faltan entitlements heredados',
  ],
  [releaseConfig.includes('sign: build/firmar.mjs'), 'release debe firmar fi-dictado con sus propios permisos'],
  [
    signerSource.includes('file === dictado ? dictadoEntitlements : inheritedEntitlements'),
    'el signer debe firmar fi-dictado con sus propios permisos',
  ],
  [releaseConfig.includes('publish: null'), 'release no debe publicar automáticamente'],
]) {
  if (!condition) throw new Error(`configuración release inválida: ${message}`)
}
const verifyJobIndex = releaseWorkflow.indexOf('\n  verify-release-source:')
const buildJobIndex = releaseWorkflow.indexOf('\n  build-release-candidate:')
const signerJobIndex = releaseWorkflow.indexOf('\n  build-sign-notarize:')
const buildJob =
  buildJobIndex >= 0 && signerJobIndex > buildJobIndex ? releaseWorkflow.slice(buildJobIndex, signerJobIndex) : ''
const signerJob = signerJobIndex >= 0 ? releaseWorkflow.slice(signerJobIndex) : ''
const sourceGateIndex = releaseWorkflow.indexOf('node policy/scripts/verify-release-source.mjs candidate')
const downloadIndex = signerJob.indexOf('Download immutable unsigned candidate')
const digestIndex = signerJob.indexOf('Verify downloaded candidate shape and digest')
const prepareIndex = signerJob.indexOf('Validate, safely extract and fingerprint unsigned candidate')
const credentialImportIndex = signerJob.indexOf('Import credentials, sign, notarize and verify with trusted policy')
const signerBeforeCredentials = credentialImportIndex >= 0 ? signerJob.slice(0, credentialImportIndex) : signerJob
for (const [condition, message] of [
  [releaseWorkflow.includes('environment: macos-release'), 'release requiere el environment protegido macos-release'],
  [releaseWorkflow.includes('workflow_dispatch:'), 'release privilegiada debe iniciarse desde la policy de main'],
  [releaseWorkflow.includes("github.ref == 'refs/heads/main'"), 'release debe bloquear refs distintas de main'],
  [releaseWorkflow.includes('permissions:\n  contents: read'), 'permisos globales deben ser solo lectura'],
  [releaseWorkflow.includes('path: policy'), 'release debe separar policy confiable y candidato'],
  [releaseWorkflow.includes('path: candidate'), 'release debe verificar el tag en un checkout candidato aislado'],
  [releaseWorkflow.includes('fetch-depth: 0'), 'release requiere historial completo para verificar el tag'],
  [
    releaseWorkflow.includes('ESTACION_RELEASE_SIGNER_FINGERPRINT: ${{ vars.RELEASE_SIGNER_GPG_FINGERPRINT }}'),
    'release requiere un fingerprint público configurado fuera del tag',
  ],
  [
    releaseWorkflow.includes(
      'ESTACION_RELEASE_SIGNER_PUBLIC_KEY_BASE64: ${{ vars.RELEASE_SIGNER_GPG_PUBLIC_KEY_BASE64 }}',
    ),
    'release requiere una clave pública configurada fuera del tag',
  ],
  [sourceGateIndex >= 0, 'release debe verificar source y tag antes de usar secretos'],
  [
    verifyJobIndex >= 0 && verifyJobIndex < buildJobIndex && buildJobIndex < signerJobIndex,
    'release debe separar verificación, build sin secretos y firma en runners sucesivos',
  ],
  [
    buildJob.includes('npm ci') &&
      buildJob.includes('npm run check') &&
      buildJob.includes('npm run test:e2e:electron') &&
      buildJob.includes('npm run package:archive') &&
      buildJob.includes('npm run sbom'),
    'el job sin secretos debe instalar, verificar, ejecutar E2E, empaquetar y generar SBOM',
  ],
  [
    !buildJob.includes('environment:') && !buildJob.includes('${{ secrets.'),
    'el build no debe acceder a environment ni secretos',
  ],
  [
    signerJob.includes('needs: [verify-release-source, build-release-candidate]') &&
      signerJob.includes('environment: macos-release'),
    'la firma protegida debe depender del candidato construido sin secretos',
  ],
  [
    signerJob.includes('actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c # v8.0.1'),
    'download-artifact debe estar fijado al commit oficial auditado',
  ],
  [
    downloadIndex >= 0 &&
      digestIndex > downloadIndex &&
      prepareIndex > digestIndex &&
      credentialImportIndex > prepareIndex,
    'descarga, digest y extracción validada deben preceder a las credenciales',
  ],
  [
    !signerBeforeCredentials.includes('${{ secrets.'),
    'ningún secreto puede exponerse durante descarga, validación o extracción',
  ],
  [
    !signerJob.includes('npm ci') &&
      !signerJob.includes('npm run ') &&
      !signerJob.includes('path: candidate') &&
      !signerJob.includes('$GITHUB_ENV'),
    'el runner de firma no debe instalar ni ejecutar código del candidato o persistir secretos entre pasos',
  ],
  [
    signerJob.includes('node policy/scripts/sign-notarize-release-artifact.mjs') &&
      signerJob.includes('node policy/scripts/prepare-release-artifact.mjs') &&
      signerJob.includes('node policy/scripts/verify-release-macos.mjs') &&
      signerJob.includes('node policy/scripts/release-evidence.mjs') &&
      signerJob.includes('node policy/scripts/verify-release-evidence.mjs'),
    'el runner privilegiado debe usar exclusivamente la policy confiable para firmar y verificar',
  ],
  [
    !signerSource.includes("['-x', '-k'") &&
      signerSource.includes('verifyPreparedRelease') &&
      signerSource.includes('EXPECTED_PREPARED_MANIFEST_SHA256') &&
      archivePolicySource.includes('validateReleaseArchive') &&
      archivePolicySource.includes("['-x', '-k', privateArchive, stage]"),
    'el signer no debe extraer el ZIP; solo la policy previa a credenciales puede hacerlo',
  ],
]) {
  if (!condition) throw new Error(`política workflow inválida: ${message}`)
}
const MICROFONO = 'com.apple.security.device.audio-input'
const permisos = {}
for (const plist of ['entitlements.mac.plist', 'entitlements.mac.inherit.plist', 'entitlements.dictado.plist']) {
  const path = resolve(root, 'apps/estacion/build', plist)
  const { stdout } = await execFileAsync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path])
  permisos[plist] = Object.keys(JSON.parse(stdout))
}
if (permisos['entitlements.mac.inherit.plist'].includes(MICROFONO)) {
  throw new Error('los ayudantes de Electron y los binarios incluidos no pueden llevar el permiso de micrófono')
}
if (permisos['entitlements.dictado.plist'].join() !== MICROFONO) {
  throw new Error('fi-dictado debe llevar el permiso de micrófono y ningún otro')
}
if (!permisos['entitlements.mac.plist'].includes(MICROFONO)) {
  throw new Error('el proceso principal pide el micrófono: sin su permiso, macOS lo terminaría')
}

if (configOnly) {
  console.log(`configuración release válida para fi ${appManifest.version}; no se inspeccionaron credenciales`)
  process.exit(0)
}

const identity = required('ESTACION_MAC_IDENTITY')
const teamId = required('APPLE_TEAM_ID')
const keyPathInput = required('APPLE_API_KEY')
const keyId = required('APPLE_API_KEY_ID')
const issuer = required('APPLE_API_ISSUER')
if (!/^Developer ID Application: .+ \([A-Z0-9]{10}\)$/.test(identity)) {
  throw new Error('ESTACION_MAC_IDENTITY debe ser una identidad Developer ID Application completa')
}
if (!/^[A-Z0-9]{10}$/.test(teamId) || !identity.endsWith(`(${teamId})`)) {
  throw new Error('APPLE_TEAM_ID no coincide con el Team ID de ESTACION_MAC_IDENTITY')
}
if (!/^[A-Z0-9]{10}$/.test(keyId) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(issuer)) {
  throw new Error('APPLE_API_KEY_ID o APPLE_API_ISSUER tienen formato inválido')
}
for (const conflicting of ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_KEYCHAIN', 'APPLE_KEYCHAIN_PROFILE']) {
  if (process.env[conflicting]?.trim()) {
    throw new Error(`credenciales de notarización ambiguas: ${conflicting} no se admite junto al API key`)
  }
}

if (!isAbsolute(keyPathInput)) throw new Error('APPLE_API_KEY debe usar una ruta absoluta')
const keyPath = await realpath(keyPathInput)
const keyStat = await lstat(keyPathInput)
if (!keyStat.isFile() || keyStat.isSymbolicLink() || keyStat.size < 100 || keyStat.size > 64 * 1024) {
  throw new Error('APPLE_API_KEY debe ser un archivo P8 regular, no simbólico y acotado')
}
if ((keyStat.mode & 0o077) !== 0) throw new Error('APPLE_API_KEY debe tener permisos 0600')
if (!keyPath.endsWith(`AuthKey_${keyId}.p8`)) {
  throw new Error(`APPLE_API_KEY debe llamarse AuthKey_${keyId}.p8`)
}
const keyHeader = (await readFile(keyPath, 'utf8')).slice(0, 128)
if (!keyHeader.includes('-----BEGIN PRIVATE KEY-----')) throw new Error('APPLE_API_KEY no parece una clave privada P8')

const securityArgs = ['find-identity', '-v', '-p', 'codesigning']
if (process.env.CSC_KEYCHAIN?.trim()) securityArgs.push(process.env.CSC_KEYCHAIN.trim())
const { stdout: identities } = await execFileAsync('/usr/bin/security', securityArgs)
const exactMatches = identities.split('\n').filter((line) => line.includes(`"${identity}"`))
if (exactMatches.length !== 1) {
  throw new Error(
    `se esperaba exactamente una identidad instalada para ${identity}; encontradas ${exactMatches.length}`,
  )
}

const { stdout: gitStatus } = await execFileAsync('/usr/bin/git', ['-C', root, 'status', '--porcelain'])
if (gitStatus !== '') throw new Error('release bloqueada: el árbol de trabajo no está limpio')
const { stdout: notaryHistory } = await execFileAsync('/usr/bin/xcrun', [
  'notarytool',
  'history',
  '--key',
  keyPath,
  '--key-id',
  keyId,
  '--issuer',
  issuer,
  '--output-format',
  'json',
])
JSON.parse(notaryHistory)

console.log(`preflight release válido: fi ${appManifest.version}, ${teamId}, Developer ID Application disponible`)
