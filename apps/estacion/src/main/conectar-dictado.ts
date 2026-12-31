import { accessSync, constants } from 'node:fs'
import { join, resolve } from 'node:path'
import { app, ipcMain, systemPreferences, type IpcMainEvent } from 'electron'
import type { EventoDictado } from '../shared/dictado.js'
import { validarIpcDesdeRenderer } from '../shared/ipc-seguro.js'
import type { Config } from './config.js'
import { crearDictado, lanzarAuxiliar } from './dictado.js'

/** Las pruebas dictan con un auxiliar falso: ni abren el micrófono ni piden permiso. */
function auxiliarDePrueba(): string | null {
  if (app.isPackaged || process.env.NODE_ENV !== 'test') return null
  return process.env.FI_DICTADO_AUXILIAR ? resolve(process.env.FI_DICTADO_AUXILIAR) : null
}

/** `null`: este Mac es anterior a macOS 26 o esta compilación no lo trae. */
function rutaAuxiliar(): string | null {
  if (process.platform !== 'darwin' || (!app.isPackaged && process.env.NODE_ENV === 'test')) return auxiliarDePrueba()
  if (Number.parseInt(process.getSystemVersion(), 10) < 26) return null
  const ruta = app.isPackaged
    ? join(process.resourcesPath, 'dictado', 'fi-dictado')
    : join(import.meta.dirname, '../../dictado/dist/fi-dictado')
  try {
    accessSync(ruta, constants.X_OK)
    return ruta
  } catch {
    return null
  }
}

export function dictadoDisponible(): boolean {
  return rutaAuxiliar() !== null
}

/** El dictado de una ventana. Devuelve cómo soltarlo, con su auxiliar. */
export function conectarDictado(
  esDeLaVentana: (evento: IpcMainEvent) => boolean,
  config: () => Config,
  enviar: (evento: EventoDictado) => void,
): () => void {
  const dictado = crearDictado({
    lanzar: () => lanzarAuxiliar(rutaAuxiliar()!),
    permiso: () => {
      if (auxiliarDePrueba() !== null) return 'dado'
      const estado = systemPreferences.getMediaAccessStatus('microphone')
      return estado === 'granted' ? 'dado' : estado === 'not-determined' ? 'sin-pedir' : 'negado'
    },
    pedirPermiso: () => systemPreferences.askForMediaAccess('microphone'),
    config,
    enviar,
  })
  const canales: Array<[string, (...args: never[]) => void]> = [
    ['estacion:dictado-empezar', dictado.empezar],
    ['estacion:dictado-terminar', dictado.terminar],
    ['estacion:dictado-cancelar', dictado.cancelar],
  ]
  const oyentes = canales.map(([canal, atender]) => {
    const oyente = (evento: IpcMainEvent, ...args: unknown[]) => {
      if (!esDeLaVentana(evento) || !validarIpcDesdeRenderer(canal, args) || rutaAuxiliar() === null) return
      atender(...(args as never[]))
    }
    ipcMain.on(canal, oyente)
    return () => ipcMain.removeListener(canal, oyente)
  })
  return () => {
    for (const quitar of oyentes) quitar()
    dictado.desmontar()
  }
}
