import { Notification, type BrowserWindow } from 'electron'
import type { DaemonClient } from '@estacion/client'
import type { EntradaBandeja } from '@estacion/protocol'
import { textoVisible } from '../renderer/proyectos.js'

/** Fijos: la frase de la rutina es texto de un modelo y no sale en una pantalla bloqueada. */
const CUERPOS: Record<EntradaBandeja['tipo'], string | null> = {
  atencion: 'Hay algo que revisar.',
  errores: 'No terminó bien.',
  cuota: 'Llegó a su límite de uso.',
  // Lo acaba de hacer quien editó el archivo: basta la bandeja.
  cambio: null,
}

/** Un aviso de macOS por cada entrada que llega a la bandeja con la ventana abierta. Devuelve cómo soltarlo. */
export function conectarAvisosDeRutinas(
  window: BrowserWindow,
  client: DaemonClient,
  abrirBandeja: () => void,
): () => void {
  const desde = Date.now()
  const decididas = new Set<string>()
  // Electron no retiene los avisos: recogidos por el GC, su clic no llega.
  const vivos = new Set<Notification>()
  const baja = client.onRoutines(({ bandeja }) => {
    for (const { id, tipo, cuando, nombreProyecto, nombre } of bandeja) {
      const cuerpo = CUERPOS[tipo]
      // Lo anterior a esta ventana no es una novedad: ya lo cuenta la barra.
      if (decididas.has(id) || cuando < desde || cuerpo === null || !Notification.isSupported()) continue
      decididas.add(id)
      const titulo = `${textoVisible(nombreProyecto, 32)} · ${textoVisible(nombre, 32)}`
      const aviso = new Notification({ title: titulo, body: cuerpo })
      vivos.add(aviso)
      aviso.on('close', () => vivos.delete(aviso))
      aviso.on('click', () => {
        vivos.delete(aviso)
        if (window.isDestroyed()) return
        if (window.isMinimized()) window.restore()
        window.show()
        window.focus()
        abrirBandeja()
      })
      aviso.show()
    }
  })
  return () => {
    baja()
    vivos.clear()
  }
}
