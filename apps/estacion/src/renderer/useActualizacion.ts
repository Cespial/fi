import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionAttention, SessionInfo } from '@estacion/protocol'
import { mensajeErrorEstacion } from '../shared/ipc-seguro.js'
import { emitirAccion } from './acciones.js'
import type { EstadoBloques } from './bloques-store.js'
import { bucleTerminado, refDeBucle } from './proyectos.js'
import { enfocarTerminal } from './teclado-terminal.js'

const ACTUALIZACION_PENDIENTE = 'fi se actualizó · ⌘K, terminar la actualización'

/** Si en esa terminal corre algo además del shell, según lo que se sepa de ella. */
export function hayAlgoCorriendo(
  { command }: SessionInfo,
  atencion: SessionAttention | null,
  bloques: EstadoBloques | null,
): boolean {
  if (atencion?.source === 'mark') return atencion.state === 'busy'
  if (refDeBucle(command) !== null && bucleTerminado(atencion)) return false
  // Un agente que espera también corre.
  if (atencion?.source === 'hook') return true
  if (bloques?.hayMarcas) return !bloques.enPrompt
  return command !== null
}

/**
 * fi se actualizó, pero el daemon de antes sigue vivo porque tiene trabajo. Lo
 * dice una vez por arranque y permite terminar; se vuelve a mirar en cada conexión.
 */
export function useActualizacion(avisar: (texto: string) => void) {
  const [pendiente, setPendiente] = useState(false)
  const [abierto, setAbierto] = useState(false)
  const [terminando, setTerminando] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const avisado = useRef(false)

  useEffect(() => {
    let consulta = 0
    const consultar = () => {
      const esta = ++consulta
      window.estacion.actualizacionPendiente().then(
        (hay) => {
          if (esta !== consulta) return
          setPendiente(hay)
          // Pudo terminarla el supervisor tras un intento fallido: ya no hay nada que reintentar.
          if (!hay) setAbierto(false)
          if (!hay || avisado.current) return
          avisado.current = true
          avisar(ACTUALIZACION_PENDIENTE)
        },
        // Sin respuesta no hay nada que ofrecer.
        () => undefined,
      )
    }
    const offStatus = window.estacion.onStatus((status) => {
      if (status === 'connected') consultar()
    })
    consultar()
    return () => {
      consulta = -1
      offStatus()
    }
  }, [avisar])

  // Al quitarse el diálogo el foco se queda en ninguna parte.
  useEffect(() => (abierto ? enfocarTerminal : undefined), [abierto])

  const terminar = useCallback(async () => {
    setTerminando(true)
    setError(null)
    // Lo que se guardó ahora es lo que se reabre: las terminales están por morir.
    emitirAccion('congelar-espacio')
    try {
      await window.estacion.terminarActualizacion()
      setAbierto(false)
    } catch (fallo) {
      setError(mensajeErrorEstacion(fallo))
    } finally {
      setTerminando(false)
    }
  }, [])

  return {
    pendiente,
    pedir: useCallback(() => {
      setError(null)
      setAbierto(true)
    }, []),
    /** `null`: cerrado. */
    dialogo: abierto
      ? { pending: terminando, error, onConfirm: () => void terminar(), onClose: () => setAbierto(false) }
      : null,
  }
}
