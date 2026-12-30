import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import type { Readable, Writable } from 'node:stream'
import { ClaudeAdapter } from './claude-adapter.js'
import type { AgentAdapter, RespuestaAprobacion } from './agent-adapter.js'
import {
  CLAUDE_HELPER_MAX_BUFFERED_BYTES,
  CLAUDE_HELPER_MAX_BUFFERED_FRAMES,
  CLAUDE_HELPER_PROTOCOL_VERSION,
  ClaudeHelperLineDecoder,
  claudeHelperInboundSchema,
  encodeClaudeHelperFrame,
  writeClaudeHelperFrame,
  type ClaudeHelperInbound,
  type ClaudeHelperOutbound,
} from './claude-helper-protocol.js'
import { redactSensitiveText } from './redaction.js'

const SDK_VERSION = '0.3.227'
const WRITE_TIMEOUT_MS = 5_000
const SHUTDOWN_TIMEOUT_MS = 2_000

export interface ClaudeHelperServerDependencies {
  readonly input: Readable
  readonly output: Writable
  readonly arguments: readonly string[]
  readonly createAdapter: () => AgentAdapter
  readonly assertNativeRuntime: () => void
  readonly setExitCode: (code: number) => void
  readonly onSignal: (signal: 'SIGTERM' | 'SIGINT', handler: () => void) => () => void
  readonly writeTimeoutMs: number
  readonly shutdownTimeoutMs: number
}

export interface ClaudeHelperServer {
  readonly done: Promise<void>
}

function safeErrorMessage(error: unknown): string {
  return redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 16_384)
}

