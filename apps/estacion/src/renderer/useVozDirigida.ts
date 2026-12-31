import { useCallback, useRef } from 'react'

export interface VozPuesta {
  /** Tal como se dictó, con su fórmula. */
  dicho: string
  /** Sin ella: con lo que empezó el campo. */
  encargo: string
  /** Lo que ya había en ese campo antes. */
  previo: string
  /** La terminal donde se dictaba. */
  sesion: string
  /** La fila de la mesa donde quedó puesto. */
  fila: string
}
interface Voz extends VozPuesta {
  /** Se está enviando: aún no se sabe si llegará. */
  va: boolean
  /** La mesa se cerró entretanto. */
  cerrada: boolean
}

export const trasLoPrevio = (previo: string, encargo: string): string =>
  previo.trim() === '' ? encargo : `${previo.trimEnd()}\n${encargo}`

/** Lo dictado como estaba, con lo que se le añadiera o cambiara en el campo. */
export function fraseDeVuelta({ dicho, encargo, previo }: VozPuesta, campo: string): string {
  const inicio = trasLoPrevio(previo, '')
  const suyo = (campo.startsWith(inicio) ? campo.slice(inicio.length) : campo).trimEnd()
  if (suyo.startsWith(encargo)) return dicho.trimEnd() + suyo.slice(encargo.length)
  // Retocado: la fórmula sigue siendo suya.
  return suyo === '' ? dicho : dicho.trimEnd().slice(0, -encargo.length) + suyo
}

/** Lo dictado para otro agente no se pierde: si la mesa se cierra sin entregarlo, vuelve a donde se dictaba. */
export function useVozDirigida(devolver: (voz: VozPuesta) => void) {
  const voz = useRef<Voz | null>(null)
  const volver = useCallback(() => {
    const pendiente = voz.current
    voz.current = null
    if (pendiente !== null) devolver(pendiente)
  }, [devolver])
  return {
    poner: useCallback((puesta: VozPuesta) => {
      voz.current = { ...puesta, va: false, cerrada: false }
    }, []),
    /** Lo que pasa con lo escrito en esa fila. */
    alEntregar: useCallback(
      (fila: string, paso: 'va' | 'hecho' | 'no') => {
        const actual = voz.current
        if (actual?.fila !== fila) return
        if (paso === 'hecho') voz.current = null
        else actual.va = paso === 'va'
        if (paso === 'no' && actual.cerrada) volver()
      },
      [volver],
    ),
    alCerrar: useCallback(() => {
      if (voz.current?.va) voz.current.cerrada = true
      else volver()
    }, [volver]),
  }
}
