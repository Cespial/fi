import { EventEmitter } from 'node:events'
import { mkdtemp } from 'node:fs/promises'
import { createServer as createNetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import {
  encodeControl as encodeFrame,
  encodeData,
  FrameDecoder,
  MAX_PTY_SNAPSHOT_BYTES,
  MAX_PTY_SNAPSHOT_CHUNK_BYTES,
  MAX_PTY_SNAPSHOT_CHUNKS,
  MAX_TRANSCRIPT_PAGE_BYTES,
  MAX_TRANSCRIPT_PAGE_EVENTS,
  PROTOCOL_MAJOR,
  PROTOCOL_MINOR,
  type ChatEvent,
  type ChatInfo,
  type ProtocolCapability,
  type SessionInfo,
} from '@estacion/protocol'
import type { AgentAdapter, TurnoOpciones } from '@estacion/daemon/agent-adapter'
import { AgentHost } from '@estacion/daemon/agent-runtime'
import { ChatManager } from '@estacion/daemon/chat-manager'
import { ChatStore, LegacyOrphanQuarantinePurgeIncompleteError } from '@estacion/daemon/chat-store'
import { IpcServer } from '@estacion/daemon/ipc-server'
import { SessionManager } from '@estacion/daemon/session-manager'
import {
  ChatListAssembler,
  ClientWriteQueue,
  DaemonClient,
  PtySnapshotAssembler,
  SessionListAssembler,
} from '../src/daemon-client.js'

class AdapterFalso implements AgentAdapter {
  async *ejecutarTurno(_o: TurnoOpciones): AsyncIterable<ChatEvent> {}
}

const TEST_RUNTIME = 'test-runtime'

function chatInfo(index: number, pathLength: number): ChatInfo {
  const cwd = `/${'p'.repeat(Math.max(1, pathLength - 1))}`
  return {
    id: index.toString(16).padStart(16, '0'),
    runtimeId: TEST_RUNTIME,
    profile: 'native-compat',
    sourceCwd: cwd,
    cwd,
    worktree: null,
    titulo: `chat-${index}`,
    name: null,
    ultimoMensaje: '',
    estado: 'waiting',
    createdAt: index,
    ultimaActividad: index,
    sessionId: null,
  }
}

function sessionInfo(index: number, pathLength: number): SessionInfo {
  const cwd = `/${'s'.repeat(Math.max(1, pathLength - 1))}`
  return {
    id: index.toString(16).padStart(16, '0'),
    name: null,
    cwd,
    title: `terminal-${index}`,
    liveCwd: cwd,
    command: null,
    createdAt: index,
    alive: false,
    exitCode: 0,
  }
}

function testHost(adapter: AgentAdapter): AgentHost {
  const host = new AgentHost()
  host.register({
    descriptor: () => ({
      runtimeId: TEST_RUNTIME,
      displayName: 'Runtime de prueba',
      version: '1.0.0',
      providerIds: ['test'],
      models: [],
      capabilities: {
        streaming: true,
        structuredTools: true,
        approvals: true,
        approvalScopes: ['once'],
        perToolApprovalGuaranteed: true,
        resume: true,
        fork: false,
        checkpoints: false,
        usage: true,
        cost: false,
        modelSwitch: false,
        subagents: false,
        nativeSandbox: true,
      },
    }),
    probe: async () => ({ runtimeId: TEST_RUNTIME, available: true, version: '1.0.0', error: null }),
    startTurn: (options) => adapter.ejecutarTurno(options),
  })
  return host
}

type FakeCommand = Record<string, unknown> & { t?: string }

interface FakeDaemon {
  path: string
  peers: Set<Socket>
  close: () => Promise<void>
}

async function startRawDaemon(prefix: string, onConnection: (socket: Socket) => void): Promise<FakeDaemon> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  const fakePath = join(dir, 'daemon.sock')
  const peers = new Set<Socket>()
  const fakeServer = createNetServer((socket) => {
    peers.add(socket)
    socket.once('close', () => peers.delete(socket))
    onConnection(socket)
  })
  await new Promise<void>((resolve, reject) => {
    fakeServer.once('error', reject)
    fakeServer.listen(fakePath, resolve)
  })
  return {
    path: fakePath,
    peers,
    close: async () => {
      for (const peer of peers) peer.destroy()
      await new Promise<void>((resolve) => fakeServer.close(() => resolve()))
    },
  }
}

async function startFakeDaemon(
  prefix: string,
  token: string,
  capabilities: ProtocolCapability[],
  onRequest?: (socket: Socket, id: string, command: FakeCommand) => void,
  protocolMinor = PROTOCOL_MINOR,
  protocolMajor = PROTOCOL_MAJOR,
): Promise<FakeDaemon> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  const fakePath = join(dir, 'daemon.sock')
  const peers = new Set<Socket>()
  const fakeServer = createNetServer((socket) => {
    peers.add(socket)
    socket.once('close', () => peers.delete(socket))
    const decoder = new FrameDecoder()
    socket.on('data', (chunk) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind !== 'control') continue
        const message = frame.message as { t?: string; id?: string; token?: string; command?: FakeCommand }
        if (message.t === 'initialize' && message.id !== undefined) {
          if (message.token !== token) {
            socket.write(
              encodeFrame({
                t: 'protocol-error',
                code: 'AUTHENTICATION_FAILED',
                message: 'token inválido',
                retryable: false,
              }),
            )
            continue
          }
          socket.write(
            encodeFrame({
              t: 'initialized',
              id: message.id,
              protocol: { major: protocolMajor, minor: protocolMinor },
              daemon: { name: 'estacion-daemon', version: 'fake-test' },
              capabilities,
            }),
          )
          continue
        }
        if (message.t === 'request' && message.id !== undefined && message.command !== undefined) {
          onRequest?.(socket, message.id, message.command)
        }
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    fakeServer.once('error', reject)
    fakeServer.listen(fakePath, resolve)
  })
  return {
    path: fakePath,
    peers,
    close: async () => {
      for (const peer of peers) peer.destroy()
      await new Promise<void>((resolve) => fakeServer.close(() => resolve()))
    },
  }
}

let manager: SessionManager
let chats: ChatManager
let store: ChatStore
let server: IpcServer
let client: DaemonClient
let path: string

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-client-'))
  path = join(dir, 'daemon.sock')
  manager = new SessionManager()
  store = new ChatStore(join(dir, 'chats'))
  chats = new ChatManager(store, testHost(new AdapterFalso()), {})
  server = new IpcServer(manager, chats)
  await server.listen(path)
  client = new DaemonClient(path)
  await client.connect()
})

afterEach(async () => {
  client.close()
  await server.close()
  manager.disposeAll()
  await chats.disposeAll()
})

test('recibe la lista de sesiones', async () => {
  const onSessions = vi.fn()
  client.onSessions(onSessions)
  client.list()
  await vi.waitFor(() => expect(onSessions).toHaveBeenCalledWith([]))
})

test('agrega más de 1024 sesiones paginadas antes de notificar una lista completa', async () => {
  const listado = Array.from({ length: 1_500 }, (_, index) => sessionInfo(index, 1_200))
  vi.spyOn(manager, 'list').mockReturnValue(listado)
  const onSessions = vi.fn()
  client.onSessions(onSessions)

  client.list()
  await vi.waitFor(() => expect(onSessions).toHaveBeenCalledWith(listado), { timeout: 10_000 })
  expect(onSessions).toHaveBeenCalledTimes(1)
})

test('una lista de sesiones mayor de 8 MiB falla tipada sin desconectar', async () => {
  const listado = Array.from({ length: 2_500 }, (_, index) => sessionInfo(index, 4_000))
  const listar = vi.spyOn(manager, 'list').mockReturnValue(listado)
  const onSessions = vi.fn()
  const onError = vi.fn()
  client.onSessions(onSessions)
  client.onError(onError)

  client.list()
  await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'OVERLOADED' })), {
    timeout: 10_000,
  })
  expect(onSessions).not.toHaveBeenCalled()
  listar.mockRestore()
  await expect(client.runtimeList()).resolves.toEqual(expect.any(Array))
})

test('el agregador de sesiones falla cerrado sin entregar snapshots parciales', () => {
  const assembler = new SessionListAssembler(10, 500)
  expect(() =>
    assembler.accept({
      t: 'sessions-page',
      listId: 'bounded-sessions',
      page: 0,
      totalItems: 1,
      hasMore: false,
      sessions: [sessionInfo(1, 400)],
    }),
  ).toThrow(/límite local/)
})

test('consulta runtimes y probes mediante respuestas correlacionadas', async () => {
  await expect(client.runtimeList()).resolves.toEqual([
    expect.objectContaining({
      runtimeId: TEST_RUNTIME,
      capabilities: expect.objectContaining({ perToolApprovalGuaranteed: true }),
    }),
  ])
  await expect(client.runtimeProbe(TEST_RUNTIME)).resolves.toEqual([
    { runtimeId: TEST_RUNTIME, available: true, version: '1.0.0', error: null },
  ])
  await expect(client.runtimeProbe('missing-runtime')).rejects.toMatchObject({ code: 'UNKNOWN_RUNTIME' })
})

test('resume y purga cuarentena legacy huérfana mediante respuestas correlacionadas y fail-closed', async () => {
  const summary = vi.spyOn(chats, 'resumenCuarentenaLegacyHuerfana').mockResolvedValue({
    orphanRecords: 3,
    orphanBytes: 27,
  })
  const purge = vi.spyOn(chats, 'purgarCuarentenaLegacyHuerfana').mockResolvedValue({
    orphanRecords: 0,
    orphanBytes: 0,
  })

  await expect(client.legacyQuarantineSummary()).resolves.toEqual({ orphanRecords: 3, orphanBytes: 27 })
  await expect(client.legacyQuarantinePurge()).resolves.toEqual({ orphanRecords: 0, orphanBytes: 0 })
  expect(summary).toHaveBeenCalledTimes(1)
  expect(purge).toHaveBeenCalledTimes(1)

  purge.mockRejectedValueOnce(new LegacyOrphanQuarantinePurgeIncompleteError())
  await expect(client.legacyQuarantinePurge()).rejects.toMatchObject({
    code: 'LEGACY_QUARANTINE_PURGE_INCOMPLETE',
    retryable: false,
  })
})

test('runtime-probe propaga el perfil solicitado hasta el host', async () => {
  const probe = vi.spyOn(chats, 'probeRuntimes').mockImplementation(async (runtimeId, profile) => [
    {
      runtimeId: runtimeId ?? TEST_RUNTIME,
      available: profile === 'native-compat',
      version: profile === 'native-compat' ? '1.0.0' : null,
      error: profile === 'native-compat' ? null : 'managed no disponible',
    },
  ])

  await expect(client.runtimeProbe(TEST_RUNTIME, 'managed-safe')).resolves.toEqual([
    expect.objectContaining({ available: false }),
  ])
  await expect(client.runtimeProbe(TEST_RUNTIME, 'native-compat')).resolves.toEqual([
    expect.objectContaining({ available: true }),
  ])
  expect(probe).toHaveBeenNthCalledWith(1, TEST_RUNTIME, 'managed-safe')
  expect(probe).toHaveBeenNthCalledWith(2, TEST_RUNTIME, 'native-compat')
})

test('connect concurrente comparte un único handshake', async () => {
  client.close()
  const concurrente = new DaemonClient(path)
  const first = concurrente.connect()
  expect(concurrente.connect()).toBe(first)
  await first
  concurrente.close()
})

test('rechaza capabilities incoherentes durante el handshake', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-client-capabilities-'))
  const fakePath = join(dir, 'daemon.sock')
  const token = 'ca'.repeat(32)
  const fakeServer = createNetServer((socket) => {
    const decoder = new FrameDecoder()
    socket.on('data', (chunk) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind !== 'control') continue
        const message = frame.message as { t?: string; id?: string }
        if (message.t !== 'initialize' || message.id === undefined) continue
        socket.write(
          encodeFrame({
            t: 'initialized',
            id: message.id,
            protocol: { major: PROTOCOL_MAJOR, minor: PROTOCOL_MINOR },
            daemon: { name: 'estacion-daemon', version: 'invalid-capabilities' },
            capabilities: ['chat-subscriptions'],
          }),
        )
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    fakeServer.once('error', reject)
    fakeServer.listen(fakePath, resolve)
  })
  const incompatible = new DaemonClient(fakePath, token)
  try {
    await expect(incompatible.connect()).rejects.toThrow(/capabilities/)
  } finally {
    incompatible.close()
    await new Promise<void>((resolve) => fakeServer.close(() => resolve()))
  }
})

test('rechaza un daemon del mismo major sin replay secuenciado', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-client-no-replay-'))
  const fakePath = join(dir, 'daemon.sock')
  const token = 'cb'.repeat(32)
  const fakeServer = createNetServer((socket) => {
    const decoder = new FrameDecoder()
    socket.on('data', (chunk) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind !== 'control') continue
        const message = frame.message as { t?: string; id?: string }
        if (message.t !== 'initialize' || message.id === undefined) continue
        socket.write(
          encodeFrame({
            t: 'initialized',
            id: message.id,
            protocol: { major: PROTOCOL_MAJOR, minor: 0 },
            daemon: { name: 'estacion-daemon', version: 'legacy-v3' },
            capabilities: ['request-response'],
          }),
        )
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    fakeServer.once('error', reject)
    fakeServer.listen(fakePath, resolve)
  })
  const incompatible = new DaemonClient(fakePath, token)
  try {
    await expect(incompatible.connect()).rejects.toThrow(/capabilities/)
  } finally {
    incompatible.close()
    await new Promise<void>((resolve) => fakeServer.close(() => resolve()))
  }
})

test('crear una sesión dispara el evento de sesiones', async () => {
  const onSessions = vi.fn()
  client.onSessions(onSessions)
  client.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  await vi.waitFor(
    () => {
      const last = onSessions.mock.lastCall?.[0]
      expect(last).toHaveLength(1)
      expect(last[0]).toMatchObject({ liveCwd: process.cwd() })
    },
    { timeout: 5000 },
  )
})

test('engancha y recibe snapshot y salida en vivo', async () => {
  let id = ''
  client.onSessions((sessions) => {
    if (sessions[0]) id = sessions[0].id
  })
  client.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  await vi.waitFor(() => expect(id).not.toBe(''), { timeout: 5000 })

  const onAttached = vi.fn()
  client.onAttached(onAttached)
  client.attach(id, 80, 24)
  await vi.waitFor(() => expect(onAttached).toHaveBeenCalled(), { timeout: 5000 })

  let salida = ''
  client.onOutput((_id, data) => {
    salida += new TextDecoder().decode(data)
  })
  client.input(id, 'echo hola-desde-cliente\r')
  await vi.waitFor(() => expect(salida).toContain('hola-desde-cliente'), { timeout: 5000 })
})

test('reensambla un snapshot PTY mayor a una trama sin romper UTF-8', async () => {
  let id = ''
  client.onSessions((sessions) => {
    if (sessions[0]) id = sessions[0].id
  })
  client.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  await vi.waitFor(() => expect(id).not.toBe(''), { timeout: 5000 })

  const snapshot = Array.from(
    { length: 10_000 },
    (_, index) => `línea-${index.toString().padStart(5, '0')} café λ 東京 ${'á'.repeat(96)}\r\n`,
  ).join('')
  expect(Buffer.byteLength(snapshot, 'utf8')).toBeGreaterThan(1024 * 1024)
  manager.get(id)!.snapshot = async () => snapshot
  const attached = vi.fn()
  client.onAttached(attached)

  client.attach(id, 240, 50)

  await vi.waitFor(() => expect(attached).toHaveBeenCalledWith(id, snapshot), { timeout: 10_000 })
  expect(attached).toHaveBeenCalledTimes(1)
})

