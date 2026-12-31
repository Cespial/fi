import { mkdtemp, stat } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import {
  encodeControl as encodeFrame,
  encodeData,
  FrameDecoder,
  initializeMessage,
  loadOrCreateInstallationToken,
  MAX_PTY_SNAPSHOT_BYTES,
  MAX_SESSION_LIST_TOTAL_ITEMS,
  requestMessage,
  type ClientCommand,
  type Frame,
  type ServerMessage,
  type SessionInfo,
} from '@estacion/protocol'
import { Client, IpcServer, SnapshotCapacityError, SnapshotLimiter } from '../src/ipc-server.js'
import { PtyWriteQueueCompatibilityError, PtyWriteQueueOverloadedError } from '../src/pty-host.js'
import { SessionManager } from '../src/session-manager.js'

let manager: SessionManager
let server: IpcServer
let socket: Socket
let path: string
const received: Frame[] = []
let requestSequence = 0
const TEST_TOKEN = 'ab'.repeat(32)

interface TestSession {
  id: string
  name?: string | null
  alive?: boolean
  liveCwd?: string
}

interface TestMessage {
  t: string
  code: string
  message: string
  id?: string
  ok?: boolean
  retryable?: boolean
  capabilities?: string[]
  sessions: TestSession[]
  snapshot: string
  error?: { code: string; message: string; retryable?: boolean }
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

function controlMessage(frame: Frame): TestMessage | undefined {
  return frame.kind === 'control' ? (frame.message as TestMessage) : undefined
}

function dataText(frame: Frame): string {
  return frame.kind === 'data' ? frame.payload.toString() : ''
}

function encodeControl(command: ClientCommand): Buffer {
  requestSequence++
  return encodeFrame(requestMessage(`test-${requestSequence}`, command))
}

class ClientTestSocket extends EventEmitter {
  destroyed = false
  writableLength = 0
  paused = false
  writeResult = true
  writes: Buffer[] = []
  ended: Buffer | undefined
  destroyCalls = 0
  throwOnEnd = false

  write(payload: Buffer): boolean {
    this.writes.push(payload)
    return this.writeResult
  }

  pause(): this {
    this.paused = true
    return this
  }

  resume(): this {
    this.paused = false
    return this
  }

  end(payload?: Buffer): this {
    if (this.throwOnEnd) throw new Error('end roto')
    this.ended = payload
    return this
  }

  destroy(): this {
    this.destroyCalls++
    if (!this.destroyed) {
      this.destroyed = true
      this.emit('close')
    }
    return this
  }
}

beforeEach(async () => {
  received.length = 0
  requestSequence = 0
  const dir = await mkdtemp(join(tmpdir(), 'estacion-ipc-'))
  path = join(dir, 'daemon.sock')
  manager = new SessionManager()
  server = new IpcServer(manager, { authToken: TEST_TOKEN })
  await server.listen(path)
  socket = connect(path)
  const decoder = new FrameDecoder()
  socket.on('data', (chunk) => received.push(...decoder.push(chunk)))
  await new Promise<void>((resolve) => socket.once('connect', resolve))
  socket.write(encodeFrame(initializeMessage('initialize-test', TEST_TOKEN)))
  await waitForControl((m) => m.t === 'initialized')
  received.length = 0
})

afterEach(async () => {
  socket.destroy()
  await server.close()
  manager.disposeAll()
})

/** Espera a que llegue una trama de control que cumpla el predicado. */
async function waitForControl<T = TestMessage>(predicate: (msg: TestMessage) => boolean, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const hit = received.map(controlMessage).find((message) => message && predicate(message))
    if (hit) return hit as T
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`no llegó la trama esperada; recibido: ${JSON.stringify(received)}`)
}

test('responde a list con la lista de sesiones', async () => {
  socket.write(encodeControl({ t: 'list' }))
  const message = await waitForControl<{ sessions: unknown[] }>((m) => m.t === 'sessions')
  expect(message.sessions).toEqual([])
})

test('rechaza request ids duplicados aunque el primero siga en la FIFO', async () => {
  const frame = encodeFrame(requestMessage('request-id-estable', { t: 'list' }))
  socket.write(Buffer.concat([frame, frame]))
  await expect
    .poll(() =>
      received
        .map(controlMessage)
        .find((message) => message?.t === 'response' && message.id === 'request-id-estable' && message.ok === false),
    )
    .toMatchObject({ error: { code: 'DUPLICATE_REQUEST' } })
  await expect
    .poll(
      () =>
        received
          .map(controlMessage)
          .filter((message) => message?.t === 'response' && message.id === 'request-id-estable').length,
    )
    .toBe(2)
})

test('kill responde solo después de retirar una terminal viva y tipa una sesión ausente', async () => {
  const missingId = '0000000000000000'
  socket.write(encodeFrame(requestMessage('kill-missing', { t: 'kill', id: missingId })))
  await expect(
    waitForControl((message) => message.t === 'response' && message.id === 'kill-missing'),
  ).resolves.toMatchObject({
    ok: false,
    error: { code: 'UNKNOWN_RESOURCE', retryable: false },
  })

  const session = manager.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  expect(manager.get(session.id)).toBe(session)
  socket.write(encodeFrame(requestMessage('kill-live', { t: 'kill', id: session.id })))
  await expect(
    waitForControl((message) => message.t === 'response' && message.id === 'kill-live'),
  ).resolves.toMatchObject({ ok: true })
  expect(manager.get(session.id)).toBeUndefined()
})

test('kill no confirma si la autoridad de SessionManager falla', async () => {
  const session = manager.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  vi.spyOn(manager, 'kill').mockImplementationOnce(() => {
    throw new Error('falló kill autoritativo')
  })
  socket.write(encodeFrame(requestMessage('kill-failed', { t: 'kill', id: session.id })))
  await expect(
    waitForControl((message) => message.t === 'response' && message.id === 'kill-failed'),
  ).resolves.toMatchObject({
    ok: false,
    error: { code: 'INTERNAL_ERROR', message: 'falló kill autoritativo' },
  })
  expect(manager.get(session.id)).toBe(session)
})

test('initialize es único por conexión y una repetición cierra solo a ese cliente', async () => {
  socket.write(encodeFrame(initializeMessage('initialize-repetido', TEST_TOKEN)))
  await expect
    .poll(() => received.map(controlMessage).find((message) => message?.code === 'ALREADY_INITIALIZED'))
    .toMatchObject({ retryable: false })
  if (!socket.destroyed) await new Promise<void>((resolve) => socket.once('close', resolve))
  expect(server.hasClients()).toBe(false)
})

test('control y datos antes de initialize fallan cerrados sin ejecutar comandos ni PTY input', async () => {
  const connectUnauthenticated = async () => {
    const peer = connect(path)
    const frames: Frame[] = []
    const decoder = new FrameDecoder()
    peer.on('data', (chunk) => frames.push(...decoder.push(chunk)))
    await new Promise<void>((resolve) => peer.once('connect', resolve))
    return { peer, frames }
  }

  const controlPeer = await connectUnauthenticated()
  controlPeer.peer.write(encodeFrame(requestMessage('sin-auth', { t: 'list' })))
  await expect
    .poll(() => controlPeer.frames.map(controlMessage).find((message) => message?.code === 'INITIALIZE_REQUIRED'))
    .toBeDefined()
  if (!controlPeer.peer.destroyed) await new Promise<void>((resolve) => controlPeer.peer.once('close', resolve))

  const dataPeer = await connectUnauthenticated()
  dataPeer.peer.write(encodeData('0000000000000000', Buffer.from('whoami\n')))
  await expect
    .poll(() => dataPeer.frames.map(controlMessage).find((message) => message?.code === 'INITIALIZE_REQUIRED'))
    .toBeDefined()
  if (!dataPeer.peer.destroyed) await new Promise<void>((resolve) => dataPeer.peer.once('close', resolve))

  const malformedPeer = await connectUnauthenticated()
  malformedPeer.peer.write(encodeFrame(null as never))
  await expect
    .poll(() => malformedPeer.frames.map(controlMessage).find((message) => message?.code === 'INVALID_MESSAGE'))
    .toBeDefined()
  if (!malformedPeer.peer.destroyed) await new Promise<void>((resolve) => malformedPeer.peer.once('close', resolve))
})

test('token autogenerado y broadcasts nunca filtran eventos a peers sin autenticar', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-generated-token-'))
  const localPath = join(dir, 'daemon.sock')
  const localManager = new SessionManager()
  const localServer = new IpcServer(localManager, { initializeTimeoutMs: 30_000 })
  let authenticated: Socket | undefined
  let unauthenticated: Socket | undefined
  try {
    await localServer.listen(localPath)
    const generatedToken = await loadOrCreateInstallationToken(localPath)
    expect(generatedToken).toMatch(/^[0-9a-f]{64}$/)

    const frames: Frame[] = []
    const decoder = new FrameDecoder()
    authenticated = connect(localPath)
    authenticated.on('data', (chunk) => frames.push(...decoder.push(chunk)))
    await new Promise<void>((resolve) => authenticated!.once('connect', resolve))
    authenticated.write(encodeFrame(initializeMessage('generated-token-init', generatedToken)))
    await expect.poll(() => frames.map(controlMessage).some((message) => message?.t === 'initialized')).toBe(true)
    frames.length = 0

    const unauthenticatedBytes: Buffer[] = []
    unauthenticated = connect(localPath)
    unauthenticated.on('data', (chunk) => unauthenticatedBytes.push(Buffer.from(chunk)))
    await new Promise<void>((resolve) => unauthenticated!.once('connect', resolve))

    // La salida de una sesión ejercita tanto los broadcasts como los cambios de
    // lista, con un peer autenticado y otro todavía en pre-auth.
    authenticated.write(
      encodeFrame(
        requestMessage('generated-token-terminal', {
          t: 'create',
          cwd: process.cwd(),
          // Da tiempo a que el servidor instale onExit después de crear la PTY.
          command: 'sleep 0.05; exit 7',
          cols: 80,
          rows: 24,
        }),
      ),
    )
    await expect
      .poll(() => frames.map(controlMessage).find((message) => message?.id === 'generated-token-terminal'))
      .toMatchObject({ ok: true })
    // El zsh real tarda 2–3 s en arrancar con la máquina cargada.
    await expect
      .poll(() => frames.map(controlMessage).find((message) => message?.t === 'exit'), { timeout: 10_000 })
      .toMatchObject({ exitCode: 7 })

    // Ni los cambios de lista ni el `exit` cruzan la frontera de autenticación
    // mientras el segundo peer no inicializa.
    expect(Buffer.concat(unauthenticatedBytes)).toHaveLength(0)
  } finally {
    authenticated?.destroy()
    unauthenticated?.destroy()
    await localServer.close()
    localManager.disposeAll()
  }
})

test('valida presupuestos IPC en construcción antes de aceptar sockets', () => {
  const invalidOptions = [
    { maxClientQueueBytes: 0 },
    { maxPendingRequestBytes: 0 },
    { maxPendingRequests: Number.NaN },
    { maxPendingDataBytes: -1 },
    { maxPendingDataFrames: 1.5 },
    { clientDrainTimeoutMs: 0 },
    { initializeTimeoutMs: 0 },
    { maxSnapshotsInFlight: 0 },
  ]
  for (const options of invalidOptions) {
    expect(() => new IpcServer(manager, { authToken: TEST_TOKEN, ...options })).toThrow(/entero positivo/)
  }
  expect(() => new IpcServer(manager, { authToken: 'token-no-hex' })).toThrow()
})

