import { homedir } from 'node:os'
import {
  MAX_LIVE_PTY_CELLS,
  MAX_PTY_CELLS_PER_SESSION,
  MAX_PTY_COLUMNS,
  MAX_PTY_ROWS,
  MAX_PTY_SCROLLBACK_LINES,
  MAX_RETAINED_EXITED_SESSIONS,
  type Rechazo,
  type Respuesta,
  type SessionAttention,
  type SessionInfo,
} from '@estacion/protocol'
import { entornoDeTerminal } from './agentes-terminal.js'
import { VISTAZO_VACIO, type EstadoMesa } from './mesa.js'
import { DEFAULT_MAX_PENDING_PTY_INPUT_BYTES, PtyWriteQueueOverloadedError } from './pty-host.js'
import { lineaInicial, Session, type SessionOptions } from './session.js'

export const MAX_LIVE_SESSIONS = 64
export const MAX_SESSION_INPUT_BYTES = DEFAULT_MAX_PENDING_PTY_INPUT_BYTES

export class SessionOverloadedError extends Error {
  readonly code = 'OVERLOADED' as const
}

export class SessionCapacityError extends SessionOverloadedError {
  constructor(readonly maxLiveSessions: number) {
    super(`se alcanzó el límite de ${maxLiveSessions} sesiones PTY vivas`)
    this.name = 'SessionCapacityError'
  }
}

export class SessionCellCapacityError extends SessionOverloadedError {
  constructor(
    readonly maxLiveCells: number,
    readonly requestedLiveCells: number,
  ) {
    super(`la geometría solicitada excede el presupuesto de ${maxLiveCells} celdas PTY vivas`)
    this.name = 'SessionCellCapacityError'
  }
}

export class SessionManager {
  #sessions = new Map<string, Session>()
  #changeListeners = new Set<(sessions: SessionInfo[]) => void>()
  #atencionListeners = new Set<() => void>()
  #emitting = false
  #pending = false
  #extraEnv: Record<string, string>
  #maxRetainedExitedSessions: number
  #maxLiveSessions: number

  constructor(
    extraEnv: Record<string, string> = {},
    maxRetainedExitedSessions = MAX_RETAINED_EXITED_SESSIONS,
    maxLiveSessions = MAX_LIVE_SESSIONS,
    private readonly maxPendingInputBytes = MAX_SESSION_INPUT_BYTES,
    private readonly maxLiveCells = MAX_LIVE_PTY_CELLS,
  ) {
    if (!Number.isSafeInteger(maxRetainedExitedSessions) || maxRetainedExitedSessions < 0) {
      throw new Error('maxRetainedExitedSessions debe ser un entero no negativo')
    }
    if (!Number.isSafeInteger(maxLiveSessions) || maxLiveSessions < 1) {
      throw new Error('maxLiveSessions debe ser un entero positivo')
    }
    if (!Number.isSafeInteger(maxPendingInputBytes) || maxPendingInputBytes < 1) {
      throw new Error('maxPendingInputBytes debe ser un entero positivo')
    }
    if (!Number.isSafeInteger(maxLiveCells) || maxLiveCells < 1) {
      throw new Error('maxLiveCells debe ser un entero positivo')
    }
    this.#extraEnv = extraEnv
    this.#maxRetainedExitedSessions = maxRetainedExitedSessions
    this.#maxLiveSessions = maxLiveSessions
  }

