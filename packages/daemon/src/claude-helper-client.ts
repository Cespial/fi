import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { ChatEvent, ExecutionProfile } from '@estacion/protocol'
import type { AgentAdapter, TurnoOpciones } from './agent-adapter.js'
import {
  CLAUDE_HELPER_MAX_BUFFERED_BYTES,
  CLAUDE_HELPER_MAX_BUFFERED_FRAMES,
  CLAUDE_HELPER_PROTOCOL_VERSION,
  ClaudeHelperLineDecoder,
  claudeHelperOutboundSchema,
  writeClaudeHelperFrame,
  type ClaudeHelperInbound,
  type ClaudeHelperOutbound,
  type ClaudeHelperStartOptions,
} from './claude-helper-protocol.js'
import { redactSensitiveText } from './redaction.js'

const DEFAULT_STARTUP_TIMEOUT_MS = 10_000
const DEFAULT_WRITE_TIMEOUT_MS = 5_000
const DEFAULT_ABORT_GRACE_MS = 2_000
const DEFAULT_KILL_GRACE_MS = 1_000
const DEFAULT_EXIT_TIMEOUT_MS = 2_000
const MAX_STDERR_BYTES = 256 * 1024
const SDK_VERSION = '0.3.227'

const MINIMUM_ENVIRONMENT_KEYS = [
  'HOME',
  'USER',
  'LOGNAME',
  'PATH',
  'TMPDIR',
  'LANG',
  'TERM',
  'NO_COLOR',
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
] as const

const ANTHROPIC_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'] as const
const CLAUDE_KEYS = ['CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR'] as const

type SpawnHelper = (
  executable: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv
    stdio: ['pipe', 'pipe', 'pipe']
    windowsHide: true
    detached: true
  },
) => ChildProcessWithoutNullStreams

type ProcessGroupSignal = NodeJS.Signals | 0
type SignalProcessGroup = (pid: number, signal: ProcessGroupSignal) => void

export interface ClaudeHelperClientOptions {
  readonly helperEntry?: string
  readonly executable?: string
  readonly inheritedEnvironment?: NodeJS.ProcessEnv
  readonly spawnHelper?: SpawnHelper
  readonly signalProcessGroup?: SignalProcessGroup
  readonly startupTimeoutMs?: number
  readonly writeTimeoutMs?: number
  readonly abortGraceMs?: number
  readonly killGraceMs?: number
  readonly exitTimeoutMs?: number
}

function safeErrorMessage(error: unknown): string {
  return redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 16_384)
}

function copyDefined(target: NodeJS.ProcessEnv, source: NodeJS.ProcessEnv, key: string): void {
  const value = source[key]
  if (value !== undefined) target[key] = value
}

/**
 * Entorno del proceso que importa el SDK. La allowlist es positiva: agregar un
 * provider al daemon no lo vuelve visible para Claude por accidente.
 */
export function claudeHelperEnvironment(
  profile: ExecutionProfile,
  turnEnvironment: Record<string, string>,
  inherited: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ELECTRON_RUN_AS_NODE: '1' }
  for (const key of MINIMUM_ENVIRONMENT_KEYS) copyDefined(result, inherited, key)
  for (const [key, value] of Object.entries(inherited)) {
    if (key.startsWith('LC_') && value !== undefined) result[key] = value
  }
  for (const key of ANTHROPIC_KEYS) {
    const explicit = turnEnvironment[`ESTACION_AGENT_${key}`]
    if (explicit !== undefined) result[key] = explicit
    else copyDefined(result, inherited, key)
  }
  for (const key of CLAUDE_KEYS) copyDefined(result, inherited, key)

  if (profile === 'managed-safe') {
    const config = turnEnvironment.ESTACION_AGENT_CLAUDE_CONFIG_DIR
    const secureStorage = turnEnvironment.ESTACION_AGENT_CLAUDE_SECURESTORAGE_CONFIG_DIR
    const temporary = turnEnvironment.ESTACION_AGENT_TMPDIR
    if (config !== undefined) result.CLAUDE_CONFIG_DIR = config
    if (secureStorage !== undefined) result.CLAUDE_SECURESTORAGE_CONFIG_DIR = secureStorage
    if (temporary !== undefined) result.TMPDIR = temporary
  }
  return result
}

