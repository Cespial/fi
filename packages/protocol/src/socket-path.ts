import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { chmod, lstat, mkdir, open, unlink, type FileHandle } from 'node:fs/promises'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { PROTOCOL_MAJOR } from './version.js'

const PROBE_TIMEOUT_MS = 500
/** Lanzar el proceso del bloqueo tarda segundos con el Mac muy cargado; si lo tiene otro, contesta enseguida. */
const ADQUIRIR_LOCK_MS = 10_000
const SOLTAR_LOCK_MS = 2_000
const TOKEN_PATTERN = /^[0-9a-f]{64}$/
const TOKEN_FILE = 'installation-token-v1'

export class DaemonInstanceLockedError extends Error {
  readonly code = 'DAEMON_ALREADY_RUNNING'

  constructor(path: string, options?: ErrorOptions) {
    super(`otra instancia del daemon conserva el bloqueo: ${path}`, options)
    this.name = 'DaemonInstanceLockedError'
  }
}

export interface DaemonInstanceLock {
  readonly path: string
  /** Se resuelve solo si el helper pierde el lock antes de `release()`. */
  readonly lost: Promise<Error>
  release(): Promise<void>
}

function defaultDataDir(): string {
  const configured = process.env.ESTACION_USER_DATA_DIR?.trim()
  return configured ? configured : join(homedir(), '.termd')
}

/** Un socket distinto por major evita conectar accidentalmente con v1. */
export function socketPath(baseDir?: string): string {
  return join(baseDir ?? defaultDataDir(), `daemon-v${PROTOCOL_MAJOR}.sock`)
}

export function installationTokenPath(path: string): string {
  return join(dirname(path), TOKEN_FILE)
}

export function daemonInstanceLockPath(path: string): string {
  return `${path}.lock`
}

export function assertCurrentUserOwns(actualUid: number, path: string, currentUid = process.getuid?.()): void {
  if (currentUid !== undefined && actualUid !== currentUid) {
    throw new Error(`ruta propiedad de otro usuario rechazada: ${path}`)
  }
}

export async function ensureSocketDir(path: string): Promise<void> {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const stat = await lstat(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`directorio de socket inseguro: ${dir}`)
  assertCurrentUserOwns(stat.uid, dir)
  await chmod(dir, 0o700)
}

/** Crea el secreto una sola vez con O_EXCL o valida el existente. */
export async function loadOrCreateInstallationToken(path: string): Promise<string> {
  await ensureSocketDir(path)
  const tokenPath = installationTokenPath(path)
  const token = randomBytes(32).toString('hex')
  let handle: FileHandle | undefined
  try {
    handle = await open(tokenPath, 'wx', 0o600)
    await handle.writeFile(`${token}\n`, 'utf8')
    await handle.sync()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  } finally {
    await handle?.close()
  }
  return readInstallationToken(path)
}

export async function readInstallationToken(path: string): Promise<string> {
  const tokenPath = installationTokenPath(path)
  let handle: FileHandle | undefined
  try {
    handle = await open(tokenPath, constants.O_RDONLY | constants.O_NOFOLLOW)
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new Error(`token de instalación inseguro: ${tokenPath}`)
    }
    assertCurrentUserOwns(stat.uid, tokenPath)
    await handle.chmod(0o600)
    const token = (await handle.readFile('utf8')).trim()
    if (!TOKEN_PATTERN.test(token)) throw new Error(`token de instalación inválido: ${tokenPath}`)
    return token
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new Error(`token de instalación inseguro: ${tokenPath}`, { cause: error })
    }
    throw error
  } finally {
    await handle?.close()
  }
}

async function validateSocketPath(path: string): Promise<void> {
  const stat = await lstat(path)
  if (stat.isSymbolicLink()) throw new Error(`se rechazó un socket simbólico: ${path}`)
  assertCurrentUserOwns(stat.uid, path)
}

async function validateLockHandle(handle: FileHandle, path: string) {
  const stat = await handle.stat()
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new Error(`bloqueo de daemon inseguro: ${path}`)
  }
  assertCurrentUserOwns(stat.uid, path)
}

async function validateExistingLockPath(path: string): Promise<void> {
  let handle: FileHandle | undefined
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    await validateLockHandle(handle, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new Error(`bloqueo de daemon inseguro: ${path}`, { cause: error })
    }
    throw error
  } finally {
    await handle?.close()
  }
}

/**
 * `lockf` conserva un flock(2) del kernel durante toda la vida del daemon.
 * El archivo se mantiene deliberadamente (`-k`): su mera existencia no
 * significa que esté bloqueado y evita carreras unlink/recreate entre dos
 * procesos. `tee` confirma que el comando solo empezó después de adquirirlo.
 */