export function assertClaudeNativeRuntime(): void {
  const require = createRequire(import.meta.url)
  require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`)
}

function defaultSignalHandler(signal: 'SIGTERM' | 'SIGINT', handler: () => void): () => void {
  process.once(signal, handler)
  return () => process.off(signal, handler)
}

export async function runClaudeHelperServer(
  overrides: Partial<ClaudeHelperServerDependencies> = {},
): Promise<ClaudeHelperServer> {
  const dependencies: ClaudeHelperServerDependencies = {
    input: process.stdin,
    output: process.stdout,
    arguments: process.argv.slice(2),
    createAdapter: () => new ClaudeAdapter(),
    assertNativeRuntime: assertClaudeNativeRuntime,
    setExitCode: (code) => {
      process.exitCode = code
    },
    onSignal: defaultSignalHandler,
    writeTimeoutMs: WRITE_TIMEOUT_MS,
    shutdownTimeoutMs: SHUTDOWN_TIMEOUT_MS,
    ...overrides,
  }
  dependencies.assertNativeRuntime()
  let sendTail = Promise.resolve()
  const send = (message: ClaudeHelperOutbound): Promise<void> => {
    const operation = sendTail.then(() =>
      writeClaudeHelperFrame(dependencies.output, 'outbound', message, dependencies.writeTimeoutMs),
    )
    sendTail = operation.catch(() => undefined)
    return operation
  }

  await send({ v: CLAUDE_HELPER_PROTOCOL_VERSION, t: 'ready', sdkVersion: SDK_VERSION })
  if (dependencies.arguments.includes('--probe')) {
    await sendTail
    dependencies.input.destroy()
    dependencies.output.end()
    return { done: Promise.resolve() }
  }

  let resolveDone!: () => void
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  const decoder = new ClaudeHelperLineDecoder()
  const adapter = dependencies.createAdapter()
  const abortController = new AbortController()
  const pendingApprovals = new Map<
    string,
    { readonly bytes: number; readonly resolve: (response: RespuestaAprobacion) => void }
  >()
  let approvalCount = 0
  let pendingApprovalBytes = 0
  let started = false
  let finished = false
  let cleanupSignals = (): void => undefined

  const rejectPending = (reason: string): void => {
    for (const pending of pendingApprovals.values()) pending.resolve({ permitir: false, razon: reason })
    pendingApprovals.clear()
    pendingApprovalBytes = 0
  }

  const abort = (): void => {
    if (!abortController.signal.aborted) abortController.abort()
    rejectPending('el host canceló el turno')
  }

  const close = async (): Promise<void> => {
    cleanupSignals()
    dependencies.input.destroy()
    await sendTail
    dependencies.output.end()
    resolveDone()
  }

  const execute = async (message: Extract<ClaudeHelperInbound, { t: 'start' }>): Promise<void> => {
    try {
      for await (const event of adapter.ejecutarTurno({
        ...message.options,
        abort: abortController.signal,
        pedirAprobacion: async (request) => {
          if (abortController.signal.aborted) return { permitir: false, razon: 'el host canceló el turno' }
          const requestId = randomBytes(16).toString('hex')
          const frame: ClaudeHelperOutbound = {
            v: CLAUDE_HELPER_PROTOCOL_VERSION,
            t: 'approval',
            requestId,
            request,
          }
          const bytes = encodeClaudeHelperFrame('outbound', frame).length
          if (
            approvalCount + 1 > CLAUDE_HELPER_MAX_BUFFERED_FRAMES ||
            pendingApprovalBytes + bytes > CLAUDE_HELPER_MAX_BUFFERED_BYTES
          ) {
            throw new Error('el helper Claude excedió la cuota de aprobaciones pendientes')
          }
          approvalCount++
          pendingApprovalBytes += bytes
          const response = new Promise<RespuestaAprobacion>((resolve) => {
            pendingApprovals.set(requestId, { bytes, resolve })
          })
          try {
            await send(frame)
          } catch (error) {
            if (pendingApprovals.delete(requestId)) pendingApprovalBytes -= bytes
            throw error
          }
          return await response
        },
      })) {
        await send({ v: CLAUDE_HELPER_PROTOCOL_VERSION, t: 'event', event })
      }
      if (!finished) {
        finished = true
        rejectPending('el helper Claude terminó')
        await send({ v: CLAUDE_HELPER_PROTOCOL_VERSION, t: 'complete' })
      }
    } catch (error) {
      if (!finished) {
        finished = true
        rejectPending('el helper Claude terminó con error')
        await send({ v: CLAUDE_HELPER_PROTOCOL_VERSION, t: 'error', message: safeErrorMessage(error) }).catch(
          () => undefined,
        )
      }
      dependencies.setExitCode(1)
    } finally {
      finished = true
      rejectPending('el helper Claude terminó')
      await close()
    }
  }

  const handle = (raw: unknown): void => {
    const message = claudeHelperInboundSchema.parse(raw)
    switch (message.t) {
      case 'start':
        if (started || finished) throw new Error('start duplicado para el helper Claude')
        started = true
        void execute(message)
        return
      case 'approval-result': {
        if (!started || finished) throw new Error('respuesta de aprobación fuera de un turno activo')
        const pending = pendingApprovals.get(message.requestId)
        if (pending === undefined) throw new Error('respuesta de aprobación desconocida o duplicada')
        pendingApprovals.delete(message.requestId)
        pendingApprovalBytes -= pending.bytes
        pending.resolve(message.response)
        return
      }
      case 'abort':
        if (!started || finished) throw new Error('abort fuera de un turno activo')
        abort()
    }
  }

  const fatalProtocol = (error: unknown): void => {
    if (finished) return
    finished = true
    abort()
    void send({ v: CLAUDE_HELPER_PROTOCOL_VERSION, t: 'error', message: safeErrorMessage(error) })
      .catch(() => undefined)
      .finally(() => {
        dependencies.setExitCode(1)
        void close()
      })
  }

  dependencies.input.on('data', (chunk: Buffer) => {
    try {
      for (const message of decoder.push(chunk)) handle(message)
    } catch (error) {
      fatalProtocol(error)
    }
  })
  dependencies.input.once('end', () => {
    try {
      decoder.finish()
      if (!finished) fatalProtocol(new Error('el host cerró el pipe antes de completar el turno'))
    } catch (error) {
      fatalProtocol(error)
    }
  })
  dependencies.input.once('error', fatalProtocol)
  dependencies.output.once('error', () => {
    abort()
    dependencies.setExitCode(1)
    dependencies.input.destroy()
    resolveDone()
  })

  const terminate = (): void => {
    abort()
    const timer = setTimeout(() => {
      dependencies.setExitCode(1)
      dependencies.input.destroy()
      dependencies.output.destroy()
      resolveDone()
    }, dependencies.shutdownTimeoutMs)
    timer.unref?.()
  }
  const removeSigterm = dependencies.onSignal('SIGTERM', terminate)
  const removeSigint = dependencies.onSignal('SIGINT', terminate)
  cleanupSignals = () => {
    removeSigterm()
    removeSigint()
  }
  return { done }
}

if (process.env.VITEST === undefined) {
  process.umask(0o077)
  process.title = 'estacion-claude-helper'
  await runClaudeHelperServer()
    .then((server) => server.done)
    .catch((error) => {
      // Si falla antes de abrir el protocolo (por ejemplo, falta el binario
      // nativo), no se imprime el entorno ni se intenta continuar parcialmente.
      process.stderr.write(`estacion-claude-helper: ${safeErrorMessage(error)}\n`)
      process.exitCode = 1
    })
}
