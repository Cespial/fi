import { homedir } from 'node:os'
import { app, Notification, type BrowserWindow } from 'electron'
import type { DaemonClient } from '@estacion/client'
import type { SessionAttention, SessionInfo } from '@estacion/protocol'
import { nombreDeProceso } from '../renderer/proyectos.js'
import type { Config } from '../shared/config-tipos.js'
import { crearAvisosTerminal } from './avisos-terminal.js'

/** Carpeta y comando que tenía una terminal antes de que fi la reabriera como un shell. */
export type OrigenDeSesion = Pick<SessionInfo, 'id' | 'cwd'> & { command: string }

/**
 * Une los avisos de una ventana con macOS y con su cliente del daemon.
 * `irATerminal` recibe el id cuando el usuario pulsa un aviso.
 */
export function conectarAvisos(
  window: BrowserWindow,
  client: DaemonClient,
  config: () => Config,
  irATerminal: (id: string) => void,
): {
  alCambiarVisibles: (ids: string[]) => void
  alCambiarOrigenes: (origenes: OrigenDeSesion[]) => void
  desmontar: () => void
} {
  let origenes = new Map<string, OrigenDeSesion>()
  // Electron no retiene los avisos: recogidos por el GC, su clic no llega.
  const vivos = new Set<Notification>()
  const avisos = crearAvisosTerminal({
    mostrar: ({ id, titulo, cuerpo }) => {
      if (!Notification.isSupported()) return
      const aviso = new Notification({ title: titulo, body: cuerpo })
      vivos.add(aviso)
      aviso.on('close', () => vivos.delete(aviso))
      aviso.on('click', () => {
        vivos.delete(aviso)
        if (window.isDestroyed()) return
        if (window.isMinimized()) window.restore()
        window.show()
        window.focus()
        irATerminal(id)
      })
      aviso.show()
    },
    ponerInsignia: (cuantas) => app.dock?.setBadge(cuantas === 0 ? '' : String(cuantas)),
    marcarVista: (id, seq) => client.attentionSeen(id, seq),
    ventanaConFoco: () => !window.isDestroyed() && window.isFocused(),
    nombreDeProceso: (sesion, proyectos) =>
      nombreDeProceso({ ...sesion, ...origenes.get(sesion.id) }, proyectos, homedir(), config().agentes),
    reloj: Date.now,
  })

  // `null` hasta que el daemon informe: una lista vacía de relleno haría sonar
  // otra vez lo ya avisado al reconectar.
  let estados: SessionAttention[] | null = null
  let sesiones: SessionInfo[] = []
  const repartir = () => avisos.alCambiar(estados, sesiones, config().proyectos)
  const bajas = [
    client.onAttention((nuevos) => {
      estados = nuevos
      repartir()
    }),
    client.onSessions((nuevas) => {
      sesiones = nuevas
      repartir()
    }),
    client.onStatus((status) => {
      if (status === 'connected') return
      estados = null
      repartir()
    }),
  ]
  window.on('focus', avisos.alCambiarFoco)
  window.on('blur', avisos.alCambiarFoco)

  return {
    alCambiarVisibles: avisos.alCambiarVisibles,
    alCambiarOrigenes: (nuevos) => {
      origenes = new Map(nuevos.map((origen) => [origen.id, origen]))
    },
    desmontar: () => {
      for (const baja of bajas) baja()
      vivos.clear()
      avisos.alCambiar(null, [], [])
    },
  }
}
