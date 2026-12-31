import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type {
  EncargoVista,
  EstadoRutinas,
  IntentoVista,
  PlanDeIntentos,
  Respuesta,
  SessionAttention,
  SessionInfo,
  Vistazo,
} from '@estacion/protocol'
import { rechazoSchema, vistazoSchema } from '../../../../packages/protocol/src/mesa.js'
import type { Config } from '../shared/config-tipos.js'
import type { TandaConversaciones } from '../shared/conversaciones.js'
import type { EventoDictado } from '../shared/dictado.js'
import { esRutaLimpia, type EstadoEncargos } from '../shared/encargos.js'
import { esMiradaCarpeta, type MiradaCarpeta } from '../shared/proyecto-nuevo.js'
import {
  crearErrorEstacion,
  type EstacionErrorPayload,
  type ResultadoDeRespuesta,
  esIntentoVista,
  esPlanDeIntentos,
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

/** Una orden que responde con algo: lo devuelto no se lee si no es lo que dice `es`. */
async function pedir<T>(es: (valor: unknown) => valor is T, channel: string, ...args: unknown[]): Promise<T> {
  const result = await invoke<{ ok?: unknown; valor?: unknown } | null>(channel, ...args)
  if (result?.ok === true && es(result.valor)) return result.valor
  // `{ ok: true }` a secas tampoco vale aquí.
  leerResultado(channel, result?.ok === true ? null : result)
  throw new TypeError(`respuesta IPC inválida para ${channel}`)
}

async function invokeAuthoritativeCommand(channel: string, ...args: unknown[]): Promise<void> {
  leerResultado(channel, await invoke<unknown>(channel, ...args))
}

/** Lanza el error que traiga, o uno propio si no se entiende. */
function leerResultado(channel: string, result: unknown): void {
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
  /** `false`: el daemon es anterior y no deja mirar ni responder sin ir a la terminal. */
  admiteMesa: async (): Promise<boolean> => (await invoke<unknown>('estacion:admite-mesa')) === true,
  /** Lo último de una terminal, sin engancharse; `null` si no se pudo saber. */
  vistazo: async (id: string): Promise<Vistazo | null> =>
    vistazoSchema.nullable().parse(await invoke<unknown>('estacion:mesa-vistazo', id)),
  /** Escribe al agente de esa terminal y lo envía; `null` = hecho. */
  responder: async (id: string, respuesta: Respuesta): Promise<ResultadoDeRespuesta> => {
    const resultado = await invoke<unknown>('estacion:mesa-responder', id, respuesta)
    return resultado === 'sin-conexion' ? resultado : rechazoSchema.nullable().parse(resultado)
  },
  /** Da por visto el estado `seq` de una terminal. */
  atencionVista: (id: string, seq: number) => send('estacion:atencion-vista', id, seq),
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
  /** Los encargos con sus intentos, todos, en cada cambio; `null` = sin conexión. Un daemon anterior no avisa nunca. */
  onIntentos: (cb: (encargos: EncargoVista[] | null) => void) =>
    subscribe<[EncargoVista[] | null]>('estacion:intentos', cb),
  /** Lo que se haría con un encargo en ese proyecto; rechaza con el motivo si no se puede. */
  planDeIntentos: (proyecto: string): Promise<PlanDeIntentos> =>
    pedir(esPlanDeIntentos, 'estacion:intentos-plan', proyecto),
  empezarIntentos: (proyecto: string, huella: string, agentes: string[], encargo: string): Promise<void> =>
    invokeAuthoritativeCommand('estacion:intentos-empezar', proyecto, huella, agentes, encargo),
  /** Guarda en su rama lo que haya ahora en su copia, y lo devuelve contado. */
  revisarIntento: (id: string): Promise<IntentoVista> => pedir(esIntentoVista, 'estacion:intento-revisar', id),
  /** Borra su copia, si `marca` sigue siendo la de lo último que se vio; `null` = se sabe que no se pudo medir. */
  descartarIntento: (id: string, marca: string | null): Promise<void> =>
    invokeAuthoritativeCommand('estacion:intento-descartar', id, marca),
  intentosVistos: (encargo: string) => send('estacion:intentos-vistos', encargo),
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

  /** Terminales a la vista en algún panel. */
  visibles: (ids: string[]) => send('estacion:visibles', ids),
  /** De qué proceso venía cada terminal que fi reabrió: así la nombran los avisos. */
  origenes: (origenes: Array<{ id: string; cwd: string; command: string }>) => send('estacion:origenes', origenes),
  abrirUrl: (url: string) => send('estacion:abrir-url', url),
  menuContextual: (haySeleccion: boolean) => send('estacion:menu-contextual', haySeleccion),
  menuFila: (id: string) => send('estacion:menu-fila', id),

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
  /** Busca en las conversaciones guardadas de Claude y Codex; con `consulta: null` se deja lo que hubiera en marcha. */
  buscarConversaciones: (n: number, consulta: string | null, carpeta: string | null) =>
    send('estacion:conversaciones-buscar', n, consulta, carpeta),
  onConversaciones: (cb: (tanda: TandaConversaciones) => void) =>
    subscribe<[TandaConversaciones]>('estacion:conversaciones', cb),
  /** Rama de Git de una carpeta, o el commit corto; `null` si no es un repositorio. */
  ramaGit: async (carpeta: string): Promise<string | null> => {
    const rama = await invoke<unknown>('estacion:rama-git', carpeta)
    if (rama !== null && !esRamaGit(rama)) throw new TypeError('respuesta inválida al leer la rama')
    return rama
  },
  /** Qué se añadiría a `config.json` para esa carpeta. No escribe nada. */
  mirarCarpeta: (carpeta: string): Promise<MiradaCarpeta> => pedir(esMiradaCarpeta, 'estacion:proyecto-mirar', carpeta),
  /** Añade lo que se enseñó, si `huella` sigue siendo la suya; devuelve su id. La configuración nueva llega antes. */
  anadirProyecto: (carpeta: string, huella: string): Promise<string> =>
    pedir((id): id is string => typeof id === 'string', 'estacion:proyecto-anadir', carpeta, huella),
  /** Lo quita de `config.json`. `carpeta`, como está escrita ahí. */
  quitarProyecto: (id: string, carpeta: string): Promise<void> =>
    invokeAuthoritativeCommand('estacion:proyecto-quitar', id, carpeta),
  /** Abre `config.json` en el editor de texto por defecto. */
  abrirConfig: (): Promise<void> => invokeAuthoritativeCommand('estacion:config-abrir'),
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
  /** Mira ya la carpeta de encargos. `forzar`: el que se quiere traer de Drive aunque no esté en el Mac. */
  mirarEncargos: (forzar: string | null) => send('estacion:encargos-mirar', forzar),
  /** Guarda lo que se enseñó y devuelve dónde: es lo que lee el agente. `null`: ese texto ya no es el último. */
  copiarEncargo: async (id: string, huella: string): Promise<string | null> => {
    const ruta = await invoke<unknown>('estacion:encargo-copiar', id, huella)
    if (ruta !== null && !esRutaLimpia(ruta)) throw new TypeError('respuesta inválida al copiar el encargo')
    return ruta
  },
  encargoVisto: (id: string, firma: string) => send('estacion:encargo-visto', id, firma),
  /** Lista completa en cada cambio. */
  onEncargos: (cb: (estado: EstadoEncargos) => void) => subscribe<[EstadoEncargos]>('estacion:encargos', cb),
  grokDisponible: async (): Promise<boolean> => (await invoke<unknown>('estacion:grok-disponible')) === true,
  /** Lo deja escrito en Grok Bot, sin enviarlo. */
  enviarAGrok: (texto: string): Promise<void> => invoke<void>('estacion:enviar-a-grok', texto),
}

contextBridge.exposeInMainWorld('estacion', api)

export type EstacionApi = typeof api
