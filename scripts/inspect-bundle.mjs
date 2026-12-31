import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, readFile, readdir, stat } from 'node:fs/promises'
import { release } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { extractFile, listPackage } from '@electron/asar'
import electronFuses from '@electron/fuses'
import { dictadoCompilado, findPackagedApp, packagedPaths, root } from './packaging-paths.mjs'

const execFileAsync = promisify(execFile)
const { FuseV1Options, getCurrentFuseWire } = electronFuses
const FUSE_DISABLED = '0'.charCodeAt(0)
const FUSE_ENABLED = '1'.charCodeAt(0)

async function requirePath(path, label) {
  await access(path, constants.R_OK).catch(() => {
    throw new Error(`falta ${label}: ${path}`)
  })
}

async function requireExecutable(path, label) {
  await requirePath(path, label)
  const mode = (await stat(path)).mode
  if ((mode & 0o111) === 0) throw new Error(`${label} no tiene bit de ejecución: ${path}`)
}

async function requireArm64(path, label) {
  const { stdout } = await execFileAsync('/usr/bin/lipo', ['-archs', path])
  const architectures = stdout.trim().split(/\s+/)
  if (!architectures.includes('arm64')) {
    throw new Error(`${label} no contiene arm64 (${architectures.join(', ')})`)
  }
}

async function plistString(plist, key) {
  const { stdout } = await execFileAsync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist], {
    encoding: 'buffer',
  })
  const bytes = stdout.subarray(-1)[0] === 0x0a ? stdout.subarray(0, -1) : stdout
  return { bytes, value: bytes.toString('utf8') }
}

function requireNfc(value, label) {
  if (value !== value.normalize('NFC')) {
    throw new Error(`${label} no usa la normalización NFC exigida por el bundle`)
  }
}