test('detach abandona un snapshot fragmentado y reattach no hereda chunks ni timeout viejos', async () => {
  const token = 'ce'.repeat(32)
  const sessionId = '0123456789abcdef'
  const oldFirst = Buffer.from('snapshot-viejo-1')
  const oldSecond = Buffer.from('snapshot-viejo-2')
  const fresh = Buffer.from('snapshot-nuevo')
  let attachCount = 0
  const fake = await startFakeDaemon(
    'estacion-client-pty-cancel-',
    token,
    ['request-response', 'sequenced-chat-replay', 'chunked-pty-snapshot'],
    (socket, id, command) => {
      if (command.t === 'attach' && ++attachCount === 1) {
        socket.write(
          Buffer.concat([
            encodeFrame({
              t: 'attached',
              id: sessionId,
              snapshot: '',
              transfer: {
                id: 'transfer-vieja',
                totalBytes: oldFirst.length + oldSecond.length,
                chunks: 2,
              },
            }),
            encodeData(sessionId, oldFirst),
            // Esta lista es una barrera observable: al recibirla el cliente ya
            // procesó el header y el primer chunk de la transferencia vieja.
            encodeFrame({ t: 'sessions', sessions: [] }),
            encodeFrame({ t: 'response', id, ok: true }),
          ]),
        )
        return
      }
      if (command.t === 'detach') {
        // Un chunk ya aceptado por el kernel puede preceder a la Response que
        // confirma detach; no debe convertirse en output vivo.
        socket.write(Buffer.concat([encodeData(sessionId, oldSecond), encodeFrame({ t: 'response', id, ok: true })]))
        return
      }
      if (command.t === 'attach') {
        socket.write(
          Buffer.concat([
            encodeFrame({
              t: 'attached',
              id: sessionId,
              snapshot: '',
              transfer: { id: 'transfer-nueva', totalBytes: fresh.length, chunks: 1 },
            }),
            encodeData(sessionId, fresh),
            encodeFrame({
              t: 'attached-complete',
              id: sessionId,
              transferId: 'transfer-nueva',
              totalBytes: fresh.length,
              chunks: 1,
            }),
            encodeFrame({ t: 'response', id, ok: true }),
          ]),
        )
        return
      }
      if (command.t === 'list') {
        socket.write(
          Buffer.concat([encodeFrame({ t: 'sessions', sessions: [] }), encodeFrame({ t: 'response', id, ok: true })]),
        )
      }
    },
  )
  const subject = new DaemonClient(fake.path, token)
  const errors = vi.fn()
  const output = vi.fn()
  subject.onError(errors)
  subject.onOutput(output)

  try {
    await subject.connect()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let sessionLists = 0
    let resolveOldParsed!: () => void
    let resolveStillUsable!: () => void
    const oldParsed = new Promise<void>((resolve) => {
      resolveOldParsed = resolve
    })
    const stillUsable = new Promise<void>((resolve) => {
      resolveStillUsable = resolve
    })
    subject.onSessions(() => {
      sessionLists++
      if (sessionLists === 1) resolveOldParsed()
      if (sessionLists === 2) resolveStillUsable()
    })
    const attached = new Promise<string>((resolve) => subject.onAttached((_id, snapshot) => resolve(snapshot)))

    subject.attach(sessionId, 80, 24)
    await oldParsed
    subject.detach(sessionId)
    subject.attach(sessionId, 100, 40)

    await expect(attached).resolves.toBe('snapshot-nuevo')
    expect(output).not.toHaveBeenCalled()
    vi.advanceTimersByTime(30_001)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(errors).not.toHaveBeenCalled()
    expect(fake.peers.size).toBe(1)

    subject.list()
    await stillUsable
  } finally {
    vi.useRealTimers()
    subject.close()
    await fake.close()
  }
})

test('el ensamblador PTY valida orden, metadatos y UTF-8 de forma fail-closed', () => {
  const sessionId = '0123456789abcdef'
  const encoded = Buffer.from('café 東京', 'utf8')
  const assembler = new PtySnapshotAssembler()
  assembler.begin(sessionId, { id: 'transfer-1', totalBytes: encoded.length, chunks: 2 })
  expect(assembler.capture('fedcba9876543210', Buffer.from('otro'))).toBe(false)
  expect(assembler.capture(sessionId, encoded.subarray(0, 4))).toBe(true)
  expect(() => assembler.complete(sessionId, 'transfer-1', encoded.length, 2)).toThrow(/incompleto/)
  expect(assembler.capture(sessionId, encoded.subarray(4))).toBe(true)
  expect(assembler.complete(sessionId, 'transfer-1', encoded.length, 2)).toBe('café 東京')

  assembler.begin(sessionId, { id: 'cancelada', totalBytes: 1, chunks: 1 })
  expect(assembler.cancel('fedcba9876543210')).toBeNull()
  expect(assembler.cancel(sessionId)).toBe('cancelada')
  expect(assembler.hasActive()).toBe(false)

  const invalid = Buffer.from([0xc3, 0x28])
  assembler.begin(sessionId, { id: 'transfer-2', totalBytes: invalid.length, chunks: 1 })
  assembler.capture(sessionId, invalid)
  expect(() => assembler.complete(sessionId, 'transfer-2', invalid.length, 1)).toThrow(/UTF-8 inválido/)
})

test('la cola de escritura espera drain sin duplicar el frame ya aceptado', () => {
  class SocketConBackpressure extends EventEmitter {
    destroyed = false
    writableLength = 0
    writes: string[] = []

    write(frame: Buffer): boolean {
      this.writes.push(frame.toString('utf8'))
      if (this.writes.length === 1) {
        this.writableLength = frame.byteLength
        return false
      }
      return true
    }

    destroy(): this {
      this.destroyed = true
      this.emit('close')
      return this
    }
  }

  const socket = new SocketConBackpressure()
  const failure = vi.fn()
  const queue = new ClientWriteQueue(socket as never, 64, 1_000, failure)

  expect(queue.enqueue(Buffer.from('primero'))).toBe(true)
  expect(queue.enqueue(Buffer.from('segundo'))).toBe(true)
  expect(socket.writes).toEqual(['primero'])

  socket.writableLength = 0
  socket.emit('drain')
  expect(socket.writes).toEqual(['primero', 'segundo'])
  expect(failure).not.toHaveBeenCalled()
  queue.dispose()
})

test('la cola de escritura falla cerrada por presupuesto y timeout de drain', () => {
  vi.useFakeTimers()
  try {
    class SocketBloqueado extends EventEmitter {
      destroyed = false
      writableLength = 0
      writes = 0

      write(frame: Buffer): boolean {
        this.writes++
        this.writableLength += frame.byteLength
        return false
      }

      destroy(): this {
        if (this.destroyed) return this
        this.destroyed = true
        this.emit('close')
        return this
      }
    }

    const porBytes = new SocketBloqueado()
    const byteFailure = vi.fn()
    const bounded = new ClientWriteQueue(porBytes as never, 12, 1_000, byteFailure)
    expect(bounded.enqueue(Buffer.alloc(8))).toBe(true)
    expect(bounded.enqueue(Buffer.alloc(5))).toBe(false)
    expect(byteFailure).toHaveBeenCalledWith(expect.stringContaining('12 bytes'))
    expect(porBytes.destroyed).toBe(true)
    expect(porBytes.writes).toBe(1)

    const porTiempo = new SocketBloqueado()
    const timeoutFailure = vi.fn()
    const timed = new ClientWriteQueue(porTiempo as never, 64, 25, timeoutFailure)
    expect(timed.enqueue(Buffer.from('una sola vez'))).toBe(true)
    vi.advanceTimersByTime(25)
    expect(timeoutFailure).toHaveBeenCalledWith(expect.stringContaining('25 ms'))
    expect(porTiempo.destroyed).toBe(true)
    expect(porTiempo.writes).toBe(1)
    expect(porTiempo.listenerCount('drain')).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

test('avisa la desconexión cuando el servidor se cae', async () => {
  const onStatus = vi.fn()
  client.onStatus(onStatus)
  await server.close()
  await vi.waitFor(() => expect(onStatus).toHaveBeenCalledWith('disconnected'), { timeout: 5000 })
})

test('connect() rechaza en vez de colgarse cuando no hay demonio', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-vacio-'))
  const huerfano = new DaemonClient(join(dir, 'no-existe.sock'))
  await expect(huerfano.connect()).rejects.toThrow(/no se pudo conectar/)
  huerfano.close()
})

test('close() durante un connect en vuelo no deja la promesa colgada', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-vacio-'))
  const huerfano = new DaemonClient(join(dir, 'no-existe.sock'))
  const promesa = huerfano.connect()
  huerfano.close()
  await expect(promesa).rejects.toThrow()
})

test('un fallo de conexión no duplica los reintentos', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-vacio-'))
  const huerfano = new DaemonClient(join(dir, 'no-existe.sock'))
  const desconexiones: string[] = []
  huerfano.onStatus((status) => {
    if (status === 'disconnected') desconexiones.push(status)
  })

  await expect(huerfano.connect()).rejects.toThrow()
  // Espera creciente 250 → 500 → 1000: en 1,2 s caben unos 3 intentos. Si cada
  // fallo dispara la reconexión dos veces, se disparan y se duplican solos.
  await new Promise((resolve) => setTimeout(resolve, 1200))
  huerfano.close()

  expect(desconexiones.length).toBeGreaterThanOrEqual(2)
  expect(desconexiones.length).toBeLessThanOrEqual(4)
})

test('la salida llega como bytes, no como texto ya decodificado', async () => {
  let id = ''
  client.onSessions((sessions) => {
    if (sessions[0]) id = sessions[0].id
  })
  client.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  await vi.waitFor(() => expect(id).not.toBe(''), { timeout: 5000 })

  const trozos: Uint8Array[] = []
  client.onOutput((_id, data) => trozos.push(data))
  // Lo que se teclea antes de estar enganchado se descarta: con un shell rápido no saldría nada más.
  const enganchada = new Promise<void>((resolver) => client.onAttached(() => resolver()))
  client.attach(id, 80, 24)
  await enganchada
  client.input(id, 'echo ñandú\r')
  await vi.waitFor(
    () => {
      expect(trozos.length).toBeGreaterThan(0)
      expect(trozos[0]).toBeInstanceOf(Uint8Array)
    },
    { timeout: 5000 },
  )
})

test('un input local sobredimensionado se reporta sin lanzar ni escribir una trama inválida', () => {
  const onError = vi.fn()
  client.onError(onError)
  expect(() => client.input('0000000000000000', 'x'.repeat(17 * 1024 * 1024))).not.toThrow()
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('excede') }))
})

test('crear un chat desde el cliente lo devuelve en onChats', async () => {
  const onChats = vi.fn()
  client.onChats(onChats)
  await client.chatCreate(process.cwd(), 'hola desde el cliente', TEST_RUNTIME, 'native-compat')
  await vi.waitFor(
    () => {
      const ultimo = onChats.mock.lastCall?.[0]
      expect(ultimo).toHaveLength(1)
      expect(ultimo[0]).toMatchObject({ cwd: process.cwd() })
    },
    { timeout: 5000 },
  )
})

test('create, delete y runtime probe usan plazo largo sin reintentar ni duplicar', async () => {
  const patient = new DaemonClient(path, undefined, { requestTimeoutMs: 10, longRequestTimeoutMs: 250 })
  await patient.connect()
  const errors = vi.fn()
  patient.onError(errors)
  const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 35))

  const probeOriginal = chats.probeRuntimes.bind(chats)
  const probe = vi.spyOn(chats, 'probeRuntimes').mockImplementation(async (runtimeId) => {
    await delay()
    return await probeOriginal(runtimeId)
  })
  await expect(patient.runtimeProbe(TEST_RUNTIME)).resolves.toHaveLength(1)
  expect(probe).toHaveBeenCalledTimes(1)
  probe.mockRestore()

  const crearOriginal = chats.crear.bind(chats)
  const crear = vi.spyOn(chats, 'crear').mockImplementation(async (options) => {
    await delay()
    return await crearOriginal(options)
  })
  const chat = await patient.chatCreate(process.cwd(), '', TEST_RUNTIME, 'native-compat')
  expect(crear).toHaveBeenCalledTimes(1)
  crear.mockRestore()

  const borrarOriginal = chats.borrar.bind(chats)
  const borrar = vi.spyOn(chats, 'borrar').mockImplementation(async (id) => {
    await delay()
    return await borrarOriginal(id)
  })
  await expect(patient.chatBorrar(chat.id)).resolves.toBeUndefined()
  expect(borrar).toHaveBeenCalledTimes(1)
  await vi.waitFor(async () => expect(await store.listar()).toHaveLength(0))
  expect(errors).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('a tiempo') }))

  borrar.mockRestore()
  patient.close()
})

test('agrega páginas de miles de chats antes de invocar onChats una sola vez', async () => {
  const listado = Array.from({ length: 1_500 }, (_, index) => chatInfo(index, 1_200))
  vi.spyOn(chats, 'listar').mockResolvedValue(listado)
  const onChats = vi.fn()
  client.onChats(onChats)

  client.chatList()
  await vi.waitFor(() => expect(onChats).toHaveBeenCalledWith(listado), { timeout: 10_000 })
  expect(onChats).toHaveBeenCalledTimes(1)
})

test('una lista mayor de 8 MiB emite OVERLOADED sin desconectar el cliente', async () => {
  const listado = Array.from({ length: 2_500 }, (_, index) => chatInfo(index, 4_000))
  const listar = vi.spyOn(chats, 'listar').mockResolvedValue(listado)
  const onChats = vi.fn()
  const onError = vi.fn()
  client.onChats(onChats)
  client.onError(onError)

  client.chatList()
  await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'OVERLOADED' })), {
    timeout: 10_000,
  })
  expect(onChats).not.toHaveBeenCalled()
  listar.mockRestore()
  await expect(client.runtimeList()).resolves.toEqual(expect.any(Array))
})

test('el agregador rechaza presupuesto excedido sin devolver una lista parcial', () => {
  const assembler = new ChatListAssembler(10, 500)
  expect(() =>
    assembler.accept({
      t: 'chats-page',
      listId: 'bounded-list',
      page: 0,
      totalItems: 1,
      hasMore: false,
      chats: [chatInfo(1, 400)],
    }),
  ).toThrow(/límite local/)
})

test('abrir dos veces durante la misma carga es idempotente', async () => {
  const chat = await client.chatCreate(process.cwd(), '', TEST_RUNTIME, 'native-compat')
  const transcript = vi.fn()
  const errors = vi.fn()
  client.onChatTranscript(transcript)
  client.onError(errors)

  client.chatAbrir(chat.id)
  client.chatAbrir(chat.id)

  await vi.waitFor(() => expect(transcript).toHaveBeenCalledTimes(1))
  expect(transcript).toHaveBeenCalledWith(chat.id, [], 0, 0, false)
  expect(errors).not.toHaveBeenCalled()
})

test('dos clientes suscritos a chats distintos no reciben eventos cruzados', async () => {
  const peer = new DaemonClient(path)
  await peer.connect()
  try {
    const chatA = await client.chatCreate(process.cwd(), '', TEST_RUNTIME, 'native-compat')
    const chatB = await peer.chatCreate(process.cwd(), '', TEST_RUNTIME, 'native-compat')
    const transcriptA = vi.fn()
    const transcriptB = vi.fn()
    const eventsA = vi.fn()
    const eventsB = vi.fn()
    client.onChatTranscript(transcriptA)
    peer.onChatTranscript(transcriptB)
    client.onChatEvent(eventsA)
    peer.onChatEvent(eventsB)

    client.chatSuscribir(chatA.id)
    peer.chatSuscribir(chatB.id)
    await vi.waitFor(() => expect(transcriptA).toHaveBeenCalledWith(chatA.id, [], 0, 0, false))
    await vi.waitFor(() => expect(transcriptB).toHaveBeenCalledWith(chatB.id, [], 0, 0, false))

    await Promise.all([client.chatInput(chatA.id, 'solo A'), peer.chatInput(chatB.id, 'solo B')])
    await vi.waitFor(() =>
      expect(eventsA).toHaveBeenCalledWith(chatA.id, { t: 'turno-usuario', texto: 'solo A' }, expect.any(Number)),
    )
    await vi.waitFor(() =>
      expect(eventsB).toHaveBeenCalledWith(chatB.id, { t: 'turno-usuario', texto: 'solo B' }, expect.any(Number)),
    )
    expect(eventsA.mock.calls.some(([id]) => id === chatB.id)).toBe(false)
    expect(eventsB.mock.calls.some(([id]) => id === chatA.id)).toBe(false)
  } finally {
    peer.close()
  }
})