/** Solo plumbing Claude cruza el pipe; ningún secreto de otro runtime viaja ni como nombre. */
export function claudeHelperTurnEnvironment(
  profile: ExecutionProfile,
  environment: Record<string, string>,
): Record<string, string> {
  if (profile === 'native-compat') return {}
  const result: Record<string, string> = {}
  for (const key of [
    'ESTACION_AGENT_CLAUDE_CONFIG_DIR',
    'ESTACION_AGENT_CLAUDE_SECURESTORAGE_CONFIG_DIR',
    'ESTACION_AGENT_TMPDIR',
    'ESTACION_AGENT_ANTHROPIC_API_KEY',
    'ESTACION_AGENT_ANTHROPIC_AUTH_TOKEN',
    'ESTACION_AGENT_ANTHROPIC_BASE_URL',
  ]) {
    const value = environment[key]
    if (value !== undefined) result[key] = value
  }
  return result
}

export function defaultClaudeHelperEntry(): string {
  const moduleUrl = new URL(import.meta.url)
  return fileURLToPath(
    moduleUrl.pathname.endsWith('.ts')
      ? new URL('../dist/claude-helper.mjs', moduleUrl)
      : new URL('./claude-helper.mjs', moduleUrl),
  )
}

/** @internal Exportado para probar directamente sus cuotas de backpressure. */
export class ClaudeHelperEventQueue {
  #events: Array<{ event: ChatEvent; bytes: number }> = []
  #bytes = 0
  #waiter: (() => void) | undefined
  #ended = false
  #error: Error | undefined