test('rechaza clientes por encima del límite sin desalojar al cliente ya autenticado', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-max-clients-'))
  const localPath = join(dir, 'daemon.sock')
  const localManager = new SessionManager()
  const localServer = new IpcServer(localManager, { authToken: TEST_TOKEN, maxClients: 1 })
  await localServer.listen(localPath)

  const first = connect(localPath)
  const firstFrames: Frame[] = []
  const firstDecoder = new FrameDecoder()
  first.on('data', (chunk) => firstFrames.push(...firstDecoder.push(chunk)))
  await new Promise<void>((resolve) => first.once('connect', resolve))
  first.write(encodeFrame(initializeMessage('max-clients-first', TEST_TOKEN)))
  await expect.poll(() => firstFrames.map(controlMessage).some((message) => message?.t === 'initialized')).toBe(true)

  const rejected = connect(localPath)
  const rejectedFrames: Frame[] = []
  const rejectedDecoder = new FrameDecoder()
  rejected.on('data', (chunk) => rejectedFrames.push(...rejectedDecoder.push(chunk)))
  await new Promise<void>((resolve) => rejected.once('connect', resolve))
  await expect
    .poll(() => rejectedFrames.map(controlMessage).find((message) => message?.code === 'OVERLOADED'))
    .toMatchObject({ retryable: true })
  expect(localServer.hasClients()).toBe(true)

  rejected.destroy()
  first.destroy()
  await localServer.close()
  localManager.disposeAll()
})

test('negocia comandos UI autoritativos solo desde protocolo 3.6', async () => {
  const legacy = connect(path)
  const frames: Frame[] = []
  const decoder = new FrameDecoder()
  legacy.on('data', (chunk) => frames.push(...decoder.push(chunk)))
  await new Promise<void>((resolve) => legacy.once('connect', resolve))
  const initialize = initializeMessage('minor-35-init', TEST_TOKEN)
  legacy.write(encodeFrame({ ...initialize, protocol: { major: initialize.protocol.major, minor: 5 } }))
  const initialized = await vi.waitFor(() => {
    const message = frames.map(controlMessage).find((entry) => entry?.t === 'initialized') as
      (TestMessage & { capabilities?: string[] }) | undefined
    expect(message).toBeDefined()
    return message!
  })
  expect(initialized.capabilities).not.toContain('authoritative-ui-commands')
  legacy.destroy()

  const modern = connect(path)
  const modernFrames: Frame[] = []
  const modernDecoder = new FrameDecoder()
  modern.on('data', (chunk) => modernFrames.push(...modernDecoder.push(chunk)))
  await new Promise<void>((resolve) => modern.once('connect', resolve))
  modern.write(encodeFrame(initializeMessage('minor-36-init', TEST_TOKEN)))
  await expect
    .poll(() =>
      modernFrames
        .map(controlMessage)
        .find((entry) => entry?.t === 'initialized')
        ?.capabilities?.includes('authoritative-ui-commands'),
    )
    .toBe(true)
  modern.destroy()
})

test('un cliente 3.7 negocia 3.7 y no ve nada de la atención', async () => {
  const legacy = connect(path)
  const frames: Frame[] = []
  const decoder = new FrameDecoder()
  legacy.on('data', (chunk) => frames.push(...decoder.push(chunk)))
  await new Promise<void>((resolve) => legacy.once('connect', resolve))
  const initialize = initializeMessage('minor-37-init', TEST_TOKEN)
  // El enum de capabilities de un cliente 3.7 es cerrado: una de más tumbaría su handshake.
  const de37 = initialize.capabilities.filter(
    (capability) => !['session-attention', 'routines', 'attempts', 'desk'].includes(capability),
  )
  legacy.write(
    encodeFrame({ ...initialize, protocol: { major: initialize.protocol.major, minor: 7 }, capabilities: de37 }),
  )
  await expect
    .poll(() => frames.map(controlMessage).find((message) => message?.t === 'initialized'))
    .toMatchObject({ protocol: { major: 3, minor: 7 }, capabilities: de37 })

  legacy.write(encodeFrame(requestMessage('minor-37-list', { t: 'list' })))
  await expect.poll(() => frames.map(controlMessage).find((message) => message?.id === 'minor-37-list')).toBeDefined()
  expect(frames.map(controlMessage).some((message) => message?.t === 'session-attention')).toBe(false)
  legacy.destroy()
})

test('mapea errores tipados de la PTY sin perder retryability ni filtrar excepciones', async () => {
  const waitResponse = async (id: string) =>
    await vi.waitFor(() => {
      const response = received.map(controlMessage).find((message) => message?.id === id)
      expect(response).toBeDefined()
      return response!
    })

  const createCommand = { t: 'create', cwd: process.cwd(), command: null, cols: 80, rows: 24 } as const
  const create = vi.spyOn(manager, 'create')
  create.mockImplementationOnce(() => {
    throw new PtyWriteQueueCompatibilityError('ABI PTY incompatible')
  })
  socket.write(encodeFrame(requestMessage('pty-compat-error', createCommand)))
  expect(await waitResponse('pty-compat-error')).toMatchObject({
    ok: false,
    error: { code: 'UNSUPPORTED_CAPABILITY', retryable: false },
  })

  create.mockImplementationOnce(() => {
    throw new PtyWriteQueueOverloadedError(100, 20, 110)
  })
  socket.write(encodeFrame(requestMessage('pty-overload-error', createCommand)))
  expect(await waitResponse('pty-overload-error')).toMatchObject({
    ok: false,
    error: { code: 'OVERLOADED', retryable: true },
  })

  create.mockImplementationOnce(() => {
    throw new Error('sin PTY')
  })
  socket.write(encodeFrame(requestMessage('pty-internal-error', createCommand)))
  expect(await waitResponse('pty-internal-error')).toMatchObject({
    ok: false,
    error: { code: 'INTERNAL_ERROR', message: expect.stringContaining('sin PTY'), retryable: false },
  })
  create.mockRestore()
})

test('crea el socket de control con permisos 0600', async () => {
  expect((await stat(path)).mode & 0o777).toBe(0o600)
})

test('close es seguro antes de listen y no requiere un Server materializado', async () => {
  const neverStarted = new IpcServer(manager, { authToken: TEST_TOKEN })
  await expect(neverStarted.close()).resolves.toBeUndefined()
  await expect(neverStarted.close()).resolves.toBeUndefined()
})

test('limita snapshots globalmente y a uno por sesión con releases idempotentes', () => {
  expect(() => new SnapshotLimiter(0)).toThrow(/entero positivo/)
  expect(() => new SnapshotLimiter(Number.NaN)).toThrow(/entero positivo/)
  const limiter = new SnapshotLimiter(2)
  const releaseA = limiter.acquire('sesion-a')
  expect(() => limiter.acquire('sesion-a')).toThrow(SnapshotCapacityError)
  const releaseB = limiter.acquire('sesion-b')
  expect(() => limiter.acquire('sesion-c')).toThrow(SnapshotCapacityError)
  releaseA()
  releaseA()
  const releaseC = limiter.acquire('sesion-c')
  releaseB()
  releaseC()
})

test('IpcServer rechaza otro attach antes de materializar un segundo snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-snapshot-limit-'))
  const localPath = join(dir, 'daemon.sock')
  const localManager = new SessionManager()
  const localServer = new IpcServer(localManager, {
    authToken: TEST_TOKEN,
    maxSnapshotsInFlight: 1,
  })
  await localServer.listen(localPath)
  const firstSession = localManager.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  const secondSession = localManager.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })

  let releaseFirst!: () => void
  let markStarted!: () => void
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  firstSession.snapshot = async () => {
    markStarted()
    await gate
    return 'primero'
  }
  const secondSnapshot = vi.fn(async () => 'segundo')
  secondSession.snapshot = secondSnapshot

  const connectLocal = async (initializeId: string) => {
    const peer = connect(localPath)
    const frames: Frame[] = []
    const decoder = new FrameDecoder()
    peer.on('data', (chunk) => frames.push(...decoder.push(chunk)))
    await new Promise<void>((resolve) => peer.once('connect', resolve))
    peer.write(encodeFrame(initializeMessage(initializeId, TEST_TOKEN)))
    await expect.poll(() => frames.map(controlMessage).some((message) => message?.t === 'initialized')).toBe(true)
    return { peer, frames }
  }

  const first = await connectLocal('snapshot-first')
  const second = await connectLocal('snapshot-second')
  first.peer.write(
    encodeFrame(requestMessage('attach-first', { t: 'attach', id: firstSession.id, cols: 80, rows: 24 })),
  )
  await started
  second.peer.write(
    encodeFrame(requestMessage('attach-second', { t: 'attach', id: secondSession.id, cols: 80, rows: 24 })),
  )
  await expect
    .poll(() => second.frames.map(controlMessage).find((message) => message?.t === 'error'))
    .toMatchObject({ code: 'OVERLOADED', retryable: true })
  expect(secondSnapshot).not.toHaveBeenCalled()

  releaseFirst()
  await expect.poll(() => first.frames.map(controlMessage).some((message) => message?.t === 'attached')).toBe(true)
  first.peer.destroy()
  second.peer.destroy()
  await localServer.close()
  localManager.disposeAll()
})

test('detach prioritario cancela un snapshot viejo antes de un reattach', async () => {
  const session = manager.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  let releaseOld!: () => void
  let markOldStarted!: () => void
  const oldStarted = new Promise<void>((resolve) => {
    markOldStarted = resolve
  })
  const oldGate = new Promise<void>((resolve) => {
    releaseOld = resolve
  })
  let calls = 0
  session.snapshot = async () => {
    calls++
    if (calls === 1) {
      markOldStarted()
      await oldGate
      return 'SNAPSHOT-VIEJO-NO-ENTREGAR'
    }
    return 'SNAPSHOT-NUEVO'
  }

  socket.write(encodeFrame(requestMessage('attach-viejo', { t: 'attach', id: session.id, cols: 80, rows: 24 })))
  await oldStarted
  socket.write(encodeFrame(requestMessage('detach-viejo', { t: 'detach', id: session.id })))
  socket.write(encodeFrame(requestMessage('attach-nuevo', { t: 'attach', id: session.id, cols: 80, rows: 24 })))
  await waitForControl((message) => message.t === 'response' && message.id === 'detach-viejo')
  releaseOld()

  await expect
    .poll(() => received.map(controlMessage).find((message) => message?.t === 'attached')?.snapshot)
    .toBe('SNAPSHOT-NUEVO')
  expect(
    received
      .map(controlMessage)
      .filter((message) => message?.t === 'attached')
      .map((message) => message?.snapshot),
  ).toEqual(['SNAPSHOT-NUEVO'])
})