async function requireHelperNames(paths) {
  const bundleName = await plistString(paths.infoPlist, 'CFBundleName')
  requireNfc(bundleName.value, 'CFBundleName principal')

  const helperSuffixes = [' Helper', ' Helper (GPU)', ' Helper (Plugin)', ' Helper (Renderer)']
  const frameworks = join(paths.contents, 'Frameworks')
  const helperApps = (await readdir(frameworks, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.endsWith('.app'))
    .map((entry) => entry.name)
    .sort()
  const expectedApps = helperSuffixes.map((suffix) => `${bundleName.value}${suffix}.app`).sort()

  if (
    helperApps.length !== expectedApps.length ||
    helperApps.some((helper, index) => !Buffer.from(helper, 'utf8').equals(Buffer.from(expectedApps[index], 'utf8')))
  ) {
    throw new Error(
      `los helper .app no comparten exactamente el CFBundleName principal en NFC ` +
        `(esperados: ${expectedApps.join(', ')}; encontrados: ${helperApps.join(', ')})`,
    )
  }

  for (const helperApp of helperApps) {
    requireNfc(helperApp, `nombre de ${helperApp}`)
    const expectedExecutable = basename(helperApp, '.app')
    const executable = await plistString(join(frameworks, helperApp, 'Contents', 'Info.plist'), 'CFBundleExecutable')
    requireNfc(executable.value, `CFBundleExecutable de ${helperApp}`)
    if (!executable.bytes.equals(Buffer.from(expectedExecutable, 'utf8'))) {
      throw new Error(`CFBundleExecutable de ${helperApp} no coincide byte a byte con su nombre: ${executable.value}`)
    }
  }
}

const paths = packagedPaths(await findPackagedApp())
await requireHelperNames(paths)
for (const [key, expected] of [
  ['CFBundleIdentifier', 'co.cespial.fi'],
  ['CFBundleName', 'fi'],
  ['CFBundleDisplayName', 'fi'],
  ['CFBundleExecutable', 'fi'],
  ['CFBundleIconFile', 'icon.icns'],
  [
    'NSMicrophoneUsageDescription',
    'Para escribir en la terminal lo que dictas. El audio se transcribe en este Mac y no se guarda.',
  ],
]) {
  const { value } = await plistString(paths.infoPlist, key)
  if (value !== expected) throw new Error(`${key} es ${value}; se esperaba ${expected}`)
}
const [packagedIcon, sourceIcon] = await Promise.all([
  readFile(join(paths.resources, 'icon.icns')),
  readFile(join(root, 'apps/estacion/build/icon.icns')),
])
if (!packagedIcon.equals(sourceIcon)) throw new Error('el icono empaquetado no es apps/estacion/build/icon.icns')
const nodePty = `${paths.daemon}/node_modules/node-pty`
const claudeSdk = `${paths.daemon}/node_modules/@anthropic-ai/claude-agent-sdk`
const claudeNative = `${paths.daemon}/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64`
const codexPackage = `${paths.daemon}/node_modules/@openai/codex`
const codexNative = `${paths.daemon}/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin`
const ptyAddon = `${nodePty}/prebuilds/darwin-arm64/pty.node`
const spawnHelper = `${nodePty}/prebuilds/darwin-arm64/spawn-helper`
const claude = `${claudeNative}/claude`
const codexCodeModeHost = `${codexNative}/bin/codex-code-mode-host`
const codexRipgrep = `${codexNative}/codex-path/rg`
const codexZsh = `${codexNative}/codex-resources/zsh/bin/zsh`

await Promise.all([
  requirePath(paths.asar, 'app.asar'),
  requirePath(paths.infoPlist, 'Info.plist'),
  requirePath(paths.daemonEntry, 'daemon compilado'),
  requirePath(paths.claudeHelperEntry, 'helper aislado de Claude'),
  requirePath(paths.bucleEntry, 'fi-bucle'),
  requirePath(`${nodePty}/package.json`, 'manifest de node-pty'),
  requirePath(`${nodePty}/lib/index.js`, 'runtime de node-pty'),
  requirePath(ptyAddon, 'addon arm64 de node-pty'),
  requireExecutable(spawnHelper, 'spawn-helper'),
  requirePath(`${claudeSdk}/package.json`, 'manifest del SDK de Claude'),
  requirePath(`${claudeSdk}/sdk.mjs`, 'runtime del SDK de Claude'),
  requireExecutable(claude, 'binario oficial de Claude'),
  requirePath(`${codexPackage}/package.json`, 'manifest oficial de Codex'),
  requirePath(`${codexPackage}/bin/codex.js`, 'launcher oficial de Codex'),
  requireExecutable(paths.codexExecutable, 'binario oficial de Codex'),
  requireExecutable(codexCodeModeHost, 'host code-mode de Codex'),
  requireExecutable(codexRipgrep, 'ripgrep de Codex'),
  requireExecutable(codexZsh, 'zsh de Codex'),
  requireExecutable(paths.executable, 'ejecutable de fi'),
])

await Promise.all([
  requireArm64(paths.executable, 'fi'),
  requireArm64(ptyAddon, 'node-pty'),
  requireArm64(spawnHelper, 'spawn-helper'),
  requireArm64(claude, 'Claude'),
  requireArm64(paths.codexExecutable, 'Codex'),
  requireArm64(codexCodeModeHost, 'Codex code-mode host'),
  requireArm64(codexRipgrep, 'Codex ripgrep'),
  requireArm64(codexZsh, 'Codex zsh'),
])

const manifests = [
  [`${claudeSdk}/package.json`, '0.3.227', 'SDK de Claude'],
  [`${codexPackage}/package.json`, '0.149.0', 'Codex'],
]
for (const [manifest, expectedVersion, label] of manifests) {
  const parsed = JSON.parse(await readFile(manifest, 'utf8'))
  if (parsed.version !== expectedVersion) {
    throw new Error(`${label} empaquetado tiene versión ${parsed.version}; se esperaba ${expectedVersion}`)
  }
}

const fuses = await getCurrentFuseWire(paths.executable)
const expectedFuses = new Map([
  [FuseV1Options.RunAsNode, FUSE_ENABLED],
  [FuseV1Options.EnableCookieEncryption, FUSE_ENABLED],
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable, FUSE_DISABLED],
  [FuseV1Options.EnableNodeCliInspectArguments, FUSE_DISABLED],
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation, FUSE_ENABLED],
  [FuseV1Options.OnlyLoadAppFromAsar, FUSE_ENABLED],
  [FuseV1Options.GrantFileProtocolExtraPrivileges, FUSE_DISABLED],
])
for (const [fuse, expected] of expectedFuses) {
  if (fuses[fuse] !== expected) throw new Error(`fuse Electron ${fuse} tiene estado inesperado: ${fuses[fuse]}`)
}

const { stdout: integrityPlist } = await execFileAsync('/usr/bin/plutil', [
  '-extract',
  'ElectronAsarIntegrity',
  'xml1',
  '-o',
  '-',
  paths.infoPlist,
])
if (!integrityPlist.includes('Resources/app.asar') || !integrityPlist.includes('SHA256')) {
  throw new Error('Info.plist no contiene el hash SHA-256 que exige el fuse de integridad ASAR')
}

