import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { unknownApprovalContext, type ChatEvent } from '@estacion/protocol'
import { expect, test, vi } from 'vitest'
import {
  ClaudeHelperAdapter,
  ClaudeHelperEventQueue,
  claudeHelperEnvironment,
  claudeHelperTurnEnvironment,
  defaultClaudeHelperEntry,
  terminateClaudeHelper,
} from '../src/claude-helper-client.js'
import {
  CLAUDE_HELPER_PROTOCOL_VERSION,
  ClaudeHelperLineDecoder,
  claudeHelperInboundSchema,
  encodeClaudeHelperFrame,
  type ClaudeHelperInbound,
  type ClaudeHelperOutbound,
} from '../src/claude-helper-protocol.js'

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly pid: number
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null

  constructor(pid = 42_424) {
    super()
    this.pid = pid
  }

  send(message: ClaudeHelperOutbound): void {
    this.stdout.write(encodeClaudeHelperFrame('outbound', message))
  }

  close(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code
    this.signalCode = signal
    this.stdout.end()
    this.stderr.end()
    this.emit('exit', code, signal)
    this.emit('close', code, signal)
  }

  asChild(): ChildProcessWithoutNullStreams {
    return this as unknown as ChildProcessWithoutNullStreams
  }
}

function groupHarness(child: FakeChild, ignoreTerm = false) {
  let exists = true
  const signals: Array<NodeJS.Signals | 0> = []
  const signal = vi.fn((pid: number, value: NodeJS.Signals | 0) => {
    expect(pid).toBe(child.pid)
    if (!exists) throw Object.assign(new Error('missing group'), { code: 'ESRCH' })
    signals.push(value)
    if (value === 'SIGTERM' && !ignoreTerm) {
      exists = false
      child.close(null, 'SIGTERM')
    }
    if (value === 'SIGKILL') {
      exists = false
      child.close(null, 'SIGKILL')
    }
  })
  return { signal, signals, remove: () => (exists = false) }
}

function respondToInput(child: FakeChild, handler: (message: ClaudeHelperInbound) => void): void {
  const decoder = new ClaudeHelperLineDecoder()
  child.stdin.on('data', (chunk: Buffer) => {
    for (const raw of decoder.push(chunk)) handler(claudeHelperInboundSchema.parse(raw))
  })
}

function adapterFor(
  child: FakeChild,
  signalProcessGroup: (pid: number, signal: NodeJS.Signals | 0) => void,
): ClaudeHelperAdapter {
  return new ClaudeHelperAdapter({
    helperEntry: '/private/daemon/claude-helper.mjs',
    executable: '/private/Estacion',
    inheritedEnvironment: { HOME: '/Users/test', PATH: '/usr/bin:/bin', ANTHROPIC_API_KEY: 'claude-only' },
    spawnHelper: () => child.asChild(),
    signalProcessGroup,
    startupTimeoutMs: 100,
    writeTimeoutMs: 100,
    abortGraceMs: 10,
    killGraceMs: 10,
    exitTimeoutMs: 100,
  })
}

const options = (overrides: Partial<Parameters<ClaudeHelperAdapter['ejecutarTurno']>[0]> = {}) => ({
  prompt: 'hola',
  cwd: '/private/worktree',
  resume: null,
  env: {
    ESTACION_AGENT_CLAUDE_CONFIG_DIR: '/private/claude',
    ESTACION_AGENT_TMPDIR: '/private/tmp',
    ESTACION_AGENT_ANTHROPIC_API_KEY: 'claude-explicit',
    ESTACION_AGENT_OPENAI_API_KEY: 'cross-provider-secret',
  },
  profile: 'managed-safe' as const,
  abort: new AbortController().signal,
  pedirAprobacion: async () => ({ permitir: false as const, razon: 'no' }),
  ...overrides,
})

async function collect(adapter: ClaudeHelperAdapter, turn = options()): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  for await (const event of adapter.ejecutarTurno(turn)) events.push(event)
  return events
}