test('detach invalida un attach anterior todavía bloqueado en la FIFO', async () => {
  const session = manager.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  const snapshot = vi.fn(async () => 'SNAPSHOT-AUTORITATIVO')
  session.snapshot = snapshot
  const lenta = manager.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  let soltar!: () => void
  const abierta = new Promise<void>((resolve) => {
    soltar = resolve
  })
  const empezada = new Promise<void>((resolve) => {
    lenta.snapshot = async () => {
      resolve()
      await abierta
      return ''
    }
  })

  socket.write(encodeFrame(requestMessage('bloquea-fifo', { t: 'attach', id: lenta.id, cols: 80, rows: 24 })))
  await empezada
  socket.write(
    Buffer.concat([
      encodeFrame(requestMessage('attach-pendiente', { t: 'attach', id: session.id, cols: 80, rows: 24 })),
      encodeFrame(requestMessage('detach-adelantado', { t: 'detach', id: session.id })),
    ]),
  )
  await waitForControl((message) => message.t === 'response' && message.id === 'detach-adelantado')
  soltar()
  await waitForControl((message) => message.t === 'response' && message.id === 'attach-pendiente')
  expect(snapshot).not.toHaveBeenCalled()
  const enganches = () => received.map(controlMessage).filter((message) => message?.id === session.id)
  expect(enganches()).toEqual([])

  socket.write(encodeFrame(requestMessage('attach-posterior', { t: 'attach', id: session.id, cols: 100, rows: 40 })))
  await expect
    .poll(() => enganches().find((message) => message?.t === 'attached')?.snapshot)
    .toBe('SNAPSHOT-AUTORITATIVO')
  expect(snapshot).toHaveBeenCalledTimes(1)
})

test('create devuelve la sesión nueva en el broadcast', async () => {
  socket.write(
    encodeControl({
      t: 'create',
      cwd: process.cwd(),
      command: null,
      cols: 80,
      rows: 24,
    }),
  )
  const message = await waitForControl<{ sessions: TestSession[] }>(
    (m) => m.t === 'sessions' && m.sessions.length === 1,
  )
  expect(message.sessions[0]).toMatchObject({ alive: true, liveCwd: process.cwd() })
})

test('attach devuelve el snapshot y luego el stream en vivo', async () => {
  socket.write(
    encodeControl({
      t: 'create',
      cwd: process.cwd(),
      command: 'echo antes-de-enganchar',
      cols: 80,
      rows: 24,
    }),
  )
  const created = await waitForControl<{ sessions: TestSession[] }>(
    (m) => m.t === 'sessions' && m.sessions.length === 1,
  )
  const id: string = created.sessions[0]!.id

  const session = manager.get(id)!
  await expect.poll(() => session.snapshot(), { timeout: 5000 }).toContain('antes-de-enganchar')

  socket.write(encodeControl({ t: 'attach', id, cols: 80, rows: 24 }))
  const attached = await waitForControl<{ snapshot: string }>((m) => m.t === 'attached')
  expect(attached.snapshot).toContain('antes-de-enganchar')

  socket.write(encodeData(id, Buffer.from('echo despues-de-enganchar\r')))
  await expect.poll(() => received.map(dataText).join(''), { timeout: 5000 }).toContain('despues-de-enganchar')
})

test('solo el controller escribe y el lease pasa al observer al hacer detach', async () => {
  socket.write(encodeControl({ t: 'create', cwd: process.cwd(), command: null, cols: 80, rows: 24 }))
  const created = await waitForControl<{ sessions: TestSession[] }>(
    (message) => message.t === 'sessions' && message.sessions.length === 1,
  )
  const id = created.sessions[0]!.id
  socket.write(encodeControl({ t: 'attach', id, cols: 80, rows: 24 }))
  await waitForControl((message) => message.t === 'attached')

  const observer = connect(path)
  const observerFrames: Frame[] = []
  const observerDecoder = new FrameDecoder()
  observer.on('data', (chunk) => observerFrames.push(...observerDecoder.push(chunk)))
  await new Promise<void>((resolve) => observer.once('connect', resolve))
  observer.write(encodeFrame(initializeMessage('observer-init', TEST_TOKEN)))
  await expect.poll(() => observerFrames.map(controlMessage).some((message) => message?.t === 'initialized')).toBe(true)
  observer.write(encodeFrame(requestMessage('observer-attach', { t: 'attach', id, cols: 120, rows: 40 })))
  await expect.poll(() => observerFrames.map(controlMessage).some((message) => message?.t === 'attached')).toBe(true)

  observer.write(encodeData(id, Buffer.from("printf 'OBSERVER-DROPPED\\n'\r")))
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(await manager.get(id)!.snapshot()).not.toContain('OBSERVER-DROPPED')
  // El attach read-only tampoco cambia la geometría del controller.
  expect(manager.get(id)!.cellCount()).toBe(80 * 24)

  observer.write(encodeFrame(requestMessage('observer-resize', { t: 'resize', id, cols: 120, rows: 40 })))
  await expect
    .poll(() => observerFrames.map(controlMessage).find((message) => message?.id === 'observer-resize'))
    .toMatchObject({ ok: true })
  expect(manager.get(id)!.cellCount()).toBe(80 * 24)
  socket.write(encodeFrame(requestMessage('owner-resize', { t: 'resize', id, cols: 100, rows: 30 })))
  await waitForControl((message) => message.t === 'response' && message.id === 'owner-resize')
  expect(manager.get(id)!.cellCount()).toBe(100 * 30)

  socket.write(encodeData(id, Buffer.from("printf 'OWNER-OK\\n'\r")))
  await expect.poll(() => manager.get(id)!.snapshot(), { timeout: 5_000 }).toContain('OWNER-OK')

  socket.write(encodeFrame(requestMessage('owner-detach', { t: 'detach', id })))
  await waitForControl((message) => message.t === 'response' && message.id === 'owner-detach')
  observer.write(encodeData(id, Buffer.from("printf 'PROMOTED-OK\\n'\r")))
  await expect.poll(() => manager.get(id)!.snapshot(), { timeout: 5_000 }).toContain('PROMOTED-OK')
  expect(await manager.get(id)!.snapshot()).not.toContain('OBSERVER-DROPPED')

  const successor = connect(path)
  const successorFrames: Frame[] = []
  const successorDecoder = new FrameDecoder()
  successor.on('data', (chunk) => successorFrames.push(...successorDecoder.push(chunk)))
  await new Promise<void>((resolve) => successor.once('connect', resolve))
  successor.write(encodeFrame(initializeMessage('successor-init', TEST_TOKEN)))
  await expect
    .poll(() => successorFrames.map(controlMessage).some((message) => message?.t === 'initialized'))
    .toBe(true)
  successor.write(encodeFrame(requestMessage('successor-attach', { t: 'attach', id, cols: 80, rows: 24 })))
  await expect.poll(() => successorFrames.map(controlMessage).some((message) => message?.t === 'attached')).toBe(true)

  const observerClosed = new Promise<void>((resolve) => observer.once('close', resolve))
  observer.destroy()
  await observerClosed
  successor.write(encodeData(id, Buffer.from("printf 'CLOSE-PROMOTED-OK\\n'\r")))
  await expect.poll(() => manager.get(id)!.snapshot(), { timeout: 5_000 }).toContain('CLOSE-PROMOTED-OK')
  successor.destroy()
})

test('pagina más de 1024 terminales y cada frame permanece bajo 1 MiB', async () => {
  const listado = Array.from({ length: 1_500 }, (_, index) => sessionInfo(index, 1_200))
  vi.spyOn(manager, 'list').mockReturnValue(listado)

  socket.write(encodeControl({ t: 'list' }))
  await expect
    .poll(
      () =>
        received.some(
          (frame) =>
            frame.kind === 'control' &&
            (frame.message as { t?: string; hasMore?: boolean }).t === 'sessions-page' &&
            (frame.message as { hasMore?: boolean }).hasMore === false,
        ),
      { timeout: 10_000 },
    )
    .toBe(true)

  const pages = received
    .filter(
      (frame): frame is Extract<Frame, { kind: 'control' }> =>
        frame.kind === 'control' && (frame.message as { t?: string }).t === 'sessions-page',
    )
    .map((frame) => frame.message as Extract<ServerMessage, { t: 'sessions-page' }>)
  expect(pages.length).toBeGreaterThan(1)
  expect(pages.flatMap((page) => page.sessions).map((session) => session.id)).toEqual(
    listado.map((session) => session.id),
  )
  for (const page of pages) expect(encodeFrame(page).length).toBeLessThanOrEqual(1024 * 1024)
})

test('falla cerrado si managers devuelven un elemento de lista imposible de paginar', async () => {
  const oversizedSession = vi.spyOn(manager, 'list').mockReturnValue([sessionInfo(1, 700_000)])
  socket.write(encodeControl({ t: 'list' }))
  await expect
    .poll(() => received.map(controlMessage).find((message) => message?.t === 'session-list-error'))
    .toMatchObject({ code: 'OVERLOADED', retryable: false })
  oversizedSession.mockRestore()
})

test('falla cerrado antes de serializar listas que exceden el máximo total de items', async () => {
  const tooManySessions = vi
    .spyOn(manager, 'list')
    .mockReturnValue(Array.from({ length: MAX_SESSION_LIST_TOTAL_ITEMS + 1 }, (_, index) => sessionInfo(index, 1)))
  socket.write(encodeControl({ t: 'list' }))
  await expect
    .poll(() => received.map(controlMessage).find((message) => message?.t === 'session-list-error'))
    .toMatchObject({ code: 'OVERLOADED', message: expect.stringContaining('excede') })
  tooManySessions.mockRestore()
})

test('falla cerrado cuando el presupuesto agregado de una lista excede 8 MiB', async () => {
  const oversizedSessions = vi
    .spyOn(manager, 'list')
    .mockReturnValue(Array.from({ length: 3_000 }, (_, index) => sessionInfo(index, 2_000)))
  socket.write(encodeControl({ t: 'list' }))
  await expect
    .poll(() => received.map(controlMessage).find((message) => message?.t === 'session-list-error'))
    .toMatchObject({ code: 'OVERLOADED', message: expect.stringContaining('bytes') })
  oversizedSessions.mockRestore()
})

test('un cliente legacy recibe error explícito si una lista requiere paginación no negociada', async () => {
  const legacy = connect(path)
  const frames: Frame[] = []
  const decoder = new FrameDecoder()
  legacy.on('data', (chunk) => frames.push(...decoder.push(chunk)))
  await new Promise<void>((resolve) => legacy.once('connect', resolve))
  legacy.write(
    encodeFrame({
      ...initializeMessage('legacy-list-init', TEST_TOKEN),
      capabilities: ['request-response', 'binary-pty'],
    }),
  )
  await expect.poll(() => frames.map(controlMessage).some((message) => message?.t === 'initialized')).toBe(true)

  const impossibleSession = vi.spyOn(manager, 'list').mockReturnValue([sessionInfo(1, 700_000)])
  legacy.write(encodeFrame(requestMessage('legacy-impossible-session', { t: 'list' })))
  await expect
    .poll(() => frames.map(controlMessage).find((message) => message?.t === 'protocol-error'))
    .toMatchObject({ code: 'OVERLOADED', retryable: false })
  impossibleSession.mockRestore()

  frames.length = 0
  const sessionList = Array.from({ length: 300 }, (_, index) => sessionInfo(index, 4_000))
  const listSessions = vi.spyOn(manager, 'list').mockReturnValue(sessionList)
  legacy.write(encodeFrame(requestMessage('legacy-session-list', { t: 'list' })))
  await expect
    .poll(() => frames.map(controlMessage).find((message) => message?.t === 'protocol-error'))
    .toMatchObject({ code: 'OVERLOADED', retryable: false })
  listSessions.mockRestore()
  legacy.destroy()
})

