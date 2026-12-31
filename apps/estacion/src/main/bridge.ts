import { stat } from 'node:fs/promises'
import {
  app,
  ipcMain,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron'
import { DaemonClient, DaemonRequestError, type CreateOptions } from '@estacion/client'
import type { ExecutionProfile, SessionAttention, TrackedChangesConsent } from '@estacion/protocol'
import {
  type EstacionErrorPayload,
  MAX_TEXTO_TERMINAL,
  validarIpcDesdeRenderer,
  validarIpcHaciaRenderer,
} from '../shared/ipc-seguro.js'
import type { OrigenDeSesion } from './conectar-avisos.js'
import { leerRama } from './rama-git.js'

interface WindowBinding {
  window: BrowserWindow
  renderer: WebContents
  client: DaemonClient
}

interface PtyQueuedChunk {
  sequence: number
  data: Uint8Array
}

interface PtyFlowState {
  generation: number
  nextSequence: number
  retainedBytes: number
  queue: PtyQueuedChunk[]
  inFlight: PtyQueuedChunk | undefined
  awaitingSnapshotAck: boolean
  timer: ReturnType<typeof setTimeout> | undefined
}

export interface PtyRendererFlowOptions {
  maxQueueBytes?: number
  maxQueueChunks?: number
  writeTimeoutMs?: number
  maxChunkBytes?: number
}

export const MAX_RENDERER_PTY_QUEUE_BYTES = 4 * 1024 * 1024
export const MAX_RENDERER_PTY_QUEUE_CHUNKS = 256
export const RENDERER_PTY_WRITE_TIMEOUT_MS = 30_000

/**
 * Puerta de crédito entre el socket ya acotado y el parser asíncrono de
 * xterm. Solo mantiene un chunk main→renderer en vuelo; el siguiente no cruza
 * Electron hasta que `Terminal.write(..., callback)` lo confirme.
 */
export class PtyRendererFlow {
  #states = new Map<string, PtyFlowState>()
  #generations = new Map<string, number>()
  #maxQueueBytes: number
  #maxQueueChunks: number
  #writeTimeoutMs: number
  #maxChunkBytes: number

  constructor(
    private readonly send: (channel: string, ...args: unknown[]) => void,
    private readonly detachDaemon: (id: string) => void,
    options: PtyRendererFlowOptions = {},
  ) {
    this.#maxQueueBytes = options.maxQueueBytes ?? MAX_RENDERER_PTY_QUEUE_BYTES
    this.#maxQueueChunks = options.maxQueueChunks ?? MAX_RENDERER_PTY_QUEUE_CHUNKS
    this.#writeTimeoutMs = options.writeTimeoutMs ?? RENDERER_PTY_WRITE_TIMEOUT_MS
    this.#maxChunkBytes = options.maxChunkBytes ?? MAX_TEXTO_TERMINAL
    for (const [value, label] of [
      [this.#maxQueueBytes, 'maxQueueBytes'],
      [this.#maxQueueChunks, 'maxQueueChunks'],
      [this.#writeTimeoutMs, 'writeTimeoutMs'],
      [this.#maxChunkBytes, 'maxChunkBytes'],
    ] as const) {
      if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${label} debe ser un entero positivo`)
    }
  }

  beginAttach(id: string): number {
    this.#dropState(id)
    const generation = (this.#generations.get(id) ?? 0) + 1
    this.#generations.set(id, generation)
    const state: PtyFlowState = {
      generation,
      nextSequence: 1,
      retainedBytes: 0,
      queue: [],
      inFlight: undefined,
      awaitingSnapshotAck: true,
      timer: undefined,
    }
    this.#states.set(id, state)
    this.#armTimeout(id, state, 'el daemon no entregó el snapshot PTY')
    return generation
  }

  attached(id: string, snapshot: string): void {
    const state = this.#states.get(id)
    if (state === undefined) return
    this.send('estacion:attached', id, snapshot, state.generation)
    this.#armTimeout(id, state, 'el renderer no confirmó el snapshot PTY')
  }

  output(id: string, data: Uint8Array): void {
    const state = this.#states.get(id)
    if (state === undefined || data.byteLength === 0) return
    const chunksNeeded = Math.ceil(data.byteLength / this.#maxChunkBytes)
    const retainedChunks = state.queue.length + (state.inFlight === undefined ? 0 : 1)
    if (
      data.byteLength > this.#maxQueueBytes - state.retainedBytes ||
      chunksNeeded > this.#maxQueueChunks - retainedChunks
    ) {
      this.#resync(id, state, 'la cola de render PTY excedió su presupuesto')
      return
    }
    for (let offset = 0; offset < data.byteLength; offset += this.#maxChunkBytes) {
      const part = data.subarray(offset, Math.min(offset + this.#maxChunkBytes, data.byteLength))
      state.queue.push({ sequence: state.nextSequence++, data: part })
      state.retainedBytes += part.byteLength
    }
    this.#flush(id, state)
  }

  acknowledgeSnapshot(id: string, generation: number): void {
    const state = this.#states.get(id)
    if (state === undefined || state.generation !== generation || !state.awaitingSnapshotAck) return
    state.awaitingSnapshotAck = false
    this.#clearTimer(state)
    this.#flush(id, state)
  }

  acknowledgeOutput(id: string, generation: number, sequence: number): void {
    const state = this.#states.get(id)
    const inFlight = state?.inFlight
    if (
      state === undefined ||
      state.generation !== generation ||
      inFlight === undefined ||
      inFlight.sequence !== sequence
    ) {
      return
    }
    state.retainedBytes -= inFlight.data.byteLength
    state.inFlight = undefined
    this.#clearTimer(state)
    this.#flush(id, state)
  }

  detach(id: string): void {
    this.#dropState(id)
    this.detachDaemon(id)
  }

  disconnected(): void {
    for (const id of [...this.#states.keys()]) this.#dropState(id)
  }

  dispose(): void {
    for (const id of [...this.#states.keys()]) this.detach(id)
  }

  #flush(id: string, state: PtyFlowState): void {
    if (this.#states.get(id) !== state || state.awaitingSnapshotAck || state.inFlight !== undefined) return
    const chunk = state.queue.shift()
    if (chunk === undefined) return
    state.inFlight = chunk
    this.send('estacion:output', id, state.generation, chunk.sequence, chunk.data)
    this.#armTimeout(id, state, 'el renderer no drenó la salida PTY')
  }

  #armTimeout(id: string, state: PtyFlowState, reason: string): void {
    this.#clearTimer(state)
    state.timer = setTimeout(() => {
      if (this.#states.get(id) === state) this.#resync(id, state, reason)
    }, this.#writeTimeoutMs)
    state.timer.unref?.()
  }

  #resync(id: string, state: PtyFlowState, reason: string): void {
    if (this.#states.get(id) !== state) return
    this.#dropState(id)
    this.detachDaemon(id)
    this.send('estacion:pty-resync', id, reason)
  }

  #dropState(id: string): void {
    const state = this.#states.get(id)
    if (state === undefined) return
    this.#clearTimer(state)
    state.queue = []
    state.inFlight = undefined
    state.retainedBytes = 0
    this.#states.delete(id)
  }

  #clearTimer(state: PtyFlowState): void {
    if (state.timer !== undefined) clearTimeout(state.timer)
    state.timer = undefined
  }
}

const bindings = new Map<number, WindowBinding>()
let invokeHandlersRegistered = false

function errorPayload(error: Error): EstacionErrorPayload {
  return error instanceof DaemonRequestError
    ? { message: error.message, code: error.code, retryable: error.retryable }
    : { message: error.message, code: null, retryable: false }
}

type AuthoritativeCommandResult = { ok: true } | { ok: false; error: EstacionErrorPayload }
type AuthoritativeValueResult<T> = { ok: true; value: T } | { ok: false; error: EstacionErrorPayload }

async function authoritativeCommand(operation: () => Promise<void>): Promise<AuthoritativeCommandResult> {
  try {
    await operation()
    return { ok: true }
  } catch (error) {
    const normalized = error instanceof Error ? error : new Error(String(error))
    return { ok: false, error: errorPayload(normalized) }
  }
}

async function authoritativeValue<T>(operation: () => Promise<T>): Promise<AuthoritativeValueResult<T>> {
  try {
    return { ok: true, value: await operation() }
  } catch (error) {
    const normalized = error instanceof Error ? error : new Error(String(error))
    return { ok: false, error: errorPayload(normalized) }
  }
}

function bindingFor(event: IpcMainInvokeEvent, channel: string, args: unknown[]): WindowBinding {
  const binding = bindings.get(event.sender.id)
  if (
    binding === undefined ||
    binding.renderer.isDestroyed() ||
    event.sender !== binding.renderer ||
    event.senderFrame !== binding.renderer.mainFrame
  ) {
    throw new Error('remitente IPC no autorizado')
  }
  if (!validarIpcDesdeRenderer(channel, args)) throw new TypeError(`argumentos IPC inválidos para ${channel}`)
  return binding
}

function registerInvokeHandlers(): void {
  if (invokeHandlersRegistered) return
  invokeHandlersRegistered = true

  ipcMain.handle('estacion:accessibility-support-enabled', (event, ...args: unknown[]) => {
    bindingFor(event, 'estacion:accessibility-support-enabled', args)
    return app.accessibilitySupportEnabled
  })
  ipcMain.handle('estacion:carpetas-que-existen', async (event, ...args: unknown[]) => {
    bindingFor(event, 'estacion:carpetas-que-existen', args)
    const [rutas] = args as [string[]]
    const existe = await Promise.all(
      rutas.map((ruta) =>
        stat(ruta).then(
          (info) => info.isDirectory(),
          () => false,
        ),
      ),
    )
    return rutas.filter((_ruta, indice) => existe[indice])
  })
  ipcMain.handle('estacion:admite-arranque', (event, ...args: unknown[]) =>
    bindingFor(event, 'estacion:admite-arranque', args).client.admiteArranque(),
  )
  ipcMain.handle('estacion:ultimo-comando', (event, ...args: unknown[]) =>
    bindingFor(event, 'estacion:ultimo-comando', args).client.lastCommand(args[0] as string),
  )
  ipcMain.handle('estacion:rama-git', async (event, ...args: unknown[]) => {
    bindingFor(event, 'estacion:rama-git', args)
    return leerRama(args[0] as string)
  })
  ipcMain.handle('estacion:runtime-list', (event, ...args: unknown[]) => {
    return bindingFor(event, 'estacion:runtime-list', args).client.runtimeList()
  })
  ipcMain.handle('estacion:runtime-probe', (event, ...args: unknown[]) => {
    const [runtimeId, profile] = args as [string | null, ExecutionProfile]
    return bindingFor(event, 'estacion:runtime-probe', args).client.runtimeProbe(runtimeId ?? undefined, profile)
  })
  ipcMain.handle('estacion:chat-create', (event, ...args: unknown[]) => {
    const [cwd, prompt, runtimeId, profile, trackedChangesConsent] = args as [
      string,
      string,
      string,
      ExecutionProfile,
      TrackedChangesConsent | null,
    ]
    return bindingFor(event, 'estacion:chat-create', args).client.chatCreate(
      cwd,
      prompt,
      runtimeId,
      profile,
      trackedChangesConsent ?? undefined,
    )
  })
  ipcMain.handle('estacion:worktree-source-inspect', async (event, ...args: unknown[]) => {
    const [cwd] = args as [string]
    try {
      const inspection = await bindingFor(event, 'estacion:worktree-source-inspect', args).client.worktreeSourceInspect(
        cwd,
      )
      return { ok: true as const, inspection }
    } catch (error) {
      if (error instanceof DaemonRequestError) return { ok: false as const, error: errorPayload(error) }
      throw error
    }
  })
  ipcMain.handle('estacion:worktree-source-init', async (event, ...args: unknown[]) => {
    const [cwd] = args as [string]
    try {
      const inspection = await bindingFor(event, 'estacion:worktree-source-init', args).client.worktreeSourceInit(cwd)
      return { ok: true as const, inspection }
    } catch (error) {
      if (error instanceof DaemonRequestError) return { ok: false as const, error: errorPayload(error) }
      throw error
    }
  })
  ipcMain.handle('estacion:worktree-diff', (event, ...args: unknown[]) => {
    const [id] = args as [string]
    return bindingFor(event, 'estacion:worktree-diff', args).client.worktreeDiff(id)
  })
  ipcMain.handle('estacion:chat-borrar', (event, ...args: unknown[]) => {
    const [id] = args as [string]
    return bindingFor(event, 'estacion:chat-borrar', args).client.chatBorrar(id)
  })
  ipcMain.handle('estacion:kill', (event, ...args: unknown[]) => {
    const [id] = args as [string]
    const client = bindingFor(event, 'estacion:kill', args).client
    return authoritativeCommand(() => client.kill(id))
  })
  ipcMain.handle('estacion:rutina-activar', (event, ...args: unknown[]) => {
    const [proyecto, rutina, huella] = args as [string, string, string | null]
    const client = bindingFor(event, 'estacion:rutina-activar', args).client
    return authoritativeCommand(() => client.routineSet(proyecto, rutina, huella))
  })
  ipcMain.handle('estacion:rutina-correr', (event, ...args: unknown[]) => {
    const [proyecto, rutina, huella] = args as [string, string, string]
    const client = bindingFor(event, 'estacion:rutina-correr', args).client
    return authoritativeCommand(() => client.routineRun(proyecto, rutina, huella))
  })
  ipcMain.handle('estacion:chat-input', (event, ...args: unknown[]) => {
    const [id, texto] = args as [string, string]
    const client = bindingFor(event, 'estacion:chat-input', args).client
    return authoritativeCommand(() => client.chatInput(id, texto))
  })
  ipcMain.handle('estacion:legacy-quarantine-summary', (event, ...args: unknown[]) => {
    const client = bindingFor(event, 'estacion:legacy-quarantine-summary', args).client
    return authoritativeValue(() => client.legacyQuarantineSummary())
  })
  ipcMain.handle('estacion:legacy-quarantine-purge', (event, ...args: unknown[]) => {
    const client = bindingFor(event, 'estacion:legacy-quarantine-purge', args).client
    return authoritativeValue(() => client.legacyQuarantinePurge())
  })
  ipcMain.handle('estacion:chat-history-before', (event, ...args: unknown[]) => {
    const [id, beforeSeq] = args as [string, number]
    return bindingFor(event, 'estacion:chat-history-before', args).client.chatHistoryBefore(id, beforeSeq)
  })
  ipcMain.handle('estacion:chat-aprobar', (event, ...args: unknown[]) => {
    const [id, aprobacionId, permitir, razon] = args as [string, string, boolean, string | null]
    return bindingFor(event, 'estacion:chat-aprobar', args).client.chatAprobar(id, aprobacionId, permitir, razon)
  })
  ipcMain.handle('estacion:chat-responder', (event, ...args: unknown[]) => {
    const [id, preguntaId, respuesta] = args as [string, string, string]
    return bindingFor(event, 'estacion:chat-responder', args).client.chatResponder(id, preguntaId, respuesta)
  })
}

/**
 * Cablea la ventana al demonio y devuelve su función de desmontaje. Devolverla
 * no es cortesía: `ipcMain` es un singleton del proceso, así que sin desmontar
 * al cerrar la ventana, reabrirla en macOS apila otro juego de manejadores
 * sobre los viejos y un solo mensaje del renderer acaba creando sesiones
 * duplicadas a través de clientes ya huérfanos.
 *
 * `alCambiarVisibles` recibe las terminales que el renderer dice tener a la vista.
 */
export function connectBridge(
  window: BrowserWindow,
  client: DaemonClient,
  alCambiarVisibles: (ids: string[]) => void = () => {},
  alCambiarOrigenes: (origenes: OrigenDeSesion[]) => void = () => {},
): () => void {
  registerInvokeHandlers()
  // BrowserWindow.webContents lanza `Object has been destroyed` una vez que
  // llega `closed`. Capturamos identidad y referencia mientras siguen vivos:
  // el cleanup debe poder ejecutarse precisamente después de ese momento.
  const renderer = window.webContents
  const rendererId = renderer.id
  bindings.set(rendererId, { window, renderer, client })

  const forward = (channel: string, ...args: unknown[]) => {
    if (!validarIpcHaciaRenderer(channel, args)) {
      console.warn(`se descartó un payload inválido del demonio para ${channel}`)
      const failure: EstacionErrorPayload = {
        message: `el demonio envió un payload inválido para ${channel}`,
        code: 'INVALID_MESSAGE',
        retryable: false,
      }
      if (
        channel !== 'estacion:error' &&
        validarIpcHaciaRenderer('estacion:error', [failure]) &&
        !window.isDestroyed() &&
        !renderer.isDestroyed()
      ) {
        renderer.send('estacion:error', failure)
      }
      return
    }
    if (!window.isDestroyed() && !renderer.isDestroyed()) {
      renderer.send(channel, ...args)
    }
  }

  const ptyFlow = new PtyRendererFlow(forward, (id) => client.detach(id))
  const onAccessibilitySupportChanged = (_event: unknown, enabled: boolean) => {
    forward('estacion:accessibility-support-changed', enabled)
  }
  app.on('accessibility-support-changed', onAccessibilitySupportChanged)

  let atencion: SessionAttention[] = []
  const informarAtencion = () => {
    forward('estacion:atencion', client.hasCapability('session-attention') ? atencion : null)
  }

  const bajas: Array<() => void> = [
    () => app.removeListener('accessibility-support-changed', onAccessibilitySupportChanged),
    client.onSessions((sessions) => forward('estacion:sessions', sessions)),
    client.onAttention((estados) => {
      atencion = estados
      informarAtencion()
    }),
    // El daemon las manda enteras tras cada `list`: aquí no hace falta recordarlas.
    client.onRoutines((estado) => forward('estacion:rutinas', estado)),
    client.onAttached((id, snapshot) => {
      if (!validarIpcHaciaRenderer('estacion:attached', [id, snapshot, 1])) {
        forward('estacion:attached', id, snapshot, 1)
        return
      }
      ptyFlow.attached(id, snapshot)
    }),
    client.onOutput((id, data) => {
      if (!validarIpcHaciaRenderer('estacion:output', [id, 1, 1, data])) {
        forward('estacion:output', id, 1, 1, data)
        return
      }
      ptyFlow.output(id, data)
    }),
    client.onStatus((status) => {
      // La atención se informa siempre con el renderer en «desconectado»: un
      // `null` estando conectado significa que el daemon es anterior.
      if (status === 'connected') informarAtencion()
      forward('estacion:status', status)
      if (status === 'disconnected') {
        ptyFlow.disconnected()
        atencion = []
        forward('estacion:atencion', null)
        forward('estacion:rutinas', null)
      }
    }),
    client.onChats((chats) => forward('estacion:chats', chats)),
    client.onChatEvent((id, evento, seq) => forward('estacion:chat-event', id, evento, seq)),
    client.onChatTranscript((id, eventos, startSeq, nextSeq, truncated) =>
      forward('estacion:chat-transcript', id, eventos, startSeq, nextSeq, truncated),
    ),
    client.onChatTranscriptError((id, error) => forward('estacion:chat-transcript-error', id, error.message)),
    client.onError((error) => forward('estacion:error', errorPayload(error))),
  ]

  function on<A extends unknown[]>(channel: string, handler: (...args: A) => void): void {
    const listener = (event: IpcMainEvent, ...args: unknown[]) => {
      // El mismo canal está registrado una vez por ventana. Comprobar también
      // el frame evita que un iframe futuro herede accidentalmente el puente.
      if (renderer.isDestroyed() || event.sender !== renderer || event.senderFrame !== renderer.mainFrame) return
      if (!validarIpcDesdeRenderer(channel, args)) {
        console.warn(`se descartó un mensaje IPC inválido para ${channel}`)
        return
      }
      handler(...(args as A))
    }
    ipcMain.on(channel, listener)
    bajas.push(() => {
      ipcMain.removeListener(channel, listener)
    })
  }

  on('estacion:list', () => {
    client.list()
    // El cliente conecta antes de que exista el puente: este es el primer
    // momento en que el renderer puede saber si el daemon informa del estado.
    informarAtencion()
  })
  on<[string[]]>('estacion:visibles', alCambiarVisibles)
  on<[OrigenDeSesion[]]>('estacion:origenes', alCambiarOrigenes)
  on<[CreateOptions]>('estacion:create', (options) => client.create(options))
  on<[string, number, number]>('estacion:attach', (id, cols, rows) => {
    ptyFlow.beginAttach(id)
    client.attach(id, cols, rows)
  })
  on<[string]>('estacion:detach', (id) => ptyFlow.detach(id))
  on<[string, number]>('estacion:attached-ack', (id, generation) => ptyFlow.acknowledgeSnapshot(id, generation))
  on<[string, number, number]>('estacion:output-ack', (id, generation, sequence) =>
    ptyFlow.acknowledgeOutput(id, generation, sequence),
  )
  on<[string, string]>('estacion:input', (id, data) => client.input(id, data))
  on<[string, Uint8Array]>('estacion:input-bytes', (id, bytes) => client.inputBytes(id, bytes))
  on<[string, number, number]>('estacion:resize', (id, cols, rows) => client.resize(id, cols, rows))
  on<[string, string | null]>('estacion:rename', (id, name) => client.rename(id, name))
  on<[string]>('estacion:clear', (id) => client.clear(id))

  on<[string]>('estacion:bandeja-vista', (id) => client.inboxSeen(id))
  on('estacion:chat-list', () => client.chatList())
  on<[string, number | null]>('estacion:chat-suscribir', (id, afterSeq) =>
    client.chatSuscribir(id, afterSeq ?? undefined),
  )
  on<[string]>('estacion:chat-desuscribir', (id) => client.chatDesuscribir(id))
  on<[string]>('estacion:chat-detener', (id) => client.chatDetener(id))
  on<[string, string | null]>('estacion:chat-renombrar', (id, name) => client.chatRenombrar(id, name))
  return () => {
    const current = bindings.get(rendererId)
    if (current?.window === window) bindings.delete(rendererId)
    ptyFlow.dispose()
    for (const baja of bajas) baja()
  }
}