  push(event: ChatEvent): void {
    if (this.#ended || this.#error !== undefined) return
    const bytes = Buffer.byteLength(JSON.stringify(event), 'utf8')
    if (
      this.#events.length + 1 > CLAUDE_HELPER_MAX_BUFFERED_FRAMES ||
      this.#bytes + bytes > CLAUDE_HELPER_MAX_BUFFERED_BYTES
    ) {
      throw new Error('el helper Claude excedió el buffer de streaming')
    }
    this.#events.push({ event, bytes })
    this.#bytes += bytes
    this.#wake()
  }

  end(): void {
    this.#ended = true
    this.#wake()
  }

  fail(error: Error): void {
    if (this.#error !== undefined || this.#ended) return
    this.#error = error
    this.#wake()
  }

  async next(): Promise<IteratorResult<ChatEvent>> {
    for (;;) {
      const next = this.#events.shift()
      if (next !== undefined) {
        this.#bytes -= next.bytes
        return { done: false, value: next.event }
      }
      if (this.#error !== undefined) throw this.#error
      if (this.#ended) return { done: true, value: undefined }
      await new Promise<void>((resolve) => {
        this.#waiter = resolve
      })
    }
  }

  #wake(): void {
    const waiter = this.#waiter
    this.#waiter = undefined
    waiter?.()
  }
}

function defaultSignalProcessGroup(pid: number, signal: ProcessGroupSignal): void {
  process.kill(-pid, signal)
}

function validProcessGroup(child: ChildProcessWithoutNullStreams): number {
  const pid = child.pid
  if (!Number.isSafeInteger(pid) || (pid ?? 0) <= 1) throw new Error('PID inválido para el grupo del helper Claude')
  return pid!
}

function processGroupExists(pid: number, signalProcessGroup: SignalProcessGroup): boolean {
  try {
    signalProcessGroup(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

async function waitForProcessGroupExit(
  pid: number,
  timeoutMs: number,
  signalProcessGroup: SignalProcessGroup,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (processGroupExists(pid, signalProcessGroup)) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return false
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(25, remaining))
      timer.unref?.()
    })
  }
  return true
}

function sendProcessGroupSignal(pid: number, signal: NodeJS.Signals, signalProcessGroup: SignalProcessGroup): boolean {
  try {
    signalProcessGroup(pid, signal)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

/** Cierre verificable: primero SIGTERM y, si no sale, SIGKILL. */
export async function terminateClaudeHelper(
  child: ChildProcessWithoutNullStreams,
  termGraceMs: number,
  killGraceMs: number,
  signalProcessGroup: SignalProcessGroup = defaultSignalProcessGroup,
): Promise<void> {
  const pid = validProcessGroup(child)
  if (!processGroupExists(pid, signalProcessGroup)) return
  if (!sendProcessGroupSignal(pid, 'SIGTERM', signalProcessGroup)) return
  if (await waitForProcessGroupExit(pid, termGraceMs, signalProcessGroup)) return
  if (!sendProcessGroupSignal(pid, 'SIGKILL', signalProcessGroup)) return
  if (!(await waitForProcessGroupExit(pid, killGraceMs, signalProcessGroup))) {
    throw new Error('el helper Claude no confirmó cierre después de SIGKILL')
  }
}

interface ActiveTurn {
  readonly child: ChildProcessWithoutNullStreams
  readonly close: () => Promise<void>
}

export class ClaudeHelperAdapter implements AgentAdapter {
  readonly #options: Required<
    Omit<ClaudeHelperClientOptions, 'inheritedEnvironment' | 'spawnHelper' | 'signalProcessGroup'>
  > & {
    inheritedEnvironment: NodeJS.ProcessEnv
    spawnHelper: SpawnHelper
    signalProcessGroup: SignalProcessGroup
  }
  readonly #active = new Set<ActiveTurn>()

  constructor(options: ClaudeHelperClientOptions = {}) {
    this.#options = {
      helperEntry: options.helperEntry ?? defaultClaudeHelperEntry(),
      executable: options.executable ?? process.execPath,
      inheritedEnvironment: options.inheritedEnvironment ?? process.env,
      spawnHelper: options.spawnHelper ?? (spawn as SpawnHelper),
      signalProcessGroup: options.signalProcessGroup ?? defaultSignalProcessGroup,
      startupTimeoutMs: options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      writeTimeoutMs: options.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS,
      abortGraceMs: options.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS,
      killGraceMs: options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
      exitTimeoutMs: options.exitTimeoutMs ?? DEFAULT_EXIT_TIMEOUT_MS,
    }
  }

  async probe(): Promise<void> {
    const child = this.#spawn('native-compat', {}, ['--probe'])
    let termination: Promise<void> | undefined
    const terminate = (): Promise<void> => {
      if (termination !== undefined) return termination
      const attempt = terminateClaudeHelper(
        child,
        this.#options.abortGraceMs,
        this.#options.killGraceMs,
        this.#options.signalProcessGroup,
      )
      termination = attempt
      // El listener de stdout no puede esperar, pero la Promise queda
      // observada aquí y se vuelve a await con propagación antes de salir.
      void attempt
        .finally(() => {
          if (termination === attempt) termination = undefined
        })
        .catch(() => undefined)
      return attempt
    }
    const active: ActiveTurn = { child, close: terminate }
    this.#active.add(active)
    const decoder = new ClaudeHelperLineDecoder()
    let ready = false
    let protocolError: Error | undefined
    child.stdout.on('data', (chunk: Buffer) => {
      try {
        for (const raw of decoder.push(chunk)) {
          const message = claudeHelperOutboundSchema.parse(raw)
          if (ready || message.t !== 'ready' || message.sdkVersion !== SDK_VERSION) {
            throw new Error('respuesta inesperada del probe Claude')
          }
          ready = true
        }
      } catch (error) {
        protocolError = error instanceof Error ? error : new Error(String(error))
        void terminate()
      }
    })
    child.stderr.resume()
    child.once('error', (error) => {
      protocolError = error
    })

    let closeConfirmed = false
    try {
      const exited = await Promise.race([
        new Promise<boolean>((resolve) => child.once('close', (code) => resolve(code === 0))),
        new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), this.#options.startupTimeoutMs)
          timer.unref?.()
        }),
      ])
      if (!exited || !ready || protocolError !== undefined) {
        await terminate()
        closeConfirmed = true
        throw protocolError ?? new Error('el helper Claude no superó su probe de arranque')
      }
      decoder.finish()
      await terminate()
      closeConfirmed = true
    } finally {
      if (!closeConfirmed) {
        await terminate()
        closeConfirmed = true
      }
      if (closeConfirmed) this.#active.delete(active)
    }
  }

