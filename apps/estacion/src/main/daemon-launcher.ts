import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import {
  access,
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  unlink,
  type FileHandle,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isSocketLive, readDaemonBuild, socketPath } from '@estacion/protocol'
import { app } from 'electron'
import { version } from '../../package.json'
import { carpetaDeEstacion } from './migracion-fi.js'
import { cerrarDaemon } from './relevo-daemon.js'

/** Más que lo que el daemon se da para su bloqueo de instancia. */
const STARTUP_TIMEOUT_MS = 20_000
const POLL_MS = 150
const DAEMON_LOG_MAX_BYTES = 2 * 1024 * 1024
const DAEMON_LOG_BACKUPS = 3
/** Un solo lanzamiento o relevo a la vez: quien llega mientras tanto espera el mismo daemon. */
let enCurso: Promise<string> | undefined

const DAEMON_ENV_KEYS = [
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PATH',
  'TMPDIR',
  'LANG',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'SSH_AUTH_SOCK',
  'GPG_AGENT_INFO',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_HOME',
  'MOONSHOT_API_KEY',
  'DEEPSEEK_API_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'AWS_PROFILE',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_ROLE_ARN',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'CLOUD_ML_REGION',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'NPM_TOKEN',
] as const

export function daemonEnvironment(
  userData: string,
  codexExecutable: string,
  inherited: NodeJS.ProcessEnv = process.env,
  legacy?: { readonly chatDir: string; readonly socketPath: string },
  build?: string,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {}
  for (const key of DAEMON_ENV_KEYS) {
    const value = inherited[key]
    if (value !== undefined) environment[key] = value
  }
  for (const [key, value] of Object.entries(inherited)) {
    if (key.startsWith('LC_') && value !== undefined) environment[key] = value
  }
  environment.ELECTRON_RUN_AS_NODE = '1'
  environment.ESTACION_USER_DATA_DIR = userData
  environment.ESTACION_CODEX_EXECUTABLE = codexExecutable
  environment.ESTACION_CLAUDE_HELPER_ENTRY = claudeHelperEntry()
  // La enseña el encabezado de cada terminal nueva.
  environment.FI_VERSION = version
  if (build !== undefined) environment.ESTACION_DAEMON_BUILD = build
  if (legacy !== undefined) {
    environment.ESTACION_LEGACY_CHAT_DIR = legacy.chatDir
    environment.ESTACION_LEGACY_SOCKET_PATH = legacy.socketPath
  }
  return environment
}

function daemonEntry(): string {
  const developmentOverride =
    !app.isPackaged &&
    (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test') &&
    process.env.ESTACION_DAEMON_ENTRY
  if (developmentOverride) return resolve(developmentOverride)
  return app.isPackaged
    ? join(process.resourcesPath, 'daemon', 'termd.mjs')
    : fileURLToPath(new URL('../../../../packages/daemon/dist/termd.mjs', import.meta.url))
}

function claudeHelperEntry(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'daemon', 'claude-helper.mjs')
    : fileURLToPath(new URL('../../../../packages/daemon/dist/claude-helper.mjs', import.meta.url))
}

/**
 * De qué build es el daemon que se lanzaría ahora. Sale del contenido, no de la
 * ruta: el .app se reemplaza en el mismo sitio. Electron cuenta porque es el
 * ejecutable con que corre; `fi-bucle` no, porque se lee del disco en cada bucle.
 */
async function buildDelDaemon(): Promise<string> {
  const hash = createHash('sha256').update(process.versions.electron ?? '')
  for (const archivo of [daemonEntry(), claudeHelperEntry()]) hash.update(await readFile(archivo))
  return hash.digest('hex')
}