  create(options: SessionOptions): Session {
    this.#validateDimensions(options.cols, options.rows)
    const initialBytes = Buffer.byteLength(lineaInicial(options) ?? '', 'utf8')
    if (initialBytes > this.maxPendingInputBytes) {
      throw new PtyWriteQueueOverloadedError(0, initialBytes, this.maxPendingInputBytes)
    }
    const liveSessions = [...this.#sessions.values()].reduce(
      (total, session) => total + (session.info().alive ? 1 : 0),
      0,
    )
    if (liveSessions >= this.#maxLiveSessions) throw new SessionCapacityError(this.#maxLiveSessions)
    const requestedLiveCells = this.#liveCells() + options.cols * (options.rows + MAX_PTY_SCROLLBACK_LINES)
    if (requestedLiveCells > this.maxLiveCells) {
      throw new SessionCellCapacityError(this.maxLiveCells, requestedLiveCells)
    }
    const { FI_CLAUDE_SETTINGS_CLARO: claro, ...comun } = this.#extraEnv
    // Sin señalización no hay integración que añadir a los agentes.
    const deLaConfig: Record<string, string> =
      comun.FI_CLAUDE_SETTINGS === undefined
        ? {}
        : entornoDeTerminal(homedir(), options.encabezado === true, options.arranque)
    if (deLaConfig.FI_TEMA === 'claro' && claro !== undefined) comun.FI_CLAUDE_SETTINGS = claro
    const session = new Session({
      ...options,
      env: { ...comun, ...deLaConfig, ...options.env },
      maxPendingInputBytes: this.maxPendingInputBytes,
    })
    this.#sessions.set(session.id, session)
    session.onExit(() => {
      const podadas = this.#pruneExited()
      this.#emitChange()
      if (podadas) this.#emitAtencion()
    })
    session.onMetaChange(() => this.#emitChange())
    session.onAtencion(() => this.#emitAtencion())
    this.#emitChange()
    this.#emitAtencion()
    return session
  }

  get(id: string): Session | undefined {
    return this.#sessions.get(id)
  }

  /** Enruta todo input remoto por el medidor de backlog real de PtyHost. */
  write(id: string, data: string | Uint8Array): boolean {
    const session = this.#sessions.get(id)
    if (!session?.info().alive) return false
    try {
      session.write(data)
    } catch (error) {
      this.kill(id)
      throw error
    }
    return true
  }

  async vistazo(id: string): Promise<EstadoMesa> {
    return (await this.#sessions.get(id)?.vistazo()) ?? VISTAZO_VACIO
  }

  async responder(id: string, respuesta: Respuesta): Promise<Rechazo | null> {
    const session = this.#sessions.get(id)
    if (!session?.viva) return 'aqui-no'
    try {
      return await session.responder(respuesta)
    } catch (error) {
      this.kill(id)
      throw error
    }
  }

  resize(id: string, cols: number, rows: number): boolean {
    this.#validateDimensions(cols, rows)
    const session = this.#sessions.get(id)
    if (!session?.info().alive) return false
    const requestedLiveCells = this.#liveCells() - session.bufferCellBudget() + cols * (rows + MAX_PTY_SCROLLBACK_LINES)
    if (requestedLiveCells > this.maxLiveCells) {
      throw new SessionCellCapacityError(this.maxLiveCells, requestedLiveCells)
    }
    session.resize(cols, rows)
    return true
  }

  list(): SessionInfo[] {
    return [...this.#sessions.values()].map((session) => session.info())
  }

  hasLiveSessions(): boolean {
    return [...this.#sessions.values()].some((session) => session.info().alive)
  }

  /** Cierra la sesión y la retira de la lista. Distinto de que el shell muera solo. */
  kill(id: string): void {
    const session = this.#sessions.get(id)
    if (!session) return
    session.dispose()
    this.#sessions.delete(id)
    this.#emitChange()
    this.#emitAtencion()
  }

  onChange(callback: (sessions: SessionInfo[]) => void): () => void {
    this.#changeListeners.add(callback)
    return () => this.#changeListeners.delete(callback)
  }

  atencion(): SessionAttention[] {
    return [...this.#sessions.values()].map((session) => session.atencion())
  }

  /** Cambió el estado de alguna terminal, o cuáles hay. Quien escuche pide la lista cuando la necesite. */
  onAtencion(callback: () => void): () => void {
    this.#atencionListeners.add(callback)
    return () => this.#atencionListeners.delete(callback)
  }

  disposeAll(): void {
    for (const session of this.#sessions.values()) session.dispose()
    this.#sessions.clear()
    this.#changeListeners.clear()
    this.#atencionListeners.clear()
  }

  #liveCells(): number {
    let cells = 0
    for (const session of this.#sessions.values()) {
      if (session.info().alive) cells += session.bufferCellBudget()
    }
    return cells
  }

  #validateDimensions(cols: number, rows: number): void {
    if (
      !Number.isSafeInteger(cols) ||
      !Number.isSafeInteger(rows) ||
      cols < 1 ||
      rows < 1 ||
      cols > MAX_PTY_COLUMNS ||
      rows > MAX_PTY_ROWS ||
      cols * rows > MAX_PTY_CELLS_PER_SESSION
    ) {
      throw new RangeError(`geometría PTY fuera de rango: ${cols}×${rows}`)
    }
  }

  /** Conserva solo las sesiones terminadas más recientes; las vivas nunca se podan. */
  #pruneExited(): boolean {
    const exited = [...this.#sessions.values()].filter((session) => !session.info().alive)
    const excess = exited.length - this.#maxRetainedExitedSessions
    if (excess <= 0) return false
    for (const session of exited.slice(0, excess)) {
      this.#sessions.delete(session.id)
      // onExit itera sus listeners síncronamente. Diferir dispose permite que
      // IpcServer todavía entregue la notificación `exit` de esta sesión.
      queueMicrotask(() => session.dispose())
    }
    return true
  }

  #emitAtencion(): void {
    for (const listener of this.#atencionListeners) listener()
  }

  /**
   * Serializa las emisiones. Si un oyente crea o mata una sesión dentro de su
   * propio callback, la emisión resultante no se anida: se marca pendiente y la
   * repite el bucle externo. Sin esto, unos oyentes ven el estado nuevo antes
   * que otros vean el viejo —la lista parece retroceder— y una reacción en
   * cadena agota las PTYs del sistema en vez de fallar de forma controlada.
   */
  #emitChange(): void {
    if (this.#emitting) {
      this.#pending = true
      return
    }
    this.#emitting = true
    try {
      do {
        this.#pending = false
        const snapshot = this.list()
        for (const listener of [...this.#changeListeners]) listener(snapshot)
      } while (this.#pending)
    } finally {
      this.#emitting = false
    }
  }
}
