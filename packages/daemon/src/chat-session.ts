import { randomBytes } from 'node:crypto'
import { chmod, lstat, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import {
  durableChatEventSchema,
  truncateChatPreview,
  type ChatEvent,
  type ChatInfo,
  type ExecutionProfile,
  type ManagedWorktreeBinding,
} from '@estacion/protocol'
import type { AgentAdapter, RespuestaAprobacion } from './agent-adapter.js'
import type { AgentProviderSignal, AgentTurnOptions } from './agent-runtime.js'
import { AgentTurnProjection, type AgentProjectionResult } from './agent-turn-projection.js'
import type { ManagedFilesystemAccess } from './execution-policy.js'
import type {
  AgentMutation,
  AppliedAgentMutation,
  BackwardTranscriptPage,
  ChatStore,
  TranscriptPage,
  TranscriptTailPage,
} from './chat-store.js'
import {
  comandoParaAprobar,
  createExactValueRedactor,
  redactSensitiveText,
  sanitizeChatEvent,
  type ExactValueRedactor,
} from './redaction.js'

export interface ChatSessionOptions {
  cwd: string
  sourceCwd: string
  runtimeId: string
  profile: ExecutionProfile
  worktree: ManagedWorktreeBinding | null
  adapter: AgentAdapter
  /** Corte productivo Codex-first; ausencia conserva el adapter legacy. */
  agentTurn?: {
    providerId: string
    ejecutarTurno: (options: AgentTurnOptions) => AsyncIterable<AgentProviderSignal>
  }
  store: ChatStore
  env: Record<string, string>
  /** Revalida las fronteras durables justo antes de aceptar cada turno. */
  beforeTurn?: () => Promise<ManagedFilesystemAccess | undefined>
  /** La auditoría durable rota invalida todo el proceso, aunque el efecto se deniegue en memoria. */
  onFatal?: (error: Error) => void
  /** Límite absoluto por turno; aborta runtimes colgados o consumo sin fin. */
  maxTurnDurationMs?: number
  /** Gracia máxima después de abortar antes de invalidar fatalmente el daemon. */
  abortGraceMs?: number
  /** Cuotas de defensa ante providers defectuosos; configurables para canaries. */
  maxTurnDurableEvents?: number
  maxTurnDurableBytes?: number
  maxTurnStreamingEvents?: number
  maxTurnStreamingBytes?: number
  /** Id persistido al revivir un chat; si falta, se genera uno nuevo. */
  id?: string
}

interface AprobacionPendiente {
  herramientaId: string
  alcance: 'once' | 'turn' | 'session'
  esPregunta: boolean
  respuestaSecreta: boolean
  /** Si está, la tarjeta no muestra lo que se ejecutaría: nadie puede aprobarla. */
  comandoNoMostrable: string | null
  /** Presente solo para solicitudes anunciadas por el stream Agent nuevo. */
  agentProjection?: AgentTurnProjection
  decisionPromise?: Promise<boolean>
  decisionSolicitada?: {
    decision: 'approved' | 'denied' | 'answered' | 'cancelled'
    respuesta: RespuestaAprobacion
  }
  /** Evita duplicar una notificación ya publicada al reintentar post-commit. */
  publishedResolutionSeq?: number
  resolver: (respuesta: RespuestaAprobacion) => void
}

const PALABRAS_DEL_TITULO = 6
const MANAGED_TMP_ROOT_ENV = 'ESTACION_AGENT_TMPDIR'
const PRIVATE_DIRECTORY_MODE = 0o700
const DEFAULT_MAX_TURN_DURATION_MS = 60 * 60 * 1_000
const DEFAULT_ABORT_GRACE_MS = 10_000
const DEFAULT_MAX_TURN_DURABLE_EVENTS = 2_000
const DEFAULT_MAX_TURN_DURABLE_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_TURN_STREAMING_EVENTS = 20_000
const DEFAULT_MAX_TURN_STREAMING_BYTES = 16 * 1024 * 1024
const TURN_TIMEOUT_MESSAGE = 'el turno excedió su límite de duración'
const TURN_BUDGET_MESSAGE = 'el runtime excedió el presupuesto de eventos del turno'
const TURN_MISSING_TERMINAL_MESSAGE = 'el runtime terminó el turno sin un evento terminal'
const TURN_ALREADY_TERMINAL_MESSAGE = 'el turno ya alcanzó un estado terminal'
const TURN_PENDING_REQUESTS_CANCEL_MESSAGE = 'el runtime terminó con solicitudes pendientes'

interface TurnBudget {
  durableEvents: number
  durableBytes: number
  streamingEvents: number
  streamingBytes: number
}

interface DurableBudgetReservation {
  budget: TurnBudget
  bytes: number
}

class TurnBudgetExceededError extends Error {
  constructor(readonly kind: 'durable' | 'streaming') {
    super(`${TURN_BUDGET_MESSAGE} (${kind})`)
    this.name = 'TurnBudgetExceededError'
  }
}

interface ManagedTurnTemp {
  parent: string
  path: string
}

async function ownedRealDirectory(path: string, label: string, requirePrivateMode: boolean): Promise<string> {
  if (!isAbsolute(path)) throw new Error(`${label} debe ser una ruta absoluta`)
  const expected = resolve(path)
  const stats = await lstat(expected)
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`${label} no es un directorio real`)
  }
  const uid = process.getuid?.()
  if (uid !== undefined && stats.uid !== uid) throw new Error(`${label} pertenece a otro usuario`)
  if (requirePrivateMode && (stats.mode & 0o777) !== PRIVATE_DIRECTORY_MODE) {
    throw new Error(`${label} debe tener permisos 0700`)
  }
  const canonical = await realpath(expected)
  if (canonical !== expected) throw new Error(`${label} no coincide con su ruta real`)
  return canonical
}

