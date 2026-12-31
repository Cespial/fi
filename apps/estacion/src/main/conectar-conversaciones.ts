import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { app, ipcMain, type IpcMainEvent } from 'electron'
import { textoDeArranque, type Config } from '../shared/config-tipos.js'
import {
  esCarpetaEscribible,
  esTandaConversaciones,
  MAX_TITULO,
  type TandaConversaciones,
} from '../shared/conversaciones.js'
import { validarIpcDesdeRenderer } from '../shared/ipc-seguro.js'
import { enUnaLinea } from './conversaciones/texto.js'
import type { DatosTrabajador, Peticion } from './conversaciones/trabajador.js'

/** Sin preguntas nuevas en este tiempo se cierra, y con él la memoria que ocupa. */
const REPOSO_MS = 30_000

/** Dónde guarda la CLI lo suyo, si no se le ha dicho otra cosa por variable de entorno. */
function carpetaDe(variable: string, nombre: string): DatosTrabajador['claude'] {
  const deEntorno = process.env[variable]
  if (deEntorno !== undefined && isAbsolute(deEntorno) && esCarpetaEscribible(deEntorno)) {
    return { carpeta: deEntorno, porDefecto: false }
  }
  return { carpeta: join(homedir(), nombre), porDefecto: true }
}

/** Con uno de estos se abrió la conversación, si nadie los ha cambiado desde entonces. */
function arranquesDe({ arranque, proyectos }: Pick<Config, 'arranque' | 'proyectos'>): string[] {
  const textos = proyectos.flatMap((proyecto) => [
    textoDeArranque(arranque, proyecto, homedir()),
    // El suyo pudo añadirse o apagarse después.
    textoDeArranque(arranque, { ...proyecto, arranque: undefined }, homedir()),
  ])
  return [...new Set(textos.flatMap((texto) => (texto === null ? [] : [enUnaLinea(texto, MAX_TITULO)])))]
}

function lanzarTrabajador(): Worker {
  const workerData: DatosTrabajador = {
    indice: join(app.getPath('userData'), 'conversaciones.json'),
    claude: carpetaDe('CLAUDE_CONFIG_DIR', '.claude'),
    codex: carpetaDe('CODEX_HOME', '.codex'),
    cuentas: homedir(),
  }
  return new Worker(join(import.meta.dirname, 'conversaciones.js'), { workerData })
}

/**
 * Las búsquedas de una ventana en las conversaciones guardadas. Van en un hilo
 * aparte, que solo existe mientras se busca. Devuelve cómo soltarlo.
 */
export function conectarConversaciones(
  esDeLaVentana: (evento: IpcMainEvent) => boolean,
  enviar: (tanda: TandaConversaciones) => void,
  configActual: () => Pick<Config, 'arranque' | 'proyectos'>,
  lanzar: () => Pick<Worker, 'on' | 'postMessage' | 'terminate'> = lanzarTrabajador,
): () => void {
  let trabajador: ReturnType<typeof lanzar> | null = null
  let reposo: ReturnType<typeof setTimeout> | undefined
  let ultima = 0

  const soltar = () => {
    clearTimeout(reposo)
    const suyo = trabajador
    trabajador = null
    void suyo?.terminate()
  }
  const obtener = () => {
    if (trabajador !== null) return trabajador
    const nuevo = lanzar()
    trabajador = nuevo
    nuevo.on('message', (tanda: unknown) => {
      if (trabajador === nuevo && esTandaConversaciones(tanda)) enviar(tanda)
    })
    nuevo.on('error', (error: unknown) => {
      console.error('falló la búsqueda en conversaciones:', error)
      if (trabajador !== nuevo) return
      soltar()
      enviar({ n: ultima, halladas: [], fin: 'parcial' })
    })
    return nuevo
  }

  const oyente = (evento: IpcMainEvent, ...args: unknown[]) => {
    if (!esDeLaVentana(evento) || !validarIpcDesdeRenderer('estacion:conversaciones-buscar', args)) return
    const [n, consulta, carpeta] = args as [number, string | null, string | null]
    ultima = n
    // Nada que dejar a medias.
    if (consulta === null && trabajador === null) return
    obtener().postMessage({ n, consulta, carpeta, arranques: arranquesDe(configActual()) } satisfies Peticion)
    clearTimeout(reposo)
    reposo = setTimeout(soltar, REPOSO_MS)
  }
  ipcMain.on('estacion:conversaciones-buscar', oyente)
  return () => {
    ipcMain.removeListener('estacion:conversaciones-buscar', oyente)
    soltar()
  }
}
