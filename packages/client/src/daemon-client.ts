import { connect, type Socket } from 'node:net'
import {
  encodeControl,
  encodeData,
  FrameDecoder,
  initializeMessage,
  installationTokenSchema,
  MINOR_INTENTOS,
  MINOR_MESA,
  MAX_CLIENT_QUEUE_BYTES,
  MAX_PTY_SNAPSHOT_BYTES,
  MAX_PTY_SNAPSHOT_CHUNK_BYTES,
  MAX_PTY_SNAPSHOT_CHUNKS,
  MAX_SESSION_LIST_TOTAL_BYTES,
  MAX_SESSION_LIST_TOTAL_ITEMS,
  parseServerMessage,
  PROTOCOL_MAJOR,
  requestMessage,
  readInstallationToken,
  type ClientCommand,
  type EncargoVista,
  type EstadoRutinas,
  type IntentoVista,
  type PlanDeIntentos,
  type ProtocolErrorCode,
  type ProtocolCapability,
  type Rechazo,
  type Respuesta,
  type ResponseResult,
  type ServerMessage,
  type SessionAttention,
  type SessionInfo,
  type Vistazo,
} from '@estacion/protocol'

export type ConnectionStatus = 'connected' | 'disconnected'

export interface CreateOptions {
  cwd: string
  command: string | null
  cols: number
  rows: number
  /** Se escribe en el prompt sin enviar. Exige `command: null`; sin `session-attention` se omite. */
  prefill?: string
  /** Encargo inicial del agente de `command`. Sin `admiteArranque()` se omite. */
  arranque?: string
  /** La línea de fi antes del primer prompt. Un daemon anterior a 3.10 no la conoce: se omite. */
  encabezado?: true
}

export interface DaemonClientOptions {
  requestTimeoutMs?: number
  /** Un daemon vivo en un Mac muy cargado puede tardar más de lo normal en saludar. */
  handshakeTimeoutMs?: number
}

/** Fallos locales que nunca llegan en una Response del daemon. */
export type DaemonTransportErrorCode = 'CLIENT_DISCONNECTED' | 'REQUEST_TIMEOUT' | 'REQUEST_OUTCOME_UNKNOWN'
export type DaemonRequestErrorCode = ProtocolErrorCode | DaemonTransportErrorCode

interface PendingHandshake {
  socket: Socket
  id: string
  settled: boolean
  timer: ReturnType<typeof setTimeout>
  resolve: () => void
  reject: (error: Error) => void
}

interface PendingRequest {
  timer: ReturnType<typeof setTimeout>
  resolve: (result: ResponseResult) => void
  reject: (error: Error) => void
}

interface PtySnapshotTransfer {
  sessionId: string
  transferId: string
  totalBytes: number
  chunks: number
  receivedBytes: number
  receivedChunks: Buffer[]
}

interface PtyLifecycleState {
  generation: number
  awaitingSnapshot: boolean
  detachBarrier?: Promise<boolean>
}

/** @internal Ensamblador puro para probar límites y UTF-8 sin un socket real. */
export class PtySnapshotAssembler {
  #active: PtySnapshotTransfer | undefined

  begin(sessionId: string, transfer: { id: string; totalBytes: number; chunks: number }): void {
    if (this.#active !== undefined) throw new Error('ya existe un snapshot PTY en curso')
    if (
      transfer.totalBytes < 1 ||
      transfer.totalBytes > MAX_PTY_SNAPSHOT_BYTES ||
      transfer.chunks < 1 ||
      transfer.chunks > MAX_PTY_SNAPSHOT_CHUNKS ||
      transfer.chunks > transfer.totalBytes
    ) {
      throw new Error('metadatos de snapshot PTY fuera de rango')
    }
    this.#active = {
      sessionId,
      transferId: transfer.id,
      totalBytes: transfer.totalBytes,
      chunks: transfer.chunks,
      receivedBytes: 0,
      receivedChunks: [],
    }
  }

  hasActive(): boolean {
    return this.#active !== undefined
  }

  cancel(sessionId: string): string | null {
    if (this.#active?.sessionId !== sessionId) return null
    const transferId = this.#active.transferId
    this.#active = undefined
    return transferId
  }

  capture(sessionId: string, payload: Buffer): boolean {
    const active = this.#active
    if (active === undefined || active.sessionId !== sessionId) return false
    if (payload.byteLength < 1 || payload.byteLength > MAX_PTY_SNAPSHOT_CHUNK_BYTES) {
      throw new Error('chunk de snapshot PTY fuera de rango')
    }
    const nextChunks = active.receivedChunks.length + 1
    const nextBytes = active.receivedBytes + payload.byteLength
    if (nextChunks > active.chunks || nextBytes > active.totalBytes) {
      throw new Error('snapshot PTY excedió los metadatos anunciados')
    }
    active.receivedChunks.push(Buffer.from(payload))
    active.receivedBytes = nextBytes
    return true
  }

  complete(sessionId: string, transferId: string, totalBytes: number, chunks: number): string {
    const active = this.#active
    if (
      active === undefined ||
      active.sessionId !== sessionId ||
      active.transferId !== transferId ||
      active.totalBytes !== totalBytes ||
      active.chunks !== chunks ||
      active.receivedBytes !== totalBytes ||
      active.receivedChunks.length !== chunks
    ) {
      throw new Error('snapshot PTY incompleto, fuera de orden o de otra transferencia')
    }
    this.#active = undefined
    const encoded = Buffer.concat(active.receivedChunks, active.receivedBytes)
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(encoded)
    } catch (error) {
      throw new Error('snapshot PTY contiene UTF-8 inválido', { cause: error })
    }
  }