async function createManagedTurnTemp(base: string | undefined, chatId: string): Promise<ManagedTurnTemp> {
  if (base === undefined || base === '') {
    throw new Error(`managed-safe requiere ${MANAGED_TMP_ROOT_ENV} como raíz temporal privada`)
  }
  const parent = await ownedRealDirectory(base, 'la raíz temporal gestionada', true)
  const path = await mkdtemp(join(parent, `${chatId}-`))
  try {
    if (dirname(path) !== parent) throw new Error('el TMPDIR del turno escapó de su raíz gestionada')
    await chmod(path, PRIVATE_DIRECTORY_MODE)
    const canonical = await ownedRealDirectory(path, 'el TMPDIR del turno', true)
    if (canonical !== path) throw new Error('el TMPDIR del turno no coincide con su ruta creada')
    return { parent, path }
  } catch (error) {
    await rm(path, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

async function removeManagedTurnTemp(temp: ManagedTurnTemp): Promise<void> {
  const parent = await ownedRealDirectory(temp.parent, 'la raíz temporal gestionada', true)
  if (parent !== temp.parent || dirname(temp.path) !== parent) {
    throw new Error('el TMPDIR del turno dejó de estar contenido en su raíz gestionada')
  }

  let stats
  try {
    stats = await lstat(temp.path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const uid = process.getuid?.()
  if (uid !== undefined && stats.uid !== uid) throw new Error('el TMPDIR del turno pertenece a otro usuario')
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    // No se sigue nunca un reemplazo: se elimina solo la entrada contenida.
    await rm(temp.path, { force: true })
    throw new Error('el TMPDIR del turno fue sustituido por una entrada no confiable')
  }
  const canonical = await realpath(temp.path)
  if (canonical !== temp.path) throw new Error('el TMPDIR del turno dejó de coincidir con su ruta real')
  // El runtime puede endurecer o relajar accidentalmente el modo de su propio
  // directorio. Tras verificar tipo, dueño y ruta, se normaliza antes de borrar.
  await chmod(temp.path, PRIVATE_DIRECTORY_MODE)
  await rm(temp.path, { recursive: true, force: false, maxRetries: 3, retryDelay: 25 })
}

function tituloDesde(prompt: string): string {
  const palabras = prompt.trim().split(/\s+/)
  const recorte = palabras.slice(0, PALABRAS_DEL_TITULO).join(' ')
  return truncateChatPreview(palabras.length > PALABRAS_DEL_TITULO ? `${recorte}…` : recorte)
}

function mismaRespuesta(left: RespuestaAprobacion, right: RespuestaAprobacion): boolean {
  if (left.esRespuesta === true || right.esRespuesta === true) {
    return left.esRespuesta === true && right.esRespuesta === true && left.respuesta === right.respuesta
  }
  if (!left.permitir || !right.permitir) {
    return !left.permitir && !right.permitir && left.razon === right.razon
  }
  return JSON.stringify(left.entradaActualizada ?? null) === JSON.stringify(right.entradaActualizada ?? null)
}

function resultadoSolicitud(
  decision: 'approved' | 'denied' | 'answered' | 'cancelled',
): 'aprobada' | 'denegada' | 'respondida' | 'cancelada' {
  if (decision === 'approved') return 'aprobada'
  if (decision === 'denied') return 'denegada'
  if (decision === 'answered') return 'respondida'
  return 'cancelada'
}

function esEventoTerminal(evento: ChatEvent): boolean {
  return evento.t === 'turno-completo' || evento.t === 'error'
}

/**
 * Un chat: conduce al agente turno a turno, publica eventos y estados, y
 * persiste cada evento ANTES de emitirlo. El lock `#corriendo` es la guarda
 * de Crystal: un doble envío no puede lanzar dos turnos.
 */
export class ChatSession {
  readonly id: string

  #opciones: ChatSessionOptions
  #info: ChatInfo
  #corriendo = false
  #cerrando = false
  #cerrado = false
  /** Cambia sincrónicamente antes de abortar; stop/delete ganan hasta el instante del efecto. */
  #cancelEpoch = 0
  #cancelReason = 'el usuario detuvo el turno'
  #abort: AbortController | null = null
  #aprobaciones = new Map<string, AprobacionPendiente>()
  /** herramientaId → cómo se resolvió: reescribe el resultado que llegue después. */
  #denegadas = new Map<string, { razon: string; esRespuesta: boolean }>()
  /** AskUserQuestion puede repetir la respuesta dentro de tool_result. */
  #herramientasDePregunta = new Set<string>()
  #eventoListeners = new Set<(evento: ChatEvent, seq: number | null) => void>()
  #cambioListeners = new Set<() => void>()
  #ultimaEscritura: Promise<void> = Promise.resolve()
  /** Finalización real del iterador del runtime; borrar no puede adelantarse. */
  #turnoActual: Promise<void> | null = null
  #abortWatchdog: ReturnType<typeof setTimeout> | null = null
  #turnBudget: TurnBudget | null = null
  /** Solo vive durante el turno; jamás se serializa ni se comparte con logs. */
  #privateTurnValues: ExactValueRedactor | null = null

  constructor(opciones: ChatSessionOptions) {
    const maxTurnDurationMs = opciones.maxTurnDurationMs ?? DEFAULT_MAX_TURN_DURATION_MS
    if (!Number.isSafeInteger(maxTurnDurationMs) || maxTurnDurationMs < 1_000) {
      throw new Error('maxTurnDurationMs debe ser un entero de al menos 1000 ms')
    }
    const abortGraceMs = opciones.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS
    if (!Number.isSafeInteger(abortGraceMs) || abortGraceMs < 100) {
      throw new Error('abortGraceMs debe ser un entero de al menos 100 ms')
    }
    opciones.maxTurnDurationMs = maxTurnDurationMs
    opciones.abortGraceMs = abortGraceMs
    for (const [name, value, minimum] of [
      ['maxTurnDurableEvents', opciones.maxTurnDurableEvents ?? DEFAULT_MAX_TURN_DURABLE_EVENTS, 1],
      ['maxTurnDurableBytes', opciones.maxTurnDurableBytes ?? DEFAULT_MAX_TURN_DURABLE_BYTES, 1_024],
      ['maxTurnStreamingEvents', opciones.maxTurnStreamingEvents ?? DEFAULT_MAX_TURN_STREAMING_EVENTS, 1],
      ['maxTurnStreamingBytes', opciones.maxTurnStreamingBytes ?? DEFAULT_MAX_TURN_STREAMING_BYTES, 1_024],
    ] as const) {
      if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`${name} debe ser un entero >= ${minimum}`)
      opciones[name] = value
    }
    if (opciones.profile === 'managed-safe') {
      if (opciones.worktree === null || opciones.worktree.path !== opciones.cwd) {
        throw new Error('managed-safe requiere un binding de worktree que coincida con cwd')
      }
    } else if (opciones.worktree !== null || opciones.sourceCwd !== opciones.cwd) {
      throw new Error('native-compat debe usar sourceCwd directamente y no puede declarar un worktree gestionado')
    }
    this.id = opciones.id ?? randomBytes(8).toString('hex')
    this.#opciones = opciones
    const ahora = Date.now()
    this.#info = {
      id: this.id,
      runtimeId: opciones.runtimeId,
      profile: opciones.profile,
      sourceCwd: opciones.sourceCwd,
      cwd: opciones.cwd,
      worktree: opciones.worktree,
      titulo: 'Chat nuevo',
      name: null,
      ultimoMensaje: '',
      estado: 'waiting',
      createdAt: ahora,
      ultimaActividad: ahora,
      sessionId: null,
    }
  }

  info(): ChatInfo {
    return { ...this.#info }
  }

  isRunning(): boolean {
    return this.#corriendo
  }

  /** Reconstruye un chat persistido sin relanzar nada. */
  hidratar(info: ChatInfo): void {
    if (
      info.id !== this.id ||
      info.runtimeId !== this.#opciones.runtimeId ||
      info.profile !== this.#opciones.profile ||
      info.cwd !== this.#opciones.cwd ||
      info.sourceCwd !== this.#opciones.sourceCwd
    ) {
      throw new Error(`el binding persistido del chat ${this.id} no coincide con su sesión`)
    }
    // Un proceso reiniciado no puede asegurar que el turno anterior siga
    // vivo. Nunca se revive un estado working/approval fantasma.
    this.#info = { ...info, estado: 'waiting' }
  }

  onEvento(callback: (evento: ChatEvent, seq: number | null) => void): () => void {
    this.#eventoListeners.add(callback)
    return () => this.#eventoListeners.delete(callback)
  }

  onCambio(callback: () => void): () => void {
    this.#cambioListeners.add(callback)
    return () => this.#cambioListeners.delete(callback)
  }

  transcript(): Promise<ChatEvent[]> {
    return this.#opciones.store.leer(this.id)
  }

  transcriptPage(afterSeq = 0, limit?: number): Promise<TranscriptPage> {
    return limit === undefined
      ? this.#opciones.store.leerPagina(this.id, afterSeq)
      : this.#opciones.store.leerPagina(this.id, afterSeq, limit)
  }

  transcriptTail(limit?: number): Promise<TranscriptTailPage> {
    return limit === undefined ? this.#opciones.store.leerTail(this.id) : this.#opciones.store.leerTail(this.id, limit)
  }

  transcriptBefore(beforeSeq: number, limit?: number): Promise<BackwardTranscriptPage> {
    return limit === undefined
      ? this.#opciones.store.leerPaginaAnterior(this.id, beforeSeq)
      : this.#opciones.store.leerPaginaAnterior(this.id, beforeSeq, limit)
  }

  renombrar(name: string | null): void {
    if (this.#cerrando || this.#cerrado) return
    this.#info.name = name
    this.#tocar()
  }

  detener(): void {
    this.#cancelarTurno('el usuario detuvo el turno')
  }

  /** Cierre terminal: bloquea eventos futuros, aborta y drena persistencia. */
  async cerrar(): Promise<void> {
    if (!this.#cerrando && !this.#cerrado) {
      this.#cerrando = true
      this.#marcarCancelacion('el chat fue eliminado')
      this.#abort?.abort()
      this.#armarWatchdogDeAbort()
      await Promise.all(
        [...this.#aprobaciones.keys()].map((id) =>
          this.#resolverSolicitud(id, { permitir: false, razon: 'el chat fue eliminado' }, 'cancelled', false),
        ),
      )
    }

    // Abortar es una señal, no la confirmación de que el runtime terminó. Un
    // DELETE solo puede ocurrir cuando su iterador ya no puede producir más
    // efectos o eventos para este chat. Esto también hace el cierre idempotente
    // para llamadas concurrentes.
    await this.#turnoActual
    await this.#ultimaEscritura
    await this.#opciones.store.drenar()
    this.#cerrado = true
    this.#eventoListeners.clear()
    this.#cambioListeners.clear()
  }

  async responder(aprobacionId: string, respuesta: RespuestaAprobacion): Promise<boolean> {
    if (this.#cerrando || this.#cerrado) return false
    const pending = this.#aprobaciones.get(aprobacionId)
    if (pending === undefined) return false
    if (pending.esPregunta !== (respuesta.esRespuesta === true)) return false
    if (pending.comandoNoMostrable !== null) return false
    const decision = respuesta.esRespuesta === true ? 'answered' : respuesta.permitir ? 'approved' : 'denied'
    return this.#resolverSolicitud(aprobacionId, respuesta, decision, true)
  }

  async #resolverSolicitud(
    aprobacionId: string,
    respuesta: RespuestaAprobacion,
    decision: 'approved' | 'denied' | 'answered' | 'cancelled',
    emitirResolucion: boolean,
  ): Promise<boolean> {
    const pending = this.#aprobaciones.get(aprobacionId)
    if (pending === undefined) return false
    if (pending.decisionPromise !== undefined) {
      // Stop/delete no compiten como otra decisión: cambian el epoch y la
      // operación ya en vuelo se revoca antes del efecto. Dos respuestas de
      // UI sí deben coincidir exactamente; nunca se le confirma un «denegar»
      // a una ventana si otra ya estaba aprobando.
      if (decision === 'cancelled') return pending.decisionPromise
      const previous = pending.decisionSolicitada
      if (previous?.decision === decision && mismaRespuesta(previous.respuesta, respuesta)) {
        return pending.decisionPromise
      }
      return false
    }

    const epoch = this.#cancelEpoch
    const task = this.#resolverSolicitudDurable(aprobacionId, pending, respuesta, decision, emitirResolucion, epoch)
    pending.decisionSolicitada = { decision, respuesta }
    pending.decisionPromise = task
    return task
  }

  async #resolverSolicitudDurable(
    aprobacionId: string,
    pending: AprobacionPendiente,
    respuesta: RespuestaAprobacion,
    decision: 'approved' | 'denied' | 'answered' | 'cancelled',
    emitirResolucion: boolean,
    epoch: number,
  ): Promise<boolean> {
    let finalResponse = respuesta
    let finalDecision = decision
    const wasCancelled = (): boolean =>
      this.#cerrando || this.#cerrado || this.#cancelEpoch !== epoch || finalDecision === 'cancelled'
    const cancellationResponse = (): RespuestaAprobacion => ({
      permitir: false,
      razon: this.#cancelReason,
    })

    const agentProjection = pending.agentProjection
    if (agentProjection !== undefined) {
      return this.#resolverSolicitudAgentDurable(
        aprobacionId,
        pending,
        agentProjection,
        respuesta,
        decision,
        emitirResolucion,
        epoch,
      )
    }

    try {
      const initialResolution = {
        t: 'solicitud-resuelta' as const,
        id: aprobacionId,
        resultado: resultadoSolicitud(decision),
      }
      const result = await this.#encolarEscritura(() =>
        this.#opciones.store.resolverAprobacion(
          aprobacionId,
          this.id,
          decision,
          {
            approvalId: aprobacionId,
            decision,
            herramientaId: pending.herramientaId,
            alcance: pending.alcance,
            // Las respuestas (especialmente las secretas) viajan al runtime pero
            // nunca se duplican en la tabla de auditoría.
            razon:
              respuesta.esRespuesta === true
                ? undefined
                : respuesta.permitir
                  ? undefined
                  : redactSensitiveText(respuesta.razon),
          },
          initialResolution,
        ),
      )
      if (!result.accepted || result.eventSeq === null) {
        pending.decisionPromise = undefined
        pending.decisionSolicitada = undefined
        return false
      }
      await this.#persistirEstadoTrasSolicitud(aprobacionId)
      if (emitirResolucion && !this.#cerrando && !this.#cerrado) {
        this.#publicarResolucionPersistida(pending, initialResolution, result.eventSeq)
      }

      // Si stop/delete entró mientras SQLite decidía, revoca la decisión
      // durable antes de entregar nada al runtime.
      if (wasCancelled() && finalDecision !== 'cancelled') {
        finalDecision = 'cancelled'
        finalResponse = cancellationResponse()
        const cancelledResolution = {
          t: 'solicitud-resuelta' as const,
          id: aprobacionId,
          resultado: 'cancelada' as const,
        }
        const cancelSeq = await this.#encolarEscritura(() =>
          this.#opciones.store.cancelarAprobacionAntesDelEfecto(
            aprobacionId,
            this.id,
            this.#cancelReason,
            cancelledResolution,
          ),
        )
        await this.#persistirEstadoTrasSolicitud(aprobacionId)
        if (emitirResolucion && cancelSeq !== null && !this.#cerrando && !this.#cerrado) {
          this.#publicarResolucionPersistida(pending, cancelledResolution, cancelSeq)
        }
      }
      this.#entregarSolicitud(aprobacionId, pending, finalResponse)
      return true
    } catch (error) {
      if (wasCancelled()) {
        // La auditoría no puede convertir un fallo de disco en un permiso ni
        // dejar al runtime bloqueado para siempre durante DELETE. Se falla
        // cerrado en memoria y el daemon superior podrá fatalizar/recuperar.
        const fatalError = error instanceof Error ? error : new Error(String(error))
        console.error(`termd: fallo durable al cancelar la aprobación ${aprobacionId}: ${fatalError.message}`)
        this.#entregarSolicitud(aprobacionId, pending, cancellationResponse())
        this.#opciones.onFatal?.(fatalError)
        return true
      }
      pending.decisionPromise = undefined
      pending.decisionSolicitada = undefined
      throw error
    }
  }

  async #resolverSolicitudAgentDurable(
    aprobacionId: string,
    pending: AprobacionPendiente,
    projection: AgentTurnProjection,
    respuesta: RespuestaAprobacion,
    decision: 'approved' | 'denied' | 'answered' | 'cancelled',
    emitirResolucion: boolean,
    epoch: number,
  ): Promise<boolean> {
    let finalResponse = respuesta
    let finalDecision = decision
    const wasCancelled = (): boolean =>
      this.#cerrando || this.#cerrado || this.#cancelEpoch !== epoch || finalDecision === 'cancelled'
    const cancellationResponse = (): RespuestaAprobacion => ({ permitir: false, razon: this.#cancelReason })

    try {
      const initialResolution = {
        t: 'solicitud-resuelta' as const,
        id: aprobacionId,
        resultado: resultadoSolicitud(decision),
      }
      const initialApplied = await this.#aplicarMutacionAgent(
        projection.resolveApproval(
          aprobacionId,
          decision,
          initialResolution,
          decision === 'cancelled' ? this.#cancelReason : undefined,
        ),
        false,
      )
      await this.#persistirEstadoTrasSolicitud(aprobacionId)
      if (emitirResolucion && !this.#cerrando && !this.#cerrado && initialApplied.legacyEventSeq !== null) {
        this.#publicarResolucionPersistida(pending, initialResolution, initialApplied.legacyEventSeq)
      }

      // La decisión UI nunca cruza la frontera de efecto si stop/delete ganó
      // mientras SQLite la confirmaba: una segunda mutación durable la revoca.
      if (wasCancelled() && finalDecision !== 'cancelled') {
        finalDecision = 'cancelled'
        finalResponse = cancellationResponse()
        const cancelledResolution = {
          t: 'solicitud-resuelta' as const,
          id: aprobacionId,
          resultado: 'cancelada' as const,
        }
        const cancelledApplied = await this.#aplicarMutacionAgent(
          projection.resolveApproval(aprobacionId, 'cancelled', cancelledResolution, this.#cancelReason),
          false,
        )
        await this.#persistirEstadoTrasSolicitud(aprobacionId)
        if (emitirResolucion && !this.#cerrando && !this.#cerrado && cancelledApplied.legacyEventSeq !== null) {
          this.#publicarResolucionPersistida(pending, cancelledResolution, cancelledApplied.legacyEventSeq)
        }
      }
      this.#entregarSolicitud(aprobacionId, pending, finalResponse)
      return true
    } catch (error) {
      if (wasCancelled()) {
        const fatalError = error instanceof Error ? error : new Error(String(error))
        console.error(`termd: fallo durable al cancelar la aprobación Agent ${aprobacionId}: ${fatalError.message}`)
        this.#entregarSolicitud(aprobacionId, pending, cancellationResponse())
        this.#opciones.onFatal?.(fatalError)
        return true
      }
      pending.decisionPromise = undefined
      pending.decisionSolicitada = undefined
      throw error
    }
  }

  /**
   * Un runtime puede iniciar una solicitud sin esperarla y terminar en el
   * mismo tick. La frontera terminal revoca primero el epoch, persiste cada
   * cancelación y solo después libera las Promises que conserva el runtime.
   */
  async #cancelarSolicitudesPendientes(reason: string, emitirResolucion: boolean): Promise<void> {
    const ids = [...this.#aprobaciones.keys()]
    if (ids.length === 0) return
    this.#marcarCancelacion(reason)

    const results = await Promise.all(
      ids.map(async (id) => ({
        id,
        resolved: await this.#resolverSolicitud(id, { permitir: false, razon: reason }, 'cancelled', emitirResolucion),
      })),
    )
    for (const { id, resolved } of results) {
      if (resolved || !this.#aprobaciones.has(id)) continue
      const pending = this.#aprobaciones.get(id)
      if (pending === undefined) continue
      // Se intentó persistir primero. Si el store rechaza una cancelación de
      // una solicitud que el host aún considera viva, se falla cerrado para
      // no dejar ni el efecto ni el proceso del runtime bloqueados.
      const fatalError = new Error(`no se pudo cancelar durablemente la solicitud pendiente ${id}`)
      console.error(`termd: ${fatalError.message}`)
      this.#entregarSolicitud(id, pending, { permitir: false, razon: reason })
      this.#opciones.onFatal?.(fatalError)
    }
  }

  #entregarSolicitud(aprobacionId: string, pending: AprobacionPendiente, respuesta: RespuestaAprobacion): void {
    if (respuesta.esRespuesta === true && pending.respuestaSecreta) {
      // Debe ocurrir antes de resolver la Promise del runtime: así ningún
      // evento producido inmediatamente después puede adelantarse al redactor.
      this.#privateTurnValues?.add(respuesta.respuesta)
    }
    this.#aprobaciones.delete(aprobacionId)
    if (respuesta.esRespuesta === true) {
      this.#denegadas.set(pending.herramientaId, {
        // Incluso una pregunta no marcada como secreta puede recibir tokens,
        // rutas privadas u otros datos inesperados. La respuesta solo vive en
        // la promesa entregada al runtime; el transcript conserva un marcador.
        razon: pending.respuestaSecreta ? 'respuesta privada proporcionada' : 'respuesta proporcionada',
        esRespuesta: true,
      })
    } else if (!respuesta.permitir) {
      this.#denegadas.set(pending.herramientaId, { razon: respuesta.razon, esRespuesta: false })
    }
    this.#info.estado = this.#aprobaciones.size > 0 ? 'needs-approval' : this.#corriendo ? 'working' : 'waiting'
    this.#tocar()
    pending.resolver(respuesta)
  }

  /**
   * La decisión durable puede liberar un efecto. Antes de resolver la Promise
   * del provider, el índice del chat debe reflejar que esta solicitud ya no
   * está pendiente; así un crash no revive una tarjeta irresoluble.
   */
  async #persistirEstadoTrasSolicitud(aprobacionId: string): Promise<void> {
    const remaining = this.#aprobaciones.size - (this.#aprobaciones.has(aprobacionId) ? 1 : 0)
    this.#info.estado = remaining > 0 ? 'needs-approval' : this.#corriendo ? 'working' : 'waiting'
    this.#info.ultimaActividad = Date.now()
    const snapshot = this.info()
    await this.#encolarEscritura(() => this.#opciones.store.guardarInfo(snapshot))
  }

  /**
   * El commit de una decisión y el guardado auxiliar de ChatInfo son dos
   * operaciones ordenadas. Si la segunda falla, el retry recupera el mismo seq
   * durable y debe publicar la resolución que nunca llegó a los listeners. Si
   * el fallo ocurrió después de publicar, el seq memorizado evita duplicarla.
   */
  #publicarResolucionPersistida(
    pending: AprobacionPendiente,
    evento: Extract<ChatEvent, { t: 'solicitud-resuelta' }>,
    seq: number,
  ): void {
    if (pending.publishedResolutionSeq === seq) return
    pending.publishedResolutionSeq = seq
    this.#publicarEventoPersistido(evento, seq)
  }

  #marcarCancelacion(reason: string): void {
    this.#cancelEpoch++
    this.#cancelReason = reason
  }

  /** Punto de entrada de un evento que nace fuera del turno (pruebas y replays). */
  async observarResultado(evento: ChatEvent): Promise<void> {
    if (this.#cerrando || this.#cerrado) return
    await this.#emitir(evento)
  }

  /**
   * Confirma únicamente la aceptación durable del prompt. El turno continúa
   * en segundo plano: bloquear este Promise hasta el terminal haría que el
   * renderer confundiera "recibido" con "terminado" y deshabilitaría la UI
   * durante toda la ejecución.
   */
  iniciar(texto: string): Promise<void> {
    if (this.#cerrando || this.#cerrado) return Promise.reject(new Error('el chat está cerrado'))
    if (texto.trim() === '') return Promise.reject(new Error('el mensaje está vacío'))
    if (this.#corriendo) return Promise.reject(new Error('el chat ya está ejecutando un turno'))

    return new Promise<void>((resolve, reject) => {
      let settled = false
      const accept = () => {
        if (settled) return
        settled = true
        resolve()
      }
      const rejectBeforeAcceptance = (error: unknown) => {
        if (settled) return
        settled = true
        reject(error instanceof Error ? error : new Error(String(error)))
      }
      void this.#ejecutar(texto, { accept, reject: rejectBeforeAcceptance }).then(() => {
        if (!settled) rejectBeforeAcceptance(new Error('el turno terminó sin aceptar el mensaje'))
      }, rejectBeforeAcceptance)
    })
  }

  enviar(texto: string): Promise<void> {
    return this.#ejecutar(texto)
  }

  async #ejecutar(texto: string, acceptance?: { accept: () => void; reject: (error: unknown) => void }): Promise<void> {
    if (this.#cerrando || this.#cerrado) return
    // Un chat recién creado nace vacío: sin prompt no hay turno que lanzar.
    if (texto.trim() === '') {
      this.#tocar()
      return
    }
    // Lock: un doble envío no lanza dos turnos (práctica Crystal).
    if (this.#corriendo) return
    this.#corriendo = true
    let resolveTurno: () => void = () => undefined
    const turnoPromise = new Promise<void>((resolve) => {
      resolveTurno = resolve
    })
    this.#turnoActual = turnoPromise
    this.#turnBudget = { durableEvents: 0, durableBytes: 0, streamingEvents: 0, streamingBytes: 0 }
    this.#privateTurnValues = createExactValueRedactor()
    const agentDriver = this.#opciones.agentTurn
    let agentProjection: AgentTurnProjection | null = null
    const turnAbort = new AbortController()
    const turnEpoch = this.#cancelEpoch
    this.#abort = turnAbort
    let timedOut = false
    let terminalDurable = false
    let turnFinalizationError: Error | null = null
    let ultimaEmisionDelTurno: Promise<void> = Promise.resolve()
    const emitirEventoDelTurno = (evento: ChatEvent): Promise<boolean> => {
      // También serializa callbacks de aprobación concurrentes: el chequeo y
      // el commit del primer terminal forman una única frontera ordenada.
      const resultado = ultimaEmisionDelTurno.then(async () => {
        if (terminalDurable) return false
        if (esEventoTerminal(evento)) {
          const reason =
            turnAbort.signal.aborted || this.#cancelEpoch !== turnEpoch
              ? this.#cancelReason
              : TURN_PENDING_REQUESTS_CANCEL_MESSAGE
          await this.#cancelarSolicitudesPendientes(reason, true)
          this.#info.estado = 'waiting'
        }
        await this.#emitir(evento)
        if (esEventoTerminal(evento)) terminalDurable = true
        return true
      })
      ultimaEmisionDelTurno = resultado.then(
        () => undefined,
        () => undefined,
      )
      return resultado
    }
    const emitirResultadoAgent = (projection: AgentTurnProjection, result: AgentProjectionResult): Promise<boolean> => {
      const resultado = ultimaEmisionDelTurno.then(async () => {
        if (terminalDurable) return false
        if (result.terminal) {
          const reason =
            turnAbort.signal.aborted || this.#cancelEpoch !== turnEpoch
              ? this.#cancelReason
              : TURN_PENDING_REQUESTS_CANCEL_MESSAGE
          await this.#cancelarSolicitudesPendientes(reason, true)
          this.#info.estado = 'waiting'
        }
        if (result.bindThread !== undefined) {
          const binding = result.bindThread
          const durableThread = await this.#encolarEscritura(() => this.#opciones.store.leerAgentThread(this.id))
          if (durableThread === null || durableThread.id !== projection.thread.threadId) {
            throw new Error(`el AgentThread ${projection.thread.threadId} desapareció antes de vincular el provider`)
          }
          await this.#encolarEscritura(() =>
            this.#opciones.store.bindNativeThread(
              this.id,
              projection.thread.threadId,
              binding.nativeThreadId,
              binding.modelId,
              Math.max(Date.now(), durableThread.updatedAt),
            ),
          )
          await this.#emitir({ t: 'sesion-agente', sessionId: binding.nativeThreadId })
        }
        for (const mutation of result.mutations) await this.#aplicarMutacionAgent(mutation, true, !result.terminal)
        for (const evento of result.ephemeralEvents) this.#publicarEventoEfimeroAgent(evento)
        if (result.terminal) terminalDurable = true
        return true
      })
      ultimaEmisionDelTurno = resultado.then(
        () => undefined,
        () => undefined,
      )
      return resultado
    }
    const turnTimer = setTimeout(() => {
      timedOut = true
      this.#cancelarTurno(TURN_TIMEOUT_MESSAGE)
    }, this.#opciones.maxTurnDurationMs)
    turnTimer.unref?.()
    if (this.#info.titulo === 'Chat nuevo') this.#info.titulo = tituloDesde(texto)
    // El estado cambia con el lock, en el mismo tick: un observador nunca ve
    // un chat corriendo que se declara en espera.
    this.#info.estado = 'working'
    this.#tocar()

    let turnTemp: ManagedTurnTemp | undefined
    try {
      // El mensaje pertenece al usuario, no al preflight ni al provider. Se
      // persiste primero para que un fallo de seguridad/runtime quede
      // auditable dentro del chat y el composer pueda limpiar solo después de
      // esta frontera autoritativa.
      if (agentDriver === undefined) {
        await emitirEventoDelTurno({ t: 'turno-usuario', texto })
      } else {
        const thread = await this.#encolarEscritura(() => this.#opciones.store.leerAgentThread(this.id))
        if (thread === null) throw new Error(`el chat ${this.id} no tiene AgentThread durable`)
        if (
          thread.id !== this.id ||
          thread.selection.runtimeId !== this.#opciones.runtimeId ||
          thread.selection.providerId !== agentDriver.providerId ||
          thread.status !== 'active'
        ) {
          throw new Error(`el AgentThread durable del chat ${this.id} no coincide con el runtime activo`)
        }
        agentProjection = new AgentTurnProjection(
          {
            threadId: thread.id,
            providerId: thread.selection.providerId,
            modelId: thread.selection.modelId,
            nativeThreadId: thread.nativeThreadId,
          },
          `turn-${randomBytes(16).toString('hex')}`,
        )
        for (const mutation of agentProjection.start(
          { t: 'turno-usuario', texto },
          this.#privateTurnValues ?? undefined,
        )) {
          await this.#aplicarMutacionAgent(mutation)
        }
      }
      acceptance?.accept()

      if (turnAbort.signal.aborted || this.#cancelEpoch !== turnEpoch) {
        throw new Error(this.#cancelReason)
      }

      const preflightFilesystem = await this.#opciones.beforeTurn?.()
      if (turnAbort.signal.aborted || this.#cancelEpoch !== turnEpoch) {
        throw new Error(this.#cancelReason)
      }
      if (this.#opciones.profile === 'managed-safe') {
        turnTemp = await createManagedTurnTemp(this.#opciones.env[MANAGED_TMP_ROOT_ENV], this.id)
      }
      if (turnAbort.signal.aborted || this.#cancelEpoch !== turnEpoch) {
        throw new Error(this.#cancelReason)
      }
      const managedFilesystem =
        turnTemp === undefined
          ? preflightFilesystem
          : {
              readOnlyRoots: [...(preflightFilesystem?.readOnlyRoots ?? [])],
              writeRoots: [...(preflightFilesystem?.writeRoots ?? []), turnTemp.path],
            }
      const turnEnvironment =
        turnTemp === undefined ? this.#opciones.env : { ...this.#opciones.env, [MANAGED_TMP_ROOT_ENV]: turnTemp.path }

      const pedirAprobacion: AgentTurnOptions['pedirAprobacion'] = async (peticion) => {
        const projection = agentProjection
        const alreadyCancelled =
          terminalDurable ||
          this.#cerrando ||
          this.#cerrado ||
          turnAbort.signal.aborted ||
          this.#cancelEpoch !== turnEpoch
        if (projection === null && alreadyCancelled) {
          return {
            permitir: false,
            razon: terminalDurable
              ? TURN_ALREADY_TERMINAL_MESSAGE
              : this.#cerrando || this.#cerrado
                ? 'el chat fue eliminado'
                : this.#cancelReason,
          }
        }

        // El ID público pertenece al host, no al runtime. Los IDs RPC se
        // reinician por conexión y no pueden autorizar otra acción.
        const publicId = randomBytes(16).toString('hex')
        let resolveResponse: (respuesta: RespuestaAprobacion) => void = () => undefined
        const response = new Promise<RespuestaAprobacion>((resolve) => {
          resolveResponse = resolve
        })
        const comandoNoMostrable =
          peticion.comandoNoMostrable ??
          (peticion.contexto.comando === null
            ? null
            : comandoParaAprobar(peticion.contexto.comando, this.#privateTurnValues ?? undefined).motivo)
        this.#aprobaciones.set(publicId, {
          herramientaId: peticion.herramientaId,
          alcance: peticion.alcance ?? 'once',
          esPregunta: peticion.esPregunta,
          respuestaSecreta: peticion.respuestaSecreta === true,
          comandoNoMostrable,
          ...(projection === null ? {} : { agentProjection: projection }),
          resolver: resolveResponse,
        })
        const solicitud = durableChatEventSchema.parse(
          sanitizeChatEvent(
            peticion.esPregunta
              ? {
                  t: 'pide-respuesta',
                  id: publicId,
                  pregunta: peticion.titulo,
                  opciones: peticion.opciones,
                  secreta: peticion.respuestaSecreta === true,
                }
              : {
                  t: 'pide-aprobacion',
                  id: publicId,
                  herramientaId: peticion.herramientaId,
                  titulo: peticion.titulo,
                  descripcion: peticion.descripcion,
                  detalle: peticion.detalle,
                  contexto: peticion.contexto,
                  alcance: peticion.alcance ?? 'once',
                },
          ),
        )
        if (solicitud.t !== 'pide-aprobacion' && solicitud.t !== 'pide-respuesta') {
          throw new Error('la solicitud sanitizada perdió su tipo durable')
        }
        let requestPersisted = false
        try {
          if (projection === null) {
            await this.#encolarEscritura(() => this.#opciones.store.registrarAprobacion(publicId, this.id, solicitud))
            requestPersisted = true
            if (alreadyCancelled || terminalDurable || turnAbort.signal.aborted || this.#cancelEpoch !== turnEpoch) {
              await this.#resolverSolicitud(
                publicId,
                {
                  permitir: false,
                  razon: terminalDurable ? TURN_ALREADY_TERMINAL_MESSAGE : this.#cancelReason,
                },
                'cancelled',
                true,
              )
              return response
            }
            this.#info.estado = 'needs-approval'
            const solicitudEmitida = await emitirEventoDelTurno(solicitud)
            if (!solicitudEmitida) {
              await this.#resolverSolicitud(
                publicId,
                { permitir: false, razon: TURN_ALREADY_TERMINAL_MESSAGE },
                'cancelled',
                true,
              )
              return response
            }
            if (turnAbort.signal.aborted || this.#cancelEpoch !== turnEpoch) {
              await this.#resolverSolicitud(publicId, { permitir: false, razon: this.#cancelReason }, 'cancelled', true)
            }
          } else {
            const applied = await this.#aplicarMutacionAgent(
              projection.claimApproval(peticion.id, publicId, solicitud, this.#privateTurnValues ?? undefined),
              false,
            )
            requestPersisted = true
            if (alreadyCancelled || terminalDurable || turnAbort.signal.aborted || this.#cancelEpoch !== turnEpoch) {
              await this.#resolverSolicitud(
                publicId,
                {
                  permitir: false,
                  razon: terminalDurable ? TURN_ALREADY_TERMINAL_MESSAGE : this.#cancelReason,
                },
                'cancelled',
                true,
              )
              return response
            }
            this.#info.estado = 'needs-approval'
            if (applied.legacyEventSeq !== null && !applied.replayed) {
              this.#publicarEventoPersistido(solicitud, applied.legacyEventSeq)
            }
            if (turnAbort.signal.aborted || this.#cancelEpoch !== turnEpoch) {
              await this.#resolverSolicitud(publicId, { permitir: false, razon: this.#cancelReason }, 'cancelled', true)
            }
          }
          if (comandoNoMostrable !== null) {
            await this.#resolverSolicitud(publicId, { permitir: false, razon: comandoNoMostrable }, 'denied', true)
          }
        } catch (error) {
          if (requestPersisted && this.#aprobaciones.has(publicId)) {
            try {
              await this.#resolverSolicitud(
                publicId,
                { permitir: false, razon: 'la solicitud no pudo exponerse de forma segura' },
                'cancelled',
                true,
              )
            } catch (cancellationError) {
              this.#opciones.onFatal?.(
                cancellationError instanceof Error ? cancellationError : new Error(String(cancellationError)),
              )
            }
          }
          this.#aprobaciones.delete(publicId)
          this.#info.estado = this.#aprobaciones.size > 0 ? 'needs-approval' : 'working'
          throw error
        }
        return response
      }

      const turnOptions = {
        prompt: texto,
        cwd: this.#opciones.cwd,
        resume: agentProjection?.thread.nativeThreadId ?? this.#info.sessionId,
        env: turnEnvironment,
        profile: this.#opciones.profile,
        ...(managedFilesystem === undefined ? {} : { managedFilesystem }),
        abort: turnAbort.signal,
        pedirAprobacion,
      }

      if (!turnAbort.signal.aborted && this.#cancelEpoch === turnEpoch) {
        if (agentDriver === undefined || agentProjection === null) {
          const flujo = this.#opciones.adapter.ejecutarTurno(turnOptions)
          for await (const evento of flujo) {
            if (turnAbort.signal.aborted || this.#cancelEpoch !== turnEpoch) break
            await emitirEventoDelTurno(evento)
            if (esEventoTerminal(evento) && terminalDurable) break
          }
        } else {
          const flujo = agentDriver.ejecutarTurno({
            ...turnOptions,
            thread: agentProjection.thread,
            turnId: agentProjection.turnId,
          })
          for await (const signal of flujo) {
            if (turnAbort.signal.aborted || this.#cancelEpoch !== turnEpoch) break
            if (signal.type === 'item.delta') this.#cobrarDeltaAgent(signal)
            const result = agentProjection.accept(signal, this.#privateTurnValues ?? undefined)
            await emitirResultadoAgent(agentProjection, result)
            if (result.terminal && terminalDurable) break
          }
        }
      }
      if (!terminalDurable) {
        const message = timedOut
          ? TURN_TIMEOUT_MESSAGE
          : turnAbort.signal.aborted || this.#cancelEpoch !== turnEpoch
            ? this.#cancelReason
            : TURN_MISSING_TERMINAL_MESSAGE
        if (agentProjection === null) {
          await emitirEventoDelTurno({ t: 'error', mensaje: message })
        } else {
          await emitirResultadoAgent(
            agentProjection,
            agentProjection.syntheticTerminal(
              turnAbort.signal.aborted || this.#cancelEpoch !== turnEpoch ? 'interrupted' : 'failed',
              message,
              this.#privateTurnValues ?? undefined,
            ),
          )
        }
      }
    } catch (error) {
      acceptance?.reject(error)
      if (error instanceof TurnBudgetExceededError) {
        turnAbort.abort()
        this.#armarWatchdogDeAbort()
        // El error terminal debe quedar durable aunque el evento que agotó
        // la cuota no se haya persistido.
        this.#turnBudget = null
      }
      const message = timedOut ? TURN_TIMEOUT_MESSAGE : error instanceof Error ? error.message : String(error)
      if (agentProjection === null) {
        await emitirEventoDelTurno({ t: 'error', mensaje: message })
      } else if (!terminalDurable) {
        const synthetic = agentProjection.syntheticTerminal(
          turnAbort.signal.aborted && !timedOut && !(error instanceof TurnBudgetExceededError)
            ? 'interrupted'
            : 'failed',
          message,
          this.#privateTurnValues ?? undefined,
        )
        if (synthetic.mutations.length === 0) {
          const fatalError = new Error('falló el commit del terminal Agent después de aceptar su señal', {
            cause: error,
          })
          this.#opciones.onFatal?.(fatalError)
          throw fatalError
        }
        try {
          await emitirResultadoAgent(agentProjection, synthetic)
        } catch (terminalError) {
          const fatalError = new Error('no se pudo persistir el terminal Agent de recuperación', {
            cause: terminalError,
          })
          this.#opciones.onFatal?.(fatalError)
          throw fatalError
        }
      }
    } finally {
      clearTimeout(turnTimer)
      this.#limpiarWatchdogDeAbort()
      if (turnTemp !== undefined) {
        try {
          await removeManagedTurnTemp(turnTemp)
        } catch (error) {
          const fatalError = new Error(
            `no se pudo eliminar el TMPDIR privado del turno: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          )
          console.error(`termd: ${fatalError.message}`)
          this.#opciones.onFatal?.(fatalError)
          try {
            await emitirEventoDelTurno({ t: 'error', mensaje: fatalError.message })
          } catch {
            // El callback fatal es la fuente de verdad si la auditoría o el
            // almacenamiento también fallan durante esta limpieza terminal.
          }
        }
      }
      this.#corriendo = false
      this.#abort = null
      this.#turnBudget = null
      this.#privateTurnValues?.clear()
      this.#privateTurnValues = null
      this.#info.estado = 'waiting'
      this.#info.ultimaActividad = Date.now()
      const finalSnapshot = this.info()
      try {
        // Esta escritura es parte del contrato de `enviar`: no puede quedar
        // fire-and-forget y reabrir SQLite después de `store.close()`.
        await this.#encolarEscritura(() => this.#opciones.store.guardarInfo(finalSnapshot))
      } catch (error) {
        turnFinalizationError = error instanceof Error ? error : new Error(String(error))
        console.error(
          `termd: no se pudo confirmar el estado final del chat ${this.id}: ${turnFinalizationError.message}`,
        )
        this.#opciones.onFatal?.(turnFinalizationError)
      }
      if (!this.#cerrando && !this.#cerrado) {
        for (const listener of this.#cambioListeners) listener()
      }
      resolveTurno()
      if (this.#turnoActual === turnoPromise) this.#turnoActual = null
    }
    if (turnFinalizationError !== null) throw turnFinalizationError
  }

  #cancelarTurno(reason: string): void {
    this.#marcarCancelacion(reason)
    this.#abort?.abort()
    this.#armarWatchdogDeAbort()
    for (const id of this.#aprobaciones.keys()) {
      void this.#resolverSolicitud(id, { permitir: false, razon: reason }, 'cancelled', true)
    }
  }

  #armarWatchdogDeAbort(): void {
    if (!this.#corriendo || this.#turnoActual === null || this.#abortWatchdog !== null) return
    const turno = this.#turnoActual
    this.#abortWatchdog = setTimeout(() => {
      this.#abortWatchdog = null
      if (!this.#corriendo || this.#turnoActual !== turno) return
      this.#opciones.onFatal?.(
        new Error(`el runtime ${this.#opciones.runtimeId} ignoró abort durante ${this.#opciones.abortGraceMs} ms`),
      )
    }, this.#opciones.abortGraceMs)
    this.#abortWatchdog.unref?.()
  }

  #limpiarWatchdogDeAbort(): void {
    if (this.#abortWatchdog === null) return
    clearTimeout(this.#abortWatchdog)
    this.#abortWatchdog = null
  }

  /** Persiste primero, emite después: el disco es la fuente de verdad. */
  async #emitir(evento: ChatEvent): Promise<void> {
    if (this.#cerrando || this.#cerrado) return
    const final = sanitizeChatEvent(this.#ajustar(evento), this.#privateTurnValues ?? undefined)
    this.#cobrarEvento(final)
    if (final.t === 'texto-parcial' || final.t === 'pensamiento') {
      // Un provider puede fragmentar la respuesta privada entre deltas. Tras
      // recibirla, se pausa el streaming del resto del turno y se conserva
      // únicamente la representación durable ya redactada.
      if ((this.#privateTurnValues?.size ?? 0) > 0) return
      for (const listener of this.#eventoListeners) listener(final, null)
      return
    }
    const seq = await this.#encolarEscritura(() =>
      final.t === 'sesion-agente'
        ? this.#opciones.store.anexarSesionAgente({ ...this.#info, sessionId: final.sessionId }, final)
        : this.#opciones.store.anexar(this.id, final),
    )
    if (this.#cerrando || this.#cerrado) return
    if (final.t === 'sesion-agente') this.#info.sessionId = final.sessionId
    if (final.t === 'texto-final') this.#info.ultimoMensaje = truncateChatPreview(final.texto)
    this.#publicarEventoPersistido(final, seq)
  }

  /** Confirma agregado Agent + proyección legacy en una única transacción. */
  async #aplicarMutacionAgent(
    mutation: AgentMutation,
    publicarLegacy = true,
    cobrarPresupuesto = true,
  ): Promise<AppliedAgentMutation> {
    const legacyEvent =
      mutation.legacyEvent === undefined
        ? undefined
        : durableChatEventSchema.parse(
            sanitizeChatEvent(this.#ajustar(mutation.legacyEvent), this.#privateTurnValues ?? undefined),
          )
    const prepared: AgentMutation = {
      ...mutation,
      ...(legacyEvent === undefined ? { legacyEvent: undefined } : { legacyEvent }),
    }
    // Una resolución/cancelación es cierre de una solicitud ya cobrada. Debe
    // permanecer disponible aunque el request haya consumido el último slot;
    // Store impide crear resoluciones sin request, así que este bypass sigue
    // acotado por el número de solicitudes admitidas.
    const reservation =
      cobrarPresupuesto && prepared.type !== 'approval.resolved' ? this.#reservarMutacionAgent(prepared) : null
    let applied: AppliedAgentMutation
    try {
      applied = await this.#encolarEscritura(() => this.#opciones.store.applyAgentMutation(prepared))
    } catch (error) {
      this.#liberarReservaDurable(reservation)
      throw error
    }
    if (applied.replayed) this.#liberarReservaDurable(reservation)
    if ((legacyEvent === undefined) !== (applied.legacyEventSeq === null)) {
      throw new Error(`AgentMutation ${mutation.mutationId} devolvió una proyección legacy incoherente`)
    }
    if (legacyEvent?.t === 'texto-final') this.#info.ultimoMensaje = truncateChatPreview(legacyEvent.texto)
    if (
      legacyEvent !== undefined &&
      applied.legacyEventSeq !== null &&
      !applied.replayed &&
      publicarLegacy &&
      !this.#cerrando &&
      !this.#cerrado
    ) {
      this.#publicarEventoPersistido(legacyEvent, applied.legacyEventSeq)
    }
    return applied
  }

  #publicarEventoEfimeroAgent(evento: ChatEvent): void {
    const final = sanitizeChatEvent(this.#ajustar(evento), this.#privateTurnValues ?? undefined)
    if (final.t !== 'texto-parcial' && final.t !== 'pensamiento') {
      throw new Error(`el stream Agent intentó publicar un ChatEvent durable como efímero: ${final.t}`)
    }
    if ((this.#privateTurnValues?.size ?? 0) > 0) return
    for (const listener of this.#eventoListeners) listener(final, null)
  }

  #cobrarDeltaAgent(signal: Extract<AgentProviderSignal, { type: 'item.delta' }>): void {
    const budget = this.#turnBudget
    if (budget === null) return
    const bytes = Buffer.byteLength(JSON.stringify(signal), 'utf8')
    const events = budget.streamingEvents + 1
    const totalBytes = budget.streamingBytes + bytes
    if (
      events > (this.#opciones.maxTurnStreamingEvents ?? DEFAULT_MAX_TURN_STREAMING_EVENTS) ||
      totalBytes > (this.#opciones.maxTurnStreamingBytes ?? DEFAULT_MAX_TURN_STREAMING_BYTES)
    ) {
      throw new TurnBudgetExceededError('streaming')
    }
    budget.streamingEvents = events
    budget.streamingBytes = totalBytes
  }

  #reservarMutacionAgent(mutation: AgentMutation): DurableBudgetReservation | null {
    const budget = this.#turnBudget
    if (budget === null) return null
    const bytes = Buffer.byteLength(JSON.stringify(mutation), 'utf8')
    const events = budget.durableEvents + 1
    const totalBytes = budget.durableBytes + bytes
    if (
      events > (this.#opciones.maxTurnDurableEvents ?? DEFAULT_MAX_TURN_DURABLE_EVENTS) ||
      totalBytes > (this.#opciones.maxTurnDurableBytes ?? DEFAULT_MAX_TURN_DURABLE_BYTES)
    ) {
      throw new TurnBudgetExceededError('durable')
    }
    budget.durableEvents = events
    budget.durableBytes = totalBytes
    return { budget, bytes }
  }

  #liberarReservaDurable(reservation: DurableBudgetReservation | null): void {
    if (reservation === null) return
    reservation.budget.durableEvents = Math.max(0, reservation.budget.durableEvents - 1)
    reservation.budget.durableBytes = Math.max(0, reservation.budget.durableBytes - reservation.bytes)
  }

  #cobrarEvento(evento: ChatEvent): void {
    const budget = this.#turnBudget
    if (budget === null) return
    const bytes = Buffer.byteLength(JSON.stringify(evento), 'utf8')
    if (evento.t === 'texto-parcial' || evento.t === 'pensamiento') {
      const events = budget.streamingEvents + 1
      const totalBytes = budget.streamingBytes + bytes
      if (
        events > (this.#opciones.maxTurnStreamingEvents ?? DEFAULT_MAX_TURN_STREAMING_EVENTS) ||
        totalBytes > (this.#opciones.maxTurnStreamingBytes ?? DEFAULT_MAX_TURN_STREAMING_BYTES)
      ) {
        throw new TurnBudgetExceededError('streaming')
      }
      budget.streamingEvents = events
      budget.streamingBytes = totalBytes
      return
    }
    const events = budget.durableEvents + 1
    const totalBytes = budget.durableBytes + bytes
    if (
      events > (this.#opciones.maxTurnDurableEvents ?? DEFAULT_MAX_TURN_DURABLE_EVENTS) ||
      totalBytes > (this.#opciones.maxTurnDurableBytes ?? DEFAULT_MAX_TURN_DURABLE_BYTES)
    ) {
      throw new TurnBudgetExceededError('durable')
    }
    budget.durableEvents = events
    budget.durableBytes = totalBytes
  }

  #publicarEventoPersistido(evento: ChatEvent, seq: number): void {
    if (this.#cerrado) return
    for (const listener of this.#eventoListeners) {
      try {
        listener(evento, seq)
      } catch (error) {
        // El evento ya es durable. Un consumidor roto no puede dejar una
        // aprobación confirmada esperando ni cambiar el resultado del efecto.
        console.warn(`termd: listener de evento falló después del commit: ${(error as Error).message}`)
      }
    }
    this.#tocar()
  }

  /** Una herramienta que el usuario denegó —o una pregunta que contestó— no
   *  reporta «fallo» anónimo. */
  #ajustar(evento: ChatEvent): ChatEvent {
    if (evento.t === 'uso-herramienta') {
      if (evento.nombre === 'AskUserQuestion') this.#herramientasDePregunta.add(evento.id)
      return evento
    }
    if (evento.t !== 'resultado-herramienta') return evento
    const esHerramientaDePregunta = this.#herramientasDePregunta.delete(evento.id)
    const resuelta = this.#denegadas.get(evento.id)
    if (resuelta !== undefined) this.#denegadas.delete(evento.id)
    if (resuelta === undefined && !esHerramientaDePregunta) return evento
    const esRespuesta = resuelta?.esRespuesta === true || esHerramientaDePregunta
    return {
      ...evento,
      estado: esRespuesta ? 'respondido' : 'denegado',
      razon: resuelta?.razon ?? 'respuesta proporcionada',
      ...(esRespuesta
        ? {
            resumen: 'respuesta proporcionada',
            detalle: 'contenido de la respuesta no persistido',
          }
        : {}),
    }
  }

  #tocar(): void {
    if (this.#cerrando || this.#cerrado) return
    this.#info.ultimaActividad = Date.now()
    const instantanea = this.info()
    // Encadenadas: dos guardados rápidos no pueden llegar al índice al revés.
    void this.#encolarEscritura(() => this.#opciones.store.guardarInfo(instantanea)).catch((error) => {
      console.warn(`termd: no se pudo guardar el chat ${this.id}: ${(error as Error).message}`)
    })
    for (const listener of this.#cambioListeners) listener()
  }

  #encolarEscritura<T>(write: () => Promise<T>): Promise<T> {
    const result = this.#ultimaEscritura.then(write)
    this.#ultimaEscritura = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}
