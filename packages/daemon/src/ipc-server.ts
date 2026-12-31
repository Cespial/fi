import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import {
  MAX_CLIENT_QUEUE_BYTES,
  MAX_CONTROL_BODY_LENGTH,
  MAX_PTY_SNAPSHOT_BYTES,
  MAX_PTY_SNAPSHOT_CHUNK_BYTES,
  MAX_SESSION_LIST_PAGE_BYTES,
  MAX_SESSION_LIST_PAGE_ITEMS,
  MAX_SESSION_LIST_TOTAL_BYTES,
  MAX_SESSION_LIST_TOTAL_ITEMS,
  PROTOCOL_MAJOR,
  PROTOCOL_MINOR,
  SESSION_ID_LENGTH,
  clearStaleSocket,
  encodeControl,
  encodeData,
  ensureSocketDir,
  FrameDecoder,
  installationTokenSchema,
  loadOrCreateInstallationToken,
  parseClientMessage,
  MINOR_INTENTOS,
  MINOR_MESA,
  type ClientCommand,
  type InitializeMessage,
  type ProtocolErrorCode,
  type ProtocolCapability,
  type RequestMessage,
  type ResponseResult,
  type ServerMessage,
  type SessionInfo,
} from '@estacion/protocol'
import { IntentoRechazado, type Intentos } from './intentos/intentos.js'
import { PtyWriteQueueCompatibilityError, PtyWriteQueueOverloadedError } from './pty-host.js'
import { RutinaRechazada, type Rutinas } from './rutinas/rutinas.js'
import { esRespuestaAConsulta } from './session.js'
import { SessionOverloadedError, type SessionManager } from './session-manager.js'
import { SnapshotBudgetExceededError } from './terminal-buffer.js'

const MAX_SEEN_REQUEST_IDS = 4_096
const DRAIN_TIMEOUT_MS = 5_000
const INITIALIZE_TIMEOUT_MS = 5_000
const MAX_PENDING_REQUESTS = 128
const MAX_PENDING_REQUEST_BYTES = MAX_CLIENT_QUEUE_BYTES
const MAX_PENDING_DATA_FRAMES = 256
const MAX_PENDING_DATA_BYTES = MAX_CLIENT_QUEUE_BYTES
const MAX_SNAPSHOTS_IN_FLIGHT = 2
/** Los estados se agrupan: como mucho diez listas por segundo y cliente. */
const INTERVALO_ATENCION_MS = 100
const DATA_FRAME_OVERHEAD_BYTES = 4 + 1 + SESSION_ID_LENGTH
const PRIORITY_COMMANDS = new Set<ClientCommand['t']>(['detach', 'kill'])
const SERVER_CAPABILITIES: ProtocolCapability[] = [
  'request-response',
  'sequenced-chat-replay',
  'binary-pty',
  'chunked-pty-snapshot',
  'paged-session-list',
  'authoritative-ui-commands',
  'session-attention',
  'routines',
  'attempts',
  'desk',
]

interface PendingPtyAttachment {
  readonly sessionId: string
  readonly epoch: number
}

export interface IpcServerOptions {
  maxClientQueueBytes?: number
  maxPendingRequestBytes?: number
  maxPendingRequests?: number
  maxPendingDataBytes?: number
  maxPendingDataFrames?: number
  daemonVersion?: string
  maxClients?: number
  clientDrainTimeoutMs?: number
  initializeTimeoutMs?: number
  maxSnapshotsInFlight?: number
  authToken?: string
}

export class SnapshotCapacityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SnapshotCapacityError'
  }
}

/** @internal Límite global y por sesión para materializaciones costosas. */
export class SnapshotLimiter {
  #sessions = new Set<string>()

  constructor(private readonly maxInFlight = MAX_SNAPSHOTS_IN_FLIGHT) {
    if (!Number.isSafeInteger(maxInFlight) || maxInFlight < 1) {
      throw new RangeError('maxSnapshotsInFlight debe ser un entero positivo')
    }
  }

  acquire(sessionId: string): () => void {
    if (this.#sessions.has(sessionId)) {
      throw new SnapshotCapacityError(`ya existe un snapshot en curso para la sesión ${sessionId}`)
    }
    if (this.#sessions.size >= this.maxInFlight) {
      throw new SnapshotCapacityError(`ya hay ${this.maxInFlight} snapshots PTY en curso`)
    }
    this.#sessions.add(sessionId)
    let released = false
    return () => {
      if (released) return
      released = true
      this.#sessions.delete(sessionId)
    }
  }
}

class ProtocolFailure extends Error {
  constructor(
    readonly code: ProtocolErrorCode,
    message: string,
    readonly retryable = false,
  ) {
    super(message)
  }
}

/** Un cliente inicializado y las sesiones a las que está enganchado. */
/** @internal Exportado únicamente para probar los límites fail-closed. */
export class Client {
  #detachers = new Map<string, { detach: () => void; token: symbol }>()
  #ptyAttachmentEpochs = new Map<string, number>()
  #seenRequests = new Set<string>()
  #requestQueue: Promise<void> = Promise.resolve()
  #dataQueue: Promise<void> = Promise.resolve()
  #transferQueue: Promise<void> = Promise.resolve()
  #latestTransfer: (() => Promise<void>) | undefined
  #latestTransferScheduled = false
  #pendingRequestBytes = 0
  #pendingRequests = 0
  #pendingDataBytes = 0
  #pendingDataFrames = 0
  #overloaded = false
  #capabilities = new Set<ProtocolCapability>()
  #protocolMinor = 0
  initialized = false
  /** Ya hay una lista de estados en su cola: leerá lo último cuando le toque salir. */
  atencionEnCola = false

  constructor(
    readonly socket: Socket,
    private readonly maxQueueBytes: number,
    private readonly drainTimeoutMs = DRAIN_TIMEOUT_MS,
    private readonly maxPendingRequests = MAX_PENDING_REQUESTS,
    private readonly maxPendingRequestBytes = MAX_PENDING_REQUEST_BYTES,
    private readonly maxPendingDataFrames = MAX_PENDING_DATA_FRAMES,
    private readonly maxPendingDataBytes = MAX_PENDING_DATA_BYTES,
  ) {}