export async function acquireDaemonInstanceLock(
  socket: string,
  command = '/usr/bin/lockf',
): Promise<DaemonInstanceLock> {
  await ensureSocketDir(socket)
  const path = daemonInstanceLockPath(socket)
  await validateExistingLockPath(path)

  const helper = spawn(command, ['-ks', '-t', '0', path, '/usr/bin/tee', '/dev/null'], {
    env: { LANG: 'C', LC_ALL: 'C', PATH: '/usr/bin:/bin' },
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const handshake = `${randomBytes(16).toString('hex')}\n`
  let acquired = false
  let releasing = false
  let reportLost!: (error: Error) => void
  const lost = new Promise<Error>((resolve) => {
    reportLost = resolve
  })
  helper.once('error', (error) => {
    if (acquired && !releasing) reportLost(new Error(`se perdió el lock del daemon: ${path}`, { cause: error }))
  })
  helper.once('close', (code, signal) => {
    if (acquired && !releasing) {
      reportLost(new Error(`se perdió el lock del daemon (${code ?? signal ?? 'desconocido'}): ${path}`))
    }
  })

  await new Promise<void>((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => {
      cleanup()
      helper.kill('SIGKILL')
      reject(new Error(`timeout adquiriendo el lock del daemon: ${path}`))
    }, ADQUIRIR_LOCK_MS)
    const cleanup = () => {
      clearTimeout(timer)
      helper.off('error', onError)
      helper.off('close', onClose)
      helper.stdout.off('data', onData)
      helper.stdin.off('error', onStdinError)
    }
    const onError = (error: Error) => {
      cleanup()
      reject(new Error(`no se pudo iniciar el lock del daemon: ${path}`, { cause: error }))
    }
    const onClose = () => {
      cleanup()
      reject(new DaemonInstanceLockedError(path))
    }
    const onStdinError = (error: Error) => {
      cleanup()
      reject(new DaemonInstanceLockedError(path, { cause: error }))
    }
    const onData = (chunk: Buffer) => {
      output += chunk.toString('utf8')
      if (output.length > handshake.length) {
        cleanup()
        helper.kill('SIGKILL')
        reject(new Error(`handshake inválido del lock del daemon: ${path}`))
      } else if (output === handshake) {
        acquired = true
        cleanup()
        resolve()
      }
    }
    helper.once('error', onError)
    helper.once('close', onClose)
    helper.stdout.on('data', onData)
    helper.stdin.once('error', onStdinError)
    helper.stdin.write(handshake)
  })

  let handle: FileHandle | undefined
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    await validateLockHandle(handle, path)
    await handle.chmod(0o600)
    await handle.close()
    handle = undefined
    let released = false
    return {
      path,
      lost,
      release: async () => {
        if (released) return
        released = true
        releasing = true
        if (helper.exitCode !== null || helper.signalCode !== null) return
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            helper.kill('SIGKILL')
            reject(new Error(`timeout liberando el lock del daemon: ${path}`))
          }, SOLTAR_LOCK_MS)
          helper.once('error', (error) => {
            clearTimeout(timer)
            reject(error)
          })
          helper.once('close', () => {
            clearTimeout(timer)
            resolve()
          })
          helper.stdin.end()
        })
      },
    }
  } catch (error) {
    await handle?.close()
    releasing = true
    helper.stdin.end()
    throw error
  }
}

export async function isSocketLive(path: string): Promise<boolean> {
  try {
    await validateSocketPath(path)
  } catch (error) {
    // Incluye el que su daemon retira en este momento.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  return new Promise((resolve) => {
    const socket = connect(path)
    let settled = false
    const finish = (live: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(live)
    }
    // Un timeout no demuestra que el pathname sea huérfano: puede ser un
    // listener vivo bajo presión. Solo ECONNREFUSED/ENOENT autorizan al caller
    // a tratarlo como stale; el resto falla cerrado como potencialmente vivo.
    socket.setTimeout(PROBE_TIMEOUT_MS, () => finish(true))
    socket.once('connect', () => finish(true))
    socket.once('error', (error: NodeJS.ErrnoException) => {
      finish(!['ECONNREFUSED', 'ENOENT', 'ENOTSOCK'].includes(error.code ?? ''))
    })
  })
}

export async function clearStaleSocket(
  path: string,
  probe: (path: string) => Promise<boolean> = isSocketLive,
): Promise<void> {
  if (!existsSync(path)) return
  await validateSocketPath(path)
  const before = await lstat(path)
  if (await probe(path)) return
  const current = await lstat(path)
  if (current.dev !== before.dev || current.ino !== before.ino) {
    throw new Error(`el socket cambió mientras se comprobaba: ${path}`)
  }
  await unlink(path)
}
