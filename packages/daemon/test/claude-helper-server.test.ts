import { PassThrough } from 'node:stream'
import { unknownApprovalContext } from '@estacion/protocol'
import { expect, test, vi } from 'vitest'
import type { AgentAdapter } from '../src/agent-adapter.js'
import { assertClaudeNativeRuntime, runClaudeHelperServer } from '../src/claude-helper.js'
import {
  ClaudeHelperLineDecoder,
  encodeClaudeHelperFrame,
  type ClaudeHelperInbound,
  type ClaudeHelperOutbound,
} from '../src/claude-helper-protocol.js'

function turnOptions() {
  return {
    prompt: 'hola',
    cwd: '/private/worktree',
    resume: null,
    env: {
      ESTACION_AGENT_CLAUDE_CONFIG_DIR: '/private/claude',
      ESTACION_AGENT_TMPDIR: '/private/tmp',
    },
    profile: 'managed-safe' as const,
  }
}

function harness(adapter: AgentAdapter, arguments_: readonly string[] = []) {
  const input = new PassThrough()
  const output = new PassThrough()
  const frames: ClaudeHelperOutbound[] = []
  const decoder = new ClaudeHelperLineDecoder()
  output.on('data', (chunk: Buffer) => {
    frames.push(...(decoder.push(chunk) as ClaudeHelperOutbound[]))
  })
  const exitCodes: number[] = []
  const signals = new Map<'SIGTERM' | 'SIGINT', () => void>()
  const removals = [vi.fn(), vi.fn()]
  let signalIndex = 0
  const created = vi.fn(() => adapter)
  const nativeProbe = vi.fn()
  const server = runClaudeHelperServer({
    input,
    output,
    arguments: arguments_,
    createAdapter: created,
    assertNativeRuntime: nativeProbe,
    setExitCode: (code) => exitCodes.push(code),
    onSignal: (signal, handler) => {
      signals.set(signal, handler)
      return removals[signalIndex++]!
    },
    writeTimeoutMs: 100,
    shutdownTimeoutMs: 10,
  })
  return { input, output, frames, exitCodes, signals, removals, created, nativeProbe, server }
}

function send(input: PassThrough, message: ClaudeHelperInbound): void {
  input.write(encodeClaudeHelperFrame('inbound', message))
}

test('el runtime nativo oficial instalado es resoluble por el helper', () => {
  expect(() => assertClaudeNativeRuntime()).not.toThrow()
})

test('probe valida el runtime, emite un único ready y no construye el adapter', async () => {
  const state = harness(
    {
      async *ejecutarTurno() {
        yield* []
      },
    },
    ['--probe'],
  )
  const server = await state.server
  await server.done

  expect(state.nativeProbe).toHaveBeenCalledOnce()
  expect(state.created).not.toHaveBeenCalled()
  expect(state.frames).toEqual([{ v: 1, t: 'ready', sdkVersion: '0.3.227' }])
  expect(state.input.destroyed).toBe(true)
  expect(state.output.writableEnded).toBe(true)
})

test('streaming, aprobación y pregunta completan por el pipe privado', async () => {
  const approvals: unknown[] = []
  const adapter: AgentAdapter = {
    async *ejecutarTurno(options) {
      approvals.push(
        await options.pedirAprobacion({
          id: 'provider-approval',
          herramientaId: 'tool-1',
          nombre: 'Bash',
          titulo: 'Ejecutar',
          descripcion: '',
          detalle: '{}',
          contexto: unknownApprovalContext('Bash'),
          esPregunta: false,
          opciones: [],
        }),
      )
      approvals.push(
        await options.pedirAprobacion({
          id: 'provider-question',
          herramientaId: 'tool-2',
          nombre: 'AskUserQuestion',
          titulo: '¿Valor?',
          descripcion: '',
          detalle: '',
          contexto: unknownApprovalContext('AskUserQuestion'),
          esPregunta: true,
          opciones: ['uno'],
          respuestaSecreta: true,
        }),
      )
      yield { t: 'texto-parcial', delta: 'hola' }
      yield { t: 'turno-completo', costoUsd: null }
    },
  }
  const state = harness(adapter)
  const server = await state.server
  send(state.input, { v: 1, t: 'start', options: turnOptions() })

  await vi.waitFor(() => expect(state.frames.filter((frame) => frame.t === 'approval')).toHaveLength(1))
  const first = state.frames.find((frame) => frame.t === 'approval')!
  send(state.input, {
    v: 1,
    t: 'approval-result',
    requestId: first.requestId,
    response: { permitir: true, entradaActualizada: { command: 'pwd' } },
  })
  await vi.waitFor(() => expect(state.frames.filter((frame) => frame.t === 'approval')).toHaveLength(2))
  const second = state.frames.filter((frame) => frame.t === 'approval')[1]!
  send(state.input, {
    v: 1,
    t: 'approval-result',
    requestId: second.requestId,
    response: { permitir: true, respuesta: 'privado', esRespuesta: true },
  })
  await server.done

  expect(approvals).toEqual([
    { permitir: true, entradaActualizada: { command: 'pwd' } },
    { permitir: true, respuesta: 'privado', esRespuesta: true },
  ])
  expect(state.frames.slice(-3)).toEqual([
    { v: 1, t: 'event', event: { t: 'texto-parcial', delta: 'hola' } },
    { v: 1, t: 'event', event: { t: 'turno-completo', costoUsd: null } },
    { v: 1, t: 'complete' },
  ])
  expect(state.exitCodes).toEqual([])
  expect(state.removals).toEqual([expect.any(Function), expect.any(Function)])
  expect(state.removals[0]).toHaveBeenCalledOnce()
  expect(state.removals[1]).toHaveBeenCalledOnce()
})

