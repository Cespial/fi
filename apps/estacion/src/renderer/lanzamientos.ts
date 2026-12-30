import { useEffect, useState, type Dispatch, type SetStateAction } from 'react'
import type { SessionInfo } from '@estacion/protocol'
import { esAgenteConfig } from '@estacion/protocol/proyectos'
import type { LanzamientoAqui } from './agentes.js'

const CLAVE = 'fi.lanzamientos'
type Lanzamientos = ReadonlyMap<string, LanzamientoAqui>

export function guardarLanzamientos(lanzamientos: Lanzamientos): void {
  try {
    localStorage.setItem(CLAVE, JSON.stringify(Object.fromEntries(lanzamientos)))
  } catch {
    // Sin sitio: tras cerrar y abrir la ventana no se sabrá qué agente corre ahí.
  }
}

export function leerLanzamientos(): Map<string, LanzamientoAqui> {
  const leidos = new Map<string, LanzamientoAqui>()
  try {
    const crudo: unknown = JSON.parse(localStorage.getItem(CLAVE) ?? '{}')
    for (const [id, valor] of Object.entries(crudo as object)) {
      const { agente, modelo, cerrados } = (valor ?? {}) as Record<string, unknown>
      if (!esAgenteConfig(agente) || typeof cerrados !== 'number') continue
      if (modelo === null || typeof modelo === 'string') leidos.set(id, { agente, modelo, cerrados })
    }
  } catch {
    // Corrupto: como si no hubiera ninguno.
  }
  return leidos
}

/** Los agentes que fi escribió en terminales ya abiertas. Sobreviven a cerrar y abrir la ventana, como ellas. */
export function useLanzamientos(
  sesiones: readonly SessionInfo[],
): [Lanzamientos, Dispatch<SetStateAction<Lanzamientos>>] {
  const [lanzamientos, setLanzamientos] = useState<Lanzamientos>(leerLanzamientos)
  useEffect(() => {
    // Antes de la primera lista no se sabe cuáles sobran.
    if (sesiones.length === 0) return
    const existentes = new Set(sesiones.map(({ id }) => id))
    guardarLanzamientos(new Map([...lanzamientos].filter(([id]) => existentes.has(id))))
  }, [lanzamientos, sesiones])
  return [lanzamientos, setLanzamientos]
}
