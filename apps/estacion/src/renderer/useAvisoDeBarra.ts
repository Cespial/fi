import { useCallback, useLayoutEffect, useState } from 'react'
import { mensajeErrorEstacion } from '../shared/ipc-seguro.js'
import { alRecibirAccion } from './acciones.js'

export const DURACION_AVISO_MS = 8_000

export interface AvisoDeBarra {
  texto: string
  /** Se anuncia como alerta y no caduca. */
  error: boolean
}

/**
 * Todo lo que fi tiene que decir: una línea en la barra de estado hasta que hagas
 * algo (clic, Enter o una acción de fi). Lo informativo dura además unos segundos,
 * y no tapa un error que aún no se ha visto.
 */
export function useAvisoDeBarra() {
  // Un objeto: repetir el mismo texto vuelve a contar desde cero.
  const [actual, setActual] = useState<AvisoDeBarra | null>(null)
  /** Devuelve cómo retirarlo antes de tiempo, si sigue siendo el que se ve. */
  const avisarEnBarra = useCallback((texto: string) => {
    const nuevo = { texto, error: false }
    setActual((previo) => (previo?.error ? previo : nuevo))
    return () => setActual((ahora) => (ahora === nuevo ? null : ahora))
  }, [])
  const fallar = useCallback((contexto: string, error: unknown) => {
    const mensaje = typeof error === 'string' ? error : mensajeErrorEstacion(error)
    setActual({ texto: `${contexto}: ${mensaje}`, error: true })
  }, [])

  // Al pintarlo y no después: un clic inmediato también lo retira.
  useLayoutEffect(() => {
    if (actual === null) return
    // Si la misma acción que lo retira ya trajo otro, ese se queda.
    const quitar = () => setActual((ahora) => (ahora === actual ? null : ahora))
    const conTecla = (evento: KeyboardEvent) => {
      if (evento.key === 'Enter') quitar()
    }
    const plazo = actual.error ? undefined : setTimeout(quitar, DURACION_AVISO_MS)
    const offAccion = alRecibirAccion(quitar)
    // En captura: xterm se queda con las teclas y los clics que recibe.
    window.addEventListener('keydown', conTecla, true)
    window.addEventListener('mousedown', quitar, true)
    return () => {
      clearTimeout(plazo)
      offAccion()
      window.removeEventListener('keydown', conTecla, true)
      window.removeEventListener('mousedown', quitar, true)
    }
  }, [actual])

  return { aviso: actual, avisarEnBarra, fallar }
}