test('un adapter que falla emite error redactado, fija exit 1 y cierra', async () => {
  const adapter: AgentAdapter = {
    async *ejecutarTurno() {
      yield* []
      throw new Error('ANTHROPIC_API_KEY=supersecretvalue')
    },
  }
  const state = harness(adapter)
  const server = await state.server
  send(state.input, { v: 1, t: 'start', options: turnOptions() })
  await server.done

  const error = state.frames.find((frame) => frame.t === 'error')
  expect(error).toMatchObject({ t: 'error', message: expect.stringContaining('REDACTADO') })
  expect(JSON.stringify(error)).not.toContain('supersecretvalue')
  expect(state.exitCodes).toEqual([1])

  const nonError = harness({
    async *ejecutarTurno() {
      yield* []
      throw 'fallo no Error'
    },
  })
  const nonErrorServer = await nonError.server
  send(nonError.input, { v: 1, t: 'start', options: turnOptions() })
  await nonErrorServer.done
  expect(nonError.frames.at(-1)).toMatchObject({ t: 'error', message: 'fallo no Error' })
})

test('JSON inválido y respuestas desconocidas fallan cerrados', async () => {
  for (const writeInvalid of [
    (input: PassThrough) => input.write('{no-json}\n'),
    (input: PassThrough) =>
      send(input, {
        v: 1,
        t: 'approval-result',
        requestId: 'unknown',
        response: { permitir: false, razon: 'no' },
      }),
  ]) {
    const state = harness({
      async *ejecutarTurno() {
        yield* []
      },
    })
    const server = await state.server
    writeInvalid(state.input)
    await server.done
    expect(state.frames.at(-1)).toMatchObject({ t: 'error' })
    expect(state.exitCodes).toEqual([1])
  }
})

test('start duplicado, abort prematuro y approval desconocida tras start son fatales', async () => {
  const hanging: AgentAdapter = {
    async *ejecutarTurno(options) {
      await new Promise<void>((resolve) => options.abort.addEventListener('abort', () => resolve(), { once: true }))
      yield* []
    },
  }
  for (const writeInvalid of [
    (input: PassThrough) => send(input, { v: 1, t: 'abort' }),
    (input: PassThrough) => {
      send(input, { v: 1, t: 'start', options: turnOptions() })
      send(input, { v: 1, t: 'start', options: turnOptions() })
    },
    (input: PassThrough) => {
      send(input, { v: 1, t: 'start', options: turnOptions() })
      send(input, {
        v: 1,
        t: 'approval-result',
        requestId: 'unknown-after-start',
        response: { permitir: false, razon: 'no' },
      })
    },
  ]) {
    const state = harness(hanging)
    const server = await state.server
    writeInvalid(state.input)
    await server.done
    expect(state.frames.some((frame) => frame.t === 'error')).toBe(true)
    expect(state.exitCodes).toContain(1)
  }
})

test('EOF truncado, EOF prematuro y error del input terminan con error', async () => {
  for (const closeInput of [
    (input: PassThrough) => {
      input.write('{"v":1')
      input.end()
    },
    (input: PassThrough) => input.end(),
    (input: PassThrough) => input.emit('error', new Error('input roto')),
  ]) {
    const state = harness({
      async *ejecutarTurno() {
        yield* []
      },
    })
    const server = await state.server
    closeInput(state.input)
    await server.done
    expect(state.frames.at(-1)).toMatchObject({ t: 'error' })
    expect(state.exitCodes).toEqual([1])
  }
})

test('abort de protocolo resuelve una approval pendiente como denegada', async () => {
  const responses: unknown[] = []
  const adapter: AgentAdapter = {
    async *ejecutarTurno(options) {
      responses.push(
        await options.pedirAprobacion({
          id: 'approval',
          herramientaId: 'tool',
          nombre: 'Bash',
          titulo: 'x',
          descripcion: '',
          detalle: '{}',
          contexto: unknownApprovalContext('Bash'),
          esPregunta: false,
          opciones: [],
        }),
      )
      yield* []
    },
  }
  const state = harness(adapter)
  const server = await state.server
  send(state.input, { v: 1, t: 'start', options: turnOptions() })
  await vi.waitFor(() => expect(state.frames.some((frame) => frame.t === 'approval')).toBe(true))
  send(state.input, { v: 1, t: 'abort' })
  await server.done

  expect(responses).toEqual([{ permitir: false, razon: 'el host canceló el turno' }])
  expect(state.frames.at(-1)).toEqual({ v: 1, t: 'complete' })
})