test('switch y unsubscribe dejan de entregar inmediatamente el chat anterior', async () => {
  const chatA = await client.chatCreate(process.cwd(), '', TEST_RUNTIME, 'native-compat')
  const chatB = await client.chatCreate(process.cwd(), '', TEST_RUNTIME, 'native-compat')
  const transcript = vi.fn()
  const events = vi.fn()
  client.onChatTranscript(transcript)
  client.onChatEvent(events)

  client.chatSuscribir(chatA.id)
  await vi.waitFor(() => expect(transcript).toHaveBeenCalledWith(chatA.id, [], 0, 0, false))
  client.chatSuscribir(chatB.id)
  await vi.waitFor(() => expect(transcript).toHaveBeenCalledWith(chatB.id, [], 0, 0, false))
  events.mockClear()

  await Promise.all([client.chatInput(chatA.id, 'ya no visible'), client.chatInput(chatB.id, 'chat activo')])
  await vi.waitFor(() =>
    expect(events).toHaveBeenCalledWith(chatB.id, { t: 'turno-usuario', texto: 'chat activo' }, expect.any(Number)),
  )
  expect(events.mock.calls.some(([id]) => id === chatA.id)).toBe(false)

  client.chatDesuscribir(chatB.id)
  events.mockClear()
  await client.chatInput(chatB.id, 'después de la baja')
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(events).not.toHaveBeenCalled()
})

test('rename desde el cliente llega al demonio y vuelve en sessions', async () => {
  let id = ''
  client.onSessions((sessions) => {
    if (sessions[0]) id = sessions[0].id
  })
  client.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  await vi.waitFor(() => expect(id).not.toBe(''), { timeout: 5000 })

  const onSessions = vi.fn()
  client.onSessions(onSessions)
  client.rename(id, 'desde-el-cliente')
  await vi.waitFor(
    () => {
      expect(onSessions.mock.lastCall?.[0][0]).toMatchObject({ name: 'desde-el-cliente' })
    },
    { timeout: 5000 },
  )
})

test('rechaza un token de instalación válido pero incorrecto', async () => {
  const intruso = new DaemonClient(path, '00'.repeat(32))
  await expect(intruso.connect()).rejects.toThrow(/token de instalación inválido/)
  intruso.close()
})

test('descarta eventos con subscriptionId stale aunque el daemon los envíe tarde', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-stale-subscription-'))
  const fakePath = join(dir, 'daemon.sock')
  const token = 'ef'.repeat(32)
  let peer: Socket | undefined
  const fakeServer = createNetServer((socket) => {
    peer = socket
    const decoder = new FrameDecoder()
    socket.on('data', (chunk) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind !== 'control') continue
        const message = frame.message as {
          t?: string
          id?: string
          command?: { t?: string; id?: string; subscriptionId?: string; afterSeq?: number }
        }
        if (message.t === 'initialize' && message.id !== undefined) {
          socket.write(
            encodeFrame({
              t: 'initialized',
              id: message.id,
              protocol: { major: PROTOCOL_MAJOR, minor: PROTOCOL_MINOR },
              daemon: { name: 'estacion-daemon', version: 'test' },
              capabilities: ['request-response', 'sequenced-chat-replay', 'chat-subscriptions'],
            }),
          )
        } else if (message.t === 'request' && message.id !== undefined) {
          if (
            message.command?.t === 'chat-subscribe' &&
            message.command.id !== undefined &&
            message.command.subscriptionId !== undefined
          ) {
            socket.write(
              encodeFrame({
                t: 'chat-transcript',
                id: message.command.id,
                subscriptionId: message.command.subscriptionId,
                eventos: [],
                secuencias: [],
                nextSeq: message.command.afterSeq ?? 0,
                hasMore: false,
              }),
            )
          }
          socket.write(encodeFrame({ t: 'response', id: message.id, ok: true }))
        }
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    fakeServer.once('error', reject)
    fakeServer.listen(fakePath, resolve)
  })

  const staleClient = new DaemonClient(fakePath, token)
  try {
    await staleClient.connect()
    const id = '0123456789abcdef'
    const transcript = vi.fn()
    const events = vi.fn()
    staleClient.onChatTranscript(transcript)
    staleClient.onChatEvent(events)
    const first = staleClient.chatSuscribir(id)
    expect(first).toEqual(expect.any(String))
    await vi.waitFor(() => expect(transcript).toHaveBeenCalledTimes(1))
    const second = staleClient.chatSuscribir(id)
    expect(second).toEqual(expect.any(String))
    expect(second).not.toBe(first)
    await vi.waitFor(() => expect(transcript).toHaveBeenCalledTimes(2))

    peer!.write(
      encodeFrame({
        t: 'chat-event',
        id,
        subscriptionId: first!,
        seq: 1,
        evento: { t: 'texto-final', texto: 'stale' },
      }),
    )
    peer!.write(
      encodeFrame({
        t: 'chat-event',
        id,
        subscriptionId: second!,
        seq: 1,
        evento: { t: 'texto-final', texto: 'vigente' },
      }),
    )
    await vi.waitFor(() => expect(events).toHaveBeenCalledWith(id, { t: 'texto-final', texto: 'vigente' }, 1))
    expect(events).not.toHaveBeenCalledWith(id, { t: 'texto-final', texto: 'stale' }, 1)
  } finally {
    staleClient.close()
    peer?.destroy()
    await new Promise<void>((resolve) => fakeServer.close(() => resolve()))
  }
})

test('un subscribe que vence cancela el replay remoto y emite error correlacionado', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-subscribe-timeout-'))
  const fakePath = join(dir, 'daemon.sock')
  const token = 'cf'.repeat(32)
  const commands: Array<{ t?: string; id?: string; subscriptionId?: string }> = []
  const fakeServer = createNetServer((socket) => {
    const decoder = new FrameDecoder()
    socket.on('data', (chunk) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind !== 'control') continue
        const message = frame.message as {
          t?: string
          id?: string
          command?: { t?: string; id?: string; subscriptionId?: string }
        }
        if (message.t === 'initialize' && message.id !== undefined) {
          socket.write(
            encodeFrame({
              t: 'initialized',
              id: message.id,
              protocol: { major: PROTOCOL_MAJOR, minor: PROTOCOL_MINOR },
              daemon: { name: 'estacion-daemon', version: 'timeout-test' },
              capabilities: ['request-response', 'sequenced-chat-replay', 'chat-subscriptions'],
            }),
          )
        } else if (message.t === 'request' && message.command !== undefined) {
          commands.push(message.command)
          // Deliberadamente no responde a chat-subscribe. El unsubscribe es
          // fire-and-forget y solo hace falta observarlo en el wire.
        }
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    fakeServer.once('error', reject)
    fakeServer.listen(fakePath, resolve)
  })

  const timeoutClient = new DaemonClient(fakePath, token, { longRequestTimeoutMs: 20 })
  try {
    await timeoutClient.connect()
    const id = '0123456789abcdef'
    const transcriptError = vi.fn()
    timeoutClient.onChatTranscriptError(transcriptError)
    timeoutClient.chatSuscribir(id)

    await vi.waitFor(() => expect(transcriptError).toHaveBeenCalledWith(id, expect.any(Error)))
    await vi.waitFor(() =>
      expect(commands).toContainEqual(
        expect.objectContaining({ t: 'chat-unsubscribe', id, subscriptionId: expect.any(String) }),
      ),
    )
  } finally {
    timeoutClient.close()
    await new Promise<void>((resolve) => fakeServer.close(() => resolve()))
  }
})

test('chatInput vence tipado, ignora la respuesta tardía y no reintenta ni duplica la correlación', async () => {
  const token = 'c1'.repeat(32)
  const commands: FakeCommand[] = []
  const fake = await startFakeDaemon(
    'estacion-authoritative-timeout-',
    token,
    ['request-response', 'sequenced-chat-replay', 'authoritative-ui-commands'],
    (socket, id, command) => {
      commands.push(command)
      if (command.t === 'chat-input') {
        setTimeout(() => {
          if (!socket.destroyed) socket.write(encodeFrame({ t: 'response', id, ok: true }))
        }, 60)
        return
      }
      if (command.t === 'kill') socket.write(encodeFrame({ t: 'response', id, ok: true }))
    },
  )
  const subject = new DaemonClient(fake.path, token, { longRequestTimeoutMs: 20 })
  const errors = vi.fn()
  subject.onError(errors)
  try {
    await subject.connect()
    await expect(subject.chatInput('0123456789abcdef', 'una sola vez')).rejects.toMatchObject({
      code: 'REQUEST_TIMEOUT',
      retryable: false,
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    await expect(subject.kill('fedcba9876543210')).resolves.toBeUndefined()
    expect(commands.filter((command) => command.t === 'chat-input')).toHaveLength(1)
    expect(errors).not.toHaveBeenCalled()
  } finally {
    subject.close()
    await fake.close()
  }
})

test('una respuesta correlacionada duplicada resuelve chatInput una vez y no se convierte en error global', async () => {
  const token = 'c2'.repeat(32)
  const fake = await startFakeDaemon(
    'estacion-authoritative-duplicate-',
    token,
    ['request-response', 'sequenced-chat-replay', 'authoritative-ui-commands'],
    (socket, id, command) => {
      if (command.t !== 'chat-input') return
      const response = encodeFrame({ t: 'response', id, ok: true })
      socket.write(Buffer.concat([response, response]))
    },
  )
  const subject = new DaemonClient(fake.path, token)
  const errors = vi.fn()
  subject.onError(errors)
  try {
    await subject.connect()
    await expect(subject.chatInput('0123456789abcdef', 'correlacionado')).resolves.toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(errors).not.toHaveBeenCalled()
  } finally {
    subject.close()
    await fake.close()
  }
})

test('perder el socket con un comando autoritativo en vuelo rechaza con resultado desconocido no reintentable', async () => {
  const token = 'c3'.repeat(32)
  const fake = await startFakeDaemon(
    'estacion-authoritative-disconnect-',
    token,
    ['request-response', 'sequenced-chat-replay', 'authoritative-ui-commands'],
    (socket, _id, command) => {
      if (command.t === 'chat-input') socket.destroy()
    },
  )
  const subject = new DaemonClient(fake.path, token)
  try {
    await subject.connect()
    await expect(subject.chatInput('0123456789abcdef', 'estado incierto')).rejects.toMatchObject({
      code: 'REQUEST_OUTCOME_UNKNOWN',
      retryable: false,
    })
  } finally {
    subject.close()
    await fake.close()
  }
})

test('cliente 3.2 cae a chat-abrir paginado contra daemon 3.1', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-client-legacy-'))
  const fakePath = join(dir, 'daemon.sock')
  const token = 'cd'.repeat(32)
  const opens: number[] = []
  const openedIds: string[] = []
  const probeProfiles: unknown[] = []
  const fakeServer = createNetServer((socket) => {
    const decoder = new FrameDecoder()
    socket.on('data', (chunk) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind !== 'control') continue
        const message = frame.message as {
          t?: string
          id?: string
          command?: { t?: string; id?: string; afterSeq?: number; profile?: unknown; runtimeId?: string }
        }
        if (message.t === 'initialize' && message.id !== undefined) {
          socket.write(
            encodeFrame({
              t: 'initialized',
              id: message.id,
              protocol: { major: PROTOCOL_MAJOR, minor: 1 },
              daemon: { name: 'estacion-daemon', version: '3.1-test' },
              capabilities: ['request-response', 'sequenced-chat-replay', 'agent-runtimes'],
            }),
          )
          continue
        }
        if (message.t !== 'request' || message.id === undefined) continue
        if (message.command?.t === 'runtime-probe') {
          probeProfiles.push(message.command.profile)
          socket.write(
            encodeFrame({
              t: 'response',
              id: message.id,
              ok: true,
              result: {
                type: 'runtime-probe',
                probes: [{ runtimeId: TEST_RUNTIME, available: true, version: '3.1', error: null }],
              },
            }),
          )
          continue
        }
        if (message.command?.t === 'chat-abrir' && message.command.id !== undefined) {
          const afterSeq = message.command.afterSeq ?? 0
          opens.push(afterSeq)
          openedIds.push(message.command.id)
          const seq = afterSeq + 1
          socket.write(
            encodeFrame({
              t: 'chat-transcript',
              id: message.command.id,
              eventos: [{ t: 'texto-final', texto: `legacy-${seq}` }],
              secuencias: [seq],
              nextSeq: seq,
              hasMore: seq < 2,
            }),
          )
        }
        socket.write(encodeFrame({ t: 'response', id: message.id, ok: true }))
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    fakeServer.once('error', reject)
    fakeServer.listen(fakePath, resolve)
  })

  const legacyClient = new DaemonClient(fakePath, token)
  try {
    await legacyClient.connect()
    await expect(legacyClient.runtimeProbe(TEST_RUNTIME)).resolves.toEqual([
      { runtimeId: TEST_RUNTIME, available: true, version: '3.1', error: null },
    ])
    await expect(legacyClient.runtimeProbe(TEST_RUNTIME, 'native-compat')).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    })
    expect(probeProfiles).toEqual([undefined])
    const transcript = vi.fn()
    legacyClient.onChatTranscript(transcript)
    expect(legacyClient.chatSuscribir('0123456789abcdef')).toBeNull()
    await vi.waitFor(() => expect(transcript).toHaveBeenCalledTimes(1))
    expect(opens).toEqual([0, 1])
    expect(transcript).toHaveBeenCalledWith(
      '0123456789abcdef',
      [
        { t: 'texto-final', texto: 'legacy-1' },
        { t: 'texto-final', texto: 'legacy-2' },
      ],
      0,
      2,
      false,
    )

    transcript.mockClear()
    legacyClient.chatSuscribir('fedcba9876543210')
    legacyClient.chatSuscribir('0123456789abcdef')
    await vi.waitFor(() => expect(transcript).toHaveBeenCalledTimes(1))
    expect(openedIds).toEqual([
      '0123456789abcdef',
      '0123456789abcdef',
      'fedcba9876543210',
      'fedcba9876543210',
      '0123456789abcdef',
      '0123456789abcdef',
    ])
    expect(transcript.mock.lastCall?.[0]).toBe('0123456789abcdef')
  } finally {
    legacyClient.close()
    await new Promise<void>((resolve) => fakeServer.close(() => resolve()))
  }
})

test('un replay legacy inválido libera el wire y abre el chat pendiente', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-client-legacy-invalid-'))
  const fakePath = join(dir, 'daemon.sock')
  const token = 'ce'.repeat(32)
  const invalidId = '0123456789abcdef'
  const nextId = 'fedcba9876543210'
  const openedIds: string[] = []
  const fakeServer = createNetServer((socket) => {
    const decoder = new FrameDecoder()
    socket.on('data', (chunk) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind !== 'control') continue
        const message = frame.message as {
          t?: string
          id?: string
          command?: { t?: string; id?: string; afterSeq?: number }
        }
        if (message.t === 'initialize' && message.id !== undefined) {
          socket.write(
            encodeFrame({
              t: 'initialized',
              id: message.id,
              protocol: { major: PROTOCOL_MAJOR, minor: 1 },
              daemon: { name: 'estacion-daemon', version: '3.1-invalid-test' },
              capabilities: ['request-response', 'sequenced-chat-replay'],
            }),
          )
          continue
        }
        if (message.t !== 'request' || message.id === undefined) continue
        if (message.command?.t === 'chat-abrir' && message.command.id !== undefined) {
          openedIds.push(message.command.id)
          socket.write(
            encodeFrame({
              t: 'chat-transcript',
              id: message.command.id,
              eventos: [],
              secuencias: [],
              // El cursor inventado debe invalidar A, pero no atascar B.
              nextSeq: message.command.id === invalidId ? 1 : 0,
              hasMore: false,
            }),
          )
        }
        socket.write(encodeFrame({ t: 'response', id: message.id, ok: true }))
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    fakeServer.once('error', reject)
    fakeServer.listen(fakePath, resolve)
  })

  const legacyClient = new DaemonClient(fakePath, token)
  try {
    await legacyClient.connect()
    const transcript = vi.fn()
    const transcriptError = vi.fn()
    legacyClient.onChatTranscript(transcript)
    legacyClient.onChatTranscriptError(transcriptError)

    legacyClient.chatSuscribir(invalidId)
    legacyClient.chatSuscribir(nextId)

    await vi.waitFor(() => expect(transcriptError).toHaveBeenCalledWith(invalidId, expect.any(Error)))
    await vi.waitFor(() => expect(transcript).toHaveBeenCalledWith(nextId, [], 0, 0, false))
    expect(openedIds).toEqual([invalidId, nextId])
  } finally {
    legacyClient.close()
    await new Promise<void>((resolve) => fakeServer.close(() => resolve()))
  }
})

