import { connect, type Socket } from 'node:net'
import {
  encodeControl,
  encodeData,
  FrameDecoder,
  initializeMessage,
  installationTokenSchema,
  MAX_CHAT_LIST_TOTAL_BYTES,
  MAX_CHAT_LIST_TOTAL_ITEMS,
  MAX_CLIENT_QUEUE_BYTES,
  MAX_PTY_SNAPSHOT_BYTES,
  MAX_PTY_SNAPSHOT_CHUNK_BYTES,
  MAX_PTY_SNAPSHOT_CHUNKS,
  MAX_SESSION_LIST_TOTAL_BYTES,
  MAX_SESSION_LIST_TOTAL_ITEMS,
  MAX_TRANSCRIPT_PAGE_BYTES,
  MAX_TRANSCRIPT_PAGE_EVENTS,
  parseServerMessage,
  PROTOCOL_MAJOR,
  requestMessage,
  readInstallationToken,
  type ChatEvent,
  type ChatHistoryPage,
  type ChatInfo,
  type ClientCommand,
  type EstadoRutinas,
  type ExecutionProfile,
  type LegacyOrphanQuarantineSummary,
  type ProtocolErrorCode,
  type ProtocolCapability,
  type ResponseResult,
  type RuntimeDescriptor,
  type RuntimeProbe,
  type ServerMessage,
  type SessionAttention,
  type SessionInfo,
  type TrackedChangesConsent,
  type WorktreeDiffReview,
  type WorktreeSourceInspection,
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
  longRequestTimeoutMs?: number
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

interface TranscriptLoad {
  subscriptionId: string | null
  generation: string
  entries: Map<number, { event: ChatEvent; bytes: number }>
  order: number[]
  orderHead: number
  bytes: number
  startSeq: number
  pageCursor: number
  expectedSeq: number
  truncated: boolean
  tail: boolean
}

interface ActiveChatSubscription {
  chatId: string
  subscriptionId: string | null
  generation: string
}

interface LegacyOpen {
  chatId: string
  afterSeq: number
  generation: string
  replaying: boolean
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

type ChatListPage = Extract<ServerMessage, { t: 'chats-page' }>

class ChatListAssemblyError extends Error {
  constructor(
    message: string,
    readonly code: ProtocolErrorCode,
  ) {
    super(message)
  }
}

interface ChatListTransfer {
  listId: string
  nextPage: number
  totalItems: number
  bytes: number
  chats: ChatInfo[]
  ids: Set<string>
}

/** @internal Agregador puro y acotado para pruebas adversariales. */
export class ChatListAssembler {
  #active: ChatListTransfer | undefined

  constructor(
    private readonly maxItems = MAX_CHAT_LIST_TOTAL_ITEMS,
    private readonly maxBytes = MAX_CHAT_LIST_TOTAL_BYTES,
  ) {}

  accept(page: ChatListPage): ChatInfo[] | undefined {
    if (page.page === 0) {
      this.#active = {
        listId: page.listId,
        nextPage: 0,
        totalItems: page.totalItems,
        bytes: 2,
        chats: [],
        ids: new Set(),
      }
    }
    const active = this.#active
    if (active === undefined || active.listId !== page.listId || active.nextPage !== page.page) {
      throw new ChatListAssemblyError('página de chats fuera de orden o de otra transferencia', 'INVALID_MESSAGE')
    }
    if (page.totalItems !== active.totalItems || page.totalItems > this.maxItems) {
      throw new ChatListAssemblyError('la lista de chats excede el límite local de items', 'OVERLOADED')
    }
    if (page.hasMore && page.chats.length === 0) {
      throw new ChatListAssemblyError('una página intermedia de chats no puede estar vacía', 'INVALID_MESSAGE')
    }
    for (const chat of page.chats) {
      if (active.ids.has(chat.id)) {
        throw new ChatListAssemblyError('la lista paginada contiene chats duplicados', 'INVALID_MESSAGE')
      }
      const bytes = Buffer.byteLength(JSON.stringify(chat), 'utf8')
      const nextBytes = active.bytes + bytes + (active.chats.length === 0 ? 0 : 1)
      if (nextBytes > this.maxBytes || active.chats.length + 1 > this.maxItems) {
        throw new ChatListAssemblyError(
          `la lista de chats excede el límite local de ${this.maxBytes} bytes o ${this.maxItems} items`,
          'OVERLOADED',
        )
      }
      active.ids.add(chat.id)
      active.chats.push(chat)
      active.bytes = nextBytes
    }
    active.nextPage++
    if (page.hasMore) {
      if (active.chats.length >= active.totalItems) {
        throw new ChatListAssemblyError('la lista anuncia más páginas después de completarse', 'INVALID_MESSAGE')
      }
      return undefined
    }
    if (active.chats.length !== active.totalItems) {
      throw new ChatListAssemblyError('la lista terminó con un número de chats inesperado', 'INVALID_MESSAGE')
    }
    this.#active = undefined
    return active.chats
  }

  inline(chats: ChatInfo[]): ChatInfo[] {
    let bytes = 2
    if (chats.length > this.maxItems) {
      throw new ChatListAssemblyError('la lista de chats excede el límite local de items', 'OVERLOADED')
    }
    for (const [index, chat] of chats.entries()) {
      bytes += Buffer.byteLength(JSON.stringify(chat), 'utf8') + (index === 0 ? 0 : 1)
      if (bytes > this.maxBytes) {
        throw new ChatListAssemblyError(
          `la lista de chats excede el límite local de ${this.maxBytes} bytes`,
          'OVERLOADED',
        )
      }
    }
    this.#active = undefined
    return chats
  }

  clear(): void {
    this.#active = undefined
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
      throw new ChatListAssemblyError('página de sesiones fuera de orden o de otra transferencia', 'INVALID_MESSAGE')
    }
    if (page.totalItems !== active.totalItems || page.totalItems > this.maxItems) {
      throw new ChatListAssemblyError('la lista de sesiones excede el límite local de items', 'OVERLOADED')
    }
    if (page.hasMore && page.sessions.length === 0) {
      throw new ChatListAssemblyError('una página intermedia de sesiones no puede estar vacía', 'INVALID_MESSAGE')
    }
    for (const session of page.sessions) {
      if (active.ids.has(session.id)) {
        throw new ChatListAssemblyError('la lista paginada contiene sesiones duplicadas', 'INVALID_MESSAGE')
      }
      const bytes = Buffer.byteLength(JSON.stringify(session), 'utf8')
      const nextBytes = active.bytes + bytes + (active.sessions.length === 0 ? 0 : 1)
      if (nextBytes > this.maxBytes || active.sessions.length + 1 > this.maxItems) {
        throw new ChatListAssemblyError(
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
        throw new ChatListAssemblyError('la lista anuncia más páginas después de completarse', 'INVALID_MESSAGE')
      }
      return undefined
    }
    if (active.sessions.length !== active.totalItems) {
      throw new ChatListAssemblyError('la lista terminó con un número de sesiones inesperado', 'INVALID_MESSAGE')
    }
    this.#active = undefined
    return active.sessions
  }

  inline(sessions: SessionInfo[]): SessionInfo[] {
    let bytes = 2
    if (sessions.length > this.maxItems) {
      throw new ChatListAssemblyError('la lista de sesiones excede el límite local de items', 'OVERLOADED')
    }
    for (const [index, session] of sessions.entries()) {
      bytes += Buffer.byteLength(JSON.stringify(session), 'utf8') + (index === 0 ? 0 : 1)
      if (bytes > this.maxBytes) {
        throw new ChatListAssemblyError(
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
const LONG_REQUEST_TIMEOUT_MS = 5 * 60_000
const PTY_SNAPSHOT_TIMEOUT_MS = 30_000
const CLIENT_DRAIN_TIMEOUT_MS = 5_000
const MAX_CORRELATED_ERRORS = 4_096
const MAX_BUFFERED_TRANSCRIPT_EVENTS = MAX_TRANSCRIPT_PAGE_EVENTS
// Reserva holgura para el envelope IPC y la metadata del callback. El cliente
// recorre todo el replay pero solo conserva esta ventana final en memoria.
// El cruce main → renderer conserva el mismo presupuesto que una página de
// historial. Así el cliente puede consumir un replay enorme sin entregar al
// renderer un único structured-clone de varios MiB.
const MAX_TRANSCRIPT_WINDOW_BYTES = MAX_TRANSCRIPT_PAGE_BYTES - 4_096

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
  #transcriptLoads = new Map<string, TranscriptLoad>()
  #chatSubscription: ActiveChatSubscription | undefined
  #legacyWire: LegacyOpen | undefined
  #pendingLegacyOpen: LegacyOpen | undefined
  #pendingRequests = new Map<string, PendingRequest>()
  #daemonCapabilities = new Set<ProtocolCapability>()
  #daemonProtocolMinor = 0
  #correlatedErrors = new Set<string>()
  #ptySnapshots = new PtySnapshotAssembler()
  #ptyLifecycles = new Map<string, PtyLifecycleState>()
  #ignoredPtyOutput = new Set<string>()
  #cancelledPtyTransfers = new Map<string, string>()
  #chatLists = new ChatListAssembler()
  #sessionLists = new SessionListAssembler()
  #ptySnapshotTimer: ReturnType<typeof setTimeout> | undefined
  #writer: ClientWriteQueue | undefined
  #requestTimeoutMs: number
  #longRequestTimeoutMs: number

  #sessionsListeners = new Set<(sessions: SessionInfo[]) => void>()
  #attentionListeners = new Set<(states: SessionAttention[]) => void>()
  #routinesListeners = new Set<(estado: EstadoRutinas) => void>()
  #attachedListeners = new Set<(id: string, snapshot: string) => void>()
  #outputListeners = new Set<(id: string, data: Uint8Array) => void>()
  #statusListeners = new Set<(status: ConnectionStatus) => void>()
  #chatsListeners = new Set<(chats: ChatInfo[]) => void>()
  #chatEventListeners = new Set<(id: string, evento: ChatEvent, seq: number | null) => void>()
  #chatTranscriptListeners = new Set<
    (id: string, eventos: ChatEvent[], startSeq: number, nextSeq: number, truncated: boolean) => void
  >()
  #chatTranscriptErrorListeners = new Set<(id: string, error: Error) => void>()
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
    this.#longRequestTimeoutMs = positiveTimeout(
      options.longRequestTimeoutMs ?? LONG_REQUEST_TIMEOUT_MS,
      'longRequestTimeoutMs',
    )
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
        this.#rejectHandshake(socket, new Error('el daemon no completó initialize a tiempo'))
        socket.destroy()
      }, HANDSHAKE_TIMEOUT_MS)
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
        this.#transcriptLoads.clear()
        this.#chatSubscription = undefined
        this.#legacyWire = undefined
        this.#pendingLegacyOpen = undefined
        this.#chatLists.clear()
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
    this.#transcriptLoads.clear()
    this.#chatSubscription = undefined
    this.#legacyWire = undefined
    this.#pendingLegacyOpen = undefined
    this.#chatLists.clear()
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

  chatList(): void {
    this.#send({ t: 'chat-list' })
  }
  async runtimeList(): Promise<RuntimeDescriptor[]> {
    this.#requireCapability('agent-runtimes')
    return this.#request({ t: 'runtime-list' }).then((result) => {
      if (result?.type !== 'runtime-list') throw new Error('respuesta runtime-list ausente o inválida')
      return result.runtimes
    })
  }
  async runtimeProbe(runtimeId?: string, profile: ExecutionProfile = 'managed-safe'): Promise<RuntimeProbe[]> {
    this.#requireCapability('agent-runtimes')
    if (profile !== 'managed-safe' && this.#daemonProtocolMinor < 2) {
      throw new DaemonRequestError(
        'el daemon persistente no soporta probes específicos de native-compat',
        'UNSUPPORTED_CAPABILITY',
        false,
      )
    }
    return this.#request({
      t: 'runtime-probe',
      ...(runtimeId === undefined ? {} : { runtimeId }),
      ...(this.#daemonProtocolMinor >= 2 ? { profile } : {}),
    }).then((result) => {
      if (result?.type !== 'runtime-probe') throw new Error('respuesta runtime-probe ausente o inválida')
      return result.probes
    })
  }
  async legacyQuarantineSummary(): Promise<LegacyOrphanQuarantineSummary> {
    this.#requireCapability('legacy-quarantine-maintenance')
    const result = await this.#request({ t: 'legacy-quarantine-summary' })
    if (result?.type !== 'legacy-quarantine-summary') {
      throw new Error('respuesta legacy-quarantine-summary ausente o inválida')
    }
    return { orphanRecords: result.orphanRecords, orphanBytes: result.orphanBytes }
  }
  async legacyQuarantinePurge(): Promise<LegacyOrphanQuarantineSummary> {
    this.#requireCapability('legacy-quarantine-maintenance')
    const result = await this.#request({ t: 'legacy-quarantine-purge' })
    if (result?.type !== 'legacy-quarantine-summary') {
      throw new Error('respuesta legacy-quarantine-summary ausente o inválida')
    }
    return { orphanRecords: result.orphanRecords, orphanBytes: result.orphanBytes }
  }
  async chatCreate(
    cwd: string,
    prompt: string,
    runtimeId = 'claude-agent-sdk',
    profile: ExecutionProfile = 'managed-safe',
    trackedChangesConsent?: TrackedChangesConsent,
  ): Promise<ChatInfo> {
    this.#requireCapability('agent-runtimes')
    if (profile === 'managed-safe') this.#requireCapability('managed-worktrees')
    if (trackedChangesConsent !== undefined) {
      this.#requireCapability('managed-worktree-review')
      if (this.#daemonProtocolMinor < 4) {
        throw new DaemonRequestError(
          'el daemon persistente no soporta consentimiento versionado de cambios tracked',
          'UNSUPPORTED_CAPABILITY',
          false,
        )
      }
    }
    return this.#request({
      t: 'chat-create',
      cwd,
      prompt,
      runtimeId,
      profile,
      ...(trackedChangesConsent === undefined ? {} : { trackedChangesConsent }),
    }).then((result) => {
      if (result?.type !== 'chat-created') throw new Error('respuesta chat-created ausente o inválida')
      return result.chat
    })
  }
  async worktreeSourceInspect(cwd: string): Promise<WorktreeSourceInspection> {
    this.#requireCapability('managed-worktree-review')
    this.#requireWorktreeReviewMinor()
    const result = await this.#request({ t: 'worktree-source-inspect', cwd })
    if (result?.type !== 'worktree-source-inspection') {
      throw new Error('respuesta worktree-source-inspection ausente o inválida')
    }
    return result
  }
  async worktreeSourceInit(cwd: string): Promise<WorktreeSourceInspection> {
    this.#requireCapability('managed-worktree-review')
    this.#requireWorktreeSourceInitMinor()
    const result = await this.#request({ t: 'worktree-source-init', cwd })
    if (result?.type !== 'worktree-source-inspection') {
      throw new Error('respuesta worktree-source-inspection ausente o inválida')
    }
    return result
  }
  async worktreeDiff(id: string): Promise<WorktreeDiffReview> {
    this.#requireCapability('managed-worktree-review')
    this.#requireWorktreeReviewMinor()
    const result = await this.#request({ t: 'worktree-diff', id })
    if (result?.type !== 'worktree-diff' || result.id !== id) {
      throw new Error('respuesta worktree-diff ausente, inválida o de otro chat')
    }
    return result
  }
  async chatInput(id: string, texto: string): Promise<void> {
    this.#requireCapability('authoritative-ui-commands')
    await this.#request({ t: 'chat-input', id, texto })
  }
  chatSuscribir(id: string, afterSeq?: number): string | null {
    const explicit = this.#daemonCapabilities.has('chat-subscriptions')
    const legacy = !explicit && this.#daemonCapabilities.has('sequenced-chat-replay')
    if (!this.#ready || (!explicit && !legacy)) {
      this.#emitError(new Error('el daemon no negoció suscripciones ni replay secuenciado'))
      return null
    }

    const previous = this.#chatSubscription
    if (previous !== undefined) {
      this.#chatSubscription = undefined
      if (previous.subscriptionId !== null) {
        this.#transcriptLoads.delete(previous.chatId)
        this.#send({
          t: 'chat-unsubscribe',
          id: previous.chatId,
          subscriptionId: previous.subscriptionId,
        })
      }
    }

    const generation = this.#id(explicit ? 'chat-sub' : 'chat-legacy')
    const subscriptionId = explicit ? generation : null
    const tail = afterSeq === undefined && explicit && this.#daemonCapabilities.has('backward-chat-pagination')
    const cursor = afterSeq ?? 0
    this.#chatSubscription = { chatId: id, subscriptionId, generation }
    if (legacy) {
      const wire = this.#legacyWire
      if (wire?.replaying && wire.chatId === id) {
        wire.generation = generation
        const load = this.#transcriptLoads.get(id)
        if (load !== undefined) load.generation = generation
        this.#pendingLegacyOpen = undefined
      } else {
        this.#pendingLegacyOpen = { chatId: id, afterSeq: cursor, generation, replaying: true }
        this.#startPendingLegacyOpen()
      }
      return null
    }

    this.#transcriptLoads.set(id, this.#newTranscriptLoad(subscriptionId, generation, cursor, tail))
    void this.#request({
      t: 'chat-subscribe',
      id,
      subscriptionId: generation,
      ...(tail ? { replay: { kind: 'tail' as const } } : { afterSeq: cursor }),
    }).then(
      () => {
        if (this.#isCurrentChatSubscription(id, subscriptionId, generation) && this.#transcriptLoads.has(id)) {
          this.#failTranscriptLoad(id, 'el daemon cerró subscribe sin completar el transcript', 'INVALID_MESSAGE')
        }
      },
      (error: unknown) => {
        if (!this.#isCurrentChatSubscription(id, subscriptionId, generation)) return
        // Además de cancelar el trabajo remoto, correlacionar el fallo con el chat
        // permite al renderer salir de su estado de resync y volver a intentarlo.
        this.#failTranscriptLoad(
          id,
          error instanceof Error ? error.message : String(error),
          error instanceof DaemonRequestError ? error.code : 'INTERNAL_ERROR',
        )
      },
    )
    return subscriptionId
  }

  chatDesuscribir(id: string): void {
    const current = this.#chatSubscription
    if (current === undefined || current.chatId !== id) return
    this.#chatSubscription = undefined
    if (current.subscriptionId !== null) {
      this.#transcriptLoads.delete(id)
      this.#send({ t: 'chat-unsubscribe', id, subscriptionId: current.subscriptionId })
    } else if (this.#pendingLegacyOpen?.generation === current.generation) {
      this.#pendingLegacyOpen = undefined
    }
  }

  /** Alias de API; el transporte cae a `chat-abrir` ante un daemon 3.1. */
  chatAbrir(id: string, afterSeq = 0): void {
    this.chatSuscribir(id, afterSeq)
  }
  async chatHistoryBefore(id: string, beforeSeq: number, limit?: number): Promise<ChatHistoryPage> {
    this.#requireCapability('backward-chat-pagination')
    const result = await this.#request({ t: 'chat-history-before', id, beforeSeq, ...(limit ? { limit } : {}) })
    if (result?.type !== 'chat-history-page' || result.id !== id) {
      throw new Error('respuesta chat-history-page ausente o inválida')
    }
    if (result.eventos.length !== result.secuencias.length) {
      throw new Error('la página histórica no correlaciona eventos y secuencias')
    }
    let expected = result.beforeSeq
    for (const seq of result.secuencias) {
      if (seq !== expected || seq >= beforeSeq) throw new Error('la página histórica contiene una secuencia inválida')
      expected++
    }
    if (result.secuencias.length > 0 && result.secuencias.at(-1) !== beforeSeq - 1) {
      throw new Error('la página histórica no termina en el cursor solicitado')
    }
    if (result.hasOlder !== result.beforeSeq > 1) {
      throw new Error('la página histórica contiene un indicador hasOlder incoherente')
    }
    return result
  }
  async chatAprobar(id: string, aprobacionId: string, permitir: boolean, razon: string | null): Promise<void> {
    await this.#request({ t: 'chat-aprobar', id, aprobacionId, permitir, razon })
  }
  async chatResponder(id: string, preguntaId: string, respuesta: string): Promise<void> {
    await this.#request({ t: 'chat-responder', id, preguntaId, respuesta })
  }
  chatDetener(id: string): void {
    this.#send({ t: 'chat-detener', id })
  }
  chatRenombrar(id: string, name: string | null): void {
    this.#send({ t: 'chat-renombrar', id, name })
  }
  async chatBorrar(id: string): Promise<void> {
    await this.#request({ t: 'chat-borrar', id })
    this.chatDesuscribir(id)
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
  onChats(cb: (chats: ChatInfo[]) => void): () => void {
    this.#chatsListeners.add(cb)
    return () => this.#chatsListeners.delete(cb)
  }
  onChatEvent(cb: (id: string, evento: ChatEvent, seq: number | null) => void): () => void {
    this.#chatEventListeners.add(cb)
    return () => this.#chatEventListeners.delete(cb)
  }
  onChatTranscript(
    cb: (id: string, eventos: ChatEvent[], startSeq: number, nextSeq: number, truncated: boolean) => void,
  ): () => void {
    this.#chatTranscriptListeners.add(cb)
    return () => this.#chatTranscriptListeners.delete(cb)
  }
  onChatTranscriptError(cb: (id: string, error: Error) => void): () => void {
    this.#chatTranscriptErrorListeners.add(cb)
    return () => this.#chatTranscriptErrorListeners.delete(cb)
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
      const timeoutMs = this.#timeoutFor(command)
      const timer = setTimeout(() => {
        this.#pendingRequests.delete(id)
        reject(
          new DaemonRequestError(
            `el daemon no respondió ${command.t} a tiempo; el resultado es desconocido y no debe reintentarse automáticamente`,
            'REQUEST_TIMEOUT',
            false,
          ),
        )
      }, timeoutMs)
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

  #timeoutFor(command: ClientCommand): number {
    return command.t === 'chat-create' ||
      command.t === 'chat-borrar' ||
      command.t === 'chat-abrir' ||
      command.t === 'chat-subscribe' ||
      command.t === 'runtime-probe' ||
      command.t === 'worktree-source-inspect' ||
      command.t === 'worktree-source-init' ||
      command.t === 'worktree-diff' ||
      command.t === 'chat-input'
      ? this.#longRequestTimeoutMs
      : this.#requestTimeoutMs
  }

  #requireWorktreeReviewMinor(): void {
    if (this.#daemonProtocolMinor < 4) {
      throw new DaemonRequestError(
        'el daemon persistente no soporta revisión versionada de worktrees',
        'UNSUPPORTED_CAPABILITY',
        false,
      )
    }
  }

  #requireWorktreeSourceInitMinor(): void {
    if (this.#daemonProtocolMinor < 5) {
      throw new DaemonRequestError(
        'el daemon persistente no soporta inicialización explícita de repositorios',
        'UNSUPPORTED_CAPABILITY',
        false,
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
          !capabilities.has('sequenced-chat-replay') ||
          (capabilities.has('chat-subscriptions') && !capabilities.has('sequenced-chat-replay')) ||
          (capabilities.has('backward-chat-pagination') && !capabilities.has('chat-subscriptions')) ||
          (capabilities.has('ephemeral-chat-deltas') && !capabilities.has('sequenced-chat-replay')) ||
          (capabilities.has('managed-worktrees') && !capabilities.has('agent-runtimes')) ||
          (capabilities.has('authoritative-ui-commands') && message.protocol.minor < 6) ||
          (capabilities.has('legacy-quarantine-maintenance') && message.protocol.minor < 7) ||
          (capabilities.has('session-attention') && message.protocol.minor < 8) ||
          (capabilities.has('routines') && message.protocol.minor < 13) ||
          (capabilities.has('managed-worktree-review') &&
            (!capabilities.has('managed-worktrees') || !capabilities.has('agent-runtimes')))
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
    } else if (message.t === 'chats') {
      try {
        const chats = this.#chatLists.inline(message.chats)
        for (const listener of this.#chatsListeners) listener(chats)
      } catch (error) {
        this.#failChatList(error)
      }
    } else if (message.t === 'chats-page') {
      try {
        const chats = this.#chatLists.accept(message)
        if (chats) for (const listener of this.#chatsListeners) listener(chats)
      } catch (error) {
        this.#failChatList(error)
      }
    } else if (message.t === 'chat-list-error') {
      this.#chatLists.clear()
      this.#emitError(new DaemonRequestError(message.message, message.code, message.retryable))
    } else if (message.t === 'chat-delta') {
      if (!this.#daemonCapabilities.has('ephemeral-chat-deltas')) {
        this.#protocolViolation(this.#socket, new Error('el daemon emitió deltas efímeros sin negociarlos'))
        return
      }
      if (!this.#acceptChatNotification(message.id, message.subscriptionId)) return
      if (this.#transcriptLoads.has(message.id)) return
      if (message.subscriptionId === undefined) {
        const owner = this.#legacyWire
        if (owner === undefined || !this.#isCurrentChatSubscription(message.id, null, owner.generation)) return
      }
      for (const listener of this.#chatEventListeners) listener(message.id, message.evento, null)
    } else if (message.t === 'chat-event') {
      if (!this.#acceptChatNotification(message.id, message.subscriptionId)) return
      const load = this.#transcriptLoads.get(message.id)
      if (load !== undefined && load.subscriptionId === (message.subscriptionId ?? null)) {
        if (!this.#bufferTranscriptEvent(message.id, load, message.seq, message.evento)) return
      } else {
        if (message.subscriptionId === undefined) {
          const owner = this.#legacyWire
          if (owner === undefined || !this.#isCurrentChatSubscription(message.id, null, owner.generation)) return
        }
        for (const listener of this.#chatEventListeners) listener(message.id, message.evento, message.seq)
      }
    } else if (message.t === 'chat-tail') {
      if (!this.#daemonCapabilities.has('backward-chat-pagination')) {
        this.#protocolViolation(this.#socket, new Error('el daemon emitió un tail sin negociarlo'))
        return
      }
      if (!this.#acceptChatNotification(message.id, message.subscriptionId)) return
      const load = this.#transcriptLoads.get(message.id)
      if (!load || !load.tail || load.subscriptionId !== message.subscriptionId) return
      if (
        message.eventos.length !== message.secuencias.length ||
        (message.eventos.length === 0 && message.throughSeq !== 0) ||
        (message.eventos.length > 0 && message.secuencias.at(-1) !== message.throughSeq)
      ) {
        this.#failTranscriptLoad(message.id, 'el tail no coincide con su high-watermark', 'INVALID_MESSAGE')
        return
      }
      const firstSeq = message.secuencias[0]
      if (firstSeq !== undefined) {
        load.startSeq = firstSeq - 1
        load.expectedSeq = firstSeq
      }
      let previous = load.startSeq
      for (const [index, event] of message.eventos.entries()) {
        const seq = message.secuencias[index]
        if (seq === undefined || seq !== previous + 1 || seq > message.throughSeq) {
          this.#failTranscriptLoad(message.id, 'el tail contiene una secuencia inválida', 'INVALID_MESSAGE')
          return
        }
        previous = seq
        load.expectedSeq = seq + 1
        if (!this.#bufferTranscriptEvent(message.id, load, seq, event)) return
      }
      load.pageCursor = message.throughSeq
      load.truncated = message.hasOlder
      this.#transcriptLoads.delete(message.id)
      const events = [...load.entries.entries()].sort(([a], [b]) => a - b).map(([, entry]) => entry.event)
      for (const listener of this.#chatTranscriptListeners) {
        listener(message.id, events, load.startSeq, message.throughSeq, message.hasOlder)
      }
    } else if (message.t === 'chat-transcript') {
      if (!this.#acceptChatNotification(message.id, message.subscriptionId)) return
      const load = this.#transcriptLoads.get(message.id)
      if (!load || load.subscriptionId !== (message.subscriptionId ?? null)) return
      let pageSeq = load.pageCursor
      for (const [index, event] of message.eventos.entries()) {
        const seq = message.secuencias[index]
        if (seq === undefined || seq !== load.expectedSeq || seq <= pageSeq || seq > message.nextSeq) {
          this.#failTranscriptLoad(
            message.id,
            'el daemon devolvió una página de transcript fuera de orden',
            'INVALID_MESSAGE',
          )
          return
        }
        pageSeq = seq
        load.expectedSeq++
        if (!this.#bufferTranscriptEvent(message.id, load, seq, event)) return
      }
      if (!this.#transcriptLoads.has(message.id)) return
      if (
        message.nextSeq !== pageSeq ||
        message.nextSeq < load.pageCursor ||
        (message.hasMore && message.nextSeq <= load.pageCursor)
      ) {
        this.#failTranscriptLoad(
          message.id,
          'el cursor del transcript no coincide con los eventos entregados',
          'INVALID_MESSAGE',
        )
        return
      }
      load.pageCursor = message.nextSeq
      if (message.hasMore) {
        if (load.subscriptionId === null) {
          const requestedCursor = load.pageCursor
          void this.#request({ t: 'chat-abrir', id: message.id, afterSeq: requestedCursor }).then(
            () => {
              const owner = this.#legacyWire
              if (
                owner?.generation === load.generation &&
                owner.replaying &&
                this.#transcriptLoads.get(message.id) === load &&
                load.pageCursor === requestedCursor
              ) {
                this.#failTranscriptLoad(
                  message.id,
                  'el daemon cerró chat-abrir sin entregar la página esperada',
                  'INVALID_MESSAGE',
                )
              }
            },
            (error: unknown) => {
              const owner = this.#legacyWire
              if (owner?.generation !== load.generation || !owner.replaying) return
              this.#failTranscriptLoad(
                message.id,
                error instanceof Error ? error.message : String(error),
                error instanceof DaemonRequestError ? error.code : 'INTERNAL_ERROR',
              )
            },
          )
        }
        return
      }
      const ordered = [...load.entries.entries()].sort(([a], [b]) => a - b)
      if (load.expectedSeq !== load.pageCursor + 1) {
        this.#failTranscriptLoad(message.id, 'el transcript contiene un hueco de secuencia', 'INVALID_MESSAGE')
        return
      }
      this.#transcriptLoads.delete(message.id)
      const events = ordered.map(([, entry]) => entry.event)
      if (load.subscriptionId !== null || this.#isCurrentChatSubscription(message.id, null, load.generation)) {
        for (const listener of this.#chatTranscriptListeners) {
          listener(message.id, events, load.startSeq, load.pageCursor, load.truncated)
        }
      }
      if (load.subscriptionId === null && this.#legacyWire?.generation === load.generation) {
        this.#finishLegacyReplay(this.#legacyWire)
      }
    }
  }

  #bufferTranscriptEvent(id: string, load: TranscriptLoad, seq: number, event: ChatEvent): boolean {
    const serialized = JSON.stringify(event)
    const serializedBytes = Buffer.byteLength(serialized, 'utf8')
    const previous = load.entries.get(seq)
    if (previous !== undefined) {
      if (JSON.stringify(previous.event) !== serialized) {
        this.#failTranscriptLoad(id, `el daemon entregó dos payloads distintos para seq ${seq}`, 'INVALID_MESSAGE')
        return false
      }
      return true
    }
    const separatorBytes = load.entries.size > 0 ? 1 : 0
    load.bytes += serializedBytes + separatorBytes
    load.entries.set(seq, { event, bytes: serializedBytes })
    load.order.push(seq)

    while (load.bytes > MAX_TRANSCRIPT_WINDOW_BYTES || load.entries.size > MAX_BUFFERED_TRANSCRIPT_EVENTS) {
      const evictedSeq = load.order[load.orderHead++]
      if (evictedSeq === undefined) break
      const evicted = load.entries.get(evictedSeq)
      if (evicted === undefined) continue
      const hadMultipleEntries = load.entries.size > 1
      load.entries.delete(evictedSeq)
      load.bytes -= evicted.bytes + (hadMultipleEntries ? 1 : 0)
      load.truncated = true
    }
    if (load.orderHead >= 4_096 && load.orderHead * 2 >= load.order.length) {
      load.order = load.order.slice(load.orderHead)
      load.orderHead = 0
    }
    return true
  }

  #failTranscriptLoad(id: string, message: string, code: DaemonRequestErrorCode = 'OVERLOADED'): void {
    const load = this.#transcriptLoads.get(id)
    const legacyOwner =
      load?.subscriptionId === null && this.#legacyWire?.generation === load.generation ? this.#legacyWire : undefined
    this.chatDesuscribir(id)
    this.#transcriptLoads.delete(id)
    const error = new DaemonRequestError(message, code, false)
    for (const listener of this.#chatTranscriptErrorListeners) listener(id, error)
    this.#emitError(error)
    if (legacyOwner !== undefined) this.#finishLegacyReplay(legacyOwner)
  }

  #failChatList(reason: unknown): void {
    this.#chatLists.clear()
    const error =
      reason instanceof ChatListAssemblyError
        ? new DaemonRequestError(reason.message, reason.code, false)
        : new DaemonRequestError(reason instanceof Error ? reason.message : String(reason), 'INVALID_MESSAGE', false)
    this.#emitError(error)
  }

  #failSessionList(reason: unknown): void {
    this.#sessionLists.clear()
    const error =
      reason instanceof ChatListAssemblyError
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

  #newTranscriptLoad(
    subscriptionId: string | null,
    generation: string,
    afterSeq: number,
    tail = false,
  ): TranscriptLoad {
    return {
      subscriptionId,
      generation,
      entries: new Map(),
      order: [],
      orderHead: 0,
      bytes: 2,
      startSeq: afterSeq,
      pageCursor: afterSeq,
      expectedSeq: afterSeq + 1,
      truncated: false,
      tail,
    }
  }

  #startPendingLegacyOpen(): void {
    if (this.#legacyWire?.replaying) return
    const pending = this.#pendingLegacyOpen
    if (pending === undefined) return
    this.#pendingLegacyOpen = undefined
    this.#legacyWire = pending
    this.#transcriptLoads.set(pending.chatId, this.#newTranscriptLoad(null, pending.generation, pending.afterSeq))
    void this.#request({ t: 'chat-abrir', id: pending.chatId, afterSeq: pending.afterSeq }).then(
      () => {
        const load = this.#transcriptLoads.get(pending.chatId)
        if (
          this.#legacyWire?.generation === pending.generation &&
          this.#legacyWire.replaying &&
          load?.generation === pending.generation &&
          load.pageCursor === pending.afterSeq
        ) {
          this.#failTranscriptLoad(
            pending.chatId,
            'el daemon cerró chat-abrir sin entregar la página esperada',
            'INVALID_MESSAGE',
          )
        }
      },
      (error: unknown) => {
        if (this.#legacyWire?.generation !== pending.generation || !this.#legacyWire.replaying) return
        this.#failTranscriptLoad(
          pending.chatId,
          error instanceof Error ? error.message : String(error),
          error instanceof DaemonRequestError ? error.code : 'INTERNAL_ERROR',
        )
      },
    )
  }

  #finishLegacyReplay(owner: LegacyOpen): void {
    if (this.#legacyWire?.generation !== owner.generation) return
    this.#legacyWire.replaying = false
    this.#startPendingLegacyOpen()
  }

  #isCurrentChatSubscription(chatId: string, subscriptionId: string | null, generation?: string): boolean {
    return (
      this.#chatSubscription?.chatId === chatId &&
      this.#chatSubscription.subscriptionId === subscriptionId &&
      (generation === undefined || this.#chatSubscription.generation === generation)
    )
  }

  #acceptChatNotification(chatId: string, subscriptionId: string | undefined): boolean {
    if (this.#daemonCapabilities.has('chat-subscriptions')) {
      if (subscriptionId === undefined) {
        this.#protocolViolation(this.#socket, new Error('el daemon omitió subscriptionId tras negociar suscripciones'))
        return false
      }
      return this.#isCurrentChatSubscription(chatId, subscriptionId)
    }
    if (!this.#daemonCapabilities.has('sequenced-chat-replay') || subscriptionId !== undefined) {
      this.#protocolViolation(
        this.#socket,
        new Error('el daemon emitió un evento incompatible con el replay negociado'),
      )
      return false
    }
    return this.#legacyWire?.chatId === chatId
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
