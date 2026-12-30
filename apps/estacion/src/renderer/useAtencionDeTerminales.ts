import { useEffect, useRef } from 'react'
import type { SessionAttention } from '@estacion/protocol'
import { publicarAtencion, useEstadosAtencion } from './atencion-store.js'

/**
 * Lleva el estado de las terminales del daemon al almacén y le dice a main
 * cuáles están a la vista. Se llama antes de cualquier efecto que pida la
 * lista: la respuesta trae el primer estado. `null` = el daemon no informa.
 */
export function useAtencionDeTerminales(visibles: readonly string[]): readonly SessionAttention[] | null {
  const estados = useEstadosAtencion()

  useEffect(() => window.estacion.onAtencion(publicarAtencion), [])

  const enviadas = useRef<string | null>(null)
  useEffect(() => {
    // Mover un divisor cambia la disposición en cada fotograma, no lo que se ve.
    const clave = visibles.join()
    if (enviadas.current === clave) return
    enviadas.current = clave
    window.estacion.visibles([...visibles])
  }, [visibles])

  return estados
}