test('pagina replay y entrega el evento vivo posterior sin duplicarlo', async () => {
  let id = ''
  client.onChats((items) => {
    if (items[0]) id = items[0].id
  })
  await client.chatCreate(process.cwd(), '', TEST_RUNTIME, 'native-compat')
  await vi.waitFor(() => expect(id).not.toBe(''))
  for (let n = 1; n <= 205; n++) {
    await store.anexar(id, { t: 'texto-final', texto: `persistido-${n}` })
  }

  const transcript = vi.fn()
  const live = vi.fn()
  client.onChatTranscript(transcript)
  client.onChatEvent(live)
  client.chatAbrir(id)
  const liveInput = client.chatInput(id, 'evento vivo')

  await vi.waitFor(
    () => {
      const events = transcript.mock.lastCall?.[1] as ChatEvent[] | undefined
      expect(events).toHaveLength(MAX_TRANSCRIPT_PAGE_EVENTS)
      expect(transcript.mock.lastCall?.[4]).toBe(true)
      expect(events?.at(-1)).toEqual({ t: 'texto-final', texto: 'persistido-205' })
      expect(events?.some((event) => event.t === 'turno-usuario' && event.texto === 'evento vivo')).toBe(false)
    },
    { timeout: 5000 },
  )
  await vi.waitFor(() =>
    expect(live).toHaveBeenCalledWith(id, { t: 'turno-usuario', texto: 'evento vivo' }, expect.any(Number)),
  )
  await liveInput
  expect(transcript).toHaveBeenCalledTimes(1)
})

test('subscribe 3.3 abre con un solo tail y pagina el historial hacia atrás', async () => {
  const info = await client.chatCreate(process.cwd(), '', TEST_RUNTIME, 'native-compat')
  for (let n = 1; n <= 205; n++) {
    await store.anexar(info.id, { t: 'texto-final', texto: `tail-${n}` })
  }
  const chat = await chats.obtener(info.id)
  expect(chat).toBeDefined()
  const forward = vi.spyOn(chat!, 'transcriptPage')
  const tail = vi.spyOn(chat!, 'transcriptTail')
  const transcript = vi.fn()
  const live = vi.fn()
  client.onChatTranscript(transcript)
  client.onChatEvent(live)

  client.chatSuscribir(info.id)
  await vi.waitFor(() => expect(transcript).toHaveBeenCalledTimes(1))
  const events = transcript.mock.lastCall?.[1] as ChatEvent[]
  expect(events).toHaveLength(MAX_TRANSCRIPT_PAGE_EVENTS)
  expect(events[0]).toEqual({ t: 'texto-final', texto: 'tail-6' })
  expect(events.at(-1)).toEqual({ t: 'texto-final', texto: 'tail-205' })
  expect(transcript).toHaveBeenLastCalledWith(info.id, events, 5, 205, true)
  expect(tail).toHaveBeenCalledTimes(1)
  expect(forward).not.toHaveBeenCalled()

  await expect(client.chatHistoryBefore(info.id, 6)).resolves.toMatchObject({
    beforeSeq: 1,
    secuencias: [1, 2, 3, 4, 5],
    hasOlder: false,
  })
  await client.chatInput(info.id, 'live tras tail')
  await vi.waitFor(() =>
    expect(live).toHaveBeenCalledWith(info.id, { t: 'turno-usuario', texto: 'live tras tail' }, 206),
  )
})

test('reconnect reanuda desde lastSeq y ordena live que llega durante replay', async () => {
  const info = await client.chatCreate(process.cwd(), '', TEST_RUNTIME, 'native-compat')
  const firstTranscript = vi.fn()
  const firstEvents = vi.fn()
  client.onChatTranscript(firstTranscript)
  client.onChatEvent(firstEvents)
  client.chatSuscribir(info.id)
  await vi.waitFor(() => expect(firstTranscript).toHaveBeenCalledWith(info.id, [], 0, 0, false))
  await client.chatInput(info.id, 'antes del corte')
  await vi.waitFor(() =>
    expect(firstEvents).toHaveBeenCalledWith(info.id, { t: 'turno-usuario', texto: 'antes del corte' }, 1),
  )

  const chat = await chats.obtener(info.id)
  expect(chat).toBeDefined()
  await server.close()
  await chat!.enviar('persistido sin conexión')

  const statuses: string[] = []
  client.onStatus((status) => statuses.push(status))
  const originalPage = chat!.transcriptPage.bind(chat)
  let replayStarted!: () => void
  const didStart = new Promise<void>((resolve) => {
    replayStarted = resolve
  })
  let releaseReplay!: () => void
  const replayGate = new Promise<void>((resolve) => {
    releaseReplay = resolve
  })
  const transcriptPage = vi.spyOn(chat!, 'transcriptPage').mockImplementation(async (...args) => {
    const page = await originalPage(...args)
    replayStarted()
    await replayGate
    return page
  })

  server = new IpcServer(manager, chats)
  await server.listen(path)
  await vi.waitFor(() => expect(statuses).toContain('connected'), { timeout: 5000 })

  const order: string[] = []
  client.onChatTranscript((_id, events) => {
    for (const event of events) {
      if (event.t === 'turno-usuario') order.push(`replay:${event.texto}`)
    }
  })
  client.onChatEvent((_id, event) => {
    if (event.t === 'turno-usuario') order.push(`live:${event.texto}`)
  })
  client.chatSuscribir(info.id, 1)
  await didStart
  await chat!.enviar('durante replay')
  releaseReplay()

  await vi.waitFor(() => expect(order).toEqual(['replay:persistido sin conexión', 'live:durante replay']))
  expect(order.filter((entry) => entry.includes('persistido sin conexión'))).toHaveLength(1)
  expect(order.filter((entry) => entry.includes('durante replay'))).toHaveLength(1)
  transcriptPage.mockRestore()
})

test('replay mayor de 8 MiB conserva una ventana tail y mantiene la suscripción live', async () => {
  let id = ''
  client.onChats((items) => {
    if (items[0]) id = items[0].id
  })
  await client.chatCreate(process.cwd(), '', TEST_RUNTIME, 'native-compat')
  await vi.waitFor(() => expect(id).not.toBe(''))
  const payload = 'x'.repeat(220 * 1024)
  await Promise.all(
    Array.from({ length: 39 }, (_, index) => store.anexar(id, { t: 'texto-final', texto: `${index}:${payload}` })),
  )

  const transcript = vi.fn()
  const transcriptError = vi.fn()
  const liveEvent = vi.fn()
  const onError = vi.fn()
  client.onChatTranscript(transcript)
  client.onChatTranscriptError(transcriptError)
  client.onChatEvent(liveEvent)
  client.onError(onError)
  client.chatAbrir(id)

  await vi.waitFor(() => expect(transcript).toHaveBeenCalledTimes(1), { timeout: 10_000 })
  const [transcriptId, events, startSeq, nextSeq, truncated] = transcript.mock.lastCall as [
    string,
    ChatEvent[],
    number,
    number,
    boolean,
  ]
  expect(transcriptId).toBe(id)
  expect(startSeq).toBe(0)
  expect(nextSeq).toBe(39)
  expect(truncated).toBe(true)
  expect(events.length).toBeLessThanOrEqual(MAX_TRANSCRIPT_PAGE_EVENTS)
  expect(Buffer.byteLength(JSON.stringify(events), 'utf8')).toBeLessThanOrEqual(MAX_TRANSCRIPT_PAGE_BYTES)
  expect(events.at(-1)).toEqual({ t: 'texto-final', texto: `38:${payload}` })
  expect(transcriptError).not.toHaveBeenCalled()
  expect(onError).not.toHaveBeenCalled()

  await client.chatInput(id, 'evento posterior al replay fallido')
  await vi.waitFor(() =>
    expect(liveEvent).toHaveBeenCalledWith(
      id,
      { t: 'turno-usuario', texto: 'evento posterior al replay fallido' },
      expect.any(Number),
    ),
  )
})