function approvalFrame(requestId: string, detail = '{}'): ClaudeHelperOutbound {
  return {
    v: 1,
    t: 'approval',
    requestId,
    request: {
      id: `provider-${requestId}`,
      herramientaId: `tool-${requestId}`,
      nombre: 'Bash',
      titulo: 'Ejecutar',
      descripcion: '',
      detalle: detail,
      contexto: unknownApprovalContext('Bash'),
      esPregunta: false,
      opciones: [],
    },
  }
}

test('el entorno del helper usa allowlist exclusiva de Claude y omite secretos cruzados', () => {
  const inherited = {
    HOME: '/Users/test',
    PATH: '/usr/bin:/bin',
    LANG: 'es_CO.UTF-8',
    LC_CTYPE: 'UTF-8',
    ANTHROPIC_API_KEY: 'anthropic',
    OPENAI_API_KEY: 'openai',
    AWS_SECRET_ACCESS_KEY: 'aws',
    GITHUB_TOKEN: 'github',
    GH_TOKEN: 'gh',
    NPM_TOKEN: 'npm',
    SSH_AUTH_SOCK: '/private/ssh.sock',
    ESTACION_AGENT_OPENAI_API_KEY: 'internal-openai',
    NODE_OPTIONS: '--require /tmp/evil.js',
  }
  const turn = {
    ESTACION_AGENT_CLAUDE_CONFIG_DIR: '/private/claude',
    ESTACION_AGENT_CLAUDE_SECURESTORAGE_CONFIG_DIR: '/private/claude-secure',
    ESTACION_AGENT_TMPDIR: '/private/tmp',
    ESTACION_AGENT_ANTHROPIC_AUTH_TOKEN: 'explicit-anthropic',
    ESTACION_AGENT_OPENAI_API_KEY: 'cross-provider',
  }
  const environment = claudeHelperEnvironment('managed-safe', turn, inherited)

  expect(environment).toMatchObject({
    ELECTRON_RUN_AS_NODE: '1',
    HOME: '/Users/test',
    PATH: '/usr/bin:/bin',
    LC_CTYPE: 'UTF-8',
    ANTHROPIC_API_KEY: 'anthropic',
    ANTHROPIC_AUTH_TOKEN: 'explicit-anthropic',
    CLAUDE_CONFIG_DIR: '/private/claude',
    CLAUDE_SECURESTORAGE_CONFIG_DIR: '/private/claude-secure',
    TMPDIR: '/private/tmp',
  })
  expect(Object.keys(environment)).not.toEqual(
    expect.arrayContaining([
      'OPENAI_API_KEY',
      'AWS_SECRET_ACCESS_KEY',
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'NPM_TOKEN',
      'SSH_AUTH_SOCK',
      'NODE_OPTIONS',
      'ESTACION_AGENT_OPENAI_API_KEY',
    ]),
  )
  expect(claudeHelperTurnEnvironment('managed-safe', turn)).toEqual({
    ESTACION_AGENT_CLAUDE_CONFIG_DIR: '/private/claude',
    ESTACION_AGENT_CLAUDE_SECURESTORAGE_CONFIG_DIR: '/private/claude-secure',
    ESTACION_AGENT_TMPDIR: '/private/tmp',
    ESTACION_AGENT_ANTHROPIC_AUTH_TOKEN: 'explicit-anthropic',
  })
  expect(claudeHelperTurnEnvironment('native-compat', turn)).toEqual({})
  expect(claudeHelperEnvironment('managed-safe', {}, {})).toEqual({ ELECTRON_RUN_AS_NODE: '1' })
  expect(defaultClaudeHelperEntry()).toMatch(/packages\/daemon\/dist\/claude-helper\.mjs$/)
})

test('los defaults del cliente son construibles y dispose sin turnos es idempotente', async () => {
  const adapter = new ClaudeHelperAdapter()
  await expect(adapter.dispose()).resolves.toBeUndefined()
  await expect(adapter.dispose()).resolves.toBeUndefined()
})

