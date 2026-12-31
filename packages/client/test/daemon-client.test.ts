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
  MINOR_INTENTOS,
  MAX_PTY_SNAPSHOT_BYTES,
  MAX_PTY_SNAPSHOT_CHUNK_BYTES,
  MAX_PTY_SNAPSHOT_CHUNKS,
  PROTOCOL_MAJOR,
  PROTOCOL_MINOR,
  type ProtocolCapability,
  type SessionInfo,
} from '@estacion/protocol'
import { IpcServer } from '@estacion/daemon/ipc-server'
import { SessionManager } from '@estacion/daemon/session-manager'
import { ClientWriteQueue, DaemonClient, PtySnapshotAssembler, SessionListAssembler } from '../src/daemon-client.js'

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
let server: IpcServer
let client: DaemonClient
let path: string

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-client-'))
  path = join(dir, 'daemon.sock')
  manager = new SessionManager()
  server = new IpcServer(manager)
  await server.listen(path)
  client = new DaemonClient(path)
  await client.connect()
})

afterEach(async () => {
  client.close()
  await server.close()
  manager.disposeAll()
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
  await expect(client.lastCommand('0123456789abcdef')).resolves.toBeNull()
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

test('connect concurrente comparte un único handshake', async () => {
  client.close()
  const concurrente = new DaemonClient(path)
  const first = concurrente.connect()
  expect(concurrente.connect()).toBe(first)
  await first
  concurrente.close()
})

test('rechaza un daemon del mismo major sin respuestas correlacionadas', async () => {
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
            capabilities: ['binary-pty'],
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
    ['request-response', 'chunked-pty-snapshot'],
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

test('un comando vence tipado, ignora la respuesta tardía y no reintenta ni duplica la correlación', async () => {
  const token = 'c1'.repeat(32)
  const commands: FakeCommand[] = []
  const fake = await startFakeDaemon(
    'estacion-authoritative-timeout-',
    token,
    ['request-response', 'authoritative-ui-commands'],
    (socket, id, command) => {
      commands.push(command)
      if (command.id === '0123456789abcdef') {
        setTimeout(() => {
          if (!socket.destroyed) socket.write(encodeFrame({ t: 'response', id, ok: true }))
        }, 60)
        return
      }
      if (command.t === 'kill') socket.write(encodeFrame({ t: 'response', id, ok: true }))
    },
  )
  const subject = new DaemonClient(fake.path, token, { requestTimeoutMs: 20 })
  const errors = vi.fn()
  subject.onError(errors)
  try {
    await subject.connect()
    await expect(subject.kill('0123456789abcdef')).rejects.toMatchObject({
      code: 'REQUEST_TIMEOUT',
      retryable: false,
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    await expect(subject.kill('fedcba9876543210')).resolves.toBeUndefined()
    expect(commands.filter((command) => command.id === '0123456789abcdef')).toHaveLength(1)
    expect(errors).not.toHaveBeenCalled()
  } finally {
    subject.close()
    await fake.close()
  }
})

test('una respuesta correlacionada duplicada resuelve su comando una vez y no se convierte en error global', async () => {
  const token = 'c2'.repeat(32)
  const fake = await startFakeDaemon(
    'estacion-authoritative-duplicate-',
    token,
    ['request-response', 'authoritative-ui-commands'],
    (socket, id, command) => {
      if (command.t !== 'kill') return
      const response = encodeFrame({ t: 'response', id, ok: true })
      socket.write(Buffer.concat([response, response]))
    },
  )
  const subject = new DaemonClient(fake.path, token)
  const errors = vi.fn()
  subject.onError(errors)
  try {
    await subject.connect()
    await expect(subject.kill('0123456789abcdef')).resolves.toBeUndefined()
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
    ['request-response', 'authoritative-ui-commands'],
    (socket, _id, command) => {
      if (command.t === 'kill') socket.destroy()
    },
  )
  const subject = new DaemonClient(fake.path, token)
  try {
    await subject.connect()
    await expect(subject.kill('0123456789abcdef')).rejects.toMatchObject({
      code: 'REQUEST_OUTCOME_UNKNOWN',
      retryable: false,
    })
  } finally {
    subject.close()
    await fake.close()
  }
})

test('el agregador acotado rechaza todas las formas de transferencia contradictoria', () => {
  const sessions = new SessionListAssembler(2, 2_000)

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
    sessions.accept({
      t: 'sessions-page',
      listId: 'session-empty',
      page: 0,
      totalItems: 1,
      hasMore: true,
      sessions: [],
    }),
  ).toThrow(/intermedia/)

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
    sessions.accept({
      t: 'sessions-page',
      listId: 'session-short',
      page: 0,
      totalItems: 2,
      hasMore: false,
      sessions: [sessionInfo(3, 10)],
    }),
  ).toThrow(/número de sesiones/)

  expect(() => sessions.inline([sessionInfo(1, 10), sessionInfo(2, 10), sessionInfo(3, 10)])).toThrow(/items/)
  expect(sessions.inline([sessionInfo(4, 10), sessionInfo(5, 10)])).toHaveLength(2)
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

test('la API pública cubre controles PTY, bytes crudos y bajas de listeners', async () => {
  await expect(client.connect()).resolves.toBeUndefined()
  expect(() => new DaemonClient(path, undefined, { requestTimeoutMs: 0 })).toThrow(/requestTimeoutMs/)
  expect(() => new DaemonClient(path, undefined, { requestTimeoutMs: Number.NaN })).toThrow(/requestTimeoutMs/)

  const callbacks = [
    client.onSessions(vi.fn()),
    client.onAttached(vi.fn()),
    client.onOutput(vi.fn()),
    client.onStatus(vi.fn()),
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

  await expect(client.kill('x'.repeat(17 * 1024 * 1024))).rejects.toMatchObject({
    code: 'INVALID_MESSAGE',
    retryable: false,
  })

  client.close()
  client.list()
  client.inputBytes(sessionId, Uint8Array.from([1, 2, 3]))
  await expect(client.kill(sessionId)).rejects.toMatchObject({ code: 'CLIENT_DISCONNECTED', retryable: true })
})

test('el handshake bloquea majors incompatibles y dependencias de capabilities inválidas', async () => {
  const token = 'd2'.repeat(32)
  const invalidSets: ProtocolCapability[][] = [['authoritative-ui-commands'], ['binary-pty', 'session-attention']]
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
    ['request-response'],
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
    ['request-response', 'session-attention'],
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
    ['request-response'],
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
    ['request-response', 'session-attention'],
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
    ['request-response', 'session-attention'],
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
    ['request-response'],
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
    ['request-response'],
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

test('la mesa: pide el vistazo y responde, solo si el daemon la negoció', async () => {
  const token = 'd4'.repeat(32)
  const vistazo = {
    type: 'peek',
    lineas: ['hola'] as string[],
    seq: 3,
    responde: true,
  } as const
  const commands: FakeCommand[] = []
  const fake = await startFakeDaemon('ec-mesa-', token, ['request-response', 'desk'], (socket, id, command) => {
    commands.push(command)
    const result =
      command.t === 'peek'
        ? { ...vistazo, lineas: [...vistazo.lineas] }
        : ({ type: 'reply', rechazo: 'cambio' } as const)
    socket.write(encodeFrame({ t: 'response', id, ok: true, result }))
  })
  const subject = new DaemonClient(fake.path, token)
  const id = '0123456789abcdef'
  const respuesta = { seq: 3, texto: 'sigue' }
  try {
    await expect(subject.peek(id)).rejects.toThrow(/no está conectado/)
    await subject.connect()
    await expect(subject.peek(id)).resolves.toEqual(vistazo)
    await expect(subject.reply(id, respuesta)).resolves.toBe('cambio')
    expect(commands).toEqual([
      { t: 'peek', id },
      { t: 'reply', id, ...respuesta },
    ])
  } finally {
    subject.close()
    await fake.close()
  }
})

test('un estado de atención no negociado es una violación del protocolo', async () => {
  const token = 'd4'.repeat(32)
  const fake = await startFakeDaemon('ec-attention-unasked-', token, ['request-response'], (socket) =>
    socket.write(encodeFrame({ t: 'session-attention', states: [ATENCION] })),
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
              capabilities: ['request-response'],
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
  const fake = await startFakeDaemon('estacion-client-no-local-token-', token, ['request-response'])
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
    const fake = await startFakeDaemon(`estacion-client-${prefix}-`, token, ['request-response'])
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
  const fake = await startFakeDaemon('estacion-client-bad-notifications-', token, ['request-response'])
  const subject = new DaemonClient(fake.path, token)
  const errors = vi.fn()
  const sessions = vi.fn()
  subject.onError(errors)
  subject.onSessions(sessions)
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
          t: 'session-list-error',
          listId: 'sessions-remote-error',
          code: 'OVERLOADED',
          message: 'sesiones demasiado grandes',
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
    await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(3))
    expect(errors.mock.calls.map(([error]) => (error as { code?: string }).code)).toEqual([
      'INVALID_MESSAGE',
      'OVERLOADED',
      'INTERNAL_ERROR',
    ])
    expect(sessions).not.toHaveBeenCalled()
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
    ['request-response'],
    (socket, id, command) => {
      if (command.t !== 'last-command') return
      ids.push(id)
      socket.write(
        encodeFrame({
          t: 'response',
          id,
          ok: false,
          error: { code: 'UNKNOWN_RESOURCE', message: 'fallo esperado', retryable: true },
        }),
      )
    },
  )
  const subject = new DaemonClient(fake.path, token)
  const errors = vi.fn()
  subject.onError(errors)
  try {
    await subject.connect()
    const results = await Promise.allSettled(
      Array.from({ length: 4_100 }, () => subject.lastCommand('0123456789abcdef')),
    )
    expect(results.every((result) => result.status === 'rejected')).toBe(true)
    expect(ids).toHaveLength(4_100)

    const peer = fake.peers.values().next().value!
    peer.write(
      Buffer.concat([
        encodeFrame({
          t: 'error',
          requestId: ids[0]!,
          code: 'UNKNOWN_RESOURCE',
          message: 'el más antiguo ya fue evacuado',
          retryable: true,
        }),
        encodeFrame({
          t: 'error',
          requestId: ids.at(-1)!,
          code: 'UNKNOWN_RESOURCE',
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
    const capabilities: ProtocolCapability[] = ['request-response']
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

test.each([undefined, 10_000])('el handshake silencioso vence su plazo (%s) sin quedar colgado', async (plazo) => {
  const token = 'db'.repeat(32)
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  try {
    const silent = await startRawDaemon('ect-', () => {})
    const handshakeClient = new DaemonClient(
      silent.path,
      token,
      plazo === undefined ? {} : { handshakeTimeoutMs: plazo },
    )
    const connecting = handshakeClient.connect()
    let vencido = false
    connecting.catch(() => (vencido = true))
    for (let attempt = 0; attempt < 20 && silent.peers.size === 0; attempt++) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    expect(silent.peers.size).toBe(1)
    vi.advanceTimersByTime((plazo ?? 2_000) - 1)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(vencido).toBe(false)
    vi.advanceTimersByTime(1)
    await expect(connecting).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT', retryable: true })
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
            capabilities: ['request-response'],
          }),
          () => socket.pause(),
        )
      }
    })
  })
  const subject = new DaemonClient(raw.path, token, { requestTimeoutMs: 5_000 })
  const errors = vi.fn()
  subject.onError(errors)
  try {
    await subject.connect()
    const pegado = 'x'.repeat(250 * 1024)
    for (let i = 0; i < 64; i++) subject.input('0123456789abcdef', pegado)
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({ code: 'OVERLOADED' }))
  } finally {
    subject.close()
    await raw.close()
  }
})

test('desconectar con un request pendiente lo rechaza inmediatamente', async () => {
  const token = 'dd'.repeat(32)
  const fake = await startFakeDaemon('ecr-', token, ['request-response'], () => {})
  const subject = new DaemonClient(fake.path, token, { requestTimeoutMs: 10_000 })
  try {
    await subject.connect()
    const pending = subject.lastCommand('0123456789abcdef')
    await new Promise<void>((resolve) => setImmediate(resolve))
    fake.peers.values().next().value!.destroy()
    await expect(pending).rejects.toThrow(/desconectó/)
  } finally {
    subject.close()
    await fake.close()
  }
})

test('capabilities ausentes fallan localmente aunque el socket esté conectado', async () => {
  const token = 'e4'.repeat(32)
  const fake = await startFakeDaemon('ecmissing-', token, ['request-response'])
  const subject = new DaemonClient(fake.path, token)
  try {
    await subject.connect()
    await expect(subject.kill('0123456789abcdef')).rejects.toThrow(/authoritative-ui-commands/)
    await expect(subject.routineRun('p', 'r', HUELLA)).rejects.toThrow(/routines/)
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
    [13, ['request-response', 'routines']],
    [12, ['request-response', 'session-attention']],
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
  const precoz = await startFakeDaemon('ec-rutinas-minor-', token, ['request-response', 'routines'], undefined, 12)
  const uno = new DaemonClient(precoz.path, token)
  const espontaneo = await startFakeDaemon('ec-rutinas-unasked-', token, ['request-response'], (socket) =>
    socket.write(encodeFrame({ t: 'routines', rutinas: [], bandeja: [] })),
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

test('intentos: con su menor se entregan y se piden; con la anterior ni se ofrecen ni se envía nada', async () => {
  const token = 'd4'.repeat(32)
  const id = '0123456789abcdef'
  const commit = 'c'.repeat(40)
  const plan = {
    huella: HUELLA,
    agentes: [{ id: 'claude', nombre: 'Claude', comando: 'claude -p' }],
    commit,
    rama: null,
    sinGuardar: false,
    preparar: null,
    verificar: null,
    vueltas: 1,
    minutosAgente: 45,
    libres: 3,
  }
  const intento = {
    id,
    agente: { id: 'claude', nombre: 'Claude' },
    rama: null,
    repo: null,
    estado: 'terminado',
    sesion: null,
    vuelta: 0,
    fin: 'no-creado',
    ms: 0,
    commit: null,
    archivos: 0,
    binarios: 0,
    mas: 0,
    menos: 0,
    ignorados: 0,
    verificado: false,
    tocoPruebas: false,
    tocoDependencias: false,
    aparte: 0,
    marca: null,
    unido: false,
    nota: null,
  } as const
  for (const minor of [MINOR_INTENTOS, MINOR_INTENTOS - 1]) {
    const commands: FakeCommand[] = []
    const nuevo = minor === MINOR_INTENTOS
    let responder = true
    const fake = await startFakeDaemon(
      'ec-intentos-',
      token,
      nuevo ? ['request-response', 'attempts'] : ['request-response'],
      (socket, peticion, command) => {
        commands.push(command)
        const result =
          command.t === 'attempt-plan'
            ? { type: 'attempt-plan' as const, plan }
            : command.t === 'attempt-review'
              ? { type: 'attempt-review' as const, intento }
              : undefined
        socket.write(
          encodeFrame({ t: 'response', id: peticion, ok: true, ...(responder && result !== undefined && { result }) }),
        )
        if (command.t === 'list' && nuevo) socket.write(encodeFrame({ t: 'attempts', encargos: [] }))
      },
      minor,
    )
    const subject = new DaemonClient(fake.path, token)
    const onAttempts = vi.fn()
    try {
      await subject.connect()
      const off = subject.onAttempts(onAttempts)
      subject.attemptSeen(id)
      if (nuevo) {
        await expect(subject.attemptPlan('web')).resolves.toEqual(plan)
        await subject.attemptStart('web', HUELLA, ['claude'], 'X')
        await expect(subject.attemptReview(id)).resolves.toEqual(intento)
        await subject.attemptDiscard(id, null)
        subject.list()
        await vi.waitFor(() => expect(onAttempts).toHaveBeenCalledWith([]))
        expect(commands.map(({ t }) => t)).toEqual([
          'attempt-seen',
          'attempt-plan',
          'attempt-start',
          'attempt-review',
          'attempt-discard',
          'list',
        ])
        responder = false
        await expect(subject.attemptPlan('web')).rejects.toThrow(/attempt-plan/)
        await expect(subject.attemptReview(id)).rejects.toThrow(/attempt-review/)
      } else {
        await expect(subject.attemptPlan('web')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' })
        await expect(subject.attemptDiscard(id, null)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' })
        expect(commands).toEqual([])
      }
      off()
    } finally {
      subject.close()
      await fake.close()
    }
  }
})

test('un daemon anterior que anuncia intentos, o los manda sin negociarlos, incumple el protocolo', async () => {
  const token = 'd4'.repeat(32)
  const capabilities: ProtocolCapability[] = ['request-response', 'attempts']
  const precoz = await startFakeDaemon('ec-int-minor-', token, capabilities, undefined, MINOR_INTENTOS - 1)
  const uno = new DaemonClient(precoz.path, token)
  const espontaneo = await startFakeDaemon('ec-int-unasked-', token, ['request-response'], (socket) =>
    socket.write(encodeFrame({ t: 'attempts', encargos: [] })),
  )
  const otro = new DaemonClient(espontaneo.path, token)
  const onError = vi.fn()
  otro.onError(onError)
  try {
    await expect(uno.connect()).rejects.toThrow(/capabilities/)
    await otro.connect()
    otro.list()
    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/intentos/) })),
    )
  } finally {
    uno.close()
    otro.close()
    await precoz.close()
    await espontaneo.close()
  }
})

test('las listas de chats que difunde un daemon anterior a 3.14 se ignoran sin leerlas ni cortar la conexión', async () => {
  const token = 'd4'.repeat(32)
  const fake = await startFakeDaemon('ec-chats-', token, ['request-response'], undefined, 13)
  const subject = new DaemonClient(fake.path, token)
  const errors = vi.fn()
  const sessions = vi.fn()
  subject.onError(errors)
  subject.onSessions(sessions)
  try {
    await subject.connect()
    const chat = { id: '0123456789abcdef', runtimeId: 'claude-agent-sdk', estado: 'working' }
    for (const message of [
      { t: 'chats', chats: [chat] },
      { t: 'chats-page', listId: 'a', page: 0, totalItems: 1, hasMore: false, chats: [chat] },
      { t: 'chat-list-error', listId: 'a', code: 'OVERLOADED', message: 'muchos', retryable: false },
      { t: 'sessions', sessions: [] },
    ] as const) {
      for (const peer of fake.peers) peer.write(encodeFrame(message as never))
    }
    await vi.waitFor(() => expect(sessions).toHaveBeenCalledWith([]))
    expect(errors).not.toHaveBeenCalled()
  } finally {
    subject.close()
    await fake.close()
  }
})

test('un último comando sin resultado es un error, no una terminal sin historia', async () => {
  const token = 'd4'.repeat(32)
  const fake = await startFakeDaemon('ec-ultimo-', token, ['request-response'], (socket, id) => {
    socket.write(encodeFrame({ t: 'response', id, ok: true }))
  })
  const subject = new DaemonClient(fake.path, token)
  try {
    await subject.connect()
    await expect(subject.lastCommand('0123456789abcdef')).rejects.toThrow(/last-command/)
  } finally {
    subject.close()
    await fake.close()
  }
})

test('si el daemon rechaza un detach se avisa, y el attach que lo esperaba no se envía', async () => {
  const token = 'd4'.repeat(32)
  const id = '0123456789abcdef'
  const commands: FakeCommand[] = []
  const fake = await startFakeDaemon('ec-detach-', token, ['request-response'], (socket, request, command) => {
    commands.push(command)
    const rechazo = { code: 'INTERNAL_ERROR' as const, message: 'no se soltó', retryable: false }
    const primero = commands.length === 1
    socket.write(
      encodeFrame(
        primero ? { t: 'response', id: request, ok: false, error: rechazo } : { t: 'response', id: request, ok: true },
      ),
    )
  })
  const subject = new DaemonClient(fake.path, token)
  const errors = vi.fn()
  subject.onError(errors)
  try {
    await subject.connect()
    subject.detach(id)
    subject.detach(id)
    subject.attach(id, 80, 24)
    await vi.waitFor(() => expect(errors).toHaveBeenCalledWith(expect.objectContaining({ message: 'no se soltó' })))
    await subject.lastCommand(id).catch(() => null)
    expect(commands.map(({ t }) => t)).toEqual(['detach', 'detach', 'last-command'])
  } finally {
    subject.close()
    await fake.close()
  }
})