test('chatCreate y chatInput propagan fallos tipados sin duplicarlos en onError', async () => {
  const awaitedErrors = vi.fn()
  const unsubscribe = client.onError(awaitedErrors)
  await expect(client.chatCreate(process.cwd(), 'x', 'missing-runtime', 'native-compat')).rejects.toMatchObject({
    code: 'UNKNOWN_RUNTIME',
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(awaitedErrors).not.toHaveBeenCalled()
  unsubscribe()

  const onError = vi.fn()
  client.onError(onError)
  await expect(client.chatInput('0000000000000000', 'x')).rejects.toMatchObject({
    code: 'UNKNOWN_RESOURCE',
    retryable: false,
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(onError).not.toHaveBeenCalled()
})

test('los ensambladores acotados rechazan todas las formas de transferencia contradictoria', () => {
  const chats = new ChatListAssembler(2, 2_000)
  const sessions = new SessionListAssembler(2, 2_000)

  expect(() =>
    chats.accept({
      t: 'chats-page',
      listId: 'chat-order',
      page: 1,
      totalItems: 0,
      hasMore: false,
      chats: [],
    }),
  ).toThrow(/fuera de orden/)
  expect(() =>
    sessions.accept({
      t: 'sessions-page',
      listId: 'session-order',
      page: 1,
      totalItems: 0,
      hasMore: false,
      sessions: [],
    }),
  ).toThrow(/fuera de orden/)

  chats.accept({
    t: 'chats-page',
    listId: 'chat-total',
    page: 0,
    totalItems: 2,
    hasMore: true,
    chats: [chatInfo(1, 10)],
  })
  expect(() =>
    chats.accept({
      t: 'chats-page',
      listId: 'chat-total',
      page: 1,
      totalItems: 1,
      hasMore: false,
      chats: [],
    }),
  ).toThrow(/items/)
  sessions.accept({
    t: 'sessions-page',
    listId: 'session-total',
    page: 0,
    totalItems: 2,
    hasMore: true,
    sessions: [sessionInfo(1, 10)],
  })
  expect(() =>
    sessions.accept({
      t: 'sessions-page',
      listId: 'session-total',
      page: 1,
      totalItems: 1,
      hasMore: false,
      sessions: [],
    }),
  ).toThrow(/items/)

  expect(() =>
    chats.accept({
      t: 'chats-page',
      listId: 'chat-empty',
      page: 0,
      totalItems: 1,
      hasMore: true,
      chats: [],
    }),
  ).toThrow(/intermedia/)
  expect(() =>
    sessions.accept({
      t: 'sessions-page',
      listId: 'session-empty',
      page: 0,
      totalItems: 1,
      hasMore: true,
      sessions: [],
    }),
  ).toThrow(/intermedia/)

  const repeatedChat = chatInfo(1, 10)
  chats.accept({
    t: 'chats-page',
    listId: 'chat-duplicate',
    page: 0,
    totalItems: 2,
    hasMore: true,
    chats: [repeatedChat],
  })
  expect(() =>
    chats.accept({
      t: 'chats-page',
      listId: 'chat-duplicate',
      page: 1,
      totalItems: 2,
      hasMore: false,
      chats: [repeatedChat],
    }),
  ).toThrow(/duplicados/)
  const repeatedSession = sessionInfo(1, 10)
  sessions.accept({
    t: 'sessions-page',
    listId: 'session-duplicate',
    page: 0,
    totalItems: 2,
    hasMore: true,
    sessions: [repeatedSession],
  })
  expect(() =>
    sessions.accept({
      t: 'sessions-page',
      listId: 'session-duplicate',
      page: 1,
      totalItems: 2,
      hasMore: false,
      sessions: [repeatedSession],
    }),
  ).toThrow(/duplicadas/)

  expect(() =>
    chats.accept({
      t: 'chats-page',
      listId: 'chat-false-more',
      page: 0,
      totalItems: 1,
      hasMore: true,
      chats: [chatInfo(2, 10)],
    }),
  ).toThrow(/más páginas/)
  expect(() =>
    sessions.accept({
      t: 'sessions-page',
      listId: 'session-false-more',
      page: 0,
      totalItems: 1,
      hasMore: true,
      sessions: [sessionInfo(2, 10)],
    }),
  ).toThrow(/más páginas/)
  expect(() =>
    chats.accept({
      t: 'chats-page',
      listId: 'chat-short',
      page: 0,
      totalItems: 2,
      hasMore: false,
      chats: [chatInfo(3, 10)],
    }),
  ).toThrow(/número de chats/)
  expect(() =>
    sessions.accept({
      t: 'sessions-page',
      listId: 'session-short',
      page: 0,
      totalItems: 2,
      hasMore: false,
      sessions: [sessionInfo(3, 10)],
    }),
  ).toThrow(/número de sesiones/)

  expect(() => chats.inline([chatInfo(1, 10), chatInfo(2, 10), chatInfo(3, 10)])).toThrow(/items/)
  expect(() => sessions.inline([sessionInfo(1, 10), sessionInfo(2, 10), sessionInfo(3, 10)])).toThrow(/items/)
  expect(sessions.inline([sessionInfo(4, 10), sessionInfo(5, 10)])).toHaveLength(2)
  expect(() => new ChatListAssembler(10, 100).inline([chatInfo(1, 100)])).toThrow(/bytes/)
  expect(() => new SessionListAssembler(10, 100).inline([sessionInfo(1, 100)])).toThrow(/bytes/)
})

test('el ensamblador PTY rechaza metadata, chunks y transferencias superpuestas', () => {
  const id = '0123456789abcdef'
  const assembler = new PtySnapshotAssembler()
  expect(assembler.hasActive()).toBe(false)
  for (const transfer of [
    { id: 'zero-bytes', totalBytes: 0, chunks: 1 },
    { id: 'too-large', totalBytes: MAX_PTY_SNAPSHOT_BYTES + 1, chunks: 1 },
    { id: 'zero-chunks', totalBytes: 1, chunks: 0 },
    { id: 'too-many-chunks', totalBytes: MAX_PTY_SNAPSHOT_CHUNKS + 1, chunks: MAX_PTY_SNAPSHOT_CHUNKS + 1 },
    { id: 'more-chunks-than-bytes', totalBytes: 1, chunks: 2 },
  ]) {
    expect(() => assembler.begin(id, transfer)).toThrow(/fuera de rango/)
  }

  assembler.begin(id, { id: 'active', totalBytes: 2, chunks: 1 })
  expect(assembler.hasActive()).toBe(true)
  expect(() => assembler.begin(id, { id: 'second', totalBytes: 1, chunks: 1 })).toThrow(/en curso/)
  expect(() => assembler.capture(id, Buffer.alloc(0))).toThrow(/chunk/)
  expect(() => assembler.capture(id, Buffer.alloc(MAX_PTY_SNAPSHOT_CHUNK_BYTES + 1))).toThrow(/chunk/)
  expect(() => assembler.capture(id, Buffer.from('tres'))).toThrow(/excedió/)
  assembler.clear()
  expect(assembler.hasActive()).toBe(false)
  expect(assembler.capture(id, Buffer.from('x'))).toBe(false)
  expect(() => assembler.complete(id, 'active', 2, 1)).toThrow(/incompleto/)
})

test('la cola de escritura valida configuración y falla cerrada ante socket destruido o write síncrono', () => {
  class SocketControlado extends EventEmitter {
    destroyed = false
    writableLength = 0
    throwOnWrite = false

    write(): boolean {
      if (this.throwOnWrite) throw new Error('write explotó')
      return false
    }

    destroy(): this {
      if (this.destroyed) return this
      this.destroyed = true
      this.emit('close')
      return this
    }
  }

  const socket = new SocketControlado()
  expect(() => new ClientWriteQueue(socket as never, 0, 10, vi.fn())).toThrow(/maxBytes/)
  expect(() => new ClientWriteQueue(socket as never, 10, 0, vi.fn())).toThrow(/drainTimeoutMs/)
  expect(() => new ClientWriteQueue(socket as never, Number.NaN, 10, vi.fn())).toThrow(/maxBytes/)

  const failure = vi.fn()
  socket.throwOnWrite = true
  const throwing = new ClientWriteQueue(socket as never, 64, 10, failure)
  expect(throwing.enqueue(Buffer.from('x'))).toBe(false)
  expect(failure).toHaveBeenCalledWith(expect.stringContaining('write explotó'))
  expect(socket.destroyed).toBe(true)
  expect(throwing.enqueue(Buffer.from('después'))).toBe(false)
  throwing.dispose()

  const alreadyDestroyed = new SocketControlado()
  alreadyDestroyed.destroyed = true
  const inert = new ClientWriteQueue(alreadyDestroyed as never, 64, 10, vi.fn())
  expect(inert.enqueue(Buffer.from('x'))).toBe(false)
  inert.dispose()
  expect(inert.enqueue(Buffer.from('x'))).toBe(false)

  const retained = new SocketControlado()
  retained.writableLength = 9
  const retainedFailure = vi.fn()
  const bounded = new ClientWriteQueue(retained as never, 10, 10, retainedFailure)
  expect(bounded.enqueue(Buffer.alloc(2))).toBe(false)
  expect(retainedFailure).toHaveBeenCalledWith(expect.stringContaining('10 bytes'))

  const stringThrowing = new SocketControlado()
  stringThrowing.write = () => {
    throw 'fallo no Error'
  }
  const stringFailure = vi.fn()
  const stringQueue = new ClientWriteQueue(stringThrowing as never, 64, 10, stringFailure)
  expect(stringQueue.enqueue(Buffer.from('x'))).toBe(false)
  expect(stringFailure).toHaveBeenCalledWith(expect.stringContaining('fallo no Error'))

  const closesDuringDrain = new SocketControlado()
  const closingQueue = new ClientWriteQueue(closesDuringDrain as never, 64, 10, vi.fn())
  expect(closingQueue.enqueue(Buffer.from('x'))).toBe(true)
  closesDuringDrain.emit('close')
  expect(closingQueue.enqueue(Buffer.from('después del cierre'))).toBe(false)

  const destroyedDuringWrite = new SocketControlado()
  destroyedDuringWrite.write = () => {
    destroyedDuringWrite.destroyed = true
    return false
  }
  const destroyedQueue = new ClientWriteQueue(destroyedDuringWrite as never, 64, 10, vi.fn())
  expect(destroyedQueue.enqueue(Buffer.from('x'))).toBe(true)
  destroyedQueue.dispose()
})

test('la API pública cubre controles PTY/chat, bytes crudos y bajas de listeners', async () => {
  await expect(client.connect()).resolves.toBeUndefined()
  expect(() => new DaemonClient(path, undefined, { requestTimeoutMs: 0 })).toThrow(/requestTimeoutMs/)
  expect(() => new DaemonClient(path, undefined, { longRequestTimeoutMs: Number.NaN })).toThrow(/longRequestTimeoutMs/)

  const callbacks = [
    client.onSessions(vi.fn()),
    client.onAttached(vi.fn()),
    client.onOutput(vi.fn()),
    client.onStatus(vi.fn()),
    client.onChats(vi.fn()),
    client.onChatEvent(vi.fn()),
    client.onChatTranscript(vi.fn()),
    client.onChatTranscriptError(vi.fn()),
    client.onError(vi.fn()),
  ]
  for (const unsubscribe of callbacks) expect(unsubscribe()).toBe(true)

  let sessionId = ''
  client.onSessions((sessions) => {
    sessionId = sessions[0]?.id ?? sessionId
  })
  client.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  await vi.waitFor(() => expect(sessionId).not.toBe(''))
  client.resize(sessionId, 100, 30)
  client.clear(sessionId)
  client.inputBytes(sessionId, Uint8Array.from([0x65, 0x63, 0x68, 0x6f, 0x20]))
  client.detach(sessionId)
  await client.kill(sessionId)

  const chat = await client.chatCreate(process.cwd(), '', TEST_RUNTIME, 'native-compat')
  await expect(client.chatHistoryBefore(chat.id, 1, 1)).resolves.toMatchObject({
    id: chat.id,
    beforeSeq: 1,
    eventos: [],
    secuencias: [],
    hasOlder: false,
  })
  await expect(client.chatAprobar(chat.id, 'approval-missing', false, 'denegado en test')).rejects.toMatchObject({
    code: 'UNKNOWN_RESOURCE',
    retryable: false,
  })
  await expect(client.chatResponder(chat.id, 'question-missing', 'respuesta')).rejects.toMatchObject({
    code: 'UNKNOWN_RESOURCE',
    retryable: false,
  })
  client.chatDetener(chat.id)
  client.chatRenombrar(chat.id, 'renombrado')
  client.chatDesuscribir('fedcba9876543210')

  await expect(client.chatInput(chat.id, 'x'.repeat(17 * 1024 * 1024))).rejects.toMatchObject({
    code: 'INVALID_MESSAGE',
    retryable: false,
  })
  await expect(
    client.chatCreate(process.cwd(), 'x'.repeat(17 * 1024 * 1024), TEST_RUNTIME, 'native-compat'),
  ).rejects.toThrow(/excede/)

  client.close()
  const error = vi.fn()
  client.onError(error)
  expect(client.chatSuscribir(chat.id)).toBeNull()
  expect(error).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('no negoció') }))
  client.list()
  client.inputBytes(sessionId, Uint8Array.from([1, 2, 3]))
  await expect(client.chatAprobar(chat.id, 'approval', true, null)).rejects.toThrow(/no está conectado/)
  await expect(client.chatResponder(chat.id, 'question', 'respuesta')).rejects.toThrow(/no está conectado/)
  await expect(client.chatBorrar(chat.id)).rejects.toThrow(/no está conectado/)
  await expect(client.chatInput(chat.id, 'sin conexión')).rejects.toMatchObject({
    code: 'CLIENT_DISCONNECTED',
    retryable: true,
  })
  await expect(client.kill(sessionId)).rejects.toMatchObject({ code: 'CLIENT_DISCONNECTED', retryable: true })
})

test('rechaza resultados correlacionados del tipo equivocado e historiales semánticamente inválidos', async () => {
  const token = 'd1'.repeat(32)
  let historyCase = 0
  const fake = await startFakeDaemon(
    'estacion-client-wrong-results-',
    token,
    [
      'request-response',
      'sequenced-chat-replay',
      'agent-runtimes',
      'managed-worktrees',
      'chat-subscriptions',
      'backward-chat-pagination',
    ],
    (socket, id, command) => {
      if (command.t === 'runtime-list') {
        socket.write(encodeFrame({ t: 'response', id, ok: true }))
      } else if (command.t === 'runtime-probe') {
        socket.write(encodeFrame({ t: 'response', id, ok: true, result: { type: 'runtime-list', runtimes: [] } }))
      } else if (command.t === 'chat-create') {
        socket.write(encodeFrame({ t: 'response', id, ok: true, result: { type: 'runtime-probe', probes: [] } }))
      } else if (command.t === 'chat-history-before') {
        historyCase++
        const requestedId = command.id as string
        const result =
          historyCase === 1
            ? {
                type: 'chat-history-page' as const,
                id: 'fedcba9876543210',
                beforeSeq: 1,
                eventos: [],
                secuencias: [],
                hasOlder: false,
              }
            : historyCase === 2
              ? {
                  type: 'chat-history-page' as const,
                  id: requestedId,
                  beforeSeq: 1,
                  eventos: [{ t: 'texto-final' as const, texto: 'seq mala' }],
                  secuencias: [2],
                  hasOlder: false,
                }
              : historyCase === 3
                ? {
                    type: 'chat-history-page' as const,
                    id: requestedId,
                    beforeSeq: 2,
                    eventos: [{ t: 'texto-final' as const, texto: 'cursor corto' }],
                    secuencias: [2],
                    hasOlder: true,
                  }
                : historyCase === 4
                  ? {
                      type: 'chat-history-page' as const,
                      id: requestedId,
                      beforeSeq: 1,
                      eventos: [
                        { t: 'texto-final' as const, texto: 'uno' },
                        { t: 'texto-final' as const, texto: 'dos' },
                      ],
                      secuencias: [1, 2],
                      hasOlder: true,
                    }
                  : {
                      type: 'chat-history-page' as const,
                      id: requestedId,
                      beforeSeq: 1,
                      eventos: [
                        { t: 'texto-final' as const, texto: 'uno' },
                        { t: 'texto-final' as const, texto: 'dos' },
                      ],
                      secuencias: [1, 2],
                      hasOlder: false,
                    }
        socket.write(encodeFrame({ t: 'response', id, ok: true, result }))
      }
    },
  )
  const subject = new DaemonClient(fake.path, token)
  try {
    await subject.connect()
    await expect(subject.runtimeList()).rejects.toThrow(/runtime-list/)
    await expect(subject.runtimeProbe()).rejects.toThrow(/runtime-probe/)
    await expect(subject.chatCreate('/tmp', '', TEST_RUNTIME, 'managed-safe')).rejects.toThrow(/chat-created/)

    const chatId = '0123456789abcdef'
    await expect(subject.chatHistoryBefore(chatId, 3)).rejects.toThrow(/ausente o inválida/)
    await expect(subject.chatHistoryBefore(chatId, 3)).rejects.toThrow(/secuencia inválida/)
    await expect(subject.chatHistoryBefore(chatId, 4)).rejects.toThrow(/cursor solicitado/)
    await expect(subject.chatHistoryBefore(chatId, 3)).rejects.toThrow(/hasOlder incoherente/)
    await expect(subject.chatHistoryBefore(chatId, 3, 2)).resolves.toMatchObject({ secuencias: [1, 2] })
  } finally {
    subject.close()
    await fake.close()
  }
})

test('worktrees y cuarentena rechazan una respuesta de otro tipo en vez de fingir un resultado', async () => {
  const token = 'd2'.repeat(32)
  const fake = await startFakeDaemon(
    'estacion-client-wrong-review-',
    token,
    [
      'request-response',
      'sequenced-chat-replay',
      'agent-runtimes',
      'managed-worktrees',
      'managed-worktree-review',
      'legacy-quarantine-maintenance',
    ],
    (socket, id) => {
      socket.write(encodeFrame({ t: 'response', id, ok: true, result: { type: 'runtime-probe', probes: [] } }))
    },
  )
  const subject = new DaemonClient(fake.path, token)
  try {
    await subject.connect()
    await expect(subject.worktreeSourceInspect('/tmp')).rejects.toThrow(/worktree-source-inspection/)
    await expect(subject.worktreeSourceInit('/tmp')).rejects.toThrow(/worktree-source-inspection/)
    await expect(subject.worktreeDiff('0123456789abcdef')).rejects.toThrow(/worktree-diff/)
    await expect(subject.legacyQuarantineSummary()).rejects.toThrow(/legacy-quarantine-summary/)
    await expect(subject.legacyQuarantinePurge()).rejects.toThrow(/legacy-quarantine-summary/)
  } finally {
    subject.close()
    await fake.close()
  }
})

test('el handshake bloquea majors incompatibles y dependencias de capabilities inválidas', async () => {
  const token = 'd2'.repeat(32)
  const invalidSets: ProtocolCapability[][] = [
    ['request-response', 'sequenced-chat-replay', 'backward-chat-pagination'],
    ['request-response', 'sequenced-chat-replay', 'managed-worktrees'],
    ['request-response', 'sequenced-chat-replay', 'ephemeral-chat-deltas', 'managed-worktrees'],
    ['request-response', 'sequenced-chat-replay', 'agent-runtimes', 'managed-worktree-review'],
  ]
  for (const [index, capabilities] of invalidSets.entries()) {
    const fake = await startFakeDaemon(`estacion-client-capability-${index}-`, token, capabilities)
    const subject = new DaemonClient(fake.path, token)
    try {
      await expect(subject.connect()).rejects.toThrow(/capabilities/)
    } finally {
      subject.close()
      await fake.close()
    }
  }

  const incompatibleMajor = await startFakeDaemon(
    'estacion-client-major-',
    token,
    ['request-response', 'sequenced-chat-replay'],
    undefined,
    PROTOCOL_MINOR,
    PROTOCOL_MAJOR + 1,
  )
  const subject = new DaemonClient(incompatibleMajor.path, token)
  try {
    await expect(subject.connect()).rejects.toThrow(/protocolo incompatible/)
  } finally {
    subject.close()
    await incompatibleMajor.close()
  }
})

test('rechaza un daemon 3.6 que anuncia mantenimiento de cuarentena reservado para 3.7', async () => {
  const token = 'd3'.repeat(32)
  const fake = await startFakeDaemon(
    'estacion-client-quarantine-minor-',
    token,
    ['request-response', 'sequenced-chat-replay', 'legacy-quarantine-maintenance'],
    undefined,
    6,
  )
  const subject = new DaemonClient(fake.path, token)
  try {
    await expect(subject.connect()).rejects.toThrow(/capabilities/)
  } finally {
    subject.close()
    await fake.close()
  }
})

const ATENCION = {
  id: '0123456789abcdef',
  state: 'needs-you' as const,
  source: 'hook' as const,
  reason: 'permission' as const,
  exitCode: null,
  since: 1,
  seq: 4,
  seen: false,
  agentSession: null,
}

test('rechaza un daemon 3.7 que anuncia la atención reservada para 3.8', async () => {
  const token = 'd4'.repeat(32)
  const fake = await startFakeDaemon(
    'ec-attention-minor-',
    token,
    ['request-response', 'sequenced-chat-replay', 'session-attention'],
    undefined,
    7,
  )
  const subject = new DaemonClient(fake.path, token)
  try {
    await expect(subject.connect()).rejects.toThrow(/capabilities/)
    expect(subject.hasCapability('session-attention')).toBe(false)
  } finally {
    subject.close()
    await fake.close()
  }
})

test('con un daemon 3.7 crea terminales con la forma de siempre y no marca nada como visto', async () => {
  const token = 'd4'.repeat(32)
  const commands: FakeCommand[] = []
  const fake = await startFakeDaemon(
    'ec-attention-old-',
    token,
    ['request-response', 'sequenced-chat-replay', 'legacy-quarantine-maintenance'],
    (_socket, _id, command) => commands.push(command),
    7,
  )
  const subject = new DaemonClient(fake.path, token)
  try {
    expect(subject.hasCapability('request-response')).toBe(false)
    await subject.connect()
    expect(subject.hasCapability('request-response')).toBe(true)
    expect(subject.hasCapability('session-attention')).toBe(false)
    subject.attentionSeen(ATENCION.id, 4)
    subject.create({ cwd: '/repo', command: null, cols: 80, rows: 24, prefill: 'claude --continue' })
    // Su `create` es estricto: ni siquiera admite el campo vacío.
    await vi.waitFor(() => expect(commands).toEqual([{ t: 'create', cwd: '/repo', command: null, cols: 80, rows: 24 }]))
  } finally {
    subject.close()
    await fake.close()
  }
})

test('con un daemon 3.8 envía prefill y attention-seen y entrega la lista de estados', async () => {
  const token = 'd4'.repeat(32)
  const commands: FakeCommand[] = []
  const fake = await startFakeDaemon(
    'ec-attention-new-',
    token,
    ['request-response', 'sequenced-chat-replay', 'session-attention'],
    (socket, _id, command) => {
      commands.push(command)
      if (command.t === 'list') socket.write(encodeFrame({ t: 'session-attention', states: [ATENCION] }))
    },
  )
  const subject = new DaemonClient(fake.path, token)
  const onAttention = vi.fn()
  try {
    await subject.connect()
    const off = subject.onAttention(onAttention)
    const crear = { cwd: '/repo', command: null, cols: 80, rows: 24, prefill: 'claude --continue' }
    subject.create(crear)
    subject.attentionSeen(ATENCION.id, 4)
    subject.list()
    await vi.waitFor(() => expect(onAttention).toHaveBeenCalledWith([ATENCION]))
    expect(commands).toEqual([
      { t: 'create', ...crear },
      { t: 'attention-seen', id: ATENCION.id, seq: 4 },
      { t: 'list' },
    ])
    off()
    subject.list()
    await vi.waitFor(() => expect(commands).toHaveLength(4))
    expect(onAttention).toHaveBeenCalledOnce()
  } finally {
    subject.close()
    await fake.close()
  }
})

test.each([
  [8, false],
  [9, true],
])('con un daemon 3.%i, que ya informa del estado, el encargo de arranque se envía: %s', async (minor, admite) => {
  const token = 'd4'.repeat(32)
  const commands: FakeCommand[] = []
  const fake = await startFakeDaemon(
    'ec-arranque-',
    token,
    ['request-response', 'sequenced-chat-replay', 'session-attention'],
    (_socket, _id, command) => commands.push(command),
    minor,
  )
  const subject = new DaemonClient(fake.path, token)
  try {
    expect(subject.admiteArranque()).toBe(false)
    await subject.connect()
    expect(subject.admiteArranque()).toBe(admite)
    const crear = { cwd: '/repo', command: 'cca auto', cols: 80, rows: 24 }
    subject.create({ ...crear, arranque: 'Lee.\nInforma.' })
    const esperado = { t: 'create', ...crear, ...(admite && { arranque: 'Lee.\nInforma.' }) }
    await vi.waitFor(() => expect(commands).toEqual([esperado]))
  } finally {
    subject.close()
    await fake.close()
  }
})

test.each([
  [9, false],
  [10, true],
])('a un daemon 3.%i se le pide el encabezado: %s', async (minor, admite) => {
  const token = 'd4'.repeat(32)
  const commands: FakeCommand[] = []
  const fake = await startFakeDaemon(
    'ec-encabezado-',
    token,
    ['request-response', 'sequenced-chat-replay'],
    (_socket, _id, command) => commands.push(command),
    minor,
  )
  const subject = new DaemonClient(fake.path, token)
  try {
    await subject.connect()
    const crear = { cwd: '/repo', command: null, cols: 80, rows: 24 }
    subject.create({ ...crear, encabezado: true })
    const esperado = { t: 'create', ...crear, ...(admite && { encabezado: true }) }
    await vi.waitFor(() => expect(commands).toEqual([esperado]))
  } finally {
    subject.close()
    await fake.close()
  }
})

test.each([
  [10, null],
  [11, 'npm test'],
])('a un daemon 3.%i el último comando es %s', async (minor, esperado) => {
  const token = 'd4'.repeat(32)
  const fake = await startFakeDaemon(
    'ec-ultimo-',
    token,
    ['request-response', 'sequenced-chat-replay'],
    (socket, id) =>
      socket.write(encodeFrame({ t: 'response', id, ok: true, result: { type: 'last-command', command: 'npm test' } })),
    minor,
  )
  const subject = new DaemonClient(fake.path, token)
  try {
    await subject.connect()
    await expect(subject.lastCommand('0123456789abcdef')).resolves.toBe(esperado)
  } finally {
    subject.close()
    await fake.close()
  }
})

test('un estado de atención no negociado es una violación del protocolo', async () => {
  const token = 'd4'.repeat(32)
  const fake = await startFakeDaemon(
    'ec-attention-unasked-',
    token,
    ['request-response', 'sequenced-chat-replay'],
    (socket) => socket.write(encodeFrame({ t: 'session-attention', states: [ATENCION] })),
  )
  const subject = new DaemonClient(fake.path, token)
  const onAttention = vi.fn()
  const onError = vi.fn()
  subject.onAttention(onAttention)
  subject.onError(onError)
  try {
    await subject.connect()
    subject.list()
    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/atención/) })),
    )
    expect(onAttention).not.toHaveBeenCalled()
  } finally {
    subject.close()
    await fake.close()
  }
})

