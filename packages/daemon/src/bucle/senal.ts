import { connect } from 'node:net'
import { lineaDeSenal, type EventoSenal } from '@estacion/protocol'

const PLAZO_MS = 1_000

/** Avisa a fi por su socket. Nunca falla: sin fi al otro lado, el bucle sigue igual. */
export function enviarSenal(entorno: NodeJS.ProcessEnv, evento: EventoSenal): Promise<void> {
  const { FI_SENAL_SOCK: ruta, FI_SENAL_TOKEN: token, ESTACION_SESSION: sesion } = entorno
  if (!ruta || !token || !sesion) return Promise.resolve()
  return new Promise((resolve) => {
    const socket = connect(ruta)
    socket.setTimeout(PLAZO_MS, () => socket.destroy())
    socket.on('error', () => {})
    socket.once('close', () => resolve())
    socket.resume()
    socket.end(lineaDeSenal(sesion, token, evento))
  })
}