function codexExecutable(): string {
  const developmentOverride =
    !app.isPackaged &&
    (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test') &&
    process.env.ESTACION_CODEX_EXECUTABLE
  if (developmentOverride) return resolve(developmentOverride)
  const relative = 'node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex'
  return app.isPackaged
    ? join(process.resourcesPath, 'daemon', relative)
    : fileURLToPath(
        new URL(
          `../../../../node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex`,
          import.meta.url,
        ),
      )
}

async function prepareDaemonLog(userData: string): Promise<FileHandle> {
  const logDir = join(userData, 'logs')
  await mkdir(logDir, { recursive: true, mode: 0o700 })
  const logDirStat = await lstat(logDir)
  if (
    !logDirStat.isDirectory() ||
    logDirStat.isSymbolicLink() ||
    (process.getuid !== undefined && logDirStat.uid !== process.getuid())
  ) {
    throw new Error(`directorio de logs del daemon inseguro: ${logDir}`)
  }
  if ((await realpath(logDir)) !== resolve(logDir)) {
    throw new Error(`directorio de logs del daemon no coincide con su ruta real: ${logDir}`)
  }
  await chmod(logDir, 0o700)
  const path = join(logDir, 'daemon.log')
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
      throw new Error(`log del daemon inseguro: ${path}`)
    }
    if (process.getuid !== undefined && stat.uid !== process.getuid()) {
      throw new Error(`log del daemon pertenece a otro usuario: ${path}`)
    }
    if (stat.size >= DAEMON_LOG_MAX_BYTES) {
      await unlink(`${path}.${DAEMON_LOG_BACKUPS}`).catch(() => undefined)
      for (let index = DAEMON_LOG_BACKUPS - 1; index >= 1; index--) {
        await rename(`${path}.${index}`, `${path}.${index + 1}`).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        })
      }
      await rename(path, `${path}.1`)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const handle = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
    0o600,
  )
  const stat = await handle.stat()
  if (!stat.isFile() || stat.nlink !== 1 || (process.getuid !== undefined && stat.uid !== process.getuid())) {
    await handle.close()
    throw new Error(`log del daemon inseguro después de abrir: ${path}`)
  }
  // Endurecer el descriptor ya verificado evita hacer chmod sobre una ruta que
  // otro proceso pudiera sustituir entre `open(O_NOFOLLOW)` y esta operación.
  await handle.chmod(0o600)
  return handle
}

async function ensureDaemonOnce(): Promise<string> {
  const userData = resolve(app.getPath('userData'))
  // No `app.getPath('home')`: en macOS ignora HOME, y una prueba con HOME aislado migraría los chats reales.
  const canonicalHome = await realpath(homedir())
  const legacyData = join(canonicalHome, '.termd')
  const legacy = {
    chatDir: join(legacyData, 'chats'),
    socketPath: join(legacyData, 'daemon.sock'),
  }
  await mkdir(userData, { recursive: true, mode: 0o700 })
  const userDataStat = await lstat(userData)
  if (
    !userDataStat.isDirectory() ||
    userDataStat.isSymbolicLink() ||
    (process.getuid !== undefined && userDataStat.uid !== process.getuid())
  ) {
    throw new Error(`directorio userData inseguro: ${userData}`)
  }
  if ((await realpath(userData)) !== userData) {
    throw new Error(`directorio userData no coincide con su ruta real: ${userData}`)
  }
  await chmod(userData, 0o700)
  const path = socketPath(userData)
  if (await isSocketLive(path)) return path

  let entries: string[] = []
  try {
    entries = await readdir(userData)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  for (const entry of entries) {
    if (!/^daemon-v[0-9]+\.sock$/.test(entry) || entry === basename(path)) continue
    const incompatible = join(userData, entry)
    if (await isSocketLive(incompatible)) {
      throw new Error(
        `hay un daemon incompatible activo en ${incompatible}; cierra sus PTYs o turnos antes de actualizar fi`,
      )
    }
  }

  const entry = daemonEntry()
  const claudeHelper = claudeHelperEntry()
  const codex = codexExecutable()
  // El daemon es infraestructura compartida por terminal, Claude y Codex. La
  // entrada del daemon sí es obligatoria, pero Codex debe poder degradarse a
  // `unavailable` mediante su probe: un binario opcional ausente o dañado no
  // puede impedir que arranquen los demás runtimes. La inspección del artefacto
  // mantiene el requisito más fuerte para una release distribuible.
  await Promise.all([access(entry), access(claudeHelper)])

  const environment = daemonEnvironment(userData, codex, process.env, legacy, await buildDelDaemon())

  let child = await lanzar(entry, userData, environment)
  const deadline = Date.now() + STARTUP_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (await isSocketLive(path)) return path
    if (child.error) throw new Error(`no se pudo lanzar termd desde ${entry}`, { cause: child.error })
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    // Sale con 0 si otro daemon tiene el bloqueo. Sin socket, ese otro se está
    // cerrando: hay que volver a intentarlo cuando lo suelte.
    if (child.salida === 'código 0' && !(await isSocketLive(path))) child = await lanzar(entry, userData, environment)
  }
  throw new Error(
    `termd no respondió en ${STARTUP_TIMEOUT_MS} ms (entrada: ${entry}${child.salida ? `; ${child.salida}` : ''})`,
  )
}