test('streaming y approval/question hacen round-trip por frames validados', async () => {
  const child = new FakeChild()
  const group = groupHarness(child)
  const roundTripResponses: ClaudeHelperInbound[] = []
  respondToInput(child, (message) => {
    if (message.t === 'start') {
      expect(message.options.env).not.toHaveProperty('ESTACION_AGENT_OPENAI_API_KEY')
      child.send({
        v: 1,
        t: 'event',
        event: { t: 'texto-parcial', delta: 'parcial' },
      })
      child.send({
        v: 1,
        t: 'approval',
        requestId: 'rpc-approval',
        request: {
          id: 'provider-request',
          herramientaId: 'tool-1',
          nombre: 'Bash',
          titulo: 'Ejecutar',
          descripcion: 'prueba',
          detalle: '{}',
          contexto: unknownApprovalContext('Bash'),
          esPregunta: false,
          opciones: [],
        },
      })
    } else if (message.t === 'approval-result') {
      roundTripResponses.push(message)
      if (message.requestId === 'rpc-approval') {
        child.send({
          v: 1,
          t: 'approval',
          requestId: 'rpc-question',
          request: {
            id: 'provider-question',
            herramientaId: 'tool-question',
            nombre: 'AskUserQuestion',
            titulo: '¿Qué valor?',
            descripcion: 'prueba',
            detalle: '',
            contexto: unknownApprovalContext('AskUserQuestion'),
            esPregunta: true,
            opciones: ['uno', 'dos'],
            respuestaSecreta: true,
          },
        })
      } else {
        child.send({ v: 1, t: 'event', event: { t: 'turno-completo', costoUsd: null } })
        child.send({ v: 1, t: 'complete' })
        group.remove()
        child.close(0)
      }
    }
  })
  const pedirAprobacion = vi.fn(async (request: { esPregunta: boolean }) =>
    request.esPregunta
      ? { permitir: true as const, respuesta: 'valor privado', esRespuesta: true as const }
      : { permitir: true as const, entradaActualizada: { command: 'pwd' } },
  )
  const adapter = adapterFor(child, group.signal)
  const result = collect(adapter, options({ pedirAprobacion }))
  child.send({ v: CLAUDE_HELPER_PROTOCOL_VERSION, t: 'ready', sdkVersion: '0.3.227' })

  await expect(result).resolves.toEqual([
    { t: 'texto-parcial', delta: 'parcial' },
    { t: 'turno-completo', costoUsd: null },
  ])
  expect(pedirAprobacion).toHaveBeenCalledTimes(2)
  expect(roundTripResponses).toEqual([
    expect.objectContaining({
      t: 'approval-result',
      requestId: 'rpc-approval',
      response: { permitir: true, entradaActualizada: { command: 'pwd' } },
    }),
    expect.objectContaining({
      t: 'approval-result',
      requestId: 'rpc-question',
      response: { permitir: true, respuesta: 'valor privado', esRespuesta: true },
    }),
  ])
})

test('un frame inválido o crash del helper falla cerrado sin exponer stderr', async () => {
  const invalid = new FakeChild()
  const invalidGroup = groupHarness(invalid)
  const invalidAdapter = adapterFor(invalid, invalidGroup.signal)
  const invalidTurn = collect(invalidAdapter)
  invalid.send({ v: 1, t: 'ready', sdkVersion: '0.3.227' })
  invalid.stdout.write('{no-json}\n')
  await expect(invalidTurn).rejects.toThrow(/JSON inválido/)

  const crashed = new FakeChild()
  const crashedGroup = groupHarness(crashed)
  respondToInput(crashed, (message) => {
    if (message.t === 'start') {
      crashed.stderr.write('ANTHROPIC_API_KEY=should-never-surface')
      crashedGroup.remove()
      crashed.close(7)
    }
  })
  const crashAdapter = adapterFor(crashed, crashedGroup.signal)
  const crashTurn = collect(crashAdapter)
  crashed.send({ v: 1, t: 'ready', sdkVersion: '0.3.227' })
  await expect(crashTurn).rejects.toThrow(/código 7/)
  await expect(crashTurn).rejects.not.toThrow(/should-never-surface/)
})