test('reconecta y entrega 10k líneas UTF-8 en frames de snapshot menores de 1 MiB', async () => {
  socket.write(encodeControl({ t: 'create', cwd: process.cwd(), command: null, cols: 240, rows: 50 }))
  const created = await waitForControl<{ sessions: TestSession[] }>(
    (m) => m.t === 'sessions' && m.sessions.length === 1,
  )
  const id = created.sessions[0]!.id
  const snapshot = Array.from(
    { length: 10_000 },
    (_, index) => `línea-${index.toString().padStart(5, '0')} café λ 東京 ${'á'.repeat(96)}\r\n`,
  ).join('')
  expect(Buffer.byteLength(snapshot, 'utf8')).toBeGreaterThan(1024 * 1024)
  manager.get(id)!.snapshot = async () => snapshot

  socket.destroy()
  received.length = 0
  socket = connect(path)
  const decoder = new FrameDecoder()
  socket.on('data', (chunk) => received.push(...decoder.push(chunk)))
  await new Promise<void>((resolve) => socket.once('connect', resolve))
  socket.write(encodeFrame(initializeMessage('reconnect-snapshot', TEST_TOKEN)))
  await waitForControl((message) => message.t === 'initialized')
  received.length = 0

  socket.write(encodeControl({ t: 'attach', id, cols: 240, rows: 50 }))
  const complete = await waitForControl<{
    transferId: string
    totalBytes: number
    chunks: number
  }>((message) => message.t === 'attached-complete', 10_000)
  const begin = received.map(controlMessage).find((message) => message?.t === 'attached') as
    (TestMessage & { transfer?: { id: string; totalBytes: number; chunks: number } }) | undefined
  expect(begin?.snapshot).toBe('')
  expect(begin?.transfer).toEqual({
    id: complete.transferId,
    totalBytes: Buffer.byteLength(snapshot, 'utf8'),
    chunks: complete.chunks,
  })

  // Con la máquina cargada, el shell real aún escribe su prompt tras la transferencia: eso ya es salida viva.
  const transferencia = received.slice(
    0,
    received.findIndex((frame) => controlMessage(frame)?.t === 'attached-complete'),
  )
  const dataFrames = transferencia.filter((frame): frame is Extract<Frame, { kind: 'data' }> => frame.kind === 'data')
  expect(dataFrames).toHaveLength(complete.chunks)
  expect(Buffer.concat(dataFrames.map((frame) => frame.payload)).toString('utf8')).toBe(snapshot)
  for (const frame of dataFrames) {
    expect(frame.payload.toString('utf8')).not.toContain('\ufffd')
    expect(encodeData(frame.id, frame.payload).length).toBeLessThanOrEqual(1024 * 1024)
  }
  const beginIndex = received.findIndex((frame) => controlMessage(frame)?.t === 'attached')
  const endIndex = received.findIndex((frame) => controlMessage(frame)?.t === 'attached-complete')
  const dataIndexes = transferencia
    .map((frame, index) => (frame.kind === 'data' ? index : -1))
    .filter((index) => index >= 0)
  expect(beginIndex).toBeGreaterThanOrEqual(0)
  expect(endIndex).toBeGreaterThan(beginIndex)
  expect(dataIndexes.every((index) => index > beginIndex)).toBe(true)
  expect(received.map(controlMessage).some((message) => message?.code === 'OVERLOADED')).toBe(false)
})

test('falla cerrado si el snapshot supera el límite total explícito', async () => {
  socket.write(encodeControl({ t: 'create', cwd: process.cwd(), command: null, cols: 80, rows: 24 }))
  const created = await waitForControl<{ sessions: TestSession[] }>(
    (m) => m.t === 'sessions' && m.sessions.length === 1,
  )
  const id = created.sessions[0]!.id
  manager.get(id)!.snapshot = async () => 'x'.repeat(MAX_PTY_SNAPSHOT_BYTES + 1)

  socket.write(encodeControl({ t: 'attach', id, cols: 80, rows: 24 }))
  const failure = await waitForControl<{ code: string; message: string }>(
    (message) => message.t === 'error' && message.code === 'OVERLOADED',
    10_000,
  )
  expect(failure).toMatchObject({ code: 'OVERLOADED' })
  expect(failure.message).toContain(String(MAX_PTY_SNAPSHOT_BYTES))
})

test('cliente sin capability recibe inline pequeño y error tipado si necesita chunking', async () => {
  socket.write(encodeControl({ t: 'create', cwd: process.cwd(), command: null, cols: 80, rows: 24 }))
  const created = await waitForControl<{ sessions: TestSession[] }>(
    (message) => message.t === 'sessions' && message.sessions.length === 1,
  )
  const id = created.sessions[0]!.id
  const session = manager.get(id)!
  session.snapshot = async () => 'snapshot pequeño café λ 東京'

  const legacy = connect(path)
  const legacyFrames: Frame[] = []
  const decoder = new FrameDecoder()
  legacy.on('data', (chunk) => legacyFrames.push(...decoder.push(chunk)))
  await new Promise<void>((resolve) => legacy.once('connect', resolve))
  legacy.write(
    encodeFrame({
      ...initializeMessage('legacy-snapshot', TEST_TOKEN),
      capabilities: ['request-response', 'binary-pty'],
    }),
  )
  await expect.poll(() => legacyFrames.map(controlMessage).some((message) => message?.t === 'initialized')).toBe(true)
  legacy.write(encodeFrame(requestMessage('legacy-small', { t: 'attach', id, cols: 80, rows: 24 })))
  await expect
    .poll(() => legacyFrames.map(controlMessage).find((message) => message?.t === 'attached')?.snapshot)
    .toBe('snapshot pequeño café λ 東京')

  session.snapshot = async () => 'á'.repeat(600_000)
  legacy.write(encodeFrame(requestMessage('legacy-large', { t: 'attach', id, cols: 80, rows: 24 })))
  await expect
    .poll(() => legacyFrames.map(controlMessage).find((message) => message?.t === 'error'))
    .toMatchObject({
      code: 'OVERLOADED',
      retryable: true,
      message: expect.stringContaining('chunking no negociado'),
    })
  legacy.destroy()
})

test('retiene output vivo hasta después de attached-complete', async () => {
  socket.write(encodeControl({ t: 'create', cwd: process.cwd(), command: null, cols: 160, rows: 50 }))
  const created = await waitForControl<{ sessions: TestSession[] }>(
    (message) => message.t === 'sessions' && message.sessions.length === 1,
  )
  const id = created.sessions[0]!.id
  const session = manager.get(id)!
  const snapshot = `SNAPSHOT-${'á'.repeat(600_000)}`
  let releaseSnapshot!: () => void
  let markSnapshotStarted!: () => void
  const snapshotStarted = new Promise<void>((resolve) => {
    markSnapshotStarted = resolve
  })
  const snapshotGate = new Promise<void>((resolve) => {
    releaseSnapshot = resolve
  })
  session.snapshot = async () => {
    markSnapshotStarted()
    await snapshotGate
    return snapshot
  }

  socket.write(encodeControl({ t: 'attach', id, cols: 160, rows: 50 }))
  await snapshotStarted
  socket.write(encodeData(id, Buffer.from("printf 'LIVE-DURANTE-ATTACH\\n'\r")))
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(received.some((frame) => frame.kind === 'data')).toBe(false)
  releaseSnapshot()

  await waitForControl((message) => message.t === 'attached-complete', 10_000)
  await expect
    .poll(
      () =>
        received
          .filter((frame) => frame.kind === 'data')
          .map(dataText)
          .join(''),
      { timeout: 10_000 },
    )
    .toContain('LIVE-DURANTE-ATTACH')
  const endIndex = received.findIndex((frame) => controlMessage(frame)?.t === 'attached-complete')
  const liveIndex = received.findIndex(
    (frame) => frame.kind === 'data' && dataText(frame).includes('LIVE-DURANTE-ATTACH'),
  )
  expect(endIndex).toBeGreaterThanOrEqual(0)
  expect(liveIndex).toBeGreaterThan(endIndex)
})

test('no se pierden bytes entre el snapshot y el stream', async () => {
  socket.write(
    encodeControl({
      t: 'create',
      cwd: process.cwd(),
      command: null,
      cols: 80,
      rows: 24,
    }),
  )
  const created = await waitForControl<{ sessions: TestSession[] }>(
    (m) => m.t === 'sessions' && m.sessions.length === 1,
  )
  const id: string = created.sessions[0]!.id

  // Genera salida continua y engancha en medio del chorro.
  manager.write(id, 'for i in $(seq 1 400); do echo marca-$i; done\r')
  socket.write(encodeControl({ t: 'attach', id, cols: 80, rows: 24 }))

  const attached = await waitForControl<{ snapshot: string }>((m) => m.t === 'attached')
  await expect
    .poll(
      () => {
        const streamed = received.map(dataText).join('')
        const todo = attached.snapshot + streamed
        for (let i = 1; i <= 400; i++) {
          if (!todo.includes(`marca-${i}`)) return `falta marca-${i}`
        }
        return 'completo'
      },
      { timeout: 10_000 },
    )
    .toBe('completo')

  const streamed = received.map(dataText).join('')

  // Toda marca debe estar en el snapshot o en el stream, ninguna en el hueco.
  const todo = attached.snapshot + streamed
  for (let i = 1; i <= 400; i++) expect(todo).toContain(`marca-${i}`)
})

test('kill retira la sesión', async () => {
  socket.write(
    encodeControl({
      t: 'create',
      cwd: process.cwd(),
      command: null,
      cols: 80,
      rows: 24,
    }),
  )
  const created = await waitForControl<{ sessions: TestSession[] }>(
    (m) => m.t === 'sessions' && m.sessions.length === 1,
  )
  socket.write(encodeControl({ t: 'kill', id: created.sessions[0]!.id }))
  await waitForControl((m) => m.t === 'sessions' && m.sessions.length === 0)
})

test('un mensaje mal formado responde error y no tumba el servidor', async () => {
  socket.write(encodeControl({ t: 'attach', id: 'ffffffffffffffff', cols: 80, rows: 24 }))
  await waitForControl((m) => m.t === 'error')
  socket.write(encodeControl({ t: 'list' }))
  await waitForControl((m) => m.t === 'sessions')
})

test('una trama ilegible no deja la conexión inservible', async () => {
  // Trama bien enmarcada cuya carga de control no es JSON. Antes envenenaba el
  // decodificador y todo comando posterior devolvía el mismo error viejo.
  const rota = Buffer.concat([Buffer.alloc(5), Buffer.from('{basura')])
  rota.writeUInt32BE(1 + '{basura'.length, 0)
  rota.writeUInt8(0x01, 4)
  socket.write(rota)
  await waitForControl((m) => m.t === 'protocol-error' && m.code === 'INVALID_MESSAGE')

  received.length = 0
  socket.write(encodeControl({ t: 'list' }))
  await waitForControl((m) => m.t === 'sessions')
})