test('dos abort son idempotentes y pedir después de abort devuelve deny inmediato', async () => {
  const responses: unknown[] = []
  const adapter: AgentAdapter = {
    async *ejecutarTurno(options) {
      await new Promise<void>((resolve) => options.abort.addEventListener('abort', () => resolve(), { once: true }))
      responses.push(
        await options.pedirAprobacion({
          id: 'late',
          herramientaId: 'late-tool',
          nombre: 'Bash',
          titulo: 'late',
          descripcion: '',
          detalle: '{}',
          contexto: unknownApprovalContext('Bash'),
          esPregunta: false,
          opciones: [],
        }),
      )
      yield* []
    },
  }
  const state = harness(adapter)
  const server = await state.server
  send(state.input, { v: 1, t: 'start', options: turnOptions() })
  send(state.input, { v: 1, t: 'abort' })
  send(state.input, { v: 1, t: 'abort' })
  await server.done
  expect(responses).toEqual([{ permitir: false, razon: 'el host canceló el turno' }])
})

test('un pipe que se cierra al enviar approval no deja continuar el turno', async () => {
  const adapter: AgentAdapter = {
    async *ejecutarTurno(options) {
      await options.pedirAprobacion({
        id: 'approval',
        herramientaId: 'tool',
        nombre: 'Bash',
        titulo: 'x',
        descripcion: '',
        detalle: '{}',
        contexto: unknownApprovalContext('Bash'),
        esPregunta: false,
        opciones: [],
      })
      yield* []
    },
  }
  const state = harness(adapter)
  const server = await state.server
  state.output.end()
  send(state.input, { v: 1, t: 'start', options: turnOptions() })
  await server.done
  expect(state.exitCodes).toContain(1)
})

test('el helper limita approvals concurrentes antes de llenar el pipe', async () => {
  const adapter: AgentAdapter = {
    async *ejecutarTurno(options) {
      await Promise.all(
        Array.from({ length: 513 }, (_, index) =>
          options.pedirAprobacion({
            id: `approval-${index}`,
            herramientaId: `tool-${index}`,
            nombre: 'Bash',
            titulo: 'Ejecutar',
            descripcion: '',
            detalle: '{}',
            contexto: unknownApprovalContext('Bash'),
            esPregunta: false,
            opciones: [],
          }),
        ),
      )
      yield* []
    },
  }
  const state = harness(adapter)
  const server = await state.server
  send(state.input, { v: 1, t: 'start', options: turnOptions() })
  await server.done

  expect(state.frames.filter((frame) => frame.t === 'approval')).toHaveLength(512)
  expect(state.frames.at(-1)).toMatchObject({ t: 'error', message: expect.stringMatching(/cuota de aprobaciones/) })
  expect(state.exitCodes).toContain(1)
})

test('SIGTERM aborta cooperativamente y el watchdog destruye un adapter que lo ignora', async () => {
  const cooperative: AgentAdapter = {
    async *ejecutarTurno(options) {
      await new Promise<void>((resolve) => {
        if (options.abort.aborted) resolve()
        else options.abort.addEventListener('abort', () => resolve(), { once: true })
      })
      yield* []
    },
  }
  const first = harness(cooperative)
  const firstServer = await first.server
  send(first.input, { v: 1, t: 'start', options: turnOptions() })
  first.signals.get('SIGTERM')!()
  await firstServer.done
  expect(first.frames.at(-1)).toEqual({ v: 1, t: 'complete' })

  vi.useFakeTimers()
  const hanging: AgentAdapter = {
    async *ejecutarTurno() {
      await new Promise(() => undefined)
      yield* []
    },
  }
  const second = harness(hanging)
  const secondServer = await second.server
  send(second.input, { v: 1, t: 'start', options: turnOptions() })
  second.signals.get('SIGINT')!()
  await vi.advanceTimersByTimeAsync(10)
  await secondServer.done
  expect(second.exitCodes).toContain(1)
  expect(second.output.destroyed).toBe(true)
  vi.useRealTimers()
})

test('un error del output aborta el adapter y resuelve done', async () => {
  const adapter: AgentAdapter = {
    async *ejecutarTurno() {
      yield* []
    },
  }
  const state = harness(adapter)
  const server = await state.server
  state.output.emit('error', new Error('output roto'))
  await server.done

  expect(state.exitCodes).toEqual([1])
  expect(state.input.destroyed).toBe(true)

  const repeated = harness(adapter)
  const repeatedServer = await repeated.server
  repeated.input.write('{primero}\n')
  repeated.input.write('{segundo}\n')
  await repeatedServer.done
  expect(repeated.exitCodes).toEqual([1])
})
