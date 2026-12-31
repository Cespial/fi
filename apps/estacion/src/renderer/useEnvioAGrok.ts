import { useEffect, useState } from 'react'
import { recortarParaGrok } from '../shared/encargos.js'
import { accesoA } from './acceso-terminal.js'

interface Contexto {
  terminal: string | null
  /** ⌘K está abierta: solo entonces se mira si hay algo que enviar. */
  ofreciendo: boolean
  avisarEnBarra: (texto: string) => void
  fallar: (contexto: string, error: unknown) => void
}

/** Deja en Grok Bot, sin enviarlo, lo seleccionado o la última salida; `null` = no se puede. */
export function useEnvioAGrok({ terminal, ofreciendo, avisarEnBarra, fallar }: Contexto): (() => void) | null {
  const [disponible, setDisponible] = useState(false)
  useEffect(() => {
    if (!ofreciendo) return
    let vigente = true
    void window.estacion
      .grokDisponible()
      .catch(() => false)
      .then((hay) => {
        if (vigente) setDisponible(hay)
      })
    return () => {
      vigente = false
    }
  }, [ofreciendo])

  if (!ofreciendo || !disponible || terminal === null) return null
  const elegido = accesoA(terminal)?.elegido() ?? null
  if (elegido === null || elegido === 'en-curso') return null
  const { texto, recortado } = recortarParaGrok(elegido.texto)
  if (texto === '') return null
  return () => {
    window.estacion.enviarAGrok(texto).then(
      () => {
        if (recortado) avisarEnBarra('a Grok van solo los primeros 1.000 caracteres')
      },
      (error: unknown) => fallar('Enviar a Grok', error),
    )
  }
}