test('la suscripción ocurre sin ceder el turno tras serializar', async () => {
  socket.write(
    encodeControl({
      t: 'create',
      cwd: process.cwd(),
      command: null,
      cols: 80,
      rows: 24,
    }),
  )
  const created = await waitForControl<{ sessions: TestSession[] }>(
    (m) => m.t === 'sessions' && m.sessions.length === 1,
  )
  const session = manager.get(created.sessions[0]!.id)!

  // Mide el invariante directamente en vez de competir contra un proceso real:
  // al resolver el snapshot se programa una macrotarea. Si `attach` cede el
  // turno antes de suscribirse, esa macrotarea corre primero y lo delata.
  let corrioUnaMacrotarea = false
  let cedioAntesDeSuscribir: boolean | null = null

  const snapshotOriginal = session.snapshot.bind(session)
  session.snapshot = async () => {
    const resultado = await snapshotOriginal()
    setTimeout(() => {
      corrioUnaMacrotarea = true
    }, 0)
    return resultado
  }
  const onOutputOriginal = session.onOutput.bind(session)
  session.onOutput = (callback) => {
    cedioAntesDeSuscribir = corrioUnaMacrotarea
    return onOutputOriginal(callback)
  }

  socket.write(encodeControl({ t: 'attach', id: session.id, cols: 80, rows: 24 }))
  await waitForControl((m) => m.t === 'attached')

  expect(cedioAntesDeSuscribir).not.toBeNull() // la suscripción llegó a ocurrir
  expect(cedioAntesDeSuscribir).toBe(false) // y sin macrotarea de por medio
})

test('un create con cwd inexistente responde error y el demonio sigue vivo', async () => {
  socket.write(encodeControl({ t: 'create', cwd: '/no/existe/xyz', command: null, cols: 80, rows: 24 }))
  const error = await waitForControl<{ message: string }>((m) => m.t === 'error')
  expect(error.message).toContain('crear')

  socket.write(encodeControl({ t: 'list' }))
  await waitForControl((m) => m.t === 'sessions')
})

test('una trama de control cuyo JSON es null responde error sin tumbar nada', async () => {
  // encodeControl exige un mensaje tipado; la trama se arma a mano.
  const body = Buffer.from('null', 'utf8')
  const rota = Buffer.alloc(5 + body.length)
  rota.writeUInt32BE(1 + body.length, 0)
  rota.writeUInt8(0x01, 4)
  body.copy(rota, 5)
  socket.write(rota)
  await waitForControl((m) => m.t === 'protocol-error' && m.code === 'INVALID_MESSAGE')

  socket.write(encodeControl({ t: 'list' }))
  await waitForControl((m) => m.t === 'sessions')
})

test('attach en plena avalancha no pierde ni un byte entre snapshot y stream', async () => {
  socket.write(
    encodeControl({
      t: 'create',
      cwd: process.cwd(),
      command: 'for i in $(seq 1 300); do echo linea-$i; done',
      cols: 80,
      rows: 24,
    }),
  )
  const created = await waitForControl<{ sessions: TestSession[] }>(
    (m) => m.t === 'sessions' && m.sessions.length === 1,
  )
  const id: string = created.sessions[0]!.id

  // Enganchar sin esperar a que el comando termine: el punto es la carrera.
  socket.write(encodeControl({ t: 'attach', id, cols: 200, rows: 50 }))
  const attached = await waitForControl<{ snapshot: string }>((m) => m.t === 'attached')

  await expect
    .poll(
      () => {
        const stream = received
          .filter((f) => f.kind === 'data')
          .map((f) => (f as { payload: Buffer }).payload.toString())
          .join('')
        const todo = attached.snapshot + stream
        for (let i = 1; i <= 300; i++) {
          // Con lo recibido: sin nada es un shell que aún no arranca; con un hueco, una pérdida.
          if (!todo.includes(`linea-${i}`)) return `falta linea-${i} en ${JSON.stringify(todo.slice(-300))}`
        }
        return 'completo'
      },
      { timeout: 30_000 },
    )
    .toBe('completo')

  // Sin duplicado: ninguna línea entera puede estar en el snapshot Y en el stream.
  const stream = received
    .filter((f) => f.kind === 'data')
    .map((f) => (f as { payload: Buffer }).payload.toString())
    .join('')
  const enAmbos = []
  for (let i = 1; i <= 300; i++) {
    const linea = `linea-${i}\r`
    if (attached.snapshot.includes(linea) && stream.includes(linea)) enAmbos.push(linea)
  }
  expect(enAmbos).toEqual([])
}, 40_000)

test('rename actualiza el nombre y llega en el broadcast', async () => {
  socket.write(encodeControl({ t: 'create', cwd: process.cwd(), command: null, cols: 80, rows: 24 }))
  const created = await waitForControl<{ sessions: TestSession[] }>(
    (m) => m.t === 'sessions' && m.sessions.length === 1,
  )
  const id: string = created.sessions[0]!.id

  socket.write(encodeControl({ t: 'rename', id, name: 'renombrada' }))
  await waitForControl((m) => m.t === 'sessions' && m.sessions[0]?.name === 'renombrada')
})

test('rename de una sesión desconocida responde error', async () => {
  socket.write(encodeControl({ t: 'rename', id: '0000000000000000', name: 'x' }))
  const error = await waitForControl<{ message: string }>((m) => m.t === 'error')
  expect(error.message).toContain('desconocida')
})

test('clear vacía el buffer: el siguiente attach no trae lo anterior', async () => {
  socket.write(encodeControl({ t: 'create', cwd: process.cwd(), command: 'echo antes-del-clear', cols: 80, rows: 24 }))
  const created = await waitForControl<{ sessions: TestSession[] }>(
    (m) => m.t === 'sessions' && m.sessions.length === 1,
  )
  const id: string = created.sessions[0]!.id
  const session = manager.get(id)!

  // Espera a que la marca llegue de verdad al buffer del terminal antes de
  // limpiarlo: `snapshot()` vacía la cola de escritura de xterm igual que lo
  // haría un attach real, así que es la señal correcta — todavía nadie está
  // enganchado, así que no hay tramas de datos que observar.
  await expect.poll(() => session.snapshot(), { timeout: 5000 }).toContain('antes-del-clear')

  socket.write(encodeControl({ t: 'clear', id }))
  await expect.poll(() => session.snapshot(), { timeout: 5000 }).not.toContain('antes-del-clear')
  socket.write(encodeControl({ t: 'attach', id, cols: 80, rows: 24 }))
  const attached = await waitForControl<{ snapshot: string }>((m) => m.t === 'attached')
  expect(attached.snapshot).not.toContain('antes-del-clear')
})

test('bytes crudos ≥ 0x80 se preservan sin recodificación UTF-8', async () => {
  // Sonda: `Session` no ejecuta el comando como argv de un proceso, lo tipea
  // en el prompt de un shell de login ya corriendo (ver session.ts), así que
  // el pty nace en modo canónico con ECHO. Dos consecuencias que esta prueba
  // tiene que sortear:
  //
  // 1. Modo canónico: un byte suelto sin delimitador de línea nunca llega a
  //    un read() bloqueante como el de `head -c1` — queda parqueado en la
  //    cola de entrada del kernel indefinidamente (verificado empíricamente
  //    con esperas de hasta 12 s). Por eso el payload lleva un 0x0a detrás:
  //    es el delimitador que el modo canónico exige para entregar la
  //    entrada, no toca el byte que importa.
  // 2. ECHO: mientras el eco siga activo, el byte y el 0x0a que mandamos se
  //    reflejan de inmediato en la salida —antes de que `od` produzca la
  //    suya— e intercalan un carácter de reemplazo y un salto de línea entre
  //    "BYTE:" y "e8:FIN" (verificado: el snapshot queda como
  //    "BYTE:<glyph>\r\ne8:FIN\r\n..."), rompiendo la contigüidad de la
  //    aserción. Por eso el comando apaga el eco con `stty -echo` antes de
  //    imprimir la marca.
  //
  // `od -An -tx1` imprime el byte recibido en hexadecimal ASCII puro, que
  // atraviesa el emulador de terminal sin ambigüedad (a diferencia de mirar
  // el carácter, que el emulador pintaría como U+FFFD en cualquiera de los
  // dos casos). Con el arreglo llega 0xe8 crudo y `head -c1` lo reporta como
  // "e8". Sin el arreglo, `toString('utf8')` recodifica el byte inválido a
  // U+FFFD, que al reescribirse en el pty produce los 3 bytes EF BF BD 0A:
  // `head -c1` toma el primero, "ef", y la sonda imprime "BYTE:ef:FIN".
  socket.write(
    encodeControl({
      t: 'create',
      cwd: process.cwd(),
      command: `bash -c 'stty -echo; printf "BYTE:"; head -c1 | od -An -tx1 | tr -d " \\n"; printf ":FIN\\n"'`,
      cols: 80,
      rows: 24,
    }),
  )
  const created = await waitForControl<{ sessions: TestSession[] }>(
    (m) => m.t === 'sessions' && m.sessions.length === 1,
  )
  const id: string = created.sessions[0]!.id

  // Espera a que la sonda ya haya apagado el eco e imprimido la marca; solo
  // entonces `head -c1` está bloqueado leyendo con ECHO ya desactivado.
  // Enviar el byte antes de este punto sería una carrera contra `stty -echo`.
  await expect.poll(() => manager.get(id)?.snapshot(), { timeout: 5000 }).toContain('BYTE:')

  socket.write(encodeControl({ t: 'attach', id, cols: 80, rows: 24 }))
  await waitForControl((message) => message.t === 'attached')

  // Un solo byte inválido en UTF-8, más el delimitador de línea que el modo
  // canónico necesita para entregarlo.
  socket.write(encodeData(id, Buffer.from([0xe8, 0x0a])))

  await expect.poll(() => manager.get(id)?.snapshot(), { timeout: 8000 }).toContain('BYTE:e8:FIN')
})

test('rechaza initialize de otra versión mayor y cierra esa conexión', async () => {
  const incompatible = connect(path)
  const frames: Frame[] = []
  const decoder = new FrameDecoder()
  incompatible.on('data', (chunk) => frames.push(...decoder.push(chunk)))
  await new Promise<void>((resolve) => incompatible.once('connect', resolve))
  incompatible.write(
    encodeFrame({
      ...initializeMessage('version-mala', TEST_TOKEN),
      protocol: { major: 999, minor: 0 },
    }),
  )

  await expect.poll(() => frames.find((frame) => controlMessage(frame)?.code === 'VERSION_MISMATCH')).toBeDefined()
  if (!incompatible.destroyed) await new Promise<void>((resolve) => incompatible.once('close', resolve))

  // El rechazo es por cliente; el daemon continúa sirviendo al cliente sano.
  socket.write(encodeControl({ t: 'list' }))
  await waitForControl((m) => m.t === 'sessions')
})

test('rechaza un token de instalación incorrecto sin aceptar requests', async () => {
  const intruso = connect(path)
  const frames: Frame[] = []
  const decoder = new FrameDecoder()
  intruso.on('data', (chunk) => frames.push(...decoder.push(chunk)))
  await new Promise<void>((resolve) => intruso.once('connect', resolve))
  intruso.write(encodeFrame(initializeMessage('token-malo', '00'.repeat(32))))

  await expect.poll(() => frames.find((frame) => controlMessage(frame)?.code === 'AUTHENTICATION_FAILED')).toBeDefined()
  if (!intruso.destroyed) await new Promise<void>((resolve) => intruso.once('close', resolve))
})