test('el handshake rechaza initialized no correlacionado y mensajes prematuros', async () => {
  const token = 'd3'.repeat(32)
  const wrongId = await startRawDaemon('estacion-client-wrong-init-', (socket) => {
    const decoder = new FrameDecoder()
    socket.on('data', (chunk) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind !== 'control') continue
        const message = frame.message as { t?: string }
        if (message.t === 'initialize') {
          socket.write(
            encodeFrame({
              t: 'initialized',
              id: 'initialize-equivocado',
              protocol: { major: PROTOCOL_MAJOR, minor: PROTOCOL_MINOR },
              daemon: { name: 'estacion-daemon', version: 'wrong-id' },
              capabilities: ['request-response', 'sequenced-chat-replay'],
            }),
          )
        }
      }
    })
  })
  const wrongIdClient = new DaemonClient(wrongId.path, token)
  try {
    await expect(wrongIdClient.connect()).rejects.toThrow(/no se pudo conectar/)
  } finally {
    wrongIdClient.close()
    await wrongId.close()
  }

  for (const [prefix, premature] of [
    ['control', encodeFrame({ t: 'sessions', sessions: [] })],
    ['data', encodeData('0123456789abcdef', Buffer.from('prematuro'))],
  ] as const) {
    const raw = await startRawDaemon(`estacion-client-premature-${prefix}-`, (socket) => {
      socket.write(premature)
    })
    const prematureClient = new DaemonClient(raw.path, token)
    try {
      await expect(prematureClient.connect()).rejects.toThrow(/no se pudo conectar/)
    } finally {
      prematureClient.close()
      await raw.close()
    }
  }
})

test('un token local ausente bloquea reconexión antes de enviar initialize', async () => {
  const token = 'd4'.repeat(32)
  const fake = await startFakeDaemon('estacion-client-no-local-token-', token, [
    'request-response',
    'sequenced-chat-replay',
  ])
  const subject = new DaemonClient(fake.path)
  try {
    await expect(subject.connect()).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    subject.close()
    await fake.close()
  }
})

test('una trama fatal o un mensaje server malformado bloquean reconexión', async () => {
  const token = 'd5'.repeat(32)
  for (const [prefix, payload] of [
    ['fatal-frame', Buffer.from([0, 0, 0, 1, 0x7f])],
    ['bad-message', encodeFrame({ t: 'sessions', sessions: [{ id: 'inválido' }] } as never)],
  ] as const) {
    const fake = await startFakeDaemon(`estacion-client-${prefix}-`, token, [
      'request-response',
      'sequenced-chat-replay',
    ])
    const subject = new DaemonClient(fake.path, token)
    const errors = vi.fn()
    const statuses = vi.fn()
    subject.onError(errors)
    subject.onStatus(statuses)
    try {
      await subject.connect()
      fake.peers.values().next().value!.write(payload)
      await vi.waitFor(() => expect(errors).toHaveBeenCalledWith(expect.objectContaining({ code: 'INVALID_MESSAGE' })))
      await vi.waitFor(() => expect(statuses).toHaveBeenCalledWith('disconnected'))
      expect(fake.peers.size).toBe(0)
    } finally {
      subject.close()
      await fake.close()
    }
  }
})

test('notificaciones de listas corruptas y errores del daemon se tipan sin entregar parciales', async () => {
  const token = 'd6'.repeat(32)
  const fake = await startFakeDaemon('estacion-client-bad-notifications-', token, [
    'request-response',
    'sequenced-chat-replay',
  ])
  const subject = new DaemonClient(fake.path, token)
  const errors = vi.fn()
  const sessions = vi.fn()
  const chatsListener = vi.fn()
  subject.onError(errors)
  subject.onSessions(sessions)
  subject.onChats(chatsListener)
  try {
    await subject.connect()
    const peer = fake.peers.values().next().value!
    peer.write(
      Buffer.concat([
        encodeFrame({
          t: 'sessions-page',
          listId: 'bad-session-order',
          page: 1,
          totalItems: 0,
          hasMore: false,
          sessions: [],
        }),
        encodeFrame({
          t: 'chats-page',
          listId: 'bad-chat-order',
          page: 1,
          totalItems: 0,
          hasMore: false,
          chats: [],
        }),
        encodeFrame({
          t: 'session-list-error',
          listId: 'sessions-remote-error',
          code: 'OVERLOADED',
          message: 'sesiones demasiado grandes',
          retryable: true,
        }),
        encodeFrame({
          t: 'chat-list-error',
          listId: 'chats-remote-error',
          code: 'OVERLOADED',
          message: 'chats demasiado grandes',
          retryable: true,
        }),
        encodeFrame({
          t: 'protocol-error',
          code: 'INTERNAL_ERROR',
          message: 'error recuperable en vivo',
          retryable: true,
        }),
      ]),
    )
    await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(5))
    expect(errors.mock.calls.map(([error]) => (error as { code?: string }).code)).toEqual([
      'INVALID_MESSAGE',
      'INVALID_MESSAGE',
      'OVERLOADED',
      'OVERLOADED',
      'INTERNAL_ERROR',
    ])
    expect(sessions).not.toHaveBeenCalled()
    expect(chatsListener).not.toHaveBeenCalled()
    await expect(subject.connect()).resolves.toBeUndefined()
  } finally {
    subject.close()
    await fake.close()
  }
})

test('el límite de errores correlacionados conserva memoria acotada y deduplica los recientes', async () => {
  const token = 'd7'.repeat(32)
  const ids: string[] = []
  const fake = await startFakeDaemon(
    'estacion-client-correlated-cap-',
    token,
    ['request-response', 'sequenced-chat-replay', 'agent-runtimes'],
    (socket, id, command) => {
      if (command.t !== 'runtime-list') return
      ids.push(id)
      socket.write(
        encodeFrame({
          t: 'response',
          id,
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'fallo esperado', retryable: true },
        }),
      )
    },
  )
  const subject = new DaemonClient(fake.path, token)
  const errors = vi.fn()
  subject.onError(errors)
  try {
    await subject.connect()
    const results = await Promise.allSettled(Array.from({ length: 4_100 }, () => subject.runtimeList()))
    expect(results.every((result) => result.status === 'rejected')).toBe(true)
    expect(ids).toHaveLength(4_100)

    const peer = fake.peers.values().next().value!
    peer.write(
      Buffer.concat([
        encodeFrame({
          t: 'error',
          requestId: ids[0]!,
          code: 'RUNTIME_UNAVAILABLE',
          message: 'el más antiguo ya fue evacuado',
          retryable: true,
        }),
        encodeFrame({
          t: 'error',
          requestId: ids.at(-1)!,
          code: 'RUNTIME_UNAVAILABLE',
          message: 'el reciente sigue correlacionado',
          retryable: true,
        }),
      ]),
    )
    await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(1))
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({ message: 'el más antiguo ya fue evacuado' }))
  } finally {
    subject.close()
    await fake.close()
  }
})

test('replay explícito falla cerrado ante high-watermarks, secuencias y duplicados contradictorios', async () => {
  const token = 'd8'.repeat(32)
  const chatId = '0123456789abcdef'
  let subscribeCase = 0
  const fake = await startFakeDaemon(
    'estacion-client-semantic-replay-',
    token,
    [
      'request-response',
      'sequenced-chat-replay',
      'chat-subscriptions',
      'backward-chat-pagination',
      'ephemeral-chat-deltas',
    ],
    (socket, id, command) => {
      if (command.t !== 'chat-subscribe') {
        socket.write(encodeFrame({ t: 'response', id, ok: true }))
        return
      }
      subscribeCase++
      const subscriptionId = command.subscriptionId as string
      if (subscribeCase === 1) {
        socket.write(
          encodeFrame({
            t: 'chat-tail',
            id: chatId,
            subscriptionId,
            eventos: [],
            secuencias: [],
            throughSeq: 1,
            hasOlder: false,
          }),
        )
      } else if (subscribeCase === 2) {
        socket.write(
          encodeFrame({
            t: 'chat-transcript',
            id: chatId,
            subscriptionId,
            eventos: [{ t: 'texto-final', texto: 'fuera de orden' }],
            secuencias: [2],
            nextSeq: 2,
            hasMore: false,
          }),
        )
      } else if (subscribeCase === 3) {
        socket.write(
          encodeFrame({
            t: 'chat-transcript',
            id: chatId,
            subscriptionId,
            eventos: [],
            secuencias: [],
            nextSeq: 1,
            hasMore: false,
          }),
        )
      } else if (subscribeCase === 4) {
        socket.write(
          Buffer.concat([
            encodeFrame({
              t: 'chat-event',
              id: chatId,
              subscriptionId,
              seq: 1,
              evento: { t: 'texto-final', texto: 'primero' },
            }),
            encodeFrame({
              t: 'chat-event',
              id: chatId,
              subscriptionId,
              seq: 1,
              evento: { t: 'texto-final', texto: 'contradictorio' },
            }),
          ]),
        )
      } else if (subscribeCase === 5) {
        socket.write(
          encodeFrame({
            t: 'chat-tail',
            id: chatId,
            subscriptionId,
            eventos: [
              { t: 'texto-final', texto: 'uno' },
              { t: 'texto-final', texto: 'tres' },
            ],
            secuencias: [1, 3],
            throughSeq: 3,
            hasOlder: false,
          }),
        )
      } else {
        socket.write(
          Buffer.concat([
            encodeFrame({
              t: 'chat-tail',
              id: chatId,
              subscriptionId,
              eventos: [],
              secuencias: [],
              throughSeq: 0,
              hasOlder: false,
            }),
            encodeFrame({
              t: 'chat-delta',
              id: chatId,
              subscriptionId,
              evento: { t: 'texto-parcial', delta: 'delta live' },
            }),
          ]),
        )
      }
      socket.write(encodeFrame({ t: 'response', id, ok: true }))
    },
  )
  const subject = new DaemonClient(fake.path, token)
  const transcriptErrors = vi.fn()
  const transcript = vi.fn()
  const live = vi.fn()
  subject.onChatTranscriptError(transcriptErrors)
  subject.onChatTranscript(transcript)
  subject.onChatEvent(live)
  try {
    await subject.connect()
    subject.chatSuscribir(chatId)
    await vi.waitFor(() => expect(transcriptErrors).toHaveBeenCalledTimes(1))
    subject.chatSuscribir(chatId, 0)
    await vi.waitFor(() => expect(transcriptErrors).toHaveBeenCalledTimes(2))
    subject.chatSuscribir(chatId, 0)
    await vi.waitFor(() => expect(transcriptErrors).toHaveBeenCalledTimes(3))
    subject.chatSuscribir(chatId, 0)
    await vi.waitFor(() => expect(transcriptErrors).toHaveBeenCalledTimes(4))
    subject.chatSuscribir(chatId)
    await vi.waitFor(() => expect(transcriptErrors).toHaveBeenCalledTimes(5))

    subject.chatSuscribir(chatId)
    await vi.waitFor(() => expect(transcript).toHaveBeenCalledWith(chatId, [], 0, 0, false))
    await vi.waitFor(() => expect(live).toHaveBeenCalledWith(chatId, { t: 'texto-parcial', delta: 'delta live' }, null))
    expect(transcriptErrors.mock.calls.map(([, error]) => (error as { code?: string }).code)).toEqual([
      'INVALID_MESSAGE',
      'INVALID_MESSAGE',
      'INVALID_MESSAGE',
      'INVALID_MESSAGE',
      'INVALID_MESSAGE',
    ])
  } finally {
    subject.close()
    await fake.close()
  }
})

test('notificaciones chat no negociadas o sin subscriptionId destruyen la conexión', async () => {
  const token = 'd9'.repeat(32)
  const chatId = '0123456789abcdef'
  const scenarios: Array<{
    prefix: string
    capabilities: ProtocolCapability[]
    notify: (socket: Socket, command: FakeCommand) => void
  }> = [
    {
      prefix: 'tail-without-capability',
      capabilities: ['request-response', 'sequenced-chat-replay', 'chat-subscriptions'],
      notify: (socket, command) => {
        socket.write(
          encodeFrame({
            t: 'chat-tail',
            id: chatId,
            subscriptionId: command.subscriptionId as string,
            eventos: [],
            secuencias: [],
            throughSeq: 0,
            hasOlder: false,
          }),
        )
      },
    },
    {
      prefix: 'delta-without-capability',
      capabilities: ['request-response', 'sequenced-chat-replay', 'chat-subscriptions'],
      notify: (socket, command) => {
        socket.write(
          encodeFrame({
            t: 'chat-delta',
            id: chatId,
            subscriptionId: command.subscriptionId as string,
            evento: { t: 'pensamiento', texto: 'no negociado' },
          }),
        )
      },
    },
    {
      prefix: 'event-without-subscription',
      capabilities: ['request-response', 'sequenced-chat-replay', 'chat-subscriptions', 'ephemeral-chat-deltas'],
      notify: (socket) => {
        socket.write(
          encodeFrame({
            t: 'chat-event',
            id: chatId,
            seq: 1,
            evento: { t: 'texto-final', texto: 'sin subscriptionId' },
          }),
        )
      },
    },
    {
      prefix: 'legacy-with-subscription',
      capabilities: ['request-response', 'sequenced-chat-replay'],
      notify: (socket) => {
        socket.write(
          encodeFrame({
            t: 'chat-event',
            id: chatId,
            subscriptionId: 'ilegal-en-legacy',
            seq: 1,
            evento: { t: 'texto-final', texto: 'subscriptionId incompatible' },
          }),
        )
      },
    },
  ]

  for (const scenario of scenarios) {
    const fake = await startFakeDaemon(
      `estacion-client-${scenario.prefix}-`,
      token,
      scenario.capabilities,
      (socket, id, command) => {
        if (command.t === 'chat-subscribe' || command.t === 'chat-abrir') scenario.notify(socket, command)
        socket.write(encodeFrame({ t: 'response', id, ok: true }))
      },
    )
    const subject = new DaemonClient(fake.path, token)
    const errors = vi.fn()
    subject.onError(errors)
    try {
      await subject.connect()
      subject.chatSuscribir(chatId)
      await vi.waitFor(() => expect(errors).toHaveBeenCalledWith(expect.objectContaining({ code: 'INVALID_MESSAGE' })))
      await vi.waitFor(() => expect(fake.peers.size).toBe(0))
    } finally {
      subject.close()
      await fake.close()
    }
  }
})

