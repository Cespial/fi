import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import type { Config } from '../shared/config-tipos.js'
import { validarIpcDesdeRenderer } from '../shared/ipc-seguro.js'
import type { MiradaCarpeta } from '../shared/proyecto-nuevo.js'
import { fusionar, leerConfig, rutaConfig } from './config.js'
import { anadirProyecto, ConfigIntacta, leerParaCambiar, quitarProyecto, type ConfigLeida } from './escribir-config.js'
import { proponerProyecto } from './proponer-proyecto.js'

const CANALES = ['proyecto-mirar', 'proyecto-anadir', 'proyecto-quitar', 'config-abrir'] as const

function proponer(carpeta: string, { agentes, proyectos }: Config, enElArchivo: readonly unknown[] = proyectos) {
  const ids = enElArchivo.map((uno) => (uno as { id?: unknown } | null)?.id)
  return proponerProyecto(carpeta, {
    casa: homedir(),
    ruta: process.env.PATH ?? '',
    agentes,
    proyectos,
    ids: new Set(ids.filter((id) => typeof id === 'string')),
  })
}

const proponerSobre = (carpeta: string, { crudo }: ConfigLeida) =>
  proponer(carpeta, fusionar(crudo), Array.isArray(crudo.proyectos) ? crudo.proyectos : [])

async function mirar(carpeta: string): Promise<MiradaCarpeta> {
  let impedimento: string | null = null
  const leida = await leerParaCambiar(rutaConfig()).catch((error: unknown) => {
    impedimento = error instanceof ConfigIntacta ? error.message : 'fi no puede leer config.json'
    return null
  })
  const mirada = leida === null ? await proponer(carpeta, await leerConfig()) : await proponerSobre(carpeta, leida)
  return mirada !== null && 'proyecto' in mirada ? { ...mirada, impedimento } : mirada
}

/** Devuelve el id con el que quedó. Se vuelve a deducir todo: del renderer solo llega qué carpeta, y qué se enseñó. */
async function anadir(carpeta: string, huella: string): Promise<string> {
  let id = ''
  await anadirProyecto(rutaConfig(), async (leida) => {
    const ahora = await proponerSobre(carpeta, leida)
    if (ahora === null || !('proyecto' in ahora) || ahora.huella !== huella) {
      throw new ConfigIntacta('la carpeta o config.json cambiaron; míralo otra vez')
    }
    id = ahora.proyecto.id
    return ahora.proyecto
  })
  return id
}

/** Con `-t`, el editor de texto por defecto: aunque el archivo sea un enlace a otra cosa, no se ejecuta. */
async function abrirConfig(): Promise<void> {
  await promisify(execFile)('/usr/bin/open', ['-t', rutaConfig()]).catch(() => {
    throw new Error('aún no existe ~/.fi/config.json; se crea al añadir un proyecto en ⌘P')
  })
}

/**
 * Añadir y quitar un proyecto son lo único que fi escribe en `config.json`.
 * Devuelve cómo soltarlo.
 */
export function conectarProyectos(
  esDeLaVentana: (evento: IpcMainInvokeEvent) => boolean,
  aplicar: (config: Config) => void,
): () => void {
  let turno: Promise<unknown> = Promise.resolve()
  const atender = (canal: (typeof CANALES)[number], hacer: (...args: string[]) => Promise<unknown>) => {
    ipcMain.handle(`estacion:${canal}`, async (evento, ...args: unknown[]) => {
      if (!esDeLaVentana(evento) || !validarIpcDesdeRenderer(`estacion:${canal}`, args)) {
        throw new Error('mensaje IPC inválido')
      }
      try {
        const valor = await hacer(...(args as string[]))
        return valor === undefined ? { ok: true } : { ok: true, valor }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { ok: false, error: { message, code: null, retryable: false } }
      }
    })
  }
  /** De a una, y con la ventana al día antes de contestar: vigilar la carpeta no ve los cambios tras un enlace. */
  const escribiendo = <T>(escribir: () => Promise<T>): Promise<T> => {
    const esta = turno.then(async () => {
      const valor = await escribir()
      aplicar(await leerConfig())
      return valor
    })
    turno = esta.catch(() => {})
    return esta
  }
  atender('proyecto-mirar', mirar)
  atender('proyecto-anadir', (carpeta, huella) => escribiendo(() => anadir(carpeta!, huella!)))
  atender('proyecto-quitar', (id, carpeta) => escribiendo(() => quitarProyecto(rutaConfig(), id!, carpeta!)))
  atender('config-abrir', abrirConfig)
  return () => {
    for (const canal of CANALES) ipcMain.removeHandler(`estacion:${canal}`)
  }
}