test('destruye un peer pre-auth que deja una cabecera incompleta hasta el deadline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-initialize-timeout-'))
  const localPath = join(dir, 'daemon.sock')
  const localManager = new SessionManager()
  const localServer = new IpcServer(localManager, {
    authToken: TEST_TOKEN,
    initializeTimeoutMs: 20,
    clientDrainTimeoutMs: 20,
  })
  await localServer.listen(localPath)
  const idlePeer = connect(localPath)
  const frames: Frame[] = []
  const decoder = new FrameDecoder()
  idlePeer.on('data', (chunk) => frames.push(...decoder.push(chunk)))
  try {
    await new Promise<void>((resolve) => idlePeer.once('connect', resolve))
    idlePeer.write(Buffer.from([0]))

    await expect
      .poll(() => frames.map(controlMessage).find((message) => message?.code === 'INITIALIZE_REQUIRED'))
      .toMatchObject({ retryable: false })
    await expect.poll(() => localServer.hasClients()).toBe(false)
  } finally {
    idlePeer.destroy()
    await localServer.close()
    localManager.disposeAll()
  }
})

test('una cabecera de control gigante falla antes de acumular el cuerpo', async () => {
  const gigante = Buffer.alloc(5)
  gigante.writeUInt32BE(1024 * 1024 + 1, 0)
  gigante.writeUInt8(0x01, 4)
  socket.write(gigante)
  const error = await waitForControl<{ code: string }>((m) => m.t === 'protocol-error')
  expect(error.code).toBe('INVALID_MESSAGE')
  if (!socket.destroyed) await new Promise<void>((resolve) => socket.once('close', resolve))
})

test('una salida PTY gigante falla cerrada sin lanzar desde el callback', () => {
  const fakeSocket = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableLength: 0,
    write: () => true,
    pause: () => undefined,
    end: () => undefined,
    destroy: () => undefined,
  })
  const client = new Client(fakeSocket as never, 32 * 1024 * 1024)
  expect(() => client.sendData('0000000000000000', 'x'.repeat(17 * 1024 * 1024))).not.toThrow()
  expect(client.sendData('0000000000000000', 'después')).toBe(false)
})

test('Client convierte errores de serialización y sockets rotos en cierre fail-closed', async () => {
  const oversizedControl = {
    t: 'protocol-error' as const,
    code: 'INTERNAL_ERROR' as const,
    message: 'x'.repeat(1024 * 1024),
    retryable: false,
  }

  const syncSocket = new ClientTestSocket()
  const syncClient = new Client(syncSocket as never, 8 * 1024 * 1024)
  expect(syncClient.send(oversizedControl)).toBe(false)
  expect(syncSocket.ended?.toString('utf8')).toContain('respuesta de control demasiado grande')

  const chunkSocket = new ClientTestSocket()
  const chunkClient = new Client(chunkSocket as never, 8 * 1024 * 1024)
  await expect(chunkClient.sendDataChunk('id-corto', Buffer.from('dato'))).resolves.toBe(false)
  expect(chunkSocket.ended?.toString('utf8')).toContain('chunk de snapshot PTY demasiado grande')

  const flowSocket = new ClientTestSocket()
  const flowClient = new Client(flowSocket as never, 8 * 1024 * 1024)
  await expect(flowClient.sendControlFlowControlled(oversizedControl)).resolves.toBe(false)
  expect(flowSocket.ended?.toString('utf8')).toContain('página de control demasiado grande')

  const brokenSocket = new ClientTestSocket()
  brokenSocket.throwOnEnd = true
  const brokenClient = new Client(brokenSocket as never, 8 * 1024 * 1024)
  expect(() => brokenClient.overload('cierre roto')).not.toThrow()
  expect(brokenSocket.destroyCalls).toBe(1)
})

test('Client acota ids vistos y rechaza tamaños entrantes no enteros antes de encolar closures', () => {
  const rememberedSocket = new ClientTestSocket()
  const remembered = new Client(rememberedSocket as never, 8 * 1024 * 1024)
  expect(remembered.rememberRequest('request-antiguo')).toBe(true)
  expect(remembered.rememberRequest('request-antiguo')).toBe(false)
  for (let index = 0; index < 4_096; index++) expect(remembered.rememberRequest(`request-${index}`)).toBe(true)
  // El set tiene límite: tras 4096 ids nuevos, el más antiguo ya no bloquea
  // por siempre a un daemon persistente.
  expect(remembered.rememberRequest('request-antiguo')).toBe(true)

  const requestSocket = new ClientTestSocket()
  const invalidRequest = new Client(requestSocket as never, 8 * 1024 * 1024)
  expect(invalidRequest.enqueue(0, async () => undefined)).toBe(false)
  expect(requestSocket.ended?.toString('utf8')).toContain('tamaño inválido')

  const dataSocket = new ClientTestSocket()
  const invalidData = new Client(dataSocket as never, 8 * 1024 * 1024)
  expect(invalidData.enqueueData(Number.NaN, () => undefined)).toBe(false)
  expect(dataSocket.ended?.toString('utf8')).toContain('trama PTY entrante con tamaño inválido')
})

test('Client no escribe ni ejecuta closures después de que el socket fue destruido', async () => {
  const disconnectedSocket = new ClientTestSocket()
  disconnectedSocket.destroy()
  const client = new Client(disconnectedSocket as never, 8 * 1024 * 1024)
  const task = vi.fn(async () => undefined)
  const dataTask = vi.fn(() => undefined)

  expect(client.send({ t: 'sessions', sessions: [] })).toBe(false)
  expect(client.sendData('0000000000000000', 'ignorado')).toBe(false)
  await expect(client.sendDataChunk('0000000000000000', Buffer.from('ignorado'))).resolves.toBe(false)
  await expect(client.sendControlFlowControlled({ t: 'sessions', sessions: [] })).resolves.toBe(false)
  expect(client.enqueue(1, task)).toBe(false)
  expect(client.enqueuePriority(1, task)).toBe(false)
  expect(client.enqueueData(1, dataTask)).toBe(false)
  await client.serializeTransfer(task)
  client.queueLatestTransfer(task)
  expect(task).not.toHaveBeenCalled()
  expect(dataTask).not.toHaveBeenCalled()
  expect(disconnectedSocket.writes).toEqual([])
})

test('Client aplica también el presupuesto de salida durante transferencias con flow control', async () => {
  const boundedSocket = new ClientTestSocket()
  const bounded = new Client(boundedSocket as never, 32)
  await expect(bounded.sendControlFlowControlled({ t: 'sessions', sessions: [] })).resolves.toBe(false)
  expect(boundedSocket.ended?.toString('utf8')).toContain('cola de salida excedió 32 bytes')
  // Repetir overload es idempotente y no vuelve a cerrar/detachar.
  bounded.overload('segunda causa')
  expect(boundedSocket.destroyCalls).toBe(0)
})

test('Client coalesce broadcasts conservando solo el estado más reciente aun tras un fallo', async () => {
  const testSocket = new ClientTestSocket()
  const client = new Client(testSocket as never, 8 * 1024 * 1024)
  const order: string[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })

  client.queueLatestTransfer(async () => {
    order.push('primero-inicio')
    await gate
    order.push('primero-fin')
    throw new Error('broadcast obsoleto falló')
  })
  await vi.waitFor(() => expect(order).toEqual(['primero-inicio']))
  client.queueLatestTransfer(async () => void order.push('obsoleto'))
  client.queueLatestTransfer(async () => void order.push('más-reciente'))
  release()
  await vi.waitFor(() => expect(order).toContain('más-reciente'))
  expect(order).toEqual(['primero-inicio', 'primero-fin', 'más-reciente'])
})

test('Client sobrecarga al fallar una closure en cada FIFO y libera listeners al cerrar durante drain', async () => {
  const requestSocket = new ClientTestSocket()
  const requestClient = new Client(requestSocket as never, 8 * 1024 * 1024)
  expect(
    requestClient.enqueue(1, async () => {
      throw new Error('request explotó')
    }),
  ).toBe(true)
  await vi.waitFor(() => expect(requestSocket.ended?.toString('utf8')).toContain('request explotó'))

  const dataSocket = new ClientTestSocket()
  const dataClient = new Client(dataSocket as never, 8 * 1024 * 1024)
  expect(
    dataClient.enqueueData(1, () => {
      throw 'PTY explotó'
    }),
  ).toBe(true)
  await vi.waitFor(() => expect(dataSocket.ended?.toString('utf8')).toContain('PTY explotó'))

  const stringRequestSocket = new ClientTestSocket()
  const stringRequestClient = new Client(stringRequestSocket as never, 8 * 1024 * 1024)
  stringRequestClient.enqueue(1, async () => {
    throw 'request string'
  })
  await vi.waitFor(() => expect(stringRequestSocket.ended?.toString('utf8')).toContain('request string'))

  const errorDataSocket = new ClientTestSocket()
  const errorDataClient = new Client(errorDataSocket as never, 8 * 1024 * 1024)
  errorDataClient.enqueueData(1, () => {
    throw new Error('PTY Error')
  })
  await vi.waitFor(() => expect(errorDataSocket.ended?.toString('utf8')).toContain('PTY Error'))

  for (const terminalEvent of ['close', 'error'] as const) {
    const drainingSocket = new ClientTestSocket()
    drainingSocket.writeResult = false
    const drainingClient = new Client(drainingSocket as never, 8 * 1024 * 1024, 1_000)
    const writing = drainingClient.sendControlFlowControlled({ t: 'sessions', sessions: [] })
    await Promise.resolve()
    if (terminalEvent === 'close') drainingSocket.emit('close')
    else drainingSocket.emit('error', new Error('socket roto'))
    await expect(writing).resolves.toBe(false)
    expect(drainingSocket.listenerCount('drain')).toBe(0)
    expect(drainingSocket.listenerCount('close')).toBe(0)
    expect(drainingSocket.listenerCount('error')).toBe(0)
  }
})

test('un peer que no drena un snapshot PTY se desconecta con timeout', async () => {
  class SocketLento extends EventEmitter {
    destroyed = false
    writableLength = 0
    ended: Buffer | undefined
    write(): boolean {
      return false
    }
    pause(): this {
      return this
    }
    end(payload: Buffer): void {
      this.ended = payload
    }
    destroy(): this {
      if (this.destroyed) return this
      this.destroyed = true
      this.emit('close')
      return this
    }
  }
  const socketLento = new SocketLento()
  const client = new Client(socketLento as never, 8 * 1024 * 1024, 10)

  await expect(client.sendDataChunk('0000000000000000', Buffer.from('snapshot'))).resolves.toBe(false)
  expect(socketLento.ended?.toString('utf8')).toContain('OVERLOADED')
  await vi.waitFor(() => expect(socketLento.destroyed).toBe(true))
  expect(socketLento.listenerCount('drain')).toBe(0)
  expect(socketLento.listenerCount('close')).toBe(0)
  expect(socketLento.listenerCount('error')).toBe(0)
})

test('acota por count los requests sin ocultar controles detrás de una operación lenta', async () => {
  class SocketEntrante extends EventEmitter {
    destroyed = false
    writableLength = 0
    paused = false
    ended: Buffer | undefined
    write(): boolean {
      return true
    }
    pause(): this {
      this.paused = true
      return this
    }
    resume(): this {
      this.paused = false
      return this
    }
    end(payload: Buffer): void {
      this.ended = payload
    }
  }
  const fake = new SocketEntrante()
  const client = new Client(fake as never, 8 * 1024 * 1024, 5_000, 2, 8 * 1024 * 1024)
  let release!: () => void
  const slow = new Promise<void>((resolve) => {
    release = resolve
  })

  expect(client.enqueue(100, async () => await slow)).toBe(true)
  await Promise.resolve()
  expect(client.enqueue(100, async () => undefined)).toBe(true)
  expect(fake.paused).toBe(false)
  expect(client.enqueue(100, async () => undefined)).toBe(false)
  expect(fake.paused).toBe(true)
  expect(fake.ended?.toString('utf8')).toContain('OVERLOADED')
  release()
})

