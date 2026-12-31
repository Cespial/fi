import { spawn } from 'node:child_process'

const COMMAND_TIMEOUT_MS = 120_000
export const MAX_SALIDA_BYTES = 32 * 1024 * 1024
const MAX_STDERR_BYTES = 256 * 1024

/**
 * Nada de lo que haya en un repositorio se ejecuta ni sale a la red: ni hooks, ni filtros, ni
 * diffs externos, ni objetos que falten.
 */
const CONFIG = [
  'core.hooksPath=/dev/null',
  'core.fsmonitor=false',
  'core.sparseCheckout=false',
  'commit.gpgSign=false',
  // Git no entra a mirar un repositorio que haya dentro de otro: obedecería su configuración.
  'diff.ignoreSubmodules=all',
  'gc.auto=0',
  'maintenance.auto=false',
  'protocol.allow=never',
].flatMap((ajuste) => ['-c', ajuste])

const entorno = (): NodeJS.ProcessEnv => ({
  HOME: process.env.HOME,
  PATH: '/usr/bin:/bin',
  TMPDIR: process.env.TMPDIR,
  LANG: 'C',
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_NO_LAZY_FETCH: '1',
})

export class ErrorDeGit extends Error {
  constructor(
    message: string,
    readonly code: 'GIT_FAILED' | 'RESOURCE_LIMIT' | 'UNSUPPORTED',
    readonly cause?: unknown,
  ) {
    super(message)
    this.name = 'ErrorDeGit'
  }
}

export interface OpcionesDeGit {
  input?: string
  allowExitCodes?: number[]
  timeoutMs?: number
  maxStdoutBytes?: number
  maxStderrBytes?: number
  maxInputBytes?: number
  env?: NodeJS.ProcessEnv
}

/** El de Apple y los de Homebrew. Medir sin fiarse de los atributos del repositorio pide 2.43; macOS 15 trae 2.39. */
const LUGARES = ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git']
const MINIMA = 43
let elegido: Promise<string> | null = null

export async function elegirGit(lugares: readonly string[] = LUGARES): Promise<string> {
  const vistas: string[] = []
  for (const lugar of lugares) {
    const version = /(\d+)\.(\d+)[\d.]*/.exec(await correr(lugar, 'git', ['--version']).catch(() => ''))
    if (version === null) continue
    if (Number(version[1]) > 2 || (Number(version[1]) === 2 && Number(version[2]) >= MINIMA)) return lugar
    vistas.push(version[0])
  }
  throw new ErrorDeGit(
    vistas.length === 0
      ? 'falta Git: instálalo con «xcode-select --install»'
      : `los intentos piden Git 2.${MINIMA} y este Mac trae ${vistas[0]}: «brew install git» lo pone al día`,
    'UNSUPPORTED',
  )
}

export async function git(args: string[], opciones?: OpcionesDeGit): Promise<string> {
  // Sin recordar un «no»: puede instalarse con fi abierta.
  elegido ??= elegirGit().catch((error: unknown) => {
    elegido = null
    throw error
  })
  return correr(await elegido, 'git', [...CONFIG, ...args], opciones)
}

/** Un dato de la configuración del usuario, que aquí no se aplica: leerla no ejecuta nada. */
export async function ajusteDelUsuario(repo: string, ...args: string[]): Promise<string> {
  const env = { GIT_CONFIG_GLOBAL: undefined }
  return (await git(['-C', repo, 'config', ...args], { env, allowExitCodes: [1] })).trim()
}

/**
 * Entorno que apaga los filtros que configure un repositorio: `status` lee por ellos un archivo cuya fecha
 * cambió, y un filtro es una orden cualquiera.
 */
export async function sinFiltros(repo: string): Promise<NodeJS.ProcessEnv> {
  const args = ['-C', repo, 'config', '-z', '--name-only', '--get-regexp', '^filter\\.']
  const claves = (await git(args, { allowExitCodes: [1] })).split('\0').filter(Boolean)
  // Leído con pérdida ya no es el mismo nombre, y el filtro seguiría puesto.
  if (claves.some((clave) => clave.includes('\ufffd'))) {
    throw new ErrorDeGit('el repositorio configura un filtro con un nombre que no es texto', 'UNSUPPORTED')
  }
  const pares = claves.map((clave, i) => [
    [`GIT_CONFIG_KEY_${i}`, clave],
    [`GIT_CONFIG_VALUE_${i}`, clave.endsWith('.required') ? 'false' : ''],
  ])
  return { GIT_CONFIG_COUNT: String(claves.length), ...Object.fromEntries(pares.flat()) }
}

export function correr(command: string, label: string, args: string[], options: OpcionesDeGit = {}): Promise<string> {
  const input = options.input === undefined ? undefined : Buffer.from(options.input)
  const maxInputBytes = options.maxInputBytes ?? MAX_SALIDA_BYTES
  if (input !== undefined && input.byteLength > maxInputBytes) {
    return Promise.reject(new ErrorDeGit(`${label} rechazó una entrada demasiado grande`, 'RESOURCE_LIMIT'))
  }

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...entorno(), ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    const timeout = setTimeout(() => {
      fail(new ErrorDeGit(`${label} excedió el tiempo máximo`, 'RESOURCE_LIMIT'))
    }, options.timeoutMs ?? COMMAND_TIMEOUT_MS)
    timeout.unref()

    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      child.kill('SIGKILL')
      reject(error)
    }
    const capture = (
      chunk: Buffer,
      output: Buffer[],
      currentBytes: number,
      maxBytes: number,
      stream: 'stdout' | 'stderr',
    ): number => {
      const nextBytes = currentBytes + chunk.byteLength
      if (nextBytes > maxBytes) {
        fail(new ErrorDeGit(`${label} excedió el límite de ${stream}`, 'RESOURCE_LIMIT'))
        return currentBytes
      }
      output.push(chunk)
      return nextBytes
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes = capture(chunk, stdoutChunks, stdoutBytes, options.maxStdoutBytes ?? MAX_SALIDA_BYTES, 'stdout')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes = capture(chunk, stderrChunks, stderrBytes, options.maxStderrBytes ?? MAX_STDERR_BYTES, 'stderr')
    })
    child.on('error', (error) => {
      fail(new ErrorDeGit(`no se pudo ejecutar ${label}`, 'GIT_FAILED', error))
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      const stdout = Buffer.concat(stdoutChunks, stdoutBytes)
      const stderr = Buffer.concat(stderrChunks, stderrBytes)
      if (code === 0 || (code !== null && options.allowExitCodes?.includes(code))) {
        resolve(stdout.toString('utf8'))
        return
      }
      reject(
        new ErrorDeGit(
          `${label} falló (${code ?? 'sin código'}): ${stderr.toString('utf8').trim() || stdout.toString('utf8').trim()}`,
          'GIT_FAILED',
        ),
      )
    })
    // Si el proceso termina antes de consumir stdin, `EPIPE` no debe escapar
    // como un evento sin listener; el código de salida sigue siendo autoritativo.
    child.stdin.on('error', () => undefined)
    child.stdin.end(input)
  })
}