  async *ejecutarTurno(options: TurnoOpciones): AsyncIterable<ChatEvent> {
    // Un turno cancelado antes de entrar al adapter no debe lanzar ni revelar
    // prompt/entorno a un proceso que ya no tiene trabajo autorizado.
    if (options.abort.aborted) return
    const profile = options.profile ?? 'managed-safe'
    const child = this.#spawn(profile, options.env)
    const queue = new ClaudeHelperEventQueue()
    const decoder = new ClaudeHelperLineDecoder()
    const approvalIds = new Set<string>()
    const pendingApprovals = new Map<string, number>()
    const approvalTasks = new Set<Promise<void>>()
    let pendingApprovalBytes = 0
    let ready = false
    let started = false
    let completed = false
    let aborted: boolean = options.abort.aborted
    let abortSent = false
    let settled = false
    let stderrBytes = 0
    let shutdownTimer: ReturnType<typeof setTimeout> | undefined
    let exitTimer: ReturnType<typeof setTimeout> | undefined

    const send = (message: ClaudeHelperInbound): Promise<void> =>
      writeClaudeHelperFrame(child.stdin, 'inbound', message, this.#options.writeTimeoutMs)

    const terminate = async (): Promise<void> => {
      if (shutdownTimer !== undefined) clearTimeout(shutdownTimer)
      if (exitTimer !== undefined) clearTimeout(exitTimer)
      await terminateClaudeHelper(
        child,
        this.#options.abortGraceMs,
        this.#options.killGraceMs,
        this.#options.signalProcessGroup,
      )
    }

    const active: ActiveTurn = { child, close: terminate }
    this.#active.add(active)

    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      queue.fail(new Error(safeErrorMessage(error)))
      void terminate().catch(() => undefined)
    }

    const scheduleAbortTeardown = (): void => {
      if (shutdownTimer !== undefined || child.exitCode !== null || child.signalCode !== null) return
      shutdownTimer = setTimeout(() => {
        void terminate().catch(fail)
      }, this.#options.abortGraceMs)
      shutdownTimer.unref?.()
    }

    const abort = (): void => {
      aborted = true
      pendingApprovals.clear()
      pendingApprovalBytes = 0
      if (ready && !abortSent && !completed && child.stdin.writable && !child.stdin.destroyed) {
        abortSent = true
        void send({ v: CLAUDE_HELPER_PROTOCOL_VERSION, t: 'abort' }).catch(() => undefined)
      }
      scheduleAbortTeardown()
    }
    options.abort.addEventListener('abort', abort, { once: true })

    const sendStart = async (): Promise<void> => {
      const startOptions: ClaudeHelperStartOptions = {
        prompt: options.prompt,
        cwd: options.cwd,
        resume: options.resume,
        env: claudeHelperTurnEnvironment(profile, options.env),
        profile,
        ...(options.managedFilesystem === undefined ? {} : { managedFilesystem: options.managedFilesystem }),
      }
      // Se fija antes de escribir: un pipe de prueba o un helper local puede
      // contestar sincrónicamente dentro de `write()`.
      started = true
      await send({ v: CLAUDE_HELPER_PROTOCOL_VERSION, t: 'start', options: startOptions })
      if (aborted) abort()
    }

    const handleApproval = (message: Extract<ClaudeHelperOutbound, { t: 'approval' }>): void => {
      if (approvalIds.has(message.requestId)) throw new Error('approval duplicada del helper Claude')
      const bytes = Buffer.byteLength(JSON.stringify(message), 'utf8')
      if (
        approvalIds.size + 1 > CLAUDE_HELPER_MAX_BUFFERED_FRAMES ||
        pendingApprovalBytes + bytes > CLAUDE_HELPER_MAX_BUFFERED_BYTES
      ) {
        throw new Error('el helper Claude excedió la cuota de aprobaciones pendientes')
      }
      approvalIds.add(message.requestId)
      pendingApprovals.set(message.requestId, bytes)
      pendingApprovalBytes += bytes
      const releasePending = (): void => {
        const pendingBytes = pendingApprovals.get(message.requestId)
        if (pendingBytes === undefined) return
        pendingApprovals.delete(message.requestId)
        pendingApprovalBytes -= pendingBytes
      }
      const task = options
        .pedirAprobacion(message.request)
        .then(async (response) => {
          if (aborted || completed || settled || child.stdin.destroyed) return
          // La decisión ya está fijada por el host antes de escribir. Si el
          // peer responde sincrónicamente dentro de `write`, complete no debe
          // confundirse con una aprobación aún sin decisión.
          releasePending()
          await send({
            v: CLAUDE_HELPER_PROTOCOL_VERSION,
            t: 'approval-result',
            requestId: message.requestId,
            response,
          })
        })
        .catch(fail)
        .finally(() => {
          releasePending()
          approvalTasks.delete(task)
        })
      approvalTasks.add(task)
    }

    const handleMessage = (raw: unknown): void => {
      const message = claudeHelperOutboundSchema.parse(raw)
      if (!ready) {
        if (message.t !== 'ready' || message.sdkVersion !== SDK_VERSION) {
          throw new Error('el helper Claude no inició con la versión esperada')
        }
        ready = true
        clearTimeout(startupTimer)
        if (aborted) {
          // `abort` pudo ganar mientras el helper arrancaba. No se envía
          // `start`: hacerlo expondría el prompt y permitiría comenzar efectos
          // después de que el usuario ya detuvo el turno.
          void terminate().catch(fail)
          return
        }
        void sendStart().catch(fail)
        return
      }
      if (!started) throw new Error('el helper Claude emitió datos antes de aceptar el turno')
      switch (message.t) {
        case 'ready':
          throw new Error('el helper Claude repitió ready')
        case 'event':
          if (completed) throw new Error('el helper Claude emitió un evento después de complete')
          queue.push(message.event)
          return
        case 'approval':
          if (completed || aborted) throw new Error('el helper Claude pidió aprobación fuera de un turno activo')
          handleApproval(message)
          return
        case 'error':
          fail(new Error(message.message))
          return
        case 'complete':
          if (completed) throw new Error('el helper Claude repitió complete')
          if (pendingApprovals.size !== 0) {
            throw new Error('el helper Claude completó con una aprobación todavía pendiente')
          }
          completed = true
          exitTimer = setTimeout(
            () => fail(new Error('el helper Claude no salió después de complete')),
            this.#options.exitTimeoutMs,
          )
          exitTimer.unref?.()
      }
    }

    const startupTimer = setTimeout(
      () => fail(new Error('timeout arrancando el helper Claude')),
      this.#options.startupTimeoutMs,
    )
    startupTimer.unref?.()
    child.stdout.on('data', (chunk: Buffer) => {
      try {
        for (const message of decoder.push(chunk)) handleMessage(message)
      } catch (error) {
        fail(error)
      }
    })
    child.stdout.once('end', () => {
      try {
        decoder.finish()
      } catch (error) {
        fail(error)
      }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length
      if (stderrBytes > MAX_STDERR_BYTES) fail(new Error('el helper Claude excedió el límite de stderr'))
    })
    child.stdin.on('error', fail)
    child.once('error', fail)
    child.once('close', (code, signal) => {
      void (async () => {
        clearTimeout(startupTimer)
        if (shutdownTimer !== undefined) clearTimeout(shutdownTimer)
        if (exitTimer !== undefined) clearTimeout(exitTimer)
        // `close` confirma al líder, no a sus descendientes. El PGID privado
        // debe desaparecer antes de resolver el turno o el shutdown.
        await terminate()
        this.#active.delete(active)
        if (settled) return
        settled = true
        if (aborted) queue.end()
        else if (completed && code === 0 && signal === null) queue.end()
        else
          queue.fail(
            new Error(`el helper Claude terminó inesperadamente (${signal ?? `código ${code ?? 'desconocido'}`})`),
          )
      })().catch(fail)
    })

    if (aborted) abort()

    try {
      for (;;) {
        const next = await queue.next()
        if (next.done) return
        yield next.value
      }
    } finally {
      options.abort.removeEventListener('abort', abort)
      approvalTasks.clear()
      if (child.exitCode === null && child.signalCode === null) await terminate()
      this.#active.delete(active)
    }
  }

  async dispose(): Promise<void> {
    const active = [...this.#active]
    const results = await Promise.allSettled(
      active.map(async (turn) => {
        await turn.close()
        this.#active.delete(turn)
      }),
    )
    const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'varios helpers Claude no confirmaron cierre')
  }

  #spawn(profile: ExecutionProfile, turnEnvironment: Record<string, string>, args: readonly string[] = []) {
    return this.#options.spawnHelper(this.#options.executable, [this.#options.helperEntry, ...args], {
      env: claudeHelperEnvironment(profile, turnEnvironment, this.#options.inheritedEnvironment),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: true,
    })
  }
}
