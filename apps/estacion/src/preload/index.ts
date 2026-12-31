import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import { chatHistoryPageSchema, chatInfoSchema, type ChatHistoryPage } from '@estacion/protocol/chat'
import { legacyOrphanQuarantineSummarySchema, type LegacyOrphanQuarantineSummary } from '@estacion/protocol/messages'
import { runtimeDescriptorSchema, runtimeProbeSchema } from '@estacion/protocol/runtime'
import {
  worktreeDiffReviewSchema,
  worktreeSourceInspectionSchema,
  type TrackedChangesConsent,
  type WorktreeDiffReview,
  type WorktreeSourceInspection,
} from '@estacion/protocol/worktree'
import type {
  ChatEvent,
  ChatInfo,
  EstadoRutinas,
  ExecutionProfile,
  RuntimeDescriptor,
  RuntimeProbe,
  SessionAttention,
  SessionInfo,
} from '@estacion/protocol'
import type { Config } from '../shared/config-tipos.js'
import type { EventoDictado } from '../shared/dictado.js'
import {
  crearErrorEstacion,
  type EstacionErrorPayload,
  esPrefill,
  esRamaGit,
  esRutaDeArchivo,
  validarIpcDesdeRenderer,
  validarIpcHaciaRenderer,
} from '../shared/ipc-seguro.js'

function send(channel: string, ...args: unknown[]): void {
  if (!validarIpcDesdeRenderer(channel, args)) {
    throw new TypeError(`argumentos IPC inválidos para ${channel}`)
  }
  ipcRenderer.send(channel, ...args)
}

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  if (!validarIpcDesdeRenderer(channel, args)) {
    throw new TypeError(`argumentos IPC inválidos para ${channel}`)
  }
  return (await ipcRenderer.invoke(channel, ...args)) as T
}

/** Suscribe y devuelve la función de baja. Sin esto, cambiar de sesión acumula listeners. */
function subscribe<A extends unknown[]>(channel: string, callback: (...args: A) => void): () => void {
  const handler = (_event: IpcRendererEvent, ...args: unknown[]) => {
    if (!validarIpcHaciaRenderer(channel, args)) {
      console.warn(`se descartó un mensaje IPC inválido para ${channel}`)
      return
    }
    callback(...(args as A))
  }
  ipcRenderer.on(channel, handler)
  return () => {
    ipcRenderer.removeListener(channel, handler)
  }
}

async function invokeAuthoritativeCommand(channel: string, ...args: unknown[]): Promise<void> {
  const result = await invoke<unknown>(channel, ...args)
  if (typeof result !== 'object' || result === null || Array.isArray(result) || !('ok' in result)) {
    throw new TypeError(`respuesta IPC inválida para ${channel}`)
  }
  if (result.ok === true && Object.keys(result).length === 1) return
  if (
    result.ok === false &&
    Object.keys(result).length === 2 &&
    'error' in result &&
    validarIpcHaciaRenderer('estacion:error', [result.error])
  ) {
    const payload = result.error as EstacionErrorPayload
    throw crearErrorEstacion(payload)
  }
  throw new TypeError(`respuesta IPC inválida para ${channel}`)
}

async function invokeLegacyQuarantine(
  channel: 'estacion:legacy-quarantine-summary' | 'estacion:legacy-quarantine-purge',
): Promise<LegacyOrphanQuarantineSummary> {
  const result = await invoke<unknown>(channel)
  if (typeof result !== 'object' || result === null || Array.isArray(result) || !('ok' in result)) {
    throw new TypeError(`respuesta IPC inválida para ${channel}`)
  }
  if (result.ok === true && Object.keys(result).length === 2 && 'value' in result) {
    return legacyOrphanQuarantineSummarySchema.parse(result.value)
  }
  if (
    result.ok === false &&
    Object.keys(result).length === 2 &&
    'error' in result &&
    validarIpcHaciaRenderer('estacion:error', [result.error])
  ) {
    const payload = result.error as EstacionErrorPayload
    throw crearErrorEstacion(payload)
  }
  throw new TypeError(`respuesta IPC inválida para ${channel}`)
}

export type WorktreeSourceInitResult =
  { ok: true; inspection: WorktreeSourceInspection } | { ok: false; error: EstacionErrorPayload }

function parseWorktreeSourceResult(value: unknown): WorktreeSourceInitResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !('ok' in value)) {
    throw new TypeError('respuesta worktree-source-init inválida')
  }
  if (value.ok === true && 'inspection' in value) {
    return { ok: true, inspection: worktreeSourceInspectionSchema.parse(value.inspection) }
  }
  if (value.ok === false && 'error' in value && validarIpcHaciaRenderer('estacion:error', [value.error])) {
    return { ok: false, error: value.error as EstacionErrorPayload }
  }
  throw new TypeError('respuesta worktree-source-init inválida')
}