test('snapshots PTY malformados fallan cerrados en cada frontera del ensamblado', async () => {
  const token = 'da'.repeat(32)
  const sessionId = '0123456789abcdef'
  const scenarios: Array<{
    prefix: string
    chunked: boolean
    write: (socket: Socket) => void
  }> = [
    {
      prefix: 'unnegotiated',
      chunked: false,
      write: (socket) =>
        socket.write(
          encodeFrame({
            t: 'attached',
            id: sessionId,
            snapshot: '',
            transfer: { id: 'transfer-unnegotiated', totalBytes: 1, chunks: 1 },
          }),
        ),
    },
    {
      prefix: 'inline-interruption',
      chunked: true,
      write: (socket) =>
        socket.write(
          Buffer.concat([
            encodeFrame({
              t: 'attached',
              id: sessionId,
              snapshot: '',
              transfer: { id: 'transfer-inline', totalBytes: 1, chunks: 1 },
            }),
            encodeFrame({ t: 'attached', id: sessionId, snapshot: 'inline inesperado' }),
          ]),
        ),
    },
    {
      prefix: 'complete-without-begin',
      chunked: true,
      write: (socket) =>
        socket.write(
          encodeFrame({
            t: 'attached-complete',
            id: sessionId,
            transferId: 'transfer-ausente',
            totalBytes: 1,
            chunks: 1,
          }),
        ),
    },
    {
      prefix: 'chunk-overflow',
      chunked: true,
      write: (socket) =>
        socket.write(
          Buffer.concat([
            encodeFrame({
              t: 'attached',
              id: sessionId,
              snapshot: '',
              transfer: { id: 'transfer-overflow', totalBytes: 2, chunks: 1 },
            }),
            encodeData(sessionId, Buffer.from('tres')),
          ]),
        ),
    },
    {
      prefix: 'nested-transfer',
      chunked: true,
      write: (socket) =>
        socket.write(
          Buffer.concat([
            encodeFrame({
              t: 'attached',
              id: sessionId,
              snapshot: '',
              transfer: { id: 'transfer-one', totalBytes: 1, chunks: 1 },
            }),
            encodeFrame({
              t: 'attached',
              id: sessionId,
              snapshot: '',
              transfer: { id: 'transfer-two', totalBytes: 1, chunks: 1 },
            }),
          ]),
        ),
    },
  ]

  for (const [index, scenario] of scenarios.entries()) {
    const capabilities: ProtocolCapability[] = ['request-response', 'sequenced-chat-replay']
    if (scenario.chunked) capabilities.push('chunked-pty-snapshot')
    const fake = await startFakeDaemon(`ecs-${index}-`, token, capabilities)
    const subject = new DaemonClient(fake.path, token)
    const errors = vi.fn()
    subject.onError(errors)
    try {
      await subject.connect()
      scenario.write(fake.peers.values().next().value!)
      await vi.waitFor(() => expect(errors).toHaveBeenCalledWith(expect.objectContaining({ code: 'INVALID_MESSAGE' })))
      await vi.waitFor(() => expect(fake.peers.size).toBe(0))
    } finally {
      subject.close()
      await fake.close()
    }
  }
})

test('el handshake silencioso vence su plazo sin quedar colgado', async () => {
  const token = 'db'.repeat(32)
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  try {
    const silent = await startRawDaemon('ect-', () => {})
    const handshakeClient = new DaemonClient(silent.path, token)
    const connecting = handshakeClient.connect()
    for (let attempt = 0; attempt < 20 && silent.peers.size === 0; attempt++) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    expect(silent.peers.size).toBe(1)
    vi.advanceTimersByTime(2_000)
    await expect(connecting).rejects.toThrow(/initialize a tiempo/)
    handshakeClient.close()
    await silent.close()
  } finally {
    vi.useRealTimers()
  }
})

test('la cola integrada corta una ráfaga que el peer dejó de leer', async () => {
  const token = 'dc'.repeat(32)
  const raw = await startRawDaemon('ecq-', (socket) => {
    const decoder = new FrameDecoder()
    socket.on('data', (chunk) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind !== 'control') continue
        const message = frame.message as { t?: string; id?: string }
        if (message.t !== 'initialize' || message.id === undefined) continue
        socket.write(
          encodeFrame({
            t: 'initialized',
            id: message.id,
            protocol: { major: PROTOCOL_MAJOR, minor: PROTOCOL_MINOR },
            daemon: { name: 'estacion-daemon', version: 'backpressure-test' },
            capabilities: ['request-response', 'sequenced-chat-replay', 'agent-runtimes'],
          }),
          () => socket.pause(),
        )
      }
    })
  })
  const subject = new DaemonClient(raw.path, token, { longRequestTimeoutMs: 5_000 })
  const errors = vi.fn()
  subject.onError(errors)
  try {
    await subject.connect()
    const prompt = 'x'.repeat(250 * 1024)
    const results = await Promise.allSettled(
      Array.from({ length: 64 }, () => subject.chatCreate('/tmp', prompt, TEST_RUNTIME, 'native-compat')),
    )
    expect(results.some((result) => result.status === 'rejected')).toBe(true)
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({ code: 'OVERLOADED' }))
  } finally {
    subject.close()
    await raw.close()
  }
})

test('desconectar con un request pendiente lo rechaza inmediatamente', async () => {
  const token = 'dd'.repeat(32)
  const fake = await startFakeDaemon(
    'ecr-',
    token,
    ['request-response', 'sequenced-chat-replay', 'agent-runtimes'],
    () => {},
  )
  const subject = new DaemonClient(fake.path, token, { requestTimeoutMs: 10_000 })
  try {
    await subject.connect()
    const pending = subject.runtimeList()
    await new Promise<void>((resolve) => setImmediate(resolve))
    fake.peers.values().next().value!.destroy()
    await expect(pending).rejects.toThrow(/desconectó/)
  } finally {
    subject.close()
    await fake.close()
  }
})

test('un replay largo evacua y compacta su ventana local sin perder el tail autoritativo', async () => {
  const token = 'de'.repeat(32)
  const chatId = '0123456789abcdef'
  const total = 4_300
  const fake = await startFakeDaemon(
    'ecl-',
    token,
    ['request-response', 'sequenced-chat-replay', 'chat-subscriptions'],
    (socket, id, command) => {
      if (command.t !== 'chat-subscribe') {
        socket.write(encodeFrame({ t: 'response', id, ok: true }))
        return
      }
      const subscriptionId = command.subscriptionId as string
      for (let start = 1; start <= total; start += MAX_TRANSCRIPT_PAGE_EVENTS) {
        const end = Math.min(total, start + MAX_TRANSCRIPT_PAGE_EVENTS - 1)
        const secuencias = Array.from({ length: end - start + 1 }, (_, index) => start + index)
        socket.write(
          encodeFrame({
            t: 'chat-transcript',
            id: chatId,
            subscriptionId,
            eventos: secuencias.map((seq) => ({ t: 'texto-final' as const, texto: `evento-${seq}` })),
            secuencias,
            nextSeq: end,
            hasMore: end < total,
          }),
        )
      }
      socket.write(encodeFrame({ t: 'response', id, ok: true }))
    },
  )
  const subject = new DaemonClient(fake.path, token)
  const transcript = vi.fn()
  subject.onChatTranscript(transcript)
  try {
    await subject.connect()
    subject.chatSuscribir(chatId, 0)
    await vi.waitFor(() => expect(transcript).toHaveBeenCalledTimes(1))
    const [, events, startSeq, nextSeq, truncated] = transcript.mock.lastCall as [
      string,
      ChatEvent[],
      number,
      number,
      boolean,
    ]
    expect(events).toHaveLength(MAX_TRANSCRIPT_PAGE_EVENTS)
    expect(events[0]).toEqual({ t: 'texto-final', texto: 'evento-4101' })
    expect(events.at(-1)).toEqual({ t: 'texto-final', texto: 'evento-4300' })
    expect({ startSeq, nextSeq, truncated }).toEqual({ startSeq: 0, nextSeq: total, truncated: true })
  } finally {
    subject.close()
    await fake.close()
  }
})

test('legacy coalesce el mismo chat y permite cancelar el siguiente antes de ocupar el wire', async () => {
  const token = 'df'.repeat(32)
  const chatA = '0123456789abcdef'
  const chatB = 'fedcba9876543210'
  let firstRequestId = ''
  let firstCommand: FakeCommand | undefined
  const fake = await startFakeDaemon(
    'ecco-',
    token,
    ['request-response', 'sequenced-chat-replay', 'ephemeral-chat-deltas'],
    (_socket, id, command) => {
      if (command.t === 'chat-abrir' && firstCommand === undefined) {
        firstRequestId = id
        firstCommand = command
      }
    },
    1,
  )
  const subject = new DaemonClient(fake.path, token)
  const transcript = vi.fn()
  const live = vi.fn()
  subject.onChatTranscript(transcript)
  subject.onChatEvent(live)
  try {
    await subject.connect()
    subject.chatSuscribir(chatA)
    await vi.waitFor(() => expect(firstCommand).toMatchObject({ t: 'chat-abrir', id: chatA }))

    subject.chatSuscribir(chatB)
    subject.chatDesuscribir(chatB)
    subject.chatSuscribir(chatA)

    const peer = fake.peers.values().next().value!
    peer.write(
      Buffer.concat([
        encodeFrame({
          t: 'chat-transcript',
          id: chatA,
          eventos: [],
          secuencias: [],
          nextSeq: 0,
          hasMore: false,
        }),
        encodeFrame({ t: 'response', id: firstRequestId, ok: true }),
        encodeFrame({
          t: 'chat-delta',
          id: chatA,
          evento: { t: 'pensamiento', texto: 'legacy live' },
        }),
        encodeFrame({
          t: 'chat-event',
          id: chatA,
          seq: 1,
          evento: { t: 'texto-final', texto: 'durable live' },
        }),
      ]),
    )
    await vi.waitFor(() => expect(transcript).toHaveBeenCalledWith(chatA, [], 0, 0, false))
    await vi.waitFor(() => expect(live).toHaveBeenCalledWith(chatA, { t: 'pensamiento', texto: 'legacy live' }, null))
    expect(live).toHaveBeenCalledWith(chatA, { t: 'texto-final', texto: 'durable live' }, 1)
  } finally {
    subject.close()
    await fake.close()
  }
})

test('legacy libera el wire si chat-abrir termina sin página o responde con error', async () => {
  const token = 'e0'.repeat(32)
  const chatId = '0123456789abcdef'
  for (const [prefix, ok] of [
    ['empty-success', true],
    ['request-error', false],
  ] as const) {
    const fake = await startFakeDaemon(
      `eclr-${prefix === 'empty-success' ? 's' : 'e'}-`,
      token,
      ['request-response', 'sequenced-chat-replay'],
      (socket, id, command) => {
        if (command.t !== 'chat-abrir') return
        socket.write(
          ok
            ? encodeFrame({ t: 'response', id, ok: true })
            : encodeFrame({
                t: 'response',
                id,
                ok: false,
                error: { code: 'INTERNAL_ERROR', message: 'abrir falló', retryable: false },
              }),
        )
      },
      1,
    )
    const subject = new DaemonClient(fake.path, token)
    const transcriptError = vi.fn()
    subject.onChatTranscriptError(transcriptError)
    try {
      await subject.connect()
      subject.chatSuscribir(chatId)
      await vi.waitFor(() => expect(transcriptError).toHaveBeenCalledWith(chatId, expect.any(Error)))
      expect((transcriptError.mock.lastCall?.[1] as Error).message).toMatch(ok ? /sin entregar/ : /abrir falló/)
    } finally {
      subject.close()
      await fake.close()
    }
  }
})

test('legacy propaga un error de la página siguiente y no deja el replay atascado', async () => {
  const token = 'e1'.repeat(32)
  const chatId = '0123456789abcdef'
  let page = 0
  const fake = await startFakeDaemon(
    'eclp-',
    token,
    ['request-response', 'sequenced-chat-replay'],
    (socket, id, command) => {
      if (command.t !== 'chat-abrir') return
      page++
      if (page === 1) {
        socket.write(
          Buffer.concat([
            encodeFrame({
              t: 'chat-transcript',
              id: chatId,
              eventos: [{ t: 'texto-final', texto: 'primera página' }],
              secuencias: [1],
              nextSeq: 1,
              hasMore: true,
            }),
            encodeFrame({ t: 'response', id, ok: true }),
          ]),
        )
      } else {
        socket.write(
          encodeFrame({
            t: 'response',
            id,
            ok: false,
            error: { code: 'OVERLOADED', message: 'segunda página falló', retryable: true },
          }),
        )
      }
    },
    1,
  )
  const subject = new DaemonClient(fake.path, token)
  const transcriptError = vi.fn()
  subject.onChatTranscriptError(transcriptError)
  try {
    await subject.connect()
    subject.chatSuscribir(chatId)
    await vi.waitFor(() =>
      expect(transcriptError).toHaveBeenCalledWith(
        chatId,
        expect.objectContaining({ code: 'OVERLOADED', message: 'segunda página falló' }),
      ),
    )
    expect(page).toBe(2)
  } finally {
    subject.close()
    await fake.close()
  }
})

test('una respuesta tardía de subscribe no cancela la suscripción nueva', async () => {
  const token = 'e2'.repeat(32)
  const chatA = '0123456789abcdef'
  const chatB = 'fedcba9876543210'
  let held: { socket: Socket; id: string } | undefined
  const fake = await startFakeDaemon(
    'ecss-',
    token,
    ['request-response', 'sequenced-chat-replay', 'chat-subscriptions', 'backward-chat-pagination'],
    (socket, id, command) => {
      if (command.t !== 'chat-subscribe') {
        socket.write(encodeFrame({ t: 'response', id, ok: true }))
        return
      }
      if (command.id === chatA) {
        held = { socket, id }
        return
      }
      const subscriptionId = command.subscriptionId as string
      socket.write(
        Buffer.concat([
          encodeFrame({
            t: 'chat-tail',
            id: chatB,
            subscriptionId,
            eventos: [],
            secuencias: [],
            throughSeq: 0,
            hasOlder: false,
          }),
          encodeFrame({ t: 'response', id, ok: true }),
        ]),
      )
      held?.socket.write(
        encodeFrame({
          t: 'response',
          id: held.id,
          ok: false,
          error: { code: 'INTERNAL_ERROR', message: 'respuesta vieja', retryable: false },
        }),
      )
    },
  )
  const subject = new DaemonClient(fake.path, token)
  const transcript = vi.fn()
  const transcriptError = vi.fn()
  subject.onChatTranscript(transcript)
  subject.onChatTranscriptError(transcriptError)
  try {
    await subject.connect()
    subject.chatSuscribir(chatA)
    await vi.waitFor(() => expect(held).toBeDefined())
    subject.chatSuscribir(chatB)
    await vi.waitFor(() => expect(transcript).toHaveBeenCalledWith(chatB, [], 0, 0, false))
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(transcriptError).not.toHaveBeenCalled()
  } finally {
    subject.close()
    await fake.close()
  }
})