  send(message: ServerMessage): boolean {
    if (this.socket.destroyed || this.#overloaded) return false
    let frame: Buffer
    try {
      frame = encodeControl(message)
    } catch {
      this.overload('respuesta de control demasiado grande')
      return false
    }
    return this.#write(frame)
  }

  sendData(id: string, data: string): boolean {
    if (this.socket.destroyed || this.#overloaded) return false
    let frame: Buffer
    try {
      frame = encodeData(id, Buffer.from(data, 'utf8'))
    } catch {
      this.overload('trama de salida PTY demasiado grande')
      return false
    }
    return this.#write(frame)
  }

  /**
   * Escribe un payload binario acotado y espera `drain` cuando el kernel
   * aplica backpressure. Se usa durante attach, donde un snapshot puede tener
   * muchos frames y un bucle síncrono llenaría artificialmente la cola aunque
   * el peer local esté leyendo correctamente.
   */
  async sendDataChunk(id: string, payload: Buffer): Promise<boolean> {
    if (this.socket.destroyed || this.#overloaded) return false
    let frame: Buffer
    try {
      frame = encodeData(id, payload)
    } catch {
      this.overload('chunk de snapshot PTY demasiado grande')
      return false
    }
    return await this.#writeFlowControlled(frame)
  }

  async sendControlFlowControlled(message: ServerMessage): Promise<boolean> {
    if (this.socket.destroyed || this.#overloaded) return false
    let frame: Buffer
    try {
      frame = encodeControl(message)
    } catch {
      this.overload('página de control demasiado grande')
      return false
    }
    return await this.#writeFlowControlled(frame)
  }

  overload(reason: string): void {
    if (this.#overloaded || this.socket.destroyed) return
    this.#overloaded = true
    // Detener primero el lado legible impide que Node siga materializando
    // frames detrás de una operación lenta mientras se entrega el error.
    this.socket.pause()
    this.detachAll()
    const error = encodeControl({
      t: 'protocol-error',
      code: 'OVERLOADED',
      message: reason,
      retryable: true,
    })
    // `end()` solo encola el FIN. Si el peer dejó de leer, tanto el error como
    // el FIN pueden quedar detrás del backlog para siempre, reteniendo este
    // Client y bloqueando el idle shutdown. El deadline convierte overload en
    // un estado terminal aun frente a un peer local deliberadamente detenido.
    const forceClose = setTimeout(() => {
      try {
        this.socket.destroy()
      } catch {
        // Un Socket real siempre implementa destroy; esta guarda mantiene el
        // cierre idempotente ante wrappers de pruebas o una implementación rota.
      }
    }, this.drainTimeoutMs)
    forceClose.unref()
    this.socket.once('close', () => clearTimeout(forceClose))
    try {
      this.socket.end(error)
    } catch {
      clearTimeout(forceClose)
      this.socket.destroy()
    }
  }

  rememberRequest(id: string): boolean {
    if (this.#seenRequests.has(id)) return false
    this.#seenRequests.add(id)
    if (this.#seenRequests.size > MAX_SEEN_REQUEST_IDS) {
      const oldest = this.#seenRequests.values().next().value as string | undefined
      if (oldest) this.#seenRequests.delete(oldest)
    }
    return true
  }

  setCapabilities(capabilities: ProtocolCapability[]): void {
    this.#capabilities = new Set(capabilities)
  }

  setProtocolMinor(minor: number): void {
    this.#protocolMinor = minor
  }

  supportsProtocolMinor(minor: number): boolean {
    return this.#protocolMinor >= minor
  }

  hasCapability(capability: ProtocolCapability): boolean {
    return this.#capabilities.has(capability)
  }

  enqueue(bytes: number, task: () => Promise<void>): boolean {
    if (!this.#reserveRequest(bytes)) return false
    const ifActive = () => this.#runRequest(task, bytes)
    this.#requestQueue = this.#requestQueue.then(ifActive, ifActive)
    return true
  }

  /** Ejecuta acciones de seguridad sin esperar a la FIFO de operaciones largas. */
  enqueuePriority(bytes: number, task: () => Promise<void>): boolean {
    if (!this.#reserveRequest(bytes)) return false
    void Promise.resolve().then(() => this.#runRequest(task, bytes))
    return true
  }

  #reserveRequest(bytes: number): boolean {
    if (this.socket.destroyed || this.#overloaded) return false
    if (!Number.isSafeInteger(bytes) || bytes < 1) {
      this.overload('request entrante con tamaño inválido')
      return false
    }
    if (
      this.#pendingRequests + 1 > this.maxPendingRequests ||
      this.#pendingRequestBytes + bytes > this.maxPendingRequestBytes
    ) {
      this.overload(
        `cola de requests entrantes excedió ${this.maxPendingRequests} requests o ${this.maxPendingRequestBytes} bytes`,
      )
      return false
    }
    this.#pendingRequests++
    this.#pendingRequestBytes += bytes
    return true
  }

  /**
   * Encola bytes crudos destinados a una PTY bajo un presupuesto independiente.
   * Se cobra el frame completo (incluida cabecera/id), de modo que una avalancha
   * de payloads vacíos tampoco pueda crear una cola ilimitada de closures.
   */
  enqueueData(payloadBytes: number, task: () => void | Promise<void>): boolean {
    if (this.socket.destroyed || this.#overloaded) return false
    if (!Number.isSafeInteger(payloadBytes) || payloadBytes < 0) {
      this.overload('trama PTY entrante con tamaño inválido')
      return false
    }
    const frameBytes = payloadBytes + DATA_FRAME_OVERHEAD_BYTES
    if (
      this.#pendingDataFrames + 1 > this.maxPendingDataFrames ||
      frameBytes > this.maxPendingDataBytes - this.#pendingDataBytes
    ) {
      this.overload(`cola PTY entrante excedió ${this.maxPendingDataFrames} frames o ${this.maxPendingDataBytes} bytes`)
      return false
    }
    this.#pendingDataFrames++
    this.#pendingDataBytes += frameBytes
    // Solo el input binario pausa la lectura: los controles siguen entrando
    // bajo su presupuesto para que kill/stop/deny puedan adelantar operaciones
    // de varios minutos.
    this.socket.pause()
    const ifActive = () => this.#runData(task, frameBytes)
    this.#dataQueue = this.#dataQueue.then(ifActive, ifActive)
    return true
  }

  escribirYa(task: () => void): void {
    if (this.socket.destroyed || this.#overloaded) return
    try {
      task()
    } catch (error) {
      this.#escrituraFallida(error)
    }
  }

  serializeTransfer(task: () => Promise<void>): Promise<void> {
    const ifActive = async () => {
      if (!this.#overloaded && !this.socket.destroyed) await task()
    }
    const result = this.#transferQueue.then(ifActive, ifActive)
    this.#transferQueue = result.catch(() => undefined)
    return result
  }

  queueLatestTransfer(task: () => Promise<void>): void {
    this.#latestTransfer = task
    if (this.#latestTransferScheduled || this.#overloaded || this.socket.destroyed) return
    this.#latestTransferScheduled = true
    void this.serializeTransfer(async () => {
      const latest = this.#latestTransfer
      this.#latestTransfer = undefined
      if (latest) await latest()
    }).then(
      () => this.#finishLatestTransfer(),
      () => this.#finishLatestTransfer(),
    )
  }

  track(id: string, detach: () => void): symbol {
    this.#detachers.get(id)?.detach()
    const token = Symbol(id)
    this.#detachers.set(id, { detach, token })
    return token
  }

  registerPtyAttachment(sessionId: string): PendingPtyAttachment {
    const epoch = this.#ptyAttachmentEpochs.get(sessionId) ?? 0
    this.#ptyAttachmentEpochs.set(sessionId, epoch)
    return { sessionId, epoch }
  }

  isCurrentPtyAttachment(pending: PendingPtyAttachment): boolean {
    return this.#ptyAttachmentEpochs.get(pending.sessionId) === pending.epoch
  }

  /** Invalida tanto el viewer actual como cualquier attach anterior aún en FIFO. */
  invalidatePtyAttachment(sessionId: string): void {
    this.#ptyAttachmentEpochs.set(sessionId, (this.#ptyAttachmentEpochs.get(sessionId) ?? 0) + 1)
    this.detach(sessionId)
  }

  isTracked(id: string, token: symbol): boolean {
    return this.#detachers.get(id)?.token === token
  }

  detach(id: string): void {
    this.#detachers.get(id)?.detach()
    this.#detachers.delete(id)
  }

  detachAll(): void {
    for (const [id, epoch] of this.#ptyAttachmentEpochs) this.#ptyAttachmentEpochs.set(id, epoch + 1)
    for (const { detach } of this.#detachers.values()) detach()
    this.#detachers.clear()
  }

  async #runRequest(task: () => Promise<void>, bytes: number): Promise<void> {
    try {
      if (!this.#overloaded && !this.socket.destroyed) await task()
    } catch (error) {
      this.overload(
        `falló una operación IPC: ${error instanceof Error ? error.message : String(error)}`.slice(0, 4_096),
      )
    } finally {
      this.#pendingRequests--
      this.#pendingRequestBytes -= bytes
    }
  }

  async #runData(task: () => void | Promise<void>, frameBytes: number): Promise<void> {
    try {
      if (!this.#overloaded && !this.socket.destroyed) await task()
    } catch (error) {
      this.#escrituraFallida(error)
    } finally {
      this.#pendingDataFrames--
      this.#pendingDataBytes -= frameBytes
      if (this.#pendingDataFrames === 0 && !this.#overloaded && !this.socket.destroyed) this.socket.resume()
    }
  }

  #escrituraFallida(error: unknown): void {
    this.overload(`falló la escritura PTY: ${error instanceof Error ? error.message : String(error)}`.slice(0, 4_096))
  }

  #write(frame: Buffer): boolean {
    if (this.socket.writableLength + frame.length > this.maxQueueBytes) {
      this.overload(`cola de salida excedió ${this.maxQueueBytes} bytes`)
      return false
    }
    this.socket.write(frame)
    return true
  }

  async #writeFlowControlled(frame: Buffer): Promise<boolean> {
    if (this.socket.destroyed || this.#overloaded) return false
    if (this.socket.writableLength + frame.length > this.maxQueueBytes) {
      this.overload(`cola de salida excedió ${this.maxQueueBytes} bytes`)
      return false
    }
    const accepted = this.socket.write(frame)
    if (accepted) return true
    return await this.#waitForDrain()
  }

  #finishLatestTransfer(): void {
    this.#latestTransferScheduled = false
    if (this.#latestTransfer && !this.#overloaded && !this.socket.destroyed) {
      this.queueLatestTransfer(this.#latestTransfer)
    }
  }

  async #waitForDrain(): Promise<boolean> {
    if (this.socket.destroyed || this.#overloaded) return false
    return await new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (result: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        this.socket.off('drain', onDrain)
        this.socket.off('close', onClose)
        this.socket.off('error', onError)
        resolve(result)
      }
      const onDrain = () => finish(!this.socket.destroyed && !this.#overloaded)
      const onClose = () => finish(false)
      const onError = () => finish(false)
      const timeout = setTimeout(() => {
        this.overload('el cliente no drenó la salida PTY a tiempo')
        finish(false)
      }, this.drainTimeoutMs)
      timeout.unref()
      this.socket.once('drain', onDrain)
      this.socket.once('close', onClose)
      this.socket.once('error', onError)
    })
  }
}

type SessionListPlan =
  | { inline: true; pages: []; totalItems: number }
  | { inline: false; pages: SessionInfo[][]; totalItems: number }
  | { error: string }

function planSessionList(sessions: SessionInfo[]): SessionListPlan {
  if (sessions.length > MAX_SESSION_LIST_TOTAL_ITEMS) {
    return { error: `la lista excede ${MAX_SESSION_LIST_TOTAL_ITEMS} sesiones` }
  }
  const measured: Array<{ session: SessionInfo; bytes: number }> = []
  let totalBytes = 2
  for (const [index, session] of sessions.entries()) {
    const bytes = Buffer.byteLength(JSON.stringify(session), 'utf8')
    if (bytes + 2 > MAX_SESSION_LIST_PAGE_BYTES) {
      return { error: `una sesión excede ${MAX_SESSION_LIST_PAGE_BYTES} bytes serializados` }
    }
    totalBytes += bytes + (index === 0 ? 0 : 1)
    if (totalBytes > MAX_SESSION_LIST_TOTAL_BYTES) {
      return { error: `la lista de sesiones excede ${MAX_SESSION_LIST_TOTAL_BYTES} bytes` }
    }
    measured.push({ session, bytes })
  }
  if (totalBytes <= MAX_CONTROL_BODY_LENGTH - 4_096) {
    return { inline: true, pages: [], totalItems: sessions.length }
  }

  const pages: SessionInfo[][] = []
  let page: SessionInfo[] = []
  let pageBytes = 2
  for (const item of measured) {
    const nextBytes = pageBytes + item.bytes + (page.length === 0 ? 0 : 1)
    if (page.length >= MAX_SESSION_LIST_PAGE_ITEMS || nextBytes > MAX_SESSION_LIST_PAGE_BYTES) {
      pages.push(page)
      page = []
      pageBytes = 2
    }
    page.push(item.session)
    pageBytes += item.bytes + (page.length === 1 ? 0 : 1)
  }
  if (page.length > 0) pages.push(page)
  return { inline: false, pages, totalItems: sessions.length }
}

function snapshotChunks(snapshot: string): Buffer[] {
  const encoded = Buffer.from(snapshot, 'utf8')
  const chunks: Buffer[] = []
  for (let start = 0; start < encoded.length;) {
    let end = Math.min(start + MAX_PTY_SNAPSHOT_CHUNK_BYTES, encoded.length)
    if (end < encoded.length) {
      while (end > start && (encoded[end]! & 0xc0) === 0x80) end--
    }
    // El límite es mucho mayor que el máximo de cuatro bytes de UTF-8; esta
    // guarda convierte una futura configuración inválida en fallo cerrado.
    if (end === start) throw new Error('el límite de chunk no permite un carácter UTF-8 completo')
    chunks.push(encoded.subarray(start, end))
    start = end
  }
  return chunks
}

export class IpcServer {
  #server: Server | undefined
  #clients = new Set<Client>()
  #unsubscribeChange: (() => void) | undefined
  #unsubscribeAtencion: (() => void) | undefined
  #unsubscribeRutinas: (() => void) | undefined
  #unsubscribeIntentos: (() => void) | undefined
  #pausaAtencion: ReturnType<typeof setTimeout> | undefined
  #atencionPendiente = false
  #viewers = new Map<string, Set<Client>>()
  #controllers = new Map<string, Client>()
  #options: Required<Omit<IpcServerOptions, 'authToken'>> & { authToken?: string }
  #snapshotLimiter: SnapshotLimiter
  #authToken = ''

  constructor(
    private readonly manager: SessionManager,
    options: IpcServerOptions = {},
    /** Sin ellas no se ofrece `routines`. */
    private readonly rutinas?: Rutinas,
    /** Sin ellos no se ofrece `attempts`. */
    private readonly intentos?: Intentos,
  ) {
    const positiveLimit = (value: number, label: string) => {
      if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${label} debe ser un entero positivo`)
      return value
    }
    this.#options = {
      maxClientQueueBytes: positiveLimit(options.maxClientQueueBytes ?? MAX_CLIENT_QUEUE_BYTES, 'maxClientQueueBytes'),
      maxPendingRequestBytes: positiveLimit(
        options.maxPendingRequestBytes ?? MAX_PENDING_REQUEST_BYTES,
        'maxPendingRequestBytes',
      ),
      maxPendingRequests: positiveLimit(options.maxPendingRequests ?? MAX_PENDING_REQUESTS, 'maxPendingRequests'),
      maxPendingDataBytes: positiveLimit(options.maxPendingDataBytes ?? MAX_PENDING_DATA_BYTES, 'maxPendingDataBytes'),
      maxPendingDataFrames: positiveLimit(
        options.maxPendingDataFrames ?? MAX_PENDING_DATA_FRAMES,
        'maxPendingDataFrames',
      ),
      daemonVersion: options.daemonVersion ?? '0.0.0',
      maxClients: options.maxClients ?? 32,
      clientDrainTimeoutMs: positiveLimit(options.clientDrainTimeoutMs ?? DRAIN_TIMEOUT_MS, 'clientDrainTimeoutMs'),
      initializeTimeoutMs: positiveLimit(options.initializeTimeoutMs ?? INITIALIZE_TIMEOUT_MS, 'initializeTimeoutMs'),
      maxSnapshotsInFlight: positiveLimit(
        options.maxSnapshotsInFlight ?? MAX_SNAPSHOTS_IN_FLIGHT,
        'maxSnapshotsInFlight',
      ),
      authToken: options.authToken === undefined ? undefined : installationTokenSchema.parse(options.authToken),
    }
    this.#snapshotLimiter = new SnapshotLimiter(this.#options.maxSnapshotsInFlight)
  }

  async listen(path: string): Promise<void> {
    await ensureSocketDir(path)
    await clearStaleSocket(path)
    this.#authToken = this.#options.authToken ?? (await loadOrCreateInstallationToken(path))

    this.#unsubscribeChange = this.manager.onChange((sessions) => {
      for (const client of this.#clients) {
        if (client.initialized) client.queueLatestTransfer(() => this.#sendSessions(client, sessions))
      }
    })
    this.#unsubscribeAtencion = this.manager.onAtencion(() => this.#difundirAtencion())

    this.#unsubscribeRutinas = this.rutinas?.onCambio(() => {
      for (const client of this.#clients) {
        if (client.hasCapability('routines')) void client.serializeTransfer(() => this.#sendRutinas(client))
      }
    })

    this.#unsubscribeIntentos = this.intentos?.onCambio(() => {
      for (const client of this.#clients) {
        if (client.hasCapability('attempts')) void client.serializeTransfer(() => this.#sendIntentos(client))
      }
    })

    this.#server = createServer((socket) => this.#handleConnection(socket))
    await new Promise<void>((resolve, reject) => {
      this.#server!.once('error', reject)
      this.#server!.listen(path, resolve)
    })
    await chmod(path, 0o600)
  }

  async close(): Promise<void> {
    this.#unsubscribeChange?.()
    this.#unsubscribeAtencion?.()
    this.#unsubscribeRutinas?.()
    this.#unsubscribeIntentos?.()
    clearTimeout(this.#pausaAtencion)
    for (const client of this.#clients) {
      client.detachAll()
      client.socket.destroy()
    }
    this.#viewers.clear()
    this.#controllers.clear()
    this.#clients.clear()
    await new Promise<void>((resolve) => {
      if (!this.#server) return resolve()
      this.#server.close(() => resolve())
    })
  }

  hasClients(): boolean {
    return this.#clients.size > 0
  }

  #broadcast(message: ServerMessage): void {
    for (const client of this.#clients) {
      if (client.initialized) client.send(message)
    }
  }

  /** El primer cambio sale enseguida; los que lleguen en la pausa siguiente, juntos al acabarla. */
  #difundirAtencion(): void {
    if (this.#pausaAtencion !== undefined) {
      this.#atencionPendiente = true
      return
    }
    this.#pausaAtencion = setTimeout(() => {
      this.#pausaAtencion = undefined
      if (!this.#atencionPendiente) return
      this.#atencionPendiente = false
      this.#difundirAtencion()
    }, INTERVALO_ATENCION_MS)
    this.#pausaAtencion.unref()
    for (const client of this.#clients) {
      if (client.atencionEnCola || !client.hasCapability('session-attention')) continue
      client.atencionEnCola = true
      void client.serializeTransfer(async () => {
        client.atencionEnCola = false
        await this.#sendAtencion(client)
      })
    }
  }

  async #sendAtencion(client: Client): Promise<void> {
    if (!client.hasCapability('session-attention')) return
    let states = this.manager.atencion()
    // Su esquema es estricto: un motivo que no conoce le haría rechazar la lista entera.
    if (!client.supportsProtocolMinor(12)) {
      states = states.map((estado) => (estado.reason === 'auth' ? { ...estado, reason: 'waiting' } : estado))
    }
    await client.sendControlFlowControlled({ t: 'session-attention', states })
  }

  async #sendRutinas(client: Client): Promise<void> {
    if (this.rutinas === undefined || !client.hasCapability('routines')) return
    await client.sendControlFlowControlled({ t: 'routines', ...this.rutinas.estado() })
  }

  /** La respuesta a lo que pidió el usuario: el motivo de un rechazo se le enseña. */
  async #conRutinas(client: Client, hacer: (rutinas: Rutinas) => void | Promise<void>): Promise<undefined> {
    this.#requireCapability(client, 'routines')
    try {
      await hacer(this.rutinas!)
    } catch (error) {
      if (error instanceof RutinaRechazada) throw new ProtocolFailure('UNKNOWN_RESOURCE', error.message)
      throw error
    }
    return undefined
  }

  async #sendIntentos(client: Client): Promise<void> {
    if (this.intentos === undefined || !client.hasCapability('attempts')) return
    await client.sendControlFlowControlled({ t: 'attempts', encargos: this.intentos.estado() })
  }

  async #conIntentos<T>(client: Client, hacer: (intentos: Intentos) => T | Promise<T>): Promise<T> {
    this.#requireCapability(client, 'attempts')
    try {
      return await hacer(this.intentos!)
    } catch (error) {
      if (error instanceof IntentoRechazado) throw new ProtocolFailure('UNKNOWN_RESOURCE', error.message)
      throw error
    }
  }

  #handleConnection(socket: Socket): void {
    if (this.#clients.size >= this.#options.maxClients) {
      socket.end(
        encodeControl({
          t: 'protocol-error',
          code: 'OVERLOADED',
          message: 'demasiados clientes conectados',
          retryable: true,
        }),
      )
      return
    }
    socket.setNoDelay(true)
    const client = new Client(
      socket,
      this.#options.maxClientQueueBytes,
      this.#options.clientDrainTimeoutMs,
      this.#options.maxPendingRequests,
      this.#options.maxPendingRequestBytes,
      this.#options.maxPendingDataFrames,
      this.#options.maxPendingDataBytes,
    )
    this.#clients.add(client)
    const decoder = new FrameDecoder()
    let forceInitializeClose: ReturnType<typeof setTimeout> | undefined
    const initializeTimer = setTimeout(() => {
      if (client.initialized || socket.destroyed) return
      client.send({
        t: 'protocol-error',
        code: 'INITIALIZE_REQUIRED',
        message: 'initialize no llegó dentro del plazo permitido',
        retryable: false,
      })
      forceInitializeClose = setTimeout(() => socket.destroy(), this.#options.clientDrainTimeoutMs)
      forceInitializeClose.unref()
      try {
        socket.end()
      } catch {
        clearTimeout(forceInitializeClose)
        socket.destroy()
      }
    }, this.#options.initializeTimeoutMs)
    initializeTimer.unref()

    socket.on('data', (chunk) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind === 'invalid') {
          client.send({
            t: 'protocol-error',
            code: 'INVALID_MESSAGE',
            message: `trama ilegible: ${frame.reason}`,
            retryable: false,
          })
          if (frame.fatal || !client.initialized) socket.end()
          continue
        }
        if (frame.kind === 'data') {
          if (!client.initialized) {
            client.send({
              t: 'protocol-error',
              code: 'INITIALIZE_REQUIRED',
              message: 'initialize debe ser el primer mensaje',
              retryable: false,
            })
            socket.end()
          } else {
            // Una PTY puede tener varios observadores, pero solo el lease de
            // esta conexión puede producir input (incluidas respuestas DSR/DA
            // generadas por xterm). Los bytes de un observer se descartan
            // antes de reservar backlog o tocar node-pty.
            if (this.#controllers.get(frame.id) !== client) continue
            const escribir = () => {
              this.manager.write(frame.id, frame.payload)
            }
            // Un `cat` de un archivo lleno de consultas trae miles de golpe. Sin pasar
            // por la cola no la llenan ni cortan la conexión: su tope, el de `PtyHost`, las descarta.
            if (esRespuestaAConsulta(frame.payload)) client.escribirYa(escribir)
            else if (!client.enqueueData(frame.payload.byteLength, escribir)) return
          }
          continue
        }

        let message
        try {
          message = parseClientMessage(frame.message)
        } catch (error) {
          client.send({
            t: 'protocol-error',
            code: 'INVALID_MESSAGE',
            message: `mensaje inválido: ${(error as Error).message}`,
            retryable: false,
          })
          if (!client.initialized) socket.end()
          continue
        }

        if (message.t === 'initialize') {
          this.#initialize(client, message)
          if (client.initialized) clearTimeout(initializeTimer)
          continue
        }
        if (!client.initialized) {
          client.send({
            t: 'protocol-error',
            code: 'INITIALIZE_REQUIRED',
            message: 'initialize debe ser el primer mensaje',
            retryable: false,
          })
          socket.end()
          continue
        }
        this.#enqueueRequest(client, message)
      }
    })

    const cleanup = () => {
      clearTimeout(initializeTimer)
      if (forceInitializeClose !== undefined) clearTimeout(forceInitializeClose)
      client.detachAll()
      this.#clients.delete(client)
    }
    socket.once('close', cleanup)
    socket.on('error', () => cleanup())
  }

  #initialize(client: Client, message: InitializeMessage): void {
    if (client.initialized) {
      client.send({
        t: 'protocol-error',
        code: 'ALREADY_INITIALIZED',
        message: 'la conexión ya fue inicializada',
        retryable: false,
      })
      client.socket.end()
      return
    }
    const receivedToken = Buffer.from(message.token, 'hex')
    const expectedToken = Buffer.from(this.#authToken, 'hex')
    if (receivedToken.length !== expectedToken.length || !timingSafeEqual(receivedToken, expectedToken)) {
      client.send({
        t: 'protocol-error',
        code: 'AUTHENTICATION_FAILED',
        message: 'token de instalación inválido',
        retryable: false,
      })
      client.socket.end()
      return
    }
    if (message.protocol.major !== PROTOCOL_MAJOR) {
      client.send({
        t: 'protocol-error',
        code: 'VERSION_MISMATCH',
        message: `protocolo incompatible: cliente ${message.protocol.major}, daemon ${PROTOCOL_MAJOR}`,
        retryable: false,
      })
      client.socket.end()
      return
    }
    const negotiatedMinor = Math.min(message.protocol.minor, PROTOCOL_MINOR)
    let negotiated = SERVER_CAPABILITIES.filter((capability) => message.capabilities.includes(capability))
    if (negotiatedMinor >= 14) {
      negotiated = negotiated.filter((capability) => capability !== 'sequenced-chat-replay')
    }
    if (negotiatedMinor < 6) {
      negotiated = negotiated.filter((capability) => capability !== 'authoritative-ui-commands')
    }
    if (negotiatedMinor < 8) {
      negotiated = negotiated.filter((capability) => capability !== 'session-attention')
    }
    if (negotiatedMinor < 13 || this.rutinas === undefined) {
      negotiated = negotiated.filter((capability) => capability !== 'routines')
    }
    if (negotiatedMinor < MINOR_INTENTOS || this.intentos === undefined) {
      negotiated = negotiated.filter((capability) => capability !== 'attempts')
    }
    if (negotiatedMinor < MINOR_MESA) negotiated = negotiated.filter((capability) => capability !== 'desk')
    const offered = new Set(negotiated)
    // Las capabilities dependientes se negocian hacia abajo. Un peer que solo
    // conoce el nombre futuro no obtiene por accidente un contrato incompleto.
    if (!offered.has('request-response')) {
      negotiated = negotiated.filter(
        (capability) =>
          !['authoritative-ui-commands', 'session-attention', 'routines', 'attempts', 'desk'].includes(capability),
      )
    }
    client.setCapabilities(negotiated)
    client.setProtocolMinor(negotiatedMinor)
    client.initialized = true
    client.send({
      t: 'initialized',
      id: message.id,
      protocol: { major: PROTOCOL_MAJOR, minor: negotiatedMinor },
      daemon: { name: 'estacion-daemon', version: this.#options.daemonVersion },
      capabilities: negotiated,
    })
  }

  #enqueueRequest(client: Client, message: RequestMessage): void {
    if (!client.rememberRequest(message.id)) {
      this.#fail(client, message.id, new ProtocolFailure('DUPLICATE_REQUEST', `request id repetido: ${message.id}`))
      return
    }
    const pendingPtyAttachment =
      message.command.t === 'attach' ? client.registerPtyAttachment(message.command.id) : undefined
    // La invalidación ocurre al DECODIFICAR el control, no cuando su task
    // prioritario obtenga CPU. Así un attach anterior que todavía espera en la
    // FIFO nunca puede instalar un viewer después de detach/kill.
    if (message.command.t === 'detach' || message.command.t === 'kill') {
      client.invalidatePtyAttachment(message.command.id)
    }
    const task = async () => {
      try {
        const result = await this.#handleCommand(client, message.command, pendingPtyAttachment)
        client.send(
          result === undefined
            ? { t: 'response', id: message.id, ok: true }
            : { t: 'response', id: message.id, ok: true, result },
        )
      } catch (error) {
        this.#fail(client, message.id, error)
      }
    }
    const bytes = encodeControl(message).length
    if (PRIORITY_COMMANDS.has(message.command.t)) client.enqueuePriority(bytes, task)
    else client.enqueue(bytes, task)
  }

  #fail(client: Client, id: string, error: unknown): void {
    const failure = this.#protocolFailure(error)
    client.send({
      t: 'response',
      id,
      ok: false,
      error: { code: failure.code, message: failure.message, retryable: failure.retryable },
    })
    client.send({
      t: 'error',
      requestId: id,
      code: failure.code,
      message: failure.message,
      retryable: failure.retryable,
    })
  }

  #protocolFailure(error: unknown): ProtocolFailure {
    if (error instanceof ProtocolFailure) return error
    if (error instanceof SessionOverloadedError) return new ProtocolFailure('OVERLOADED', error.message, true)
    if (error instanceof SnapshotCapacityError || error instanceof SnapshotBudgetExceededError) {
      return new ProtocolFailure('OVERLOADED', error.message, true)
    }
    if (error instanceof PtyWriteQueueOverloadedError) return new ProtocolFailure('OVERLOADED', error.message, true)
    if (error instanceof PtyWriteQueueCompatibilityError) {
      return new ProtocolFailure('UNSUPPORTED_CAPABILITY', error.message)
    }
    return new ProtocolFailure('INTERNAL_ERROR', error instanceof Error ? error.message : String(error))
  }

  async #sendSessions(client: Client, sessions: SessionInfo[]): Promise<void> {
    const listId = randomBytes(16).toString('hex')
    const plan = planSessionList(sessions)
    if ('error' in plan) {
      const message: ServerMessage = client.hasCapability('paged-session-list')
        ? { t: 'session-list-error', listId, code: 'OVERLOADED', message: plan.error, retryable: false }
        : { t: 'protocol-error', code: 'OVERLOADED', message: plan.error, retryable: false }
      await client.sendControlFlowControlled(message)
      return
    }
    if (plan.inline) {
      await client.sendControlFlowControlled({ t: 'sessions', sessions })
      return
    }
    if (!client.hasCapability('paged-session-list')) {
      await client.sendControlFlowControlled({
        t: 'protocol-error',
        code: 'OVERLOADED',
        message: 'la lista de sesiones requiere paginación no negociada por el cliente',
        retryable: false,
      })
      return
    }
    for (const [page, items] of plan.pages.entries()) {
      if (
        !(await client.sendControlFlowControlled({
          t: 'sessions-page',
          listId,
          page,
          totalItems: plan.totalItems,
          hasMore: page + 1 < plan.pages.length,
          sessions: items,
        }))
      ) {
        return
      }
    }
  }

  async #handleCommand(
    client: Client,
    message: ClientCommand,
    pendingPtyAttachment?: PendingPtyAttachment,
  ): Promise<ResponseResult | undefined> {
    switch (message.t) {
      case 'list':
        await client.serializeTransfer(async () => {
          await this.#sendSessions(client, this.manager.list())
          await this.#sendAtencion(client)
          await this.#sendRutinas(client)
          await this.#sendIntentos(client)
        })
        return

      case 'create': {
        if (message.prefill !== undefined || message.arranque !== undefined) {
          this.#requireCapability(client, 'session-attention')
        }
        let session
        try {
          session = this.manager.create({
            cwd: message.cwd,
            command: message.command,
            prefill: message.prefill,
            arranque: message.arranque,
            encabezado: message.encabezado,
            cols: message.cols,
            rows: message.rows,
          })
        } catch (error) {
          if (
            error instanceof SessionOverloadedError ||
            error instanceof PtyWriteQueueOverloadedError ||
            error instanceof PtyWriteQueueCompatibilityError
          ) {
            throw error
          }
          throw new ProtocolFailure('INTERNAL_ERROR', `no se pudo crear la sesión: ${(error as Error).message}`)
        }
        session.onExit((exitCode) => this.#broadcast({ t: 'exit', id: session.id, exitCode }))
        return
      }

      case 'attach': {
        if (pendingPtyAttachment === undefined) {
          throw new ProtocolFailure('INTERNAL_ERROR', 'falta el epoch registrado del attach PTY')
        }
        if (!client.isCurrentPtyAttachment(pendingPtyAttachment)) return
        const session = this.manager.get(message.id)
        if (!session) throw new ProtocolFailure('UNKNOWN_RESOURCE', `sesión desconocida: ${message.id}`)
        const releaseSnapshot = this.#snapshotLimiter.acquire(session.id)
        try {
          // Reattach sustituye atómicamente la suscripción anterior de ESTA
          // conexión. Si era controller, otro viewer puede tomar el lease antes
          // de que este reattach vuelva a registrarse; nunca hay dos dueños.
          client.detach(session.id)
          const releaseViewer = this.#addViewer(session.id, client)
          let detachOutput: () => void = () => {}
          const attachmentToken = client.track(session.id, () => {
            detachOutput()
            releaseViewer()
          })
          const isController = this.#controllers.get(session.id) === client
          if (isController) this.manager.resize(message.id, message.cols, message.rows)

          const pendientes: string[] = []
          let pendingBytes = 0
          let entregando = false
          detachOutput = session.onOutput((data) => {
            if (entregando) {
              client.sendData(session.id, data)
            } else {
              pendingBytes += Buffer.byteLength(data, 'utf8')
              if (pendingBytes > this.#options.maxClientQueueBytes) {
                client.overload('salida PTY acumulada durante attach excedió el límite')
                return
              }
              pendientes.push(data)
            }
          })
          // El buffer hace un preflight conservador (UTF-8, SGR y wraps)
          // antes de pedir a SerializeAddon que materialice el string.
          const snapshot = await session.snapshot(MAX_PTY_SNAPSHOT_BYTES)
          // `detach` es prioritario y puede cancelar este attach mientras el
          // serializer esperaba. Nunca se atribuye un snapshot viejo a un
          // reattach/generación nueva del renderer.
          if (!client.isTracked(session.id, attachmentToken)) return
          const snapshotBytes = Buffer.byteLength(snapshot, 'utf8')
          if (snapshotBytes > MAX_PTY_SNAPSHOT_BYTES) {
            throw new SnapshotBudgetExceededError(snapshotBytes, MAX_PTY_SNAPSHOT_BYTES)
          }

          // Preferimos el mensaje legacy mientras realmente quepa en una trama;
          // medir solo el string sería incorrecto porque JSON escapa controles.
          let inline: boolean
          try {
            inline = encodeControl({ t: 'attached', id: session.id, snapshot }).length <= 1024 * 1024
          } catch {
            inline = false
          }

          if (inline) {
            if (!client.isTracked(session.id, attachmentToken)) return
            if (!client.send({ t: 'attached', id: session.id, snapshot })) return
          } else {
            if (!client.hasCapability('chunked-pty-snapshot')) {
              throw new ProtocolFailure(
                'OVERLOADED',
                'el snapshot PTY requiere chunking no negociado por el cliente',
                true,
              )
            }
            const chunks = snapshotChunks(snapshot)
            const transferId = randomBytes(16).toString('hex')
            if (!client.isTracked(session.id, attachmentToken)) return
            if (
              !client.send({
                t: 'attached',
                id: session.id,
                snapshot: '',
                transfer: { id: transferId, totalBytes: snapshotBytes, chunks: chunks.length },
              })
            ) {
              return
            }
            for (const chunk of chunks) {
              if (!client.isTracked(session.id, attachmentToken)) return
              if (!(await client.sendDataChunk(session.id, chunk))) return
            }
            if (!client.isTracked(session.id, attachmentToken)) return
            if (
              !client.send({
                t: 'attached-complete',
                id: session.id,
                transferId,
                totalBytes: snapshotBytes,
                chunks: chunks.length,
              })
            ) {
              return
            }
          }
          for (const data of pendientes) {
            if (!client.isTracked(session.id, attachmentToken)) return
            for (const chunk of snapshotChunks(data)) {
              if (!client.isTracked(session.id, attachmentToken)) return
              if (!(await client.sendDataChunk(session.id, chunk))) return
            }
          }
          entregando = true
          return
        } catch (error) {
          client.detach(session.id)
          throw error
        } finally {
          releaseSnapshot()
        }
      }

      case 'detach':
        client.detach(message.id)
        return
      case 'resize':
        // Un observer no puede cambiar la geometría bajo el terminal que sí
        // posee el lease. Se ignora igual que su input, de forma fail-closed.
        if (this.#controllers.get(message.id) === client) {
          this.manager.resize(message.id, message.cols, message.rows)
        }
        return
      case 'kill':
        if (!this.manager.get(message.id)) {
          throw new ProtocolFailure('UNKNOWN_RESOURCE', `sesión desconocida: ${message.id}`)
        }
        client.detach(message.id)
        this.#detachAllViewers(message.id)
        // SessionManager.kill es la autoridad síncrona: si lanza, no se envía ACK.
        this.manager.kill(message.id)
        return
      case 'rename': {
        const session = this.manager.get(message.id)
        if (!session) throw new ProtocolFailure('UNKNOWN_RESOURCE', `sesión desconocida: ${message.id}`)
        session.rename(message.name)
        return
      }
      case 'clear':
        this.manager.get(message.id)?.clearBuffer()
        return
      case 'last-command':
        this.#requireProtocolMinor(client, 11, 'last-command requiere protocolo 3.11')
        return { type: 'last-command', command: this.manager.get(message.id)?.ultimoComando ?? null }
      case 'attention-seen':
        this.#requireCapability(client, 'session-attention')
        this.manager.get(message.id)?.recibirSenal({ tipo: 'visto', seq: message.seq })
        return
      case 'peek':
        this.#requireCapability(client, 'desk')
        return { type: 'peek', ...(await this.manager.vistazo(message.id)) }
      case 'reply':
        this.#requireCapability(client, 'desk')
        return { type: 'reply', rechazo: await this.manager.responder(message.id, message) }
      case 'routine-set':
        return this.#conRutinas(client, (rutinas) =>
          message.huella === null
            ? rutinas.pausar(message.proyecto, message.rutina)
            : rutinas.activar(message.proyecto, message.rutina, message.huella),
        )
      case 'routine-run':
        return this.#conRutinas(client, (rutinas) =>
          rutinas.correrAhora(message.proyecto, message.rutina, message.huella),
        )
      case 'inbox-seen':
        return this.#conRutinas(client, (rutinas) => rutinas.vista(message.id))

      case 'attempt-plan': {
        const plan = await this.#conIntentos(client, (intentos) => intentos.planear(message.proyecto))
        return { type: 'attempt-plan', plan }
      }
      case 'attempt-start':
        await this.#conIntentos(client, (intentos) => intentos.empezar(message))
        return
      case 'attempt-review': {
        const intento = await this.#conIntentos(client, (intentos) => intentos.revisar(message.id))
        return { type: 'attempt-review', intento }
      }
      case 'attempt-discard':
        await this.#conIntentos(client, (intentos) => intentos.descartar(message.id, message.marca))
        return
      case 'attempt-seen':
        await this.#conIntentos(client, (intentos) => intentos.marcarVisto(message.encargo))
        return

      case 'chat-list':
        // Sin respuesta, fi anterior a 3.14 daría por dudoso a este daemon y no podría relevarlo.
        await client.serializeTransfer(async () => {
          await client.sendControlFlowControlled({ t: 'chats', chats: [] })
        })
        return
    }
  }

  #requireCapability(client: Client, capability: ProtocolCapability): void {
    if (!client.hasCapability(capability)) {
      throw new ProtocolFailure('UNSUPPORTED_CAPABILITY', `capability no negociada: ${capability}`)
    }
  }

  #requireProtocolMinor(client: Client, minor: number, message: string): void {
    if (!client.supportsProtocolMinor(minor)) {
      throw new ProtocolFailure('UNSUPPORTED_CAPABILITY', message)
    }
  }

  #addViewer(sessionId: string, client: Client): () => void {
    const viewers = this.#viewers.get(sessionId) ?? new Set<Client>()
    viewers.add(client)
    this.#viewers.set(sessionId, viewers)
    if (!this.#controllers.has(sessionId)) this.#controllers.set(sessionId, client)

    let released = false
    return () => {
      if (released) return
      released = true
      const current = this.#viewers.get(sessionId)
      current?.delete(client)
      if (current?.size === 0) this.#viewers.delete(sessionId)
      if (this.#controllers.get(sessionId) !== client) return
      const replacement = current?.values().next().value as Client | undefined
      if (replacement === undefined) this.#controllers.delete(sessionId)
      else this.#controllers.set(sessionId, replacement)
    }
  }

  #detachAllViewers(sessionId: string): void {
    const viewers = [...(this.#viewers.get(sessionId) ?? [])]
    for (const viewer of viewers) viewer.detach(sessionId)
    this.#viewers.delete(sessionId)
    this.#controllers.delete(sessionId)
  }
}
