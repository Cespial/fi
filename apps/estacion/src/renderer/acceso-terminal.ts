import type { SalidaPedida } from './salida-terminal.js'

/** Lo que se puede saber de una terminal montada sin formar parte de su vista. */
export interface AccesoTerminal {
  /** El programa pidió distinguir lo pegado de lo tecleado: hay dónde escribir. */
  admitePegado: () => boolean
  /** ms desde su última salida. */
  quietaHace: () => number
  /** Las filas de la parte viva, estén a la vista o no. */
  pantalla: () => string
  /** La selección o, si no hay, la salida del último comando. */
  elegido: () => SalidaPedida
}

const accesos = new Map<string, AccesoTerminal>()

export function ofrecerAcceso(sessionId: string, acceso: AccesoTerminal): () => void {
  accesos.set(sessionId, acceso)
  return () => {
    if (accesos.get(sessionId) === acceso) accesos.delete(sessionId)
  }
}

/** `undefined`: no está montada. */
export const accesoA = (sessionId: string): AccesoTerminal | undefined => accesos.get(sessionId)