test('deltas y páginas stale se ignoran durante y después del replay vigente', async () => {
  const token = 'e3'.repeat(32)
  const chatId = '0123456789abcdef'
  let subscribeCount = 0
  let firstHeld: { socket: Socket; id: string; subscriptionId: string } | undefined
  const fake = await startFakeDaemon(
    'ecstale-',
    token,
    [
      'request-response',
      'sequenced-chat-replay',
      'chat-subscriptions',
      'backward-chat-pagination',
      'ephemeral-chat-deltas',
    ],
    (socket, id, command) => {
      if (command.t !== 'chat-subscribe') {
        socket.write(encodeFrame({ t: 'response', id, ok: true }))
        return
      }
      subscribeCount++
      const subscriptionId = command.subscriptionId as string
      if (subscribeCount === 1) {
        firstHeld = { socket, id, subscriptionId }
        return
      }
      const event = { t: 'texto-final' as const, texto: 'mismo payload' }
      socket.write(
        Buffer.concat([
          encodeFrame({ t: 'chat-event', id: chatId, subscriptionId, seq: 1, evento: event }),
          encodeFrame({ t: 'chat-event', id: chatId, subscriptionId, seq: 1, evento: event }),
          encodeFrame({
            t: 'chat-transcript',
            id: chatId,
            subscriptionId,
            eventos: [event],
            secuencias: [1],
            nextSeq: 1,
            hasMore: false,
          }),
          encodeFrame({ t: 'response', id, ok: true }),
        ]),
      )
    },
  )
  const subject = new DaemonClient(fake.path, token)
  const transcript = vi.fn()
  const live = vi.fn()
  const errors = vi.fn()
  subject.onChatTranscript(transcript)
  subject.onChatEvent(live)
  subject.onError(errors)
  try {
    await subject.connect()
    subject.chatSuscribir(chatId)
    await vi.waitFor(() => expect(firstHeld).toBeDefined())
    const held = firstHeld!
    held.socket.write(
      Buffer.concat([
        encodeFrame({
          t: 'chat-delta',
          id: chatId,
          subscriptionId: 'stale-subscription',
          evento: { t: 'texto-parcial', delta: 'stale' },
        }),
        encodeFrame({
          t: 'chat-delta',
          id: chatId,
          subscriptionId: held.subscriptionId,
          evento: { t: 'texto-parcial', delta: 'durante replay' },
        }),
        encodeFrame({
          t: 'chat-tail',
          id: chatId,
          subscriptionId: held.subscriptionId,
          eventos: [],
          secuencias: [],
          throughSeq: 0,
          hasOlder: false,
        }),
        encodeFrame({ t: 'response', id: held.id, ok: true }),
      ]),
    )
    await vi.waitFor(() => expect(transcript).toHaveBeenCalledWith(chatId, [], 0, 0, false))
    expect(live).not.toHaveBeenCalled()

    held.socket.write(
      Buffer.concat([
        encodeFrame({
          t: 'chat-tail',
          id: chatId,
          subscriptionId: 'stale-subscription',
          eventos: [],
          secuencias: [],
          throughSeq: 0,
          hasOlder: false,
        }),
        encodeFrame({
          t: 'chat-tail',
          id: chatId,
          subscriptionId: held.subscriptionId,
          eventos: [],
          secuencias: [],
          throughSeq: 0,
          hasOlder: false,
        }),
        encodeFrame({
          t: 'chat-transcript',
          id: chatId,
          subscriptionId: 'stale-subscription',
          eventos: [],
          secuencias: [],
          nextSeq: 0,
          hasMore: false,
        }),
        encodeFrame({
          t: 'chat-transcript',
          id: chatId,
          subscriptionId: held.subscriptionId,
          eventos: [],
          secuencias: [],
          nextSeq: 0,
          hasMore: false,
        }),
      ]),
    )
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(errors).not.toHaveBeenCalled()

    transcript.mockClear()
    subject.chatSuscribir(chatId, 0)
    await vi.waitFor(() => expect(transcript).toHaveBeenCalledTimes(1))
    expect(transcript).toHaveBeenCalledWith(chatId, [{ t: 'texto-final', texto: 'mismo payload' }], 0, 1, false)
    expect(errors).not.toHaveBeenCalled()
  } finally {
    subject.close()
    await fake.close()
  }
})

test('capabilities ausentes fallan localmente aunque el socket esté conectado', async () => {
  const token = 'e4'.repeat(32)
  const fake = await startFakeDaemon('ecmissing-', token, ['request-response', 'sequenced-chat-replay'])
  const subject = new DaemonClient(fake.path, token)
  try {
    await subject.connect()
    await expect(subject.runtimeList()).rejects.toThrow(/agent-runtimes/)
    await expect(subject.chatHistoryBefore('0123456789abcdef', 1)).rejects.toThrow(/backward-chat-pagination/)
    await expect(subject.worktreeSourceInspect('/repo')).rejects.toThrow(/managed-worktree-review/)
    await expect(subject.worktreeSourceInit('/repo')).rejects.toThrow(/managed-worktree-review/)
    await expect(subject.worktreeDiff('0123456789abcdef')).rejects.toThrow(/managed-worktree-review/)
    await expect(subject.chatInput('0123456789abcdef', 'hola')).rejects.toThrow(/authoritative-ui-commands/)
    await expect(subject.kill('0123456789abcdef')).rejects.toThrow(/authoritative-ui-commands/)
    await expect(subject.legacyQuarantineSummary()).rejects.toThrow(/legacy-quarantine-maintenance/)
    await expect(subject.legacyQuarantinePurge()).rejects.toThrow(/legacy-quarantine-maintenance/)
  } finally {
    subject.close()
    await fake.close()
  }
})

test('negocia inspección, consentimiento y revisión de worktree con resultados correlacionados', async () => {
  const token = 'e6'.repeat(32)
  const chatId = '0123456789abcdef'
  const baseCommit = 'a'.repeat(40)
  const revision = 'b'.repeat(64)
  const capabilities: ProtocolCapability[] = [
    'request-response',
    'sequenced-chat-replay',
    'agent-runtimes',
    'managed-worktrees',
    'managed-worktree-review',
  ]
  const seen: FakeCommand[] = []
  const fake = await startFakeDaemon('ec-worktree-review-', token, capabilities, (socket, id, command) => {
    seen.push(command)
    const result =
      command.t === 'worktree-source-inspect' || command.t === 'worktree-source-init'
        ? {
            type: 'worktree-source-inspection' as const,
            repositoryRoot: '/repo',
            baseCommit,
            trackedChanges: true,
            trackedRevision: revision,
            trackedPatchPreview: 'diff preview',
            trackedPatchTruncated: false,
            untrackedChanges: true,
          }
        : command.t === 'worktree-diff'
          ? {
              type: 'worktree-diff' as const,
              id: chatId,
              branch: `estacion/${chatId}-review`,
              baseCommit,
              headCommit: baseCommit,
              patch: 'diff final',
              truncated: false,
              generatedAt: 1,
            }
          : command.t === 'chat-create'
            ? {
                type: 'chat-created' as const,
                chat: {
                  ...chatInfo(1, 5),
                  id: chatId,
                  profile: 'managed-safe' as const,
                  sourceCwd: '/repo',
                  cwd: '/managed/review',
                  worktree: {
                    repositoryRoot: '/repo',
                    path: '/managed/review',
                    branch: `estacion/${chatId}-review`,
                    baseCommit,
                    includedTrackedChanges: true,
                  },
                },
              }
            : undefined
    socket.write(
      encodeFrame(result === undefined ? { t: 'response', id, ok: true } : { t: 'response', id, ok: true, result }),
    )
  })
  const subject = new DaemonClient(fake.path, token)
  try {
    await subject.connect()
    await expect(subject.worktreeSourceInspect('/repo')).resolves.toMatchObject({ trackedRevision: revision })
    await expect(subject.worktreeSourceInit('/new-repo')).resolves.toMatchObject({ trackedRevision: revision })
    await expect(subject.worktreeDiff(chatId)).resolves.toMatchObject({ id: chatId, patch: 'diff final' })
    await expect(
      subject.chatCreate('/repo', 'revisar', TEST_RUNTIME, 'managed-safe', { baseCommit, revision }),
    ).resolves.toMatchObject({ id: chatId, worktree: { includedTrackedChanges: true } })
    expect(seen.at(-1)).toMatchObject({
      t: 'chat-create',
      trackedChangesConsent: { baseCommit, revision },
    })
    expect(seen).toContainEqual({ t: 'worktree-source-init', cwd: '/new-repo' })
  } finally {
    subject.close()
    await fake.close()
  }
})

test('un daemon 3.3 conserva chat-create desde HEAD y no recibe consentimiento nuevo', async () => {
  const token = 'e7'.repeat(32)
  const baseCommit = 'a'.repeat(40)
  const revision = 'b'.repeat(64)
  const seen: FakeCommand[] = []
  const fake = await startFakeDaemon(
    'ec-worktree-legacy-',
    token,
    ['request-response', 'sequenced-chat-replay', 'agent-runtimes', 'managed-worktrees'],
    (socket, id, command) => {
      seen.push(command)
      if (command.t !== 'chat-create') return
      socket.write(
        encodeFrame({
          t: 'response',
          id,
          ok: true,
          result: {
            type: 'chat-created',
            chat: {
              ...chatInfo(2, 5),
              profile: 'managed-safe',
              sourceCwd: '/repo',
              cwd: '/managed/head',
              worktree: {
                repositoryRoot: '/repo',
                path: '/managed/head',
                branch: 'estacion/0000000000000002-head',
                baseCommit,
                includedTrackedChanges: false,
              },
            },
          },
        }),
      )
    },
    3,
  )
  const subject = new DaemonClient(fake.path, token)
  try {
    await subject.connect()
    await expect(subject.chatCreate('/repo', 'desde HEAD', TEST_RUNTIME, 'managed-safe')).resolves.toMatchObject({
      worktree: { includedTrackedChanges: false },
    })
    expect(seen.at(-1)).not.toHaveProperty('trackedChangesConsent')
    await expect(
      subject.chatCreate('/repo', 'con patch', TEST_RUNTIME, 'managed-safe', { baseCommit, revision }),
    ).rejects.toThrow(/managed-worktree-review/)
  } finally {
    subject.close()
    await fake.close()
  }
})

test('rechaza una capability de worktree review anunciada bajo un minor anterior a 3.4', async () => {
  const token = 'e8'.repeat(32)
  const fake = await startFakeDaemon(
    'ec-worktree-invalid-minor-',
    token,
    ['request-response', 'sequenced-chat-replay', 'agent-runtimes', 'managed-worktrees', 'managed-worktree-review'],
    undefined,
    3,
  )
  const subject = new DaemonClient(fake.path, token)
  try {
    await subject.connect()
    await expect(subject.worktreeSourceInspect('/repo')).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      retryable: false,
      message: expect.stringContaining('revisión versionada'),
    })
  } finally {
    subject.close()
    await fake.close()
  }
})

test('conserva review en 3.4 pero no envía worktree-source-init a un daemon anterior a 3.5', async () => {
  const token = 'e9'.repeat(32)
  const seen: FakeCommand[] = []
  const fake = await startFakeDaemon(
    'ec-worktree-init-minor-34-',
    token,
    ['request-response', 'sequenced-chat-replay', 'agent-runtimes', 'managed-worktrees', 'managed-worktree-review'],
    (_socket, _id, command) => seen.push(command),
    4,
  )
  const subject = new DaemonClient(fake.path, token)
  try {
    await subject.connect()
    await expect(subject.worktreeSourceInit('/repo')).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      retryable: false,
      message: expect.stringContaining('inicialización explícita'),
    })
    expect(seen).toEqual([])
  } finally {
    subject.close()
    await fake.close()
  }
})

test('propaga WORKTREE_EMPTY_REPOSITORY sin reintentar ni perder la correlación', async () => {
  const token = 'ea'.repeat(32)
  const fake = await startFakeDaemon(
    'ec-worktree-init-empty-',
    token,
    ['request-response', 'sequenced-chat-replay', 'agent-runtimes', 'managed-worktrees', 'managed-worktree-review'],
    (socket, id, command) => {
      if (command.t !== 'worktree-source-init') return
      socket.write(
        encodeFrame({
          t: 'response',
          id,
          ok: false,
          error: {
            code: 'WORKTREE_EMPTY_REPOSITORY',
            message: 'Git fue inicializado; crea el primer commit y vuelve a inspeccionar',
            retryable: false,
          },
        }),
      )
    },
  )
  const subject = new DaemonClient(fake.path, token)
  try {
    await subject.connect()
    await expect(subject.worktreeSourceInit('/repo')).rejects.toMatchObject({
      code: 'WORKTREE_EMPTY_REPOSITORY',
      retryable: false,
      message: expect.stringContaining('primer commit'),
    })
  } finally {
    subject.close()
    await fake.close()
  }
})

test('un protocol-error retryable durante initialize conserva la posibilidad de reconectar', async () => {
  const token = 'e5'.repeat(32)
  const fake = await startRawDaemon('ecri-', (socket) => {
    const decoder = new FrameDecoder()
    socket.on('data', (chunk) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind !== 'control') continue
        const message = frame.message as { t?: string }
        if (message.t !== 'initialize') continue
        socket.write(
          encodeFrame({
            t: 'protocol-error',
            code: 'OVERLOADED',
            message: 'intenta otra vez',
            retryable: true,
          }),
        )
      }
    })
  })
  const subject = new DaemonClient(fake.path, token)
  try {
    await expect(subject.connect()).rejects.toThrow(/intenta otra vez/)
  } finally {
    subject.close()
    await fake.close()
  }
})

const HUELLA = 'a'.repeat(64)

test('rutinas: con 3.13 se entregan y se piden; con 3.12 ni se ofrecen ni se envía nada', async () => {
  const token = 'd4'.repeat(32)
  for (const [minor, capabilities] of [
    [13, ['request-response', 'sequenced-chat-replay', 'routines']],
    [12, ['request-response', 'sequenced-chat-replay', 'session-attention']],
  ] as const) {
    const commands: FakeCommand[] = []
    const fake = await startFakeDaemon(
      'ec-rutinas-',
      token,
      [...capabilities],
      (socket, id, command) => {
        commands.push(command)
        socket.write(encodeFrame({ t: 'response', id, ok: true }))
        if (command.t === 'list' && minor === 13) socket.write(encodeFrame({ t: 'routines', rutinas: [], bandeja: [] }))
      },
      minor,
    )
    const subject = new DaemonClient(fake.path, token)
    const onRoutines = vi.fn()
    try {
      await subject.connect()
      const off = subject.onRoutines(onRoutines)
      expect(subject.hasCapability('routines')).toBe(minor === 13)
      subject.inboxSeen('0'.repeat(16))
      if (minor === 12) {
        await expect(subject.routineSet('p', 'r', HUELLA)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' })
        await expect(subject.routineRun('p', 'r', HUELLA)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' })
        subject.list()
        await vi.waitFor(() => expect(commands).toEqual([{ t: 'list' }]))
        expect(onRoutines).not.toHaveBeenCalled()
      } else {
        await subject.routineSet('p', 'r', null)
        await subject.routineRun('p', 'r', HUELLA)
        subject.list()
        await vi.waitFor(() => expect(onRoutines).toHaveBeenCalledWith({ rutinas: [], bandeja: [] }))
        expect(commands).toEqual([
          { t: 'inbox-seen', id: '0'.repeat(16) },
          { t: 'routine-set', proyecto: 'p', rutina: 'r', huella: null },
          { t: 'routine-run', proyecto: 'p', rutina: 'r', huella: HUELLA },
          { t: 'list' },
        ])
      }
      off()
    } finally {
      subject.close()
      await fake.close()
    }
  }
})

test('un daemon 3.12 que anuncia rutinas, o las manda sin negociarlas, incumple el protocolo', async () => {
  const token = 'd4'.repeat(32)
  const precoz = await startFakeDaemon(
    'ec-rutinas-minor-',
    token,
    ['request-response', 'sequenced-chat-replay', 'routines'],
    undefined,
    12,
  )
  const uno = new DaemonClient(precoz.path, token)
  const espontaneo = await startFakeDaemon(
    'ec-rutinas-unasked-',
    token,
    ['request-response', 'sequenced-chat-replay'],
    (socket) => socket.write(encodeFrame({ t: 'routines', rutinas: [], bandeja: [] })),
  )
  const otro = new DaemonClient(espontaneo.path, token)
  const onError = vi.fn()
  otro.onError(onError)
  try {
    await expect(uno.connect()).rejects.toThrow(/capabilities/)
    await otro.connect()
    otro.list()
    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/rutinas/) })),
    )
  } finally {
    uno.close()
    otro.close()
    await precoz.close()
    await espontaneo.close()
  }
})