test('acota por bytes la cola entrante aunque el count todavía permita requests', () => {
  class SocketEntrante extends EventEmitter {
    destroyed = false
    writableLength = 0
    ended: Buffer | undefined
    write(): boolean {
      return true
    }
    pause(): this {
      return this
    }
    resume(): this {
      return this
    }
    end(payload: Buffer): void {
      this.ended = payload
    }
  }
  const fake = new SocketEntrante()
  const client = new Client(fake as never, 8 * 1024 * 1024, 5_000, 100, 150)

  expect(client.enqueue(100, async () => undefined)).toBe(true)
  expect(client.enqueue(51, async () => undefined)).toBe(false)
  expect(fake.ended?.toString('utf8')).toContain('OVERLOADED')
})

test('serializa frames PTY y reanuda el socket solo al drenar su FIFO', async () => {
  class SocketEntrante extends EventEmitter {
    destroyed = false
    writableLength = 0
    paused = false
    write(): boolean {
      return true
    }
    pause(): this {
      this.paused = true
      return this
    }
    resume(): this {
      this.paused = false
      return this
    }
    end(): this {
      return this
    }
  }
  const fake = new SocketEntrante()
  const bounded = new Client(fake as never, 8 * 1024 * 1024, 5_000, 8, 1_024, 8, 1_024)
  const orden: string[] = []
  let release!: () => void
  const slow = new Promise<void>((resolve) => {
    release = resolve
  })

  expect(
    bounded.enqueueData(4, async () => {
      orden.push('pty-inicio')
      await slow
      orden.push('pty-fin')
    }),
  ).toBe(true)
  expect(
    bounded.enqueueData(4, () => {
      orden.push('pty-final')
    }),
  ).toBe(true)
  expect(fake.paused).toBe(true)

  await Promise.resolve()
  expect(orden).toEqual(['pty-inicio'])
  release()
  await vi.waitFor(() => expect(fake.paused).toBe(false))
  expect(orden).toEqual(['pty-inicio', 'pty-fin', 'pty-final'])
})

test('el carril prioritario ejecuta un kill delante de un request largo', async () => {
  class SocketEntrante extends EventEmitter {
    destroyed = false
    writableLength = 0
    write(): boolean {
      return true
    }
    pause(): this {
      return this
    }
    resume(): this {
      return this
    }
    end(): this {
      return this
    }
  }
  const fake = new SocketEntrante()
  const bounded = new Client(fake as never, 8 * 1024 * 1024, 5_000, 8, 1_024, 8, 1_024)
  const orden: string[] = []
  let release!: () => void
  const slow = new Promise<void>((resolve) => {
    release = resolve
  })

  expect(
    bounded.enqueue(32, async () => {
      orden.push('largo-inicio')
      await slow
      orden.push('largo-fin')
    }),
  ).toBe(true)
  await Promise.resolve()
  expect(bounded.enqueuePriority(32, async () => void orden.push('seguridad'))).toBe(true)
  await vi.waitFor(() => expect(orden).toContain('seguridad'))
  expect(orden).toEqual(['largo-inicio', 'seguridad'])
  release()
  await vi.waitFor(() => expect(orden).toContain('largo-fin'))
})

test('la cola binaria cobra bytes y count y falla cerrada al excederlos', async () => {
  class SocketEntrante extends EventEmitter {
    destroyed = false
    writableLength = 0
    ended: Buffer | undefined
    write(): boolean {
      return true
    }
    pause(): this {
      return this
    }
    resume(): this {
      return this
    }
    end(payload: Buffer): this {
      this.ended = payload
      return this
    }
  }
  const fake = new SocketEntrante()
  const bounded = new Client(fake as never, 8 * 1024 * 1024, 5_000, 8, 1_024, 2, 58)
  let release!: () => void
  const slow = new Promise<void>((resolve) => {
    release = resolve
  })

  expect(bounded.enqueue(1, async () => await slow)).toBe(true)
  expect(bounded.enqueueData(8, () => undefined)).toBe(true) // 8 + 21 bytes de framing
  expect(bounded.enqueueData(8, () => undefined)).toBe(true)
  expect(bounded.enqueueData(0, () => undefined)).toBe(false)
  expect(fake.ended?.toString('utf8')).toContain('OVERLOADED')
  release()
  await slow
})

test('el servidor aplica el presupuesto binario por conexión', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-inbound-budget-'))
  const localPath = join(dir, 'daemon.sock')
  const localManager = new SessionManager()
  const localServer = new IpcServer(localManager, {
    authToken: TEST_TOKEN,
    maxPendingDataBytes: 32,
  })
  await localServer.listen(localPath)
  const peer = connect(localPath)
  const frames: Frame[] = []
  const decoder = new FrameDecoder()
  peer.on('data', (chunk) => frames.push(...decoder.push(chunk)))
  await new Promise<void>((resolve) => peer.once('connect', resolve))
  peer.write(encodeFrame(initializeMessage('budget-init', TEST_TOKEN)))
  await expect.poll(() => frames.some((frame) => controlMessage(frame)?.t === 'initialized')).toBe(true)

  const controlled = localManager.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  peer.write(encodeFrame(requestMessage('budget-attach', { t: 'attach', id: controlled.id, cols: 80, rows: 24 })))
  await expect.poll(() => frames.some((frame) => controlMessage(frame)?.t === 'attached')).toBe(true)

  peer.write(encodeData(controlled.id, Buffer.alloc(12))) // 12 + 21 > 32
  await expect
    .poll(() => frames.map(controlMessage).find((message) => message?.t === 'protocol-error'))
    .toMatchObject({ code: 'OVERLOADED', retryable: true })

  peer.destroy()
  await localServer.close()
  localManager.disposeAll()
})

/** El segundo que da `expect.poll` no alcanza para abrir un shell o leer miles de tramas con el Mac cargado. */
const SIN_PRISA = { timeout: 10_000 }

test('un archivo lleno de consultas no corta la conexión del visor que las contesta', async () => {
  const { id } = manager.create({ cwd: process.cwd(), command: 'stty raw -echo; exec sleep 30', cols: 80, rows: 24 })
  socket.write(encodeControl({ t: 'attach', id, cols: 80, rows: 24 }))
  await expect.poll(() => received.some((frame) => controlMessage(frame)?.t === 'attached'), SIN_PRISA).toBe(true)

  // Lo que manda el xterm del visor al leer de golpe un `cat` con miles de DSR y DA, y una tecla detrás.
  const respuestas = Array.from({ length: 5_000 }, (_, i) =>
    encodeData(id, Buffer.from(i % 2 ? '\x1b[1;1R' : '\x1b[?1;2c')),
  )
  const write = vi.spyOn(manager, 'write')
  socket.write(Buffer.concat([...respuestas, encodeData(id, Buffer.from('q'))]))
  await expect.poll(() => write.mock.calls.some(([, data]) => data.toString() === 'q'), SIN_PRISA).toBe(true)
  expect(received.map(controlMessage).filter((message) => message?.t === 'protocol-error')).toEqual([])
  expect(socket.destroyed).toBe(false)
  expect(manager.get(id)!.pendingInputBytes()).toBeLessThanOrEqual(16 * 1024 + 1)
})

test('si una respuesta del visor no se puede escribir cae su conexión, no el daemon', async () => {
  const { id } = manager.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  socket.write(encodeControl({ t: 'attach', id, cols: 80, rows: 24 }))
  await expect.poll(() => received.some((frame) => controlMessage(frame)?.t === 'attached'), SIN_PRISA).toBe(true)
  const write = vi.spyOn(manager, 'write').mockImplementation(() => {
    throw new Error('node-pty cambió')
  })
  const respuesta = encodeData(id, Buffer.from('\x1b[1;1R'))
  socket.write(Buffer.concat([respuesta, respuesta]))
  await expect
    .poll(() => received.map(controlMessage).find((message) => message?.t === 'protocol-error'), SIN_PRISA)
    .toMatchObject({ code: 'OVERLOADED', message: expect.stringContaining('node-pty cambió') })
  expect(write).toHaveBeenCalledOnce()
})

test('el límite de PTYs vivas responde OVERLOADED tipado y retryable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-live-capacity-'))
  const localPath = join(dir, 'daemon.sock')
  const localManager = new SessionManager({}, 2, 1)
  const localServer = new IpcServer(localManager, { authToken: TEST_TOKEN })
  await localServer.listen(localPath)
  const peer = connect(localPath)
  const frames: Frame[] = []
  const decoder = new FrameDecoder()
  peer.on('data', (chunk) => frames.push(...decoder.push(chunk)))
  await new Promise<void>((resolve) => peer.once('connect', resolve))
  peer.write(encodeFrame(initializeMessage('capacity-init', TEST_TOKEN)))
  await expect.poll(() => frames.some((frame) => controlMessage(frame)?.t === 'initialized')).toBe(true)

  const create = { t: 'create', cwd: process.cwd(), command: null, cols: 80, rows: 24 } as const
  peer.write(encodeFrame(requestMessage('capacity-1', create)))
  await expect
    .poll(() => frames.map(controlMessage).find((message) => message?.t === 'response' && message.id === 'capacity-1'))
    .toMatchObject({ ok: true })

  peer.write(encodeFrame(requestMessage('capacity-2', create)))
  await expect
    .poll(() => frames.map(controlMessage).find((message) => message?.t === 'response' && message.id === 'capacity-2'))
    .toMatchObject({ ok: false, error: { code: 'OVERLOADED', retryable: true } })

  peer.destroy()
  await localServer.close()
  localManager.disposeAll()
})

test('kill adelanta un attach lento en la misma conexión', async () => {
  const terminal = manager.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  const lenta = manager.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  let soltar!: () => void
  const abierta = new Promise<void>((resolve) => {
    soltar = resolve
  })
  const empezada = new Promise<void>((resolve) => {
    lenta.snapshot = async () => {
      resolve()
      await abierta
      return ''
    }
  })
  const respuesta = (id: string) =>
    received.map(controlMessage).find((message) => message?.t === 'response' && message.id === id)

  socket.write(encodeFrame(requestMessage('attach-lento', { t: 'attach', id: lenta.id, cols: 80, rows: 24 })))
  await empezada
  socket.write(encodeFrame(requestMessage('priority-kill', { t: 'kill', id: terminal.id })))

  await expect.poll(() => respuesta('priority-kill')).toMatchObject({ ok: true })
  expect(manager.get(terminal.id)).toBeUndefined()
  expect(respuesta('attach-lento')).toBeUndefined()

  soltar()
  await expect.poll(() => respuesta('attach-lento')).toMatchObject({ ok: true })
})