async function lanzar(
  entry: string,
  userData: string,
  env: NodeJS.ProcessEnv,
): Promise<{ error?: Error; salida?: string }> {
  const log = await prepareDaemonLog(userData)
  const estado: { error?: Error; salida?: string } = {}
  try {
    const child = spawn(process.execPath, [entry], { detached: true, stdio: ['ignore', log.fd, log.fd], env })
    child.once('error', (error) => {
      estado.error = error
    })
    child.once('exit', (code, signal) => {
      estado.salida = signal ? `señal ${signal}` : `código ${code ?? 'desconocido'}`
    })
    child.unref()
  } finally {
    await log.close()
  }
  return estado
}

function unoALaVez(tarea: () => Promise<string>): Promise<string> {
  const intento = tarea()
  enCurso = intento
  const soltar = () => {
    if (enCurso === intento) enCurso = undefined
  }
  void intento.then(soltar, soltar)
  return intento
}

/** Arranca termd si nadie responde en el socket, y espera a que esté listo. */
export function ensureDaemon(): Promise<string> {
  return enCurso ?? unoALaVez(ensureDaemonOnce)
}

async function esDeEsteBuild(path: string): Promise<boolean> {
  const build = await buildDelDaemon().catch(() => null)
  // Sin los archivos no hay con qué comparar ni con qué relevarlo.
  return build === null || build === (await readDaemonBuild(path))
}

/** Lo que sigue a cerrar el daemon anterior. */
async function trasElCierre(): Promise<string> {
  if (resolve(app.getPath('userData')) === carpetaDeEstacion(app.getPath('appData'))) {
    // Lo retenía en la carpeta de Estación ese daemon: al volver a abrir se
    // migran los datos. Sin resolver nunca, nadie lanza otro ahí mientras sale.
    app.relaunch()
    app.quit()
    return new Promise<never>(() => undefined)
  }
  return ensureDaemonOnce()
}

/**
 * Para el arranque de la app: como `ensureDaemon`, y si el daemon vivo es de
 * otro build y está libre, lo releva. Ante cualquier duda se conecta a él.
 */
export function prepararDaemon(): Promise<string> {
  return (
    enCurso ??
    unoALaVez(async () => {
      const path = await ensureDaemonOnce()
      if (await esDeEsteBuild(path)) return path
      const cierre = await cerrarDaemon(path, daemonEntry(), { aunqueEsteOcupado: false })
      if (cierre === 'cerrado') return trasElCierre()
      console.warn(`fi sigue con el daemon anterior: ${cierre}`)
      // Pudo morir solo mientras se comprobaba.
      return ensureDaemonOnce()
    })
  )
}

/** fi se actualizó y el daemon vivo sigue siendo el de antes. */
export async function actualizacionPendiente(): Promise<boolean> {
  await enCurso?.catch(() => undefined)
  const path = socketPath(resolve(app.getPath('userData')))
  return (await isSocketLive(path)) && !(await esDeEsteBuild(path))
}

/** El usuario confirmó: cierra el daemon anterior con todo lo que tenga y lanza el nuevo. */
export async function terminarActualizacion(): Promise<void> {
  while (enCurso !== undefined) await enCurso.catch(() => undefined)
  await unoALaVez(async () => {
    const path = await ensureDaemonOnce()
    if (await esDeEsteBuild(path)) return path
    const cierre = await cerrarDaemon(path, daemonEntry(), { aunqueEsteOcupado: true })
    if (cierre === 'cerrado') return trasElCierre()
    throw new Error(
      cierre === 'no-cierra'
        ? 'El proceso anterior de fi no terminó a tiempo. Sigue abierto, con tus terminales.'
        : 'fi no pudo asegurar cuál es su proceso anterior y no cerró nada. Cierra tus terminales y vuelve a abrir fi.',
    )
  })
}