  clear(): void {
    this.#active = undefined
  }
}

export class DaemonRequestError extends Error {
  constructor(
    message: string,
    readonly code: DaemonRequestErrorCode,
    readonly retryable: boolean,
  ) {
    super(message)
    this.name = 'DaemonRequestError'
  }
}

/**
 * Cola FIFO para todo lo que el cliente escribe al socket.
 *
 * `net.Socket.write()` devuelve `false` DESPUÉS de aceptar el frame. Volver a
 * escribirlo al recibir `drain` duplica teclas/comandos; seguir escribiendo sin
 * esperar permite que un renderer rápido consuma memoria sin límite. Esta cola
 * conserva el frame aceptado como enviado, retiene solo los posteriores y
 * destruye la conexión si el peer no drena dentro del plazo.
 *
 * @internal Exportada para probar el contrato de backpressure sin parchear
 * globalmente `node:net`.
 */
export class ClientWriteQueue {
  #frames: Buffer[] = []
  #queuedBytes = 0
  #waitingForDrain = false
  #closed = false
  #drainTimer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly socket: Socket,
    private readonly maxBytes: number,
    private readonly drainTimeoutMs: number,
    private readonly onFailure: (reason: string) => void,
  ) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('maxBytes debe ser un entero positivo')
    if (!Number.isSafeInteger(drainTimeoutMs) || drainTimeoutMs < 1) {
      throw new RangeError('drainTimeoutMs debe ser un entero positivo')
    }
  }

  enqueue(frame: Buffer): boolean {
    if (this.#closed || this.socket.destroyed) return false
    const retainedBytes = this.socket.writableLength + this.#queuedBytes
    if (frame.byteLength > this.maxBytes || retainedBytes > this.maxBytes - frame.byteLength) {
      this.#fail(`cola de salida del cliente excedió ${this.maxBytes} bytes`)
      return false
    }
    this.#frames.push(frame)
    this.#queuedBytes += frame.byteLength
    this.#flush()
    return !this.#closed
  }

  dispose(): void {
    if (this.#closed) return
    this.#closed = true
    this.#clearDrainWait()
    this.#frames = []
    this.#queuedBytes = 0
  }

  #flush(): void {
    if (this.#closed || this.#waitingForDrain || this.socket.destroyed) return
    while (this.#frames.length > 0) {
      const frame = this.#frames.shift()!
      this.#queuedBytes -= frame.byteLength
      let accepted: boolean
      try {
        accepted = this.socket.write(frame)
      } catch (error) {
        this.#fail(`falló la escritura al daemon: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      if (!accepted) {
        this.#waitForDrain()
        return
      }
    }
  }

  #waitForDrain(): void {
    if (this.#closed || this.#waitingForDrain || this.socket.destroyed) return
    this.#waitingForDrain = true
    this.socket.once('drain', this.#onDrain)
    this.socket.once('close', this.#onSocketClosed)
    this.socket.once('error', this.#onSocketClosed)
    this.#drainTimer = setTimeout(() => {
      this.#fail(`el daemon no drenó la entrada PTY en ${this.drainTimeoutMs} ms`)
    }, this.drainTimeoutMs)
    this.#drainTimer.unref?.()
  }

  #onDrain = (): void => {
    this.#clearDrainWait()
    this.#flush()
  }

  #onSocketClosed = (): void => {
    this.dispose()
  }

  #clearDrainWait(): void {
    if (this.#drainTimer !== undefined) {
      clearTimeout(this.#drainTimer)
      this.#drainTimer = undefined
    }
    this.socket.off('drain', this.#onDrain)
    this.socket.off('close', this.#onSocketClosed)
    this.socket.off('error', this.#onSocketClosed)
    this.#waitingForDrain = false
  }

  #fail(reason: string): void {
    if (this.#closed) return
    this.dispose()
    this.onFailure(reason)
    this.socket.destroy()
  }
}

class SessionListAssemblyError extends Error {
  constructor(
    message: string,
    readonly code: ProtocolErrorCode,
  ) {
    super(message)
  }
}

type SessionListPage = Extract<ServerMessage, { t: 'sessions-page' }>

interface SessionListTransfer {
  listId: string
  nextPage: number
  totalItems: number
  bytes: number
  sessions: SessionInfo[]
  ids: Set<string>
}

/** @internal Agregador puro y acotado para snapshots paginados de terminales. */
export class SessionListAssembler {
  #active: SessionListTransfer | undefined

  constructor(
    private readonly maxItems = MAX_SESSION_LIST_TOTAL_ITEMS,
    private readonly maxBytes = MAX_SESSION_LIST_TOTAL_BYTES,
  ) {}

  accept(page: SessionListPage): SessionInfo[] | undefined {
    if (page.page === 0) {
      this.#active = {
        listId: page.listId,
        nextPage: 0,
        totalItems: page.totalItems,
        bytes: 2,
        sessions: [],
        ids: new Set(),
      }
    }
    const active = this.#active
    if (active === undefined || active.listId !== page.listId || active.nextPage !== page.page) {
      throw new SessionListAssemblyError('página de sesiones fuera de orden o de otra transferencia', 'INVALID_MESSAGE')
    }
    if (page.totalItems !== active.totalItems || page.totalItems > this.maxItems) {
      throw new SessionListAssemblyError('la lista de sesiones excede el límite local de items', 'OVERLOADED')
    }
    if (page.hasMore && page.sessions.length === 0) {
      throw new SessionListAssemblyError('una página intermedia de sesiones no puede estar vacía', 'INVALID_MESSAGE')
    }
    for (const session of page.sessions) {
      if (active.ids.has(session.id)) {
        throw new SessionListAssemblyError('la lista paginada contiene sesiones duplicadas', 'INVALID_MESSAGE')
      }
      const bytes = Buffer.byteLength(JSON.stringify(session), 'utf8')
      const nextBytes = active.bytes + bytes + (active.sessions.length === 0 ? 0 : 1)
      if (nextBytes > this.maxBytes || active.sessions.length + 1 > this.maxItems) {
        throw new SessionListAssemblyError(
          `la lista de sesiones excede el límite local de ${this.maxBytes} bytes o ${this.maxItems} items`,
          'OVERLOADED',
        )
      }
      active.ids.add(session.id)
      active.sessions.push(session)
      active.bytes = nextBytes
    }
    active.nextPage++
    if (page.hasMore) {
      if (active.sessions.length >= active.totalItems) {
        throw new SessionListAssemblyError('la lista anuncia más páginas después de completarse', 'INVALID_MESSAGE')
      }
      return undefined
    }
    if (active.sessions.length !== active.totalItems) {
      throw new SessionListAssemblyError('la lista terminó con un número de sesiones inesperado', 'INVALID_MESSAGE')
    }
    this.#active = undefined
    return active.sessions
  }

  inline(sessions: SessionInfo[]): SessionInfo[] {
    let bytes = 2
    if (sessions.length > this.maxItems) {
      throw new SessionListAssemblyError('la lista de sesiones excede el límite local de items', 'OVERLOADED')
    }
    for (const [index, session] of sessions.entries()) {
      bytes += Buffer.byteLength(JSON.stringify(session), 'utf8') + (index === 0 ? 0 : 1)
      if (bytes > this.maxBytes) {
        throw new SessionListAssemblyError(
          `la lista de sesiones excede el límite local de ${this.maxBytes} bytes`,
          'OVERLOADED',
        )
      }
    }
    this.#active = undefined
    return sessions
  }

  clear(): void {
    this.#active = undefined
  }
}

const RECONNECT_BASE_MS = 250
const RECONNECT_MAX_MS = 5000
const HANDSHAKE_TIMEOUT_MS = 2000
const REQUEST_TIMEOUT_MS = 15_000
const PTY_SNAPSHOT_TIMEOUT_MS = 30_000
const CLIENT_DRAIN_TIMEOUT_MS = 5_000
const MAX_CORRELATED_ERRORS = 4_096

export class DaemonClient {
  #socket: Socket | undefined
  #decoder = new FrameDecoder()
  #reconnectDelay = RECONNECT_BASE_MS
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined
  #closedByUser = false
  #reconnectBlocked = false
  #ready = false
  #nextRequest = 0
  #handshake: PendingHandshake | undefined
  #connectPromise: Promise<void> | undefined
  #pendingRequests = new Map<string, PendingRequest>()
  #daemonCapabilities = new Set<ProtocolCapability>()
  #daemonProtocolMinor = 0
  #correlatedErrors = new Set<string>()
  #ptySnapshots = new PtySnapshotAssembler()
  #ptyLifecycles = new Map<string, PtyLifecycleState>()
  #ignoredPtyOutput = new Set<string>()
  #cancelledPtyTransfers = new Map<string, string>()
  #sessionLists = new SessionListAssembler()
  #ptySnapshotTimer: ReturnType<typeof setTimeout> | undefined
  #writer: ClientWriteQueue | undefined
  #requestTimeoutMs: number
  #handshakeTimeoutMs: number

  #sessionsListeners = new Set<(sessions: SessionInfo[]) => void>()
  #attentionListeners = new Set<(states: SessionAttention[]) => void>()
  #routinesListeners = new Set<(estado: EstadoRutinas) => void>()
  #attemptsListeners = new Set<(encargos: EncargoVista[]) => void>()
  #attachedListeners = new Set<(id: string, snapshot: string) => void>()
  #outputListeners = new Set<(id: string, data: Uint8Array) => void>()
  #statusListeners = new Set<(status: ConnectionStatus) => void>()
  #errorListeners = new Set<(error: Error) => void>()

  constructor(
    private readonly path: string,
    private readonly explicitAuthToken?: string,
    options: DaemonClientOptions = {},
  ) {
    const positiveTimeout = (value: number, label: string) => {
      if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${label} debe ser un entero positivo`)
      return value
    }
    this.#requestTimeoutMs = positiveTimeout(options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, 'requestTimeoutMs')
    this.#handshakeTimeoutMs = positiveTimeout(options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS, 'handshakeTimeoutMs')
  }

  connect(): Promise<void> {
    if (this.#ready) return Promise.resolve()
    if (this.#connectPromise) return this.#connectPromise
    this.#closedByUser = false
    this.#reconnectBlocked = false
    const attempt = new Promise<void>((resolve, reject) => {
      const socket = connect(this.path)
      this.#socket = socket
      const writer = new ClientWriteQueue(socket, MAX_CLIENT_QUEUE_BYTES, CLIENT_DRAIN_TIMEOUT_MS, (reason) => {
        const error = new DaemonRequestError(reason, 'OVERLOADED', true)
        this.#emitError(error)
        this.#rejectHandshake(socket, error)
      })
      this.#writer = writer
      this.#decoder = new FrameDecoder()
      this.#resetPtyLifecycle()
      this.#ready = false
      let closeHandled = false

      const id = this.#id('initialize')
      const timer = setTimeout(() => {
        this.#rejectHandshake(
          socket,
          new DaemonRequestError('el daemon no completó initialize a tiempo', 'REQUEST_TIMEOUT', true),
        )
        socket.destroy()
      }, this.#handshakeTimeoutMs)
      timer.unref?.()
      this.#handshake = { socket, id, settled: false, timer, resolve, reject }

      socket.once('connect', () => {
        void this.#authToken()
          .then((token) => {
            if (!socket.destroyed && this.#socket === socket) {
              writer.enqueue(encodeControl(initializeMessage(id, token)))
            }
          })
          .catch((error) => {
            this.#reconnectBlocked = true
            this.#rejectHandshake(socket, error as Error)
            socket.destroy()
          })
      })

      socket.on('error', () => {})
      socket.on('data', (chunk) => {
        if (this.#socket === socket) this.#handleData(socket, chunk)
      })
      socket.on('close', () => {
        if (closeHandled) return
        closeHandled = true
        this.#rejectHandshake(socket, new Error(`no se pudo conectar a ${this.path}`))
        if (this.#socket !== socket) {
          writer.dispose()
          return
        }
        const wasReady = this.#ready
        this.#ready = false
        this.#socket = undefined
        writer.dispose()
        if (this.#writer === writer) this.#writer = undefined
        this.#sessionLists.clear()
        this.#resetPtyLifecycle()
        this.#daemonCapabilities.clear()
        this.#daemonProtocolMinor = 0
        this.#correlatedErrors.clear()
        this.#rejectPending(
          new DaemonRequestError(
            'el daemon se desconectó con requests en curso; su resultado es desconocido',
            'REQUEST_OUTCOME_UNKNOWN',
            false,
          ),
        )
        if (this.#closedByUser || this.#reconnectBlocked) return
        if (wasReady || !this.#closedByUser) this.#emitStatus('disconnected')
        this.#scheduleReconnect()
      })
    })
    this.#connectPromise = attempt
    const clear = () => {
      if (this.#connectPromise === attempt) this.#connectPromise = undefined
    }
    void attempt.then(clear, clear)
    return attempt
  }

  close(): void {
    this.#closedByUser = true
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = undefined
    }
    if (this.#socket) this.#rejectHandshake(this.#socket, new Error('conexión cerrada por el usuario'))
    this.#writer?.dispose()
    this.#writer = undefined
    this.#socket?.destroy()
    this.#socket = undefined
    this.#ready = false
    this.#sessionLists.clear()
    this.#resetPtyLifecycle()
    this.#daemonCapabilities.clear()
    this.#daemonProtocolMinor = 0
    this.#correlatedErrors.clear()
    this.#rejectPending(
      new DaemonRequestError(
        'la conexión se cerró con requests en curso; su resultado es desconocido',
        'REQUEST_OUTCOME_UNKNOWN',
        false,
      ),
    )
  }

  list(): void {
    this.#send({ t: 'list' })
  }
  create({ prefill, arranque, encabezado, ...options }: CreateOptions): void {
    // El `create` de un daemon anterior es estricto: con el campo no abriría
    // la terminal. Es mejor abrirla sin el texto escrito.
    const conPrefill = prefill !== undefined && this.hasCapability('session-attention')
    const conArranque = arranque !== undefined && this.admiteArranque()
    this.#send({
      t: 'create',
      ...options,
      ...(conPrefill ? { prefill } : {}),
      ...(conArranque ? { arranque } : {}),
      ...(encabezado && this.#daemonProtocolMinor >= 10 ? { encabezado } : {}),
    })
  }
  /** Un daemon 3.8 ya anuncia `session-attention`, pero su `create` no conoce el campo. */
  admiteArranque(): boolean {
    return this.hasCapability('session-attention') && this.#daemonProtocolMinor >= 9
  }
  /** La última línea que ejecutó esa terminal; `null` si no se sabe, también con un daemon anterior a 3.11. */
  async lastCommand(id: string): Promise<string | null> {
    if (this.#daemonProtocolMinor < 11) return null
    const result = await this.#request({ t: 'last-command', id })
    if (result?.type !== 'last-command') throw new Error('respuesta last-command ausente o inválida')
    return result.command
  }
  /** Marca como visto el estado `seq` de una terminal. Sin `session-attention` no hay nada que marcar. */
  attentionSeen(id: string, seq: number): void {
    if (this.hasCapability('session-attention')) this.#send({ t: 'attention-seen', id, seq })
  }
  /** Las últimas líneas de una terminal y si se le puede responder. */
  async peek(id: string): Promise<Vistazo> {
    this.#requireCapability('desk')
    const result = await this.#request({ t: 'peek', id })
    if (result?.type !== 'peek') throw new Error('respuesta peek ausente o inválida')
    return result
  }
  /** Le escribe al agente de esa terminal; `null` = escrito, y si no, por qué no se escribió nada. */
  async reply(id: string, respuesta: Respuesta): Promise<Rechazo | null> {
    this.#requireCapability('desk')
    const result = await this.#request({ t: 'reply', id, ...respuesta })
    if (result?.type !== 'reply') throw new Error('respuesta reply ausente o inválida')
    return result.rechazo
  }
  /** Activa la rutina con la definición de esa huella; `null` la pausa. */
  async routineSet(proyecto: string, rutina: string, huella: string | null): Promise<void> {
    this.#requireCapability('routines')
    await this.#request({ t: 'routine-set', proyecto, rutina, huella })
  }
  /** La corre una vez, ya. Resuelve cuando empieza; lo que diga llega por `onRoutines`. */
  async routineRun(proyecto: string, rutina: string, huella: string): Promise<void> {
    this.#requireCapability('routines')
    await this.#request({ t: 'routine-run', proyecto, rutina, huella })
  }
  /** Quita de la bandeja una entrada de rutina. */
  inboxSeen(id: string): void {
    if (this.hasCapability('routines')) this.#send({ t: 'inbox-seen', id })
  }
  /** Lo que se haría con un encargo en ese proyecto; rechaza con el motivo si no se puede. */
  async attemptPlan(proyecto: string): Promise<PlanDeIntentos> {
    this.#requireCapability('attempts')
    const result = await this.#request({ t: 'attempt-plan', proyecto })
    if (result?.type !== 'attempt-plan') throw new Error('respuesta attempt-plan ausente o inválida')
    return result.plan
  }
  /** Empieza el plan de esa huella. Resuelve cuando queda apuntado; lo demás llega por `onAttempts`. */
  async attemptStart(proyecto: string, huella: string, agentes: string[], encargo: string): Promise<void> {
    this.#requireCapability('attempts')
    await this.#request({ t: 'attempt-start', proyecto, huella, agentes, encargo })
  }
  /** Guarda en su rama lo que haya en la copia de ese intento, y lo devuelve contado. */
  async attemptReview(id: string): Promise<IntentoVista> {
    this.#requireCapability('attempts')
    const result = await this.#request({ t: 'attempt-review', id })
    if (result?.type !== 'attempt-review') throw new Error('respuesta attempt-review ausente o inválida')
    return result.intento
  }
  /** Borra la copia de ese intento, si `marca` sigue siendo la de lo último que se vio; `null` = se sabe que no se pudo medir. */
  async attemptDiscard(id: string, marca: string | null): Promise<void> {
    this.#requireCapability('attempts')
    await this.#request({ t: 'attempt-discard', id, marca })
  }
  attemptSeen(encargo: string): void {
    if (this.hasCapability('attempts')) this.#send({ t: 'attempt-seen', encargo })
  }
  /** Lo negociado con el daemon de esta conexión; `false` mientras no haya una. */
  hasCapability(capability: ProtocolCapability): boolean {
    return this.#ready && this.#daemonCapabilities.has(capability)
  }
  attach(id: string, cols: number, rows: number): void {
    const state = this.#ptyLifecycle(id)
    state.generation++
    const generation = state.generation
    state.awaitingSnapshot = false
    this.#abandonPtySnapshot(id)

    const send = (detached: boolean) => {
      if (!detached || this.#ptyLifecycles.get(id) !== state || state.generation !== generation) return
      // La Response de detach comparte el mismo stream que los chunks: cuando
      // llega, todo snapshot viejo está necesariamente antes de esta frontera.
      this.#cancelledPtyTransfers.delete(id)
      state.awaitingSnapshot = true
      this.#send({ t: 'attach', id, cols, rows })
    }
    if (state.detachBarrier === undefined) send(true)
    else void state.detachBarrier.then(send)
  }
  detach(id: string): void {
    const state = this.#ptyLifecycle(id)
    state.generation++
    state.awaitingSnapshot = false
    this.#abandonPtySnapshot(id)

    const previous = state.detachBarrier
    const requested = this.#request({ t: 'detach', id }).then(
      () => true,
      (error: unknown) => {
        if (this.#ready) this.#emitError(error instanceof Error ? error : new Error(String(error)))
        return false
      },
    )
    const barrier =
      previous === undefined ? requested : Promise.all([previous, requested]).then((results) => results.every(Boolean))
    state.detachBarrier = barrier
    void barrier.then(() => {
      if (this.#ptyLifecycles.get(id) === state && state.detachBarrier === barrier) state.detachBarrier = undefined
    })
  }
  resize(id: string, cols: number, rows: number): void {
    this.#send({ t: 'resize', id, cols, rows })
  }
  async kill(id: string): Promise<void> {
    this.#requireCapability('authoritative-ui-commands')
    await this.#request({ t: 'kill', id })
    const state = this.#ptyLifecycle(id)
    state.generation++
    state.awaitingSnapshot = false
    this.#abandonPtySnapshot(id)
  }
  rename(id: string, name: string | null): void {
    this.#send({ t: 'rename', id, name })
  }
  clear(id: string): void {
    this.#send({ t: 'clear', id })
  }

  input(id: string, data: string): void {
    this.#writeData(id, Buffer.from(data, 'utf8'))
  }

  /** Bytes crudos (ratón legacy): `Buffer.from(bytes)` no recodifica nada. */
  inputBytes(id: string, bytes: Uint8Array): void {
    this.#writeData(id, Buffer.from(bytes))
  }

  onSessions(cb: (sessions: SessionInfo[]) => void): () => void {
    this.#sessionsListeners.add(cb)
    return () => this.#sessionsListeners.delete(cb)
  }
  /** Lista completa de estados. Nunca avisa si el daemon no negoció `session-attention`. */
  onAttention(cb: (states: SessionAttention[]) => void): () => void {
    this.#attentionListeners.add(cb)
    return () => this.#attentionListeners.delete(cb)
  }
  /** Rutinas y bandeja, enteras, en cada cambio. Nunca avisa si el daemon no negoció `routines`. */
  onRoutines(cb: (estado: EstadoRutinas) => void): () => void {
    this.#routinesListeners.add(cb)
    return () => this.#routinesListeners.delete(cb)
  }
  /** Los encargos con sus intentos, todos, en cada cambio. Nunca avisa si el daemon no negoció `attempts`. */
  onAttempts(cb: (encargos: EncargoVista[]) => void): () => void {
    this.#attemptsListeners.add(cb)
    return () => this.#attemptsListeners.delete(cb)
  }
  onAttached(cb: (id: string, snapshot: string) => void): () => void {
    this.#attachedListeners.add(cb)
    return () => this.#attachedListeners.delete(cb)
  }
  onOutput(cb: (id: string, data: Uint8Array) => void): () => void {
    this.#outputListeners.add(cb)
    return () => this.#outputListeners.delete(cb)
  }
  onStatus(cb: (status: ConnectionStatus) => void): () => void {
    this.#statusListeners.add(cb)
    return () => this.#statusListeners.delete(cb)
  }
  onError(cb: (error: Error) => void): () => void {
    this.#errorListeners.add(cb)
    return () => this.#errorListeners.delete(cb)
  }

  #send(command: ClientCommand): void {
    if (!this.#ready || !this.#socket || this.#socket.destroyed || !this.#writer) return
    try {
      this.#writer.enqueue(encodeControl(requestMessage(this.#id('request'), command)))
    } catch (error) {
      this.#emitError(error instanceof Error ? error : new Error(String(error)))
    }
  }

  #request(command: ClientCommand): Promise<ResponseResult> {
    if (!this.#ready || !this.#socket || this.#socket.destroyed || !this.#writer) {
      return Promise.reject(
        new DaemonRequestError('el cliente no está conectado al daemon', 'CLIENT_DISCONNECTED', true),
      )
    }
    const id = this.#id('request')
    let frame: Buffer
    try {
      frame = encodeControl(requestMessage(id, command))
    } catch (error) {
      return Promise.reject(
        new DaemonRequestError(error instanceof Error ? error.message : String(error), 'INVALID_MESSAGE', false),
      )
    }
    return new Promise<ResponseResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingRequests.delete(id)
        reject(
          new DaemonRequestError(
            `el daemon no respondió ${command.t} a tiempo; el resultado es desconocido y no debe reintentarse automáticamente`,
            'REQUEST_TIMEOUT',
            false,
          ),
        )
      }, this.#requestTimeoutMs)
      timer.unref?.()
      this.#pendingRequests.set(id, { timer, resolve, reject })
      if (!this.#writer!.enqueue(frame)) {
        clearTimeout(timer)
        this.#pendingRequests.delete(id)
        reject(new DaemonRequestError('la cola de salida del cliente no aceptó el request', 'OVERLOADED', true))
      }
    })
  }

  #writeData(id: string, payload: Buffer): void {
    if (!this.#ready || !this.#socket || this.#socket.destroyed || !this.#writer) return
    try {
      this.#writer.enqueue(encodeData(id, payload))
    } catch (error) {
      this.#emitError(
        new DaemonRequestError(error instanceof Error ? error.message : String(error), 'OVERLOADED', false),
      )
    }
  }

  #handleData(socket: Socket, chunk: Buffer): void {
    for (const frame of this.#decoder.push(chunk)) {
      if (frame.kind === 'data') {
        if (!this.#ready) {
          socket.destroy()
          return
        }
        try {
          if (this.#ptySnapshots.capture(frame.id, frame.payload)) continue
        } catch (error) {
          this.#protocolViolation(socket, error)
          return
        }
        if (this.#ignoredPtyOutput.has(frame.id)) continue
        for (const listener of this.#outputListeners) listener(frame.id, new Uint8Array(frame.payload))
        continue
      }
      if (frame.kind === 'invalid') {
        this.#protocolViolation(socket, new Error(`trama del daemon ilegible: ${frame.reason}`))
        return
      }

      let message: ServerMessage
      try {
        message = parseServerMessage(frame.message)
      } catch (error) {
        this.#protocolViolation(socket, error)
        return
      }
      if (message.t === 'initialized') {
        const handshake = this.#handshake
        if (!handshake || handshake.socket !== socket || handshake.id !== message.id) {
          socket.destroy()
          return
        }
        if (message.protocol.major !== PROTOCOL_MAJOR) {
          this.#reconnectBlocked = true
          this.#rejectHandshake(
            socket,
            new Error(`protocolo incompatible: daemon ${message.protocol.major}, cliente ${PROTOCOL_MAJOR}`),
          )
          socket.destroy()
          return
        }
        const capabilities = new Set(message.capabilities)
        const incompatible =
          !capabilities.has('request-response') ||
          (capabilities.has('authoritative-ui-commands') && message.protocol.minor < 6) ||
          (capabilities.has('session-attention') && message.protocol.minor < 8) ||
          (capabilities.has('routines') && message.protocol.minor < 13) ||
          (capabilities.has('attempts') && message.protocol.minor < MINOR_INTENTOS) ||
          (capabilities.has('desk') && message.protocol.minor < MINOR_MESA)
        if (incompatible) {
          this.#reconnectBlocked = true
          this.#rejectHandshake(socket, new Error('el daemon negoció un conjunto incoherente de capabilities'))
          socket.destroy()
          return
        }
        this.#daemonCapabilities = capabilities
        this.#daemonProtocolMinor = message.protocol.minor
        this.#resolveHandshake(socket)
        continue
      }
      if (message.t === 'protocol-error') {
        if (!this.#ready) {
          // Un fallo terminal de initialize (token, versión o forma) no debe
          // convertirse en un bucle de autenticación contra el daemon.
          if (!message.retryable) this.#reconnectBlocked = true
          this.#rejectHandshake(socket, new Error(message.message))
          socket.destroy()
        } else {
          this.#emitError(new DaemonRequestError(message.message, message.code, message.retryable))
        }
        continue
      }
      if (!this.#ready) {
        socket.destroy()
        return
      }
      this.#dispatch(message)
    }
  }

  #dispatch(message: ServerMessage): void {
    if (message.t === 'response') {
      const pending = this.#pendingRequests.get(message.id)
      if (!pending) return
      clearTimeout(pending.timer)
      this.#pendingRequests.delete(message.id)
      if (message.ok) pending.resolve(message.result)
      else {
        this.#correlatedErrors.add(message.id)
        if (this.#correlatedErrors.size > MAX_CORRELATED_ERRORS) {
          const oldest = this.#correlatedErrors.values().next().value
          if (oldest !== undefined) this.#correlatedErrors.delete(oldest)
        }
        pending.reject(new DaemonRequestError(message.error.message, message.error.code, message.error.retryable))
      }
    } else if (message.t === 'error') {
      // #fail envía primero la Response correlacionada y luego esta
      // notificación para los callers fire-and-forget. Un request esperado no
      // debe mostrar el mismo error dos veces.
      if (this.#correlatedErrors.delete(message.requestId)) return
      this.#emitError(new DaemonRequestError(message.message, message.code, message.retryable))
    } else if (message.t === 'sessions') {
      try {
        const sessions = this.#sessionLists.inline(message.sessions)
        for (const listener of this.#sessionsListeners) listener(sessions)
      } catch (error) {
        this.#failSessionList(error)
      }
    } else if (message.t === 'sessions-page') {
      try {
        const sessions = this.#sessionLists.accept(message)
        if (sessions) for (const listener of this.#sessionsListeners) listener(sessions)
      } catch (error) {
        this.#failSessionList(error)
      }
    } else if (message.t === 'session-list-error') {
      this.#sessionLists.clear()
      this.#emitError(new DaemonRequestError(message.message, message.code, message.retryable))
    } else if (message.t === 'session-attention') {
      if (!this.#daemonCapabilities.has('session-attention')) {
        this.#protocolViolation(this.#socket, new Error('el daemon emitió estados de atención sin negociarlos'))
        return
      }
      for (const listener of this.#attentionListeners) listener(message.states)
    } else if (message.t === 'routines') {
      if (!this.#daemonCapabilities.has('routines')) {
        this.#protocolViolation(this.#socket, new Error('el daemon emitió rutinas sin negociarlas'))
        return
      }
      const { rutinas, bandeja } = message
      for (const listener of this.#routinesListeners) listener({ rutinas, bandeja })
    } else if (message.t === 'attempts') {
      if (!this.#daemonCapabilities.has('attempts')) {
        this.#protocolViolation(this.#socket, new Error('el daemon emitió intentos sin negociarlos'))
        return
      }
      for (const listener of this.#attemptsListeners) listener(message.encargos)
    } else if (message.t === 'attached') {
      const lifecycle = this.#ptyLifecycles.get(message.id)
      if (lifecycle !== undefined && !lifecycle.awaitingSnapshot) {
        if ('transfer' in message) this.#cancelledPtyTransfers.set(message.id, message.transfer.id)
        return
      }
      if ('transfer' in message) {
        if (!this.#daemonCapabilities.has('chunked-pty-snapshot')) {
          this.#protocolViolation(this.#socket, new Error('el daemon inició chunking PTY sin negociarlo'))
          return
        }
        try {
          this.#ptySnapshots.begin(message.id, message.transfer)
          this.#ptySnapshotTimer = setTimeout(() => {
            this.#protocolViolation(this.#socket, new Error('el snapshot PTY no terminó a tiempo'))
          }, PTY_SNAPSHOT_TIMEOUT_MS)
          this.#ptySnapshotTimer.unref?.()
        } catch (error) {
          this.#protocolViolation(this.#socket, error)
        }
        return
      }
      if (this.#ptySnapshots.hasActive()) {
        this.#protocolViolation(this.#socket, new Error('attached inline interrumpió un snapshot PTY en curso'))
        return
      }
      this.#ignoredPtyOutput.delete(message.id)
      this.#cancelledPtyTransfers.delete(message.id)
      if (lifecycle !== undefined) lifecycle.awaitingSnapshot = false
      for (const listener of this.#attachedListeners) listener(message.id, message.snapshot)
    } else if (message.t === 'attached-complete') {
      if (!this.#ptySnapshots.hasActive() && this.#cancelledPtyTransfers.get(message.id) === message.transferId) {
        this.#cancelledPtyTransfers.delete(message.id)
        return
      }
      try {
        const snapshot = this.#ptySnapshots.complete(message.id, message.transferId, message.totalBytes, message.chunks)
        this.#clearPtySnapshot()
        this.#ignoredPtyOutput.delete(message.id)
        this.#cancelledPtyTransfers.delete(message.id)
        const lifecycle = this.#ptyLifecycles.get(message.id)
        if (lifecycle !== undefined) lifecycle.awaitingSnapshot = false
        for (const listener of this.#attachedListeners) listener(message.id, snapshot)
      } catch (error) {
        this.#protocolViolation(this.#socket, error)
      }
    }
  }

  #failSessionList(reason: unknown): void {
    this.#sessionLists.clear()
    const error =
      reason instanceof SessionListAssemblyError
        ? new DaemonRequestError(reason.message, reason.code, false)
        : new DaemonRequestError(reason instanceof Error ? reason.message : String(reason), 'INVALID_MESSAGE', false)
    this.#emitError(error)
  }

  #rejectPending(error: Error): void {
    for (const pending of this.#pendingRequests.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.#pendingRequests.clear()
  }

  #emitError(error: Error): void {
    for (const listener of this.#errorListeners) listener(error)
  }

  #protocolViolation(socket: Socket | undefined, reason: unknown): void {
    if (socket === undefined || socket.destroyed) return
    this.#reconnectBlocked = true
    this.#clearPtySnapshot()
    const detail = (reason instanceof Error ? reason.message : String(reason)).slice(0, 4_096)
    this.#emitError(new DaemonRequestError(`protocolo inválido: ${detail}`, 'INVALID_MESSAGE', false))
    if (this.#ready) this.#emitStatus('disconnected')
    socket.destroy()
  }

  #clearPtySnapshot(): void {
    this.#ptySnapshots.clear()
    if (this.#ptySnapshotTimer !== undefined) {
      clearTimeout(this.#ptySnapshotTimer)
      this.#ptySnapshotTimer = undefined
    }
  }

  #ptyLifecycle(id: string): PtyLifecycleState {
    const current = this.#ptyLifecycles.get(id)
    if (current !== undefined) return current
    const created: PtyLifecycleState = { generation: 0, awaitingSnapshot: false }
    this.#ptyLifecycles.set(id, created)
    return created
  }

  #abandonPtySnapshot(id: string): void {
    this.#ignoredPtyOutput.add(id)
    const transferId = this.#ptySnapshots.cancel(id)
    if (transferId === null) return
    this.#cancelledPtyTransfers.set(id, transferId)
    if (this.#ptySnapshotTimer !== undefined) {
      clearTimeout(this.#ptySnapshotTimer)
      this.#ptySnapshotTimer = undefined
    }
  }

  #resetPtyLifecycle(): void {
    this.#clearPtySnapshot()
    this.#ptyLifecycles.clear()
    this.#ignoredPtyOutput.clear()
    this.#cancelledPtyTransfers.clear()
  }

  #requireCapability(capability: ProtocolCapability): void {
    if (!this.#ready) {
      throw new DaemonRequestError('el cliente no está conectado al daemon', 'CLIENT_DISCONNECTED', true)
    }
    if (!this.#daemonCapabilities.has(capability)) {
      throw new DaemonRequestError(`el daemon no negoció la capability ${capability}`, 'UNSUPPORTED_CAPABILITY', false)
    }
  }

  #resolveHandshake(socket: Socket): void {
    const handshake = this.#handshake
    if (!handshake || handshake.socket !== socket || handshake.settled) return
    handshake.settled = true
    clearTimeout(handshake.timer)
    this.#handshake = undefined
    this.#ready = true
    this.#reconnectDelay = RECONNECT_BASE_MS
    this.#emitStatus('connected')
    handshake.resolve()
  }

  #rejectHandshake(socket: Socket, error: Error): void {
    const handshake = this.#handshake
    if (!handshake || handshake.socket !== socket || handshake.settled) return
    handshake.settled = true
    clearTimeout(handshake.timer)
    this.#handshake = undefined
    handshake.reject(error)
  }

  #id(prefix: string): string {
    this.#nextRequest = (this.#nextRequest + 1) % Number.MAX_SAFE_INTEGER
    return `${prefix}-${this.#nextRequest.toString(36)}`
  }

  async #authToken(): Promise<string> {
    return installationTokenSchema.parse(this.explicitAuthToken ?? (await readInstallationToken(this.path)))
  }

  #scheduleReconnect(): void {
    if (this.#reconnectTimer || this.#reconnectBlocked) return
    const delay = this.#reconnectDelay
    this.#reconnectDelay = Math.min(delay * 2, RECONNECT_MAX_MS)
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined
      if (!this.#closedByUser && !this.#reconnectBlocked) void this.connect().catch(() => {})
    }, delay)
    this.#reconnectTimer.unref?.()
  }

  #emitStatus(status: ConnectionStatus): void {
    for (const listener of this.#statusListeners) listener(status)
  }
}