test('desconecta y libera un cliente real pausado cuya cola no admite una notificación', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-slow-client-'))
  const localManager = new SessionManager()
  const localServer = new IpcServer(localManager, {
    // La negociación cabe, pero la lista con esta terminal no.
    maxClientQueueBytes: 512,
    clientDrainTimeoutMs: 20,
    authToken: TEST_TOKEN,
  })
  const localPath = join(dir, 'daemon.sock')
  await localServer.listen(localPath)
  const slow = connect(localPath)
  const frames: Frame[] = []
  const decoder = new FrameDecoder()
  slow.on('data', (chunk) => frames.push(...decoder.push(chunk)))
  await new Promise<void>((resolve) => slow.once('connect', resolve))
  slow.write(encodeFrame(initializeMessage('slow-init', TEST_TOKEN)))
  await expect.poll(() => frames.some((frame) => controlMessage(frame)?.t === 'initialized')).toBe(true)
  slow.pause()
  localManager.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 }).rename('largo-'.repeat(200))
  await expect.poll(() => localServer.hasClients()).toBe(false)

  slow.destroy()
  await localServer.close()
  localManager.disposeAll()
})

interface MensajeAtencion {
  t: string
  states: Array<{ id: string; state: string; seq: number; seen: boolean }>
}

function atenciones(frames: Frame[]): MensajeAtencion[] {
  return frames
    .filter((frame) => frame.kind === 'control')
    .map((frame) => frame.message as MensajeAtencion)
    .filter((message) => message.t === 'session-attention')
}

/** Cliente aparte que ofrece solo lo que se le diga. */
async function clienteCon(cambios: { minor?: number; sin?: string[] }) {
  const cliente = connect(path)
  const frames: Frame[] = []
  const decoder = new FrameDecoder()
  cliente.on('data', (chunk) => frames.push(...decoder.push(chunk)))
  await new Promise<void>((resolve) => cliente.once('connect', resolve))
  const inicio = initializeMessage('init-atencion', TEST_TOKEN)
  cliente.write(
    encodeFrame({
      ...inicio,
      protocol: { ...inicio.protocol, minor: cambios.minor ?? inicio.protocol.minor },
      capabilities: inicio.capabilities.filter((capability) => !cambios.sin?.includes(capability)),
    }),
  )
  await expect.poll(() => frames.map(controlMessage).some((message) => message?.t === 'initialized')).toBe(true)
  const pedir = async (id: string, command: ClientCommand): Promise<TestMessage> => {
    cliente.write(encodeFrame(requestMessage(id, command)))
    return await vi.waitFor(() => {
      const respuesta = frames.map(controlMessage).find((message) => message?.t === 'response' && message.id === id)
      expect(respuesta).toBeDefined()
      return respuesta!
    })
  }
  return { cliente, frames, pedir }
}

test('la atención llega tras list y en cada cambio, y attention-seen la apaga', async () => {
  const session = manager.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  socket.write(encodeControl({ t: 'list' }))
  await vi.waitFor(() => expect(atenciones(received).at(-1)?.states).toMatchObject([{ id: session.id }]))

  session.recibirSenal({ tipo: 'evento', evento: 'fin', agente: null })
  const { seq } = session.atencion()
  await vi.waitFor(() =>
    expect(atenciones(received).at(-1)?.states).toMatchObject([{ id: session.id, state: 'done', seq, seen: false }]),
  )
  socket.write(encodeControl({ t: 'attention-seen', id: session.id, seq }))
  await vi.waitFor(() =>
    expect(atenciones(received).at(-1)?.states).toMatchObject([{ id: session.id, state: 'idle', seq, seen: true }]),
  )

  manager.kill(session.id)
  await vi.waitFor(() => expect(atenciones(received).at(-1)?.states).toEqual([]))
  // Marcar una terminal que acaba de cerrarse es una carrera normal, no un error.
  socket.write(encodeFrame(requestMessage('seen-tarde', { t: 'attention-seen', id: session.id, seq })))
  await expect(waitForControl((m) => m.t === 'response' && m.id === 'seen-tarde')).resolves.toMatchObject({ ok: true })
})

test('una ráfaga de cambios se agrupa y la última lista es la verdadera', async () => {
  const session = manager.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  await vi.waitFor(() => expect(atenciones(received).length).toBeGreaterThan(0))
  await new Promise((resolve) => setTimeout(resolve, 250))
  received.length = 0
  for (let i = 0; i < 200; i++) {
    session.recibirSenal({ tipo: 'evento', evento: i % 2 === 0 ? 'prompt' : 'fin', agente: null })
  }
  const { seq } = session.atencion()
  await vi.waitFor(() => expect(atenciones(received).at(-1)?.states).toMatchObject([{ seq, state: 'done' }]))
  // Una al llegar el primer cambio y otra al acabar la pausa; el prompt del shell no añade ráfagas.
  expect(atenciones(received).length).toBeLessThanOrEqual(3)
})

test.each([{ minor: 7 }, { sin: ['request-response'] }, { sin: ['session-attention'] }])(
  'sin negociar la atención no llega nada y sus comandos se rechazan: %j',
  async (cambios) => {
    const { cliente, frames, pedir } = await clienteCon(cambios)
    try {
      const inicio = frames.map(controlMessage).find((message) => message?.t === 'initialized')
      expect(inicio?.capabilities).not.toContain('session-attention')
      const rechazo = { ok: false, error: { code: 'UNSUPPORTED_CAPABILITY' } }
      const create = { t: 'create', cwd: process.cwd(), command: null, cols: 80, rows: 24 } as const
      expect(await pedir('con-prefill', { ...create, prefill: 'echo hola' })).toMatchObject(rechazo)
      expect(await pedir('con-arranque', { ...create, command: 'x', arranque: 'Lee.' })).toMatchObject(rechazo)
      expect(manager.list()).toEqual([])
      expect(await pedir('visto', { t: 'attention-seen', id: '0'.repeat(16), seq: 0 })).toMatchObject(rechazo)

      expect(await pedir('create', create)).toMatchObject({ ok: true })
      expect(await pedir('list', { t: 'list' })).toMatchObject({ ok: true })
      // El otro cliente ya la recibió: si a este le tocara, también habría llegado.
      await vi.waitFor(() => expect(atenciones(received).length).toBeGreaterThan(0))
      expect(atenciones(frames)).toEqual([])
    } finally {
      cliente.destroy()
    }
  },
)

test('un cliente 3.11 recibe `auth` como `waiting`: su esquema estricto tumbaría la lista entera', async () => {
  const { cliente, frames, pedir } = await clienteCon({ minor: 11 })
  try {
    const session = manager.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
    session.recibirSenal({ tipo: 'programa', resumen: { estado: 'blocked', motivo: 'auth' } })
    await pedir('list', { t: 'list' })
    await vi.waitFor(() => expect(atenciones(frames).at(-1)?.states).toMatchObject([{ reason: 'waiting' }]))
    await vi.waitFor(() => expect(atenciones(received).at(-1)?.states).toMatchObject([{ reason: 'auth' }]))
    expect(JSON.stringify(atenciones(frames))).not.toContain('auth"')
  } finally {
    cliente.destroy()
  }
})

test('create con prefill lo deja escrito en la terminal nueva', async () => {
  const crear = vi.spyOn(manager, 'create')
  socket.write(
    encodeFrame(
      requestMessage('prefill', {
        t: 'create',
        cwd: process.cwd(),
        command: null,
        cols: 80,
        rows: 24,
        prefill: 'echo hola',
      }),
    ),
  )
  await expect(waitForControl((m) => m.t === 'response' && m.id === 'prefill')).resolves.toMatchObject({ ok: true })
  expect(crear).toHaveBeenCalledWith(expect.objectContaining({ command: null, prefill: 'echo hola' }))
})

test('last-command da la última línea de esa terminal, o nada', async () => {
  const session = manager.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })
  const pedir = async (peticion: string, id: string) => {
    socket.write(encodeFrame(requestMessage(peticion, { t: 'last-command', id })))
    return waitForControl((m) => m.t === 'response' && m.id === peticion)
  }
  expect(await pedir('sin', session.id)).toMatchObject({ result: { type: 'last-command', command: null } })
  session.anotarComando('npm test')
  expect(await pedir('con', session.id)).toMatchObject({ result: { command: 'npm test' } })
  expect(await pedir('ajena', 'f'.repeat(16))).toMatchObject({ result: { command: null } })
})

test('create con arranque se lo pasa a la terminal sin tocar su comando', async () => {
  const crear = vi.spyOn(manager, 'create')
  const pedido = { cwd: process.cwd(), command: 'true', cols: 80, rows: 24, arranque: 'Lee.\nInforma.' }
  socket.write(encodeFrame(requestMessage('arranque', { t: 'create', ...pedido })))
  await expect(waitForControl((m) => m.t === 'response' && m.id === 'arranque')).resolves.toMatchObject({ ok: true })
  expect(crear).toHaveBeenCalledWith(expect.objectContaining(pedido))
  expect(JSON.stringify(manager.list())).not.toContain('Informa')
})

test('create con encabezado se lo pasa a la terminal', async () => {
  const crear = vi.spyOn(manager, 'create')
  const pedido = { cwd: process.cwd(), command: null, cols: 80, rows: 24, encabezado: true } as const
  socket.write(encodeFrame(requestMessage('encabezado', { t: 'create', ...pedido })))
  await expect(waitForControl((m) => m.t === 'response' && m.id === 'encabezado')).resolves.toMatchObject({ ok: true })
  expect(crear).toHaveBeenCalledWith(expect.objectContaining(pedido))
})

test('un cliente 3.13, con el chat que hubo, conecta y recibe una lista de chats vacía', async () => {
  const cliente = connect(path)
  const frames: Frame[] = []
  const decoder = new FrameDecoder()
  cliente.on('data', (chunk) => frames.push(...decoder.push(chunk)))
  await new Promise<void>((resolve) => cliente.once('connect', resolve))
  const inicio = initializeMessage('init-313', TEST_TOKEN)
  cliente.write(
    encodeFrame({
      ...inicio,
      protocol: { major: 3, minor: 13 },
      capabilities: [...inicio.capabilities, 'sequenced-chat-replay', 'chat-subscriptions', 'agent-runtimes'],
    }),
  )
  try {
    await expect
      .poll(() => frames.map(controlMessage).find((message) => message?.t === 'initialized'))
      .toMatchObject({
        protocol: { major: 3, minor: 13 },
        // Sin `sequenced-chat-replay` corta la conexión; con las demás pediría un chat que ya no hay.
        capabilities: expect.arrayContaining(['sequenced-chat-replay', 'authoritative-ui-commands']),
      })
    expect(JSON.stringify(frames)).not.toMatch(/chat-subscriptions|agent-runtimes/)
    cliente.write(encodeFrame(requestMessage('chats-313', { t: 'chat-list' })))
    await expect
      .poll(() => frames.map(controlMessage).find((message) => message?.t === 'chats'))
      .toEqual({ t: 'chats', chats: [] })
  } finally {
    cliente.destroy()
  }
})

test('a un cliente 3.14 no se le negocia nada del chat, aunque lo ofrezca', async () => {
  const cliente = connect(path)
  const frames: Frame[] = []
  const decoder = new FrameDecoder()
  cliente.on('data', (chunk) => frames.push(...decoder.push(chunk)))
  await new Promise<void>((resolve) => cliente.once('connect', resolve))
  const inicio = initializeMessage('init-314', TEST_TOKEN)
  cliente.write(encodeFrame({ ...inicio, capabilities: [...inicio.capabilities, 'sequenced-chat-replay'] }))
  await expect.poll(() => frames.map(controlMessage).some((message) => message?.t === 'initialized')).toBe(true)
  expect(JSON.stringify(frames)).not.toContain('chat')
  cliente.destroy()
})