test('error remoto, stderr gigante y stdout truncado fallan cerrados', async () => {
  const remote = new FakeChild()
  const remoteGroup = groupHarness(remote)
  respondToInput(remote, (message) => {
    if (message.t === 'start') remote.send({ v: 1, t: 'error', message: 'provider roto' })
  })
  const remoteTurn = collect(adapterFor(remote, remoteGroup.signal))
  remote.send({ v: 1, t: 'ready', sdkVersion: '0.3.227' })
  await expect(remoteTurn).rejects.toThrow(/provider roto/)

  const noisy = new FakeChild()
  const noisyGroup = groupHarness(noisy)
  const noisyTurn = collect(adapterFor(noisy, noisyGroup.signal))
  noisy.send({ v: 1, t: 'ready', sdkVersion: '0.3.227' })
  noisy.stderr.write(Buffer.alloc(256 * 1024 + 1))
  await expect(noisyTurn).rejects.toThrow(/stderr/)

  const truncated = new FakeChild()
  const truncatedGroup = groupHarness(truncated)
  const truncatedTurn = collect(adapterFor(truncated, truncatedGroup.signal))
  truncated.send({ v: 1, t: 'ready', sdkVersion: '0.3.227' })
  truncated.stdout.end('{"v":1')
  await expect(truncatedTurn).rejects.toThrow(/truncada/)
})

test('acota por cantidad y bytes los eventos que el consumidor aún no drenó', async () => {
  const byCount = new ClaudeHelperEventQueue()
  for (let index = 0; index < 512; index++) byCount.push({ t: 'texto-parcial', delta: 'x' })
  expect(() => byCount.push({ t: 'texto-parcial', delta: 'overflow' })).toThrow(/buffer de streaming/)

  const byBytes = new ClaudeHelperEventQueue()
  for (let index = 0; index < 31; index++) {
    byBytes.push({ t: 'texto-parcial', delta: 'x'.repeat(256 * 1024) })
  }
  expect(() => byBytes.push({ t: 'texto-parcial', delta: 'x'.repeat(256 * 1024) })).toThrow(/buffer de streaming/)

  byCount.end()
  byCount.push({ t: 'texto-final', texto: 'ignorado' })
  const failed = new ClaudeHelperEventQueue()
  failed.fail(new Error('primero'))
  failed.fail(new Error('segundo'))
  expect(() => failed.push({ t: 'texto-final', texto: 'ignorado' })).not.toThrow()
  await expect(failed.next()).rejects.toThrow('primero')
})

test('rechaza complete mientras una aprobación RPC sigue pendiente', async () => {
  const child = new FakeChild()
  const group = groupHarness(child)
  respondToInput(child, (message) => {
    if (message.t !== 'start') return
    child.send({
      v: 1,
      t: 'approval',
      requestId: 'approval-pending',
      request: {
        id: 'provider-pending',
        herramientaId: 'tool-pending',
        nombre: 'Bash',
        titulo: 'Pendiente',
        descripcion: '',
        detalle: '{}',
        contexto: unknownApprovalContext('Bash'),
        esPregunta: false,
        opciones: [],
      },
    })
    child.send({ v: 1, t: 'complete' })
  })
  const adapter = adapterFor(child, group.signal)
  const turn = collect(
    adapter,
    options({
      pedirAprobacion: () => new Promise(() => undefined),
    }),
  )
  child.send({ v: 1, t: 'ready', sdkVersion: '0.3.227' })

  await expect(turn).rejects.toThrow(/aprobación todavía pendiente/)
})

test('abortar antes de ready nunca envía start ni expone el prompt', async () => {
  const child = new FakeChild()
  const group = groupHarness(child)
  const received: ClaudeHelperInbound[] = []
  respondToInput(child, (message) => received.push(message))
  const controller = new AbortController()
  const turn = collect(adapterFor(child, group.signal), options({ abort: controller.signal }))

  controller.abort()
  child.send({ v: 1, t: 'ready', sdkVersion: '0.3.227' })

  await expect(turn).resolves.toEqual([])
  expect(received).not.toContainEqual(expect.objectContaining({ t: 'start' }))
})