const api = {
  list: () => send('estacion:list'),
  /** `prefill` queda escrito en el prompt sin enviar; exige `command: null` y un daemon que lo admita. */
  create: (options: {
    cwd: string
    command: string | null
    cols: number
    rows: number
    prefill?: string
    /** Encargo inicial del agente de `command`; se omite si `admiteArranque` es `false`. */
    arranque?: string
    /** La línea de fi antes del primer prompt: solo la terminal que se abre al arrancar. */
    encabezado?: true
  }) => send('estacion:create', options),
  /** `false`: el daemon es anterior y el agente se abriría sin su encargo. */
  admiteArranque: async (): Promise<boolean> => (await invoke<unknown>('estacion:admite-arranque')) === true,
  /** La última línea que ejecutó esa terminal; `null` si no se sabe. */
  ultimoComando: async (id: string): Promise<string | null> => {
    const comando = await invoke<unknown>('estacion:ultimo-comando', id)
    if (comando !== null && !esPrefill(comando)) throw new TypeError('respuesta inválida al leer el último comando')
    return comando
  },
  attach: (id: string, cols: number, rows: number) => send('estacion:attach', id, cols, rows),
  detach: (id: string) => send('estacion:detach', id),
  attachedAck: (id: string, generation: number) => send('estacion:attached-ack', id, generation),
  outputAck: (id: string, generation: number, sequence: number) =>
    send('estacion:output-ack', id, generation, sequence),
  input: (id: string, data: string) => send('estacion:input', id, data),
  inputBytes: (id: string, bytes: Uint8Array) => send('estacion:input-bytes', id, bytes),
  resize: (id: string, cols: number, rows: number) => send('estacion:resize', id, cols, rows),
  kill: (id: string): Promise<void> => invokeAuthoritativeCommand('estacion:kill', id),
  rename: (id: string, name: string | null) => send('estacion:rename', id, name),
  clear: (id: string) => send('estacion:clear', id),
  home: process.env.HOME ?? '',
  accessibilitySupportEnabled: async (): Promise<boolean> => {
    const enabled = await invoke<unknown>('estacion:accessibility-support-enabled')
    if (typeof enabled !== 'boolean') {
      throw new TypeError('respuesta inválida al consultar soporte de accesibilidad')
    }
    return enabled
  },

  chatList: () => send('estacion:chat-list'),
  legacyQuarantineSummary: (): Promise<LegacyOrphanQuarantineSummary> =>
    invokeLegacyQuarantine('estacion:legacy-quarantine-summary'),
  legacyQuarantinePurge: (): Promise<LegacyOrphanQuarantineSummary> =>
    invokeLegacyQuarantine('estacion:legacy-quarantine-purge'),
  runtimeList: async (): Promise<RuntimeDescriptor[]> => {
    const result = await invoke<unknown>('estacion:runtime-list')
    return runtimeDescriptorSchema.array().max(128).parse(result)
  },
  runtimeProbe: async (runtimeId?: string, profile: ExecutionProfile = 'managed-safe'): Promise<RuntimeProbe[]> => {
    const result = await invoke<unknown>('estacion:runtime-probe', runtimeId ?? null, profile)
    return runtimeProbeSchema.array().max(128).parse(result)
  },
  chatCreate: async (
    cwd: string,
    prompt: string,
    runtimeId: string,
    profile: ExecutionProfile,
    trackedChangesConsent?: TrackedChangesConsent,
  ): Promise<ChatInfo> => {
    const result = await invoke<unknown>(
      'estacion:chat-create',
      cwd,
      prompt,
      runtimeId,
      profile,
      trackedChangesConsent ?? null,
    )
    return chatInfoSchema.parse(result)
  },
  worktreeSourceInspect: async (cwd: string): Promise<WorktreeSourceInspection> => {
    const result = await invoke<unknown>('estacion:worktree-source-inspect', cwd)
    const parsed = parseWorktreeSourceResult(result)
    if (parsed.ok) return parsed.inspection
    const error = new Error(parsed.error.message) as Error & Pick<EstacionErrorPayload, 'code' | 'retryable'>
    error.code = parsed.error.code
    error.retryable = parsed.error.retryable
    throw error
  },
  worktreeSourceInit: async (cwd: string): Promise<WorktreeSourceInitResult> => {
    const result = await invoke<unknown>('estacion:worktree-source-init', cwd)
    return parseWorktreeSourceResult(result)
  },
  worktreeDiff: async (id: string): Promise<WorktreeDiffReview> => {
    const result = await invoke<unknown>('estacion:worktree-diff', id)
    return worktreeDiffReviewSchema.parse(result)
  },
  chatInput: (id: string, texto: string): Promise<void> => invokeAuthoritativeCommand('estacion:chat-input', id, texto),
  chatSuscribir: (id: string, afterSeq?: number) => send('estacion:chat-suscribir', id, afterSeq ?? null),
  chatHistoryBefore: async (id: string, beforeSeq: number): Promise<ChatHistoryPage> => {
    const result = await invoke<unknown>('estacion:chat-history-before', id, beforeSeq)
    return chatHistoryPageSchema.parse(result)
  },
  chatDesuscribir: (id: string) => send('estacion:chat-desuscribir', id),
  chatAprobar: (id: string, aprobacionId: string, permitir: boolean, razon: string | null): Promise<void> =>
    invoke<void>('estacion:chat-aprobar', id, aprobacionId, permitir, razon),
  chatResponder: (id: string, preguntaId: string, respuesta: string): Promise<void> =>
    invoke<void>('estacion:chat-responder', id, preguntaId, respuesta),
  chatDetener: (id: string) => send('estacion:chat-detener', id),
  chatRenombrar: (id: string, name: string | null) => send('estacion:chat-renombrar', id, name),
  chatBorrar: (id: string): Promise<void> => invoke<void>('estacion:chat-borrar', id),

  onSessions: (cb: (sessions: SessionInfo[]) => void) => subscribe<[SessionInfo[]]>('estacion:sessions', cb),
  /** Lista completa en cada cambio; `null` = el daemon no informa del estado de las terminales. */
  onAtencion: (cb: (estados: SessionAttention[] | null) => void) =>
    subscribe<[SessionAttention[] | null]>('estacion:atencion', cb),
  /** Rutinas y bandeja, enteras, en cada cambio; `null` = sin conexión. Un daemon anterior no avisa nunca. */
  onRutinas: (cb: (estado: EstadoRutinas | null) => void) => subscribe<[EstadoRutinas | null]>('estacion:rutinas', cb),
  /** Activa la rutina con la definición de esa huella; `null` la pausa. */
  activarRutina: (proyecto: string, rutina: string, huella: string | null): Promise<void> =>
    invokeAuthoritativeCommand('estacion:rutina-activar', proyecto, rutina, huella),
  correrRutina: (proyecto: string, rutina: string, huella: string): Promise<void> =>
    invokeAuthoritativeCommand('estacion:rutina-correr', proyecto, rutina, huella),
  bandejaVista: (id: string) => send('estacion:bandeja-vista', id),
  onAttached: (cb: (id: string, snapshot: string, generation: number) => void) =>
    subscribe<[string, string, number]>('estacion:attached', cb),
  onOutput: (cb: (id: string, generation: number, sequence: number, data: Uint8Array) => void) =>
    subscribe<[string, number, number, Uint8Array]>('estacion:output', cb),
  onPtyResync: (cb: (id: string, reason: string) => void) => subscribe<[string, string]>('estacion:pty-resync', cb),
  onStatus: (cb: (status: 'connected' | 'disconnected') => void) =>
    subscribe<['connected' | 'disconnected']>('estacion:status', cb),
  onAccessibilitySupportChanged: (cb: (enabled: boolean) => void) =>
    subscribe<[boolean]>('estacion:accessibility-support-changed', cb),
  onError: (cb: (error: EstacionErrorPayload) => void) => subscribe<[EstacionErrorPayload]>('estacion:error', cb),
  onMenu: (cb: (accion: string) => void) => subscribe<[string]>('estacion:menu', cb),
  onConfig: (cb: (config: Config) => void) => subscribe<[Config]>('estacion:config', cb),
  /** Pide la configuración actual. Se llama justo después de `onConfig`: sin
   * esta petición, la primera configuración dependía de que el renderer ya
   * estuviera suscrito cuando la página terminó de cargar. */
  pedirConfig: () => send('estacion:config-pedir'),

  onChats: (cb: (chats: ChatInfo[]) => void) => subscribe<[ChatInfo[]]>('estacion:chats', cb),
  onChatEvent: (cb: (id: string, evento: ChatEvent, seq: number | null) => void) =>
    subscribe<[string, ChatEvent, number | null]>('estacion:chat-event', cb),
  onChatTranscript: (
    cb: (id: string, eventos: ChatEvent[], startSeq: number, nextSeq: number, truncated: boolean) => void,
  ) => subscribe<[string, ChatEvent[], number, number, boolean]>('estacion:chat-transcript', cb),
  onChatTranscriptError: (cb: (id: string, message: string) => void) =>
    subscribe<[string, string]>('estacion:chat-transcript-error', cb),

  /** Terminales a la vista en algún panel; `[]` con un chat delante. */
  visibles: (ids: string[]) => send('estacion:visibles', ids),
  /** De qué proceso venía cada terminal que fi reabrió: así la nombran los avisos. */
  origenes: (origenes: Array<{ id: string; cwd: string; command: string }>) => send('estacion:origenes', origenes),
  notificar: (titulo: string, cuerpo: string, esActivo: boolean) =>
    send('estacion:notificar', titulo, cuerpo, esActivo),
  abrirUrl: (url: string) => send('estacion:abrir-url', url),
  menuContextual: (haySeleccion: boolean) => send('estacion:menu-contextual', haySeleccion),
  menuFila: (tipo: 'chat' | 'terminal', id: string) => send('estacion:menu-fila', tipo, id),

  leerPortapapeles: async (): Promise<string> => {
    const texto = await invoke<unknown>('estacion:portapapeles-leer')
    if (!validarIpcDesdeRenderer('estacion:portapapeles-escribir', [texto])) {
      throw new TypeError('respuesta inválida al leer el portapapeles')
    }
    return texto as string
  },
  escribirPortapapeles: (texto: string): Promise<void> => invoke<void>('estacion:portapapeles-escribir', texto),
  /** De las rutas absolutas pedidas, las que hoy son una carpeta. */
  carpetasQueExisten: async (rutas: string[]): Promise<string[]> => {
    const existentes = await invoke<unknown>('estacion:carpetas-que-existen', rutas)
    if (!Array.isArray(existentes) || !existentes.every((ruta) => rutas.includes(ruta as string))) {
      throw new TypeError('respuesta inválida al consultar carpetas')
    }
    return existentes as string[]
  },
  /** Rama de Git de una carpeta, o el commit corto; `null` si no es un repositorio. */
  ramaGit: async (carpeta: string): Promise<string | null> => {
    const rama = await invoke<unknown>('estacion:rama-git', carpeta)
    if (rama !== null && !esRamaGit(rama)) throw new TypeError('respuesta inválida al leer la rama')
    return rama
  },
  /** Dónde está un archivo soltado en la ventana; `null` si no viene del disco o no se puede escribir. */
  rutaDeArchivo: (archivo: File): string | null => {
    const ruta = webUtils.getPathForFile(archivo)
    return esRutaDeArchivo(ruta) ? ruta : null
  },
  /** fi se actualizó y el daemon vivo sigue siendo el de antes. */
  actualizacionPendiente: async (): Promise<boolean> => {
    const pendiente = await invoke<unknown>('estacion:actualizacion-pendiente')
    if (typeof pendiente !== 'boolean') throw new TypeError('respuesta inválida al consultar la actualización')
    return pendiente
  },
  /** Cierra el daemon anterior, con todo lo que tenga abierto, y lanza el nuevo. */
  terminarActualizacion: (): Promise<void> => invokeAuthoritativeCommand('estacion:actualizacion-terminar'),
  /** `false`: macOS anterior al 26, o una compilación sin el auxiliar. */
  dictadoDisponible: async (): Promise<boolean> => (await invoke<unknown>('estacion:dictado-disponible')) === true,
  /** `rama`: la de la terminal, para que el motor la reconozca al oírla. */
  dictadoEmpezar: (id: number, manosLibres: boolean, rama: string | null) =>
    send('estacion:dictado-empezar', id, manosLibres, rama),
  /** Llega después un `final` o un `error`. */
  dictadoTerminar: (id: number) => send('estacion:dictado-terminar', id),
  /** No llega nada más de ese dictado. */
  dictadoCancelar: (id: number) => send('estacion:dictado-cancelar', id),
  onDictado: (cb: (evento: EventoDictado) => void) => subscribe<[EventoDictado]>('estacion:dictado', cb),
  elegirDirectorio: async (): Promise<string | null> => {
    const ruta = await invoke<unknown>('estacion:elegir-directorio')
    if (ruta === null) return null
    if (typeof ruta !== 'string' || !ruta.startsWith('/') || ruta.length > 4096 || ruta.includes('\0')) {
      throw new TypeError('respuesta inválida al elegir el directorio')
    }
    return ruta
  },
}

contextBridge.exposeInMainWorld('estacion', api)

export type EstacionApi = typeof api