const entries = listPackage(paths.asar)
for (const required of ['/out/main/index.js', '/out/preload/index.cjs']) {
  if (!entries.includes(required)) throw new Error(`app.asar no contiene ${required}`)
}
if (!entries.some((entry) => entry.startsWith('/out/renderer/'))) {
  throw new Error('app.asar no contiene el renderer')
}
for (const forbidden of ['/node_modules/tsx', '/packages/daemon', '/packages/protocol']) {
  if (entries.some((entry) => entry === forbidden || entry.startsWith(`${forbidden}/`))) {
    throw new Error(`app.asar contiene una dependencia de desarrollo prohibida: ${forbidden}`)
  }
}

const mainSource = extractFile(paths.asar, 'out/main/index.js').toString('utf8')
const preloadSource = extractFile(paths.asar, 'out/preload/index.cjs').toString('utf8')
const rendererHtml = extractFile(paths.asar, 'out/renderer/index.html').toString('utf8')
if (
  !mainSource.includes('../preload/index.cjs') ||
  !mainSource.includes('process.resourcesPath') ||
  !mainSource.includes('"daemon", "termd.mjs"')
) {
  throw new Error('el main empaquetado no apunta al preload CJS y al daemon compilado')
}
if (
  !mainSource.includes('app.getPath("userData")') ||
  !mainSource.includes('socketPath(userData)') ||
  !mainSource.includes('environment.ESTACION_USER_DATA_DIR = userData') ||
  !mainSource.includes('environment.ESTACION_CODEX_EXECUTABLE = codexExecutable') ||
  !mainSource.includes('!app.isPackaged &&') ||
  /env:\s*\{\s*\.\.\.process\.env/.test(mainSource)
) {
  throw new Error('el launcher empaquetado no aplica aislamiento de userData, override y entorno mínimo')
}
if (/getPath\((["'`])home\1\)/.test(mainSource)) {
  throw new Error('el main empaquetado usa getPath("home"), que en macOS ignora HOME: los smoke tocarían datos reales')
}
if (!preloadSource.includes('require("electron")')) {
  throw new Error('el preload empaquetado no es CommonJS compatible con sandbox')
}
if (
  !rendererHtml.includes('http-equiv="Content-Security-Policy"') ||
  !rendererHtml.includes('connect-src &#39;none&#39;')
) {
  throw new Error('el renderer empaquetado no contiene la CSP estricta de producción')
}

const daemonSource = await readFile(paths.daemonEntry, 'utf8')
const claudeHelperSource = await readFile(paths.claudeHelperEntry, 'utf8')
if (/\bfrom\s+["']@estacion\//.test(daemonSource) || /\bimport\(["']@estacion\//.test(daemonSource)) {
  throw new Error('el daemon conserva imports de paquetes fuente del monorepo')
}
if (/node_modules\/tsx|\bfrom\s+["']tsx["']/.test(daemonSource)) {
  throw new Error('el daemon compilado depende de tsx')
}
const embedsProtocolMajor = /\bPROTOCOL_MAJOR\s*=\s*3\b/.test(daemonSource)
const embedsVersionedSocket =
  daemonSource.includes('daemon-v3.sock') || daemonSource.includes('daemon-v${PROTOCOL_MAJOR}.sock')
if (!embedsProtocolMajor || !embedsVersionedSocket || !daemonSource.includes('installation-token-v1')) {
  throw new Error('el daemon compilado no contiene el socket versionado y su autenticación local')
}
if (!daemonSource.includes('ESTACION_CODEX_EXECUTABLE')) {
  throw new Error('CodexRuntime no consume el binario oficial fijado por el host')
}
if (daemonSource.includes('@anthropic-ai/claude-agent-sdk')) {
  throw new Error('termd contiene el SDK de Claude fuera del helper aislado')
}
if (!daemonSource.includes('claude-helper.mjs') || !claudeHelperSource.includes('@anthropic-ai/claude-agent-sdk')) {
  throw new Error('el bundle no separa termd del helper oficial de Claude')
}

// Arranca con el mismo binario que usará en la terminal: sin argumentos solo explica su uso.
const uso = await execFileAsync(paths.executable, [paths.bucleEntry], {
  env: { ELECTRON_RUN_AS_NODE: '1', HOME: '/var/empty', PATH: '/usr/bin:/bin' },
  timeout: 20_000,
}).catch((error) => error)
if (uso.code !== 2 || !String(uso.stdout).includes('uso: fi-bucle <proyecto>/<bucle>')) {
  throw new Error('fi-bucle empaquetado no arranca por sí solo')
}

const MICROFONO = 'com.apple.security.device.audio-input'

async function firmaDe(path) {
  const { stderr: firma } = await execFileAsync('/usr/bin/codesign', ['--display', '--verbose=4', path])
  const { stdout } = await execFileAsync('/usr/bin/codesign', ['--display', '--entitlements', '-', '--xml', path])
  return { firma, permisos: [...stdout.matchAll(/<key>([^<]+)<\/key>/g)].map(([, clave]) => clave) }
}

/** Quién puede abrir el micrófono con hardened runtime: `fi-dictado` y el proceso que lo pide; nadie más. */
async function inspeccionarMicrofono() {
  const { firma, permisos } = await firmaDe(paths.executable)
  const endurecido = /flags=.*runtime/.test(firma)
  // Sin firma de verdad, fi va sin hardened runtime ni permisos, y macOS no los exige.
  if (endurecido && !permisos.includes(MICROFONO)) throw new Error('fi pide el micrófono y no lleva su permiso')
  for (const entrada of await readdir(paths.contents, { recursive: true, withFileTypes: true })) {
    const path = join(entrada.parentPath, entrada.name)
    if (!entrada.isFile() || path === paths.executable || path === paths.dictado) continue
    if (((await stat(path)).mode & 0o111) === 0) continue
    // Un guion ejecutable no tiene firma.
    const suya = await firmaDe(path).catch(() => null)
    if (suya === null || !suya.permisos.includes(MICROFONO)) continue
    // Claude lo trae de fábrica para su /voice; el release lo vuelve a firmar sin él.
    const deFabrica =
      !endurecido && path === claude && suya.firma.includes('Authority=Developer ID Application: Anthropic')
    if (!deFabrica) throw new Error(`lleva el permiso de micrófono y no debe: ${path}`)
  }
  return endurecido
    ? 'permiso de micrófono: solo fi y fi-dictado'
    : 'permiso de micrófono: solo fi-dictado (fi, ad hoc)'
}

/** El auxiliar es opcional al compilar, pero si se compiló tiene que ir, y si no, no puede haber uno viejo. */
async function inspeccionarDictado() {
  const existe = (path) =>
    access(path).then(
      () => true,
      () => false,
    )
  if (!mainSource.includes('"dictado", "fi-dictado"')) throw new Error('el main empaquetado no apunta a fi-dictado')
  // El modo de medir calidad lee cualquier archivo: fi no debe saber que existe.
  if (mainSource.includes('--archivo')) throw new Error('el main empaquetado conoce el modo de pruebas de fi-dictado')
  if (!(await existe(dictadoCompilado))) {
    if (await existe(paths.dictado)) throw new Error('el bundle lleva un fi-dictado que no es de esta compilación')
    return 'sin dictado (se compiló sin el SDK de macOS 26)'
  }
  await requireExecutable(paths.dictado, 'fi-dictado')
  await requireArm64(paths.dictado, 'fi-dictado')
  await execFileAsync('/usr/bin/codesign', ['--verify', '--strict', paths.dictado])
  const { permisos, firma } = await firmaDe(paths.dictado)
  if (permisos.join() !== MICROFONO || !/flags=.*runtime/.test(firma)) {
    throw new Error(`fi-dictado debe llevar solo ${MICROFONO}, con hardened runtime (lleva: ${permisos.join(', ')})`)
  }
  const { stdout: carga } = await execFileAsync('/usr/bin/xcrun', ['vtool', '-show-build', paths.dictado])
  if (!/\bminos 14\.0\b/.test(carga)) throw new Error('fi-dictado no declara macOS 14 como mínimo')
  // Sin petición sale antes de tocar nada: prueba que enlaza y arranca, sin abrir el micrófono.
  const arranque = execFileAsync(paths.dictado, [], { env: { HOME: '/var/empty' }, timeout: 20_000 })
  arranque.child.stdin.end()
  const { code, stdout } = await arranque.catch((error) => error)
  // Darwin 25 es macOS 26.
  const [esperado, salida] = Number.parseInt(release(), 10) >= 25 ? [2, ''] : [1, '"sin-soporte"']
  if (code !== esperado || !String(stdout).includes(salida)) throw new Error('fi-dictado empaquetado no arranca')
  return 'dictado incluido'
}
const dictado = await inspeccionarDictado()
const microfono = await inspeccionarMicrofono()

console.log(`bundle válido: ${paths.appPath}`)
console.log(
  `app.asar: ${entries.length} entradas; daemon, helper aislado, Claude y Codex: arm64; ${dictado}; ${microfono}`,
)