test('un signal ya abortado ni siquiera lanza el helper', async () => {
  const controller = new AbortController()
  controller.abort()
  const child = new FakeChild()
  const spawnHelper = vi.fn(() => child.asChild())
  const adapter = new ClaudeHelperAdapter({
    helperEntry: '/private/daemon/claude-helper.mjs',
    executable: '/private/Estacion',
    spawnHelper,
  })

  await expect(collect(adapter, options({ abort: controller.signal }))).resolves.toEqual([])
  expect(spawnHelper).not.toHaveBeenCalled()
})

test('acota cantidad y bytes de approvals antes de llamar al host', async () => {
  const byCount = new FakeChild()
  const countGroup = groupHarness(byCount)
  respondToInput(byCount, (message) => {
    if (message.t !== 'start') return
    for (let index = 0; index < 513; index++) byCount.send(approvalFrame(`count-${index}`))
  })
  const countHost = vi.fn(() => new Promise<never>(() => undefined))
  const countTurn = collect(adapterFor(byCount, countGroup.signal), options({ pedirAprobacion: countHost }))
  byCount.send({ v: 1, t: 'ready', sdkVersion: '0.3.227' })
  await expect(countTurn).rejects.toThrow(/cuota de aprobaciones/)
  expect(countHost).toHaveBeenCalledTimes(512)

  const byBytes = new FakeChild()
  const bytesGroup = groupHarness(byBytes)
  respondToInput(byBytes, (message) => {
    if (message.t !== 'start') return
    for (let index = 0; index < 40; index++) {
      byBytes.send(approvalFrame(`bytes-${index}`, 'x'.repeat(256 * 1024)))
      if (byBytes.stdout.destroyed) break
    }
  })
  const bytesHost = vi.fn(() => new Promise<never>(() => undefined))
  const bytesTurn = collect(adapterFor(byBytes, bytesGroup.signal), options({ pedirAprobacion: bytesHost }))
  byBytes.send({ v: 1, t: 'ready', sdkVersion: '0.3.227' })
  await expect(bytesTurn).rejects.toThrow(/cuota de aprobaciones/)
  expect(bytesHost.mock.calls.length).toBeGreaterThan(0)
  expect(bytesHost.mock.calls.length).toBeLessThan(40)
})

test('abort escala SIGTERM a SIGKILL sobre el PGID aunque el líder deje un descendiente', async () => {
  const child = new FakeChild()
  const group = groupHarness(child, true)
  const controller = new AbortController()
  respondToInput(child, (message) => {
    if (message.t === 'abort') {
      // El fake ignora abort y SIGTERM; su descendiente mantiene vivo el PGID.
    }
  })
  const adapter = adapterFor(child, group.signal)
  const turn = collect(adapter, options({ abort: controller.signal }))
  child.send({ v: 1, t: 'ready', sdkVersion: '0.3.227' })
  await vi.waitFor(() => expect(child.stdin.readableLength).toBeGreaterThanOrEqual(0))
  controller.abort()

  await expect(turn).resolves.toEqual([])
  expect(group.signals).toEqual(expect.arrayContaining(['SIGTERM', 'SIGKILL']))
  expect(group.signals.indexOf('SIGTERM')).toBeLessThan(group.signals.indexOf('SIGKILL'))
})

test('teardown rechaza PID inválido y confirma ESRCH sin señalar otro grupo', async () => {
  const invalid = new FakeChild(0)
  await expect(terminateClaudeHelper(invalid.asChild(), 10, 10, vi.fn())).rejects.toThrow(/PID inválido/)

  const child = new FakeChild()
  const missing = vi.fn(() => {
    throw Object.assign(new Error('missing'), { code: 'ESRCH' })
  })
  await expect(terminateClaudeHelper(child.asChild(), 10, 10, missing)).resolves.toBeUndefined()
  expect(missing).toHaveBeenCalledWith(child.pid, 0)
})

test('teardown cubre carreras ESRCH y propaga errores de señal o un PGID inmortal', async () => {
  const termGone = new FakeChild()
  let termCalls = 0
  await expect(
    terminateClaudeHelper(termGone.asChild(), 0, 0, (_pid, signal) => {
      termCalls++
      if (signal === 'SIGTERM') throw Object.assign(new Error('gone'), { code: 'ESRCH' })
    }),
  ).resolves.toBeUndefined()
  expect(termCalls).toBe(2)

  const killGone = new FakeChild()
  await expect(
    terminateClaudeHelper(killGone.asChild(), 0, 0, (_pid, signal) => {
      if (signal === 'SIGKILL') throw Object.assign(new Error('gone'), { code: 'ESRCH' })
    }),
  ).resolves.toBeUndefined()

  const denied = new FakeChild()
  await expect(
    terminateClaudeHelper(denied.asChild(), 0, 0, () => {
      throw Object.assign(new Error('denied'), { code: 'EPERM' })
    }),
  ).rejects.toThrow(/denied/)

  const immortal = new FakeChild()
  await expect(terminateClaudeHelper(immortal.asChild(), 0, 0, () => undefined)).rejects.toThrow(/SIGKILL/)

  const missingPid = new FakeChild()
  Object.defineProperty(missingPid, 'pid', { value: undefined })
  await expect(terminateClaudeHelper(missingPid.asChild(), 0, 0, vi.fn())).rejects.toThrow(/PID inválido/)
})

test('dispose propaga un PGID que no confirma cierre y conserva el turno activo', async () => {
  const child = new FakeChild()
  let exists = true
  const signal = vi.fn((_pid: number, _value: NodeJS.Signals | 0) => {
    if (!exists) throw Object.assign(new Error('missing group'), { code: 'ESRCH' })
  })
  const adapter = adapterFor(child, signal)
  const turn = collect(adapter)

  await expect(adapter.dispose()).rejects.toThrow(/SIGKILL/)
  exists = false
  child.close(1)
  await expect(turn).rejects.toThrow(/inesperadamente/)
})

test('probe espera ready, close y desaparición del PGID sin dejar el helper vivo', async () => {
  const child = new FakeChild()
  const group = groupHarness(child)
  const adapter = adapterFor(child, group.signal)
  const probe = adapter.probe()
  child.send({ v: 1, t: 'ready', sdkVersion: '0.3.227' })
  group.remove()
  child.close(0)

  await expect(probe).resolves.toBeUndefined()
  expect(group.signal).toHaveBeenLastCalledWith(child.pid, 0)
})

test('probe rechaza protocolo, versión y spawn roto sin esperar al timeout', async () => {
  for (const trigger of [
    (child: FakeChild) => child.send({ v: 1, t: 'event', event: { t: 'texto-final', texto: 'antes de ready' } }),
    (child: FakeChild) => child.send({ v: 1, t: 'ready', sdkVersion: '9.9.9' }),
    (child: FakeChild) => {
      child.emit('error', new Error('spawn roto'))
      child.close(1)
    },
  ]) {
    const child = new FakeChild()
    const group = groupHarness(child)
    const probe = adapterFor(child, group.signal).probe()
    const rejected = expect(probe).rejects.toThrow()
    trigger(child)
    if (child.exitCode === null && child.signalCode === null && group.signals.length === 0) {
      group.remove()
      child.close(1)
    }
    await rejected
  }
})

test('probe propaga un teardown no confirmado y dispose puede reintentarlo', async () => {
  const child = new FakeChild()
  let exists = true
  const signal = vi.fn((_pid: number, _value: NodeJS.Signals | 0) => {
    if (!exists) throw Object.assign(new Error('missing group'), { code: 'ESRCH' })
  })
  const adapter = adapterFor(child, signal)
  const probe = adapter.probe()
  child.send({ v: 1, t: 'event', event: { t: 'texto-final', texto: 'antes de ready' } })

  await expect(probe).rejects.toThrow(/SIGKILL/)
  exists = false
  child.close(1)
  await expect(adapter.dispose()).resolves.toBeUndefined()
})
