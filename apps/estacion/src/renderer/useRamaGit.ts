import { useEffect, useState } from 'react'

const CADA_MS = 5_000

/**
 * Rama de Git de `carpeta`. Se relee cuando cambia `revision` (terminó un
 * comando, el agente dijo algo), al volver a la ventana y, con un comando en
 * curso, cada 5 s: un agente cambia de rama sin terminar ninguno. Cada lectura
 * son dos archivos cortos; no se ejecuta `git`.
 */
export function useRamaGit(carpeta: string | null, revision: string, enCurso: boolean): string | null {
  const [leida, setLeida] = useState<{ carpeta: string; rama: string | null } | null>(null)

  useEffect(() => {
    if (carpeta === null) return
    let vigente = true
    let leyendo = false
    const leer = () => {
      // Un disco de red colgado no debe acumular lecturas.
      if (leyendo) return
      leyendo = true
      void window.estacion
        .ramaGit(carpeta)
        .catch(() => null)
        .then((rama) => {
          leyendo = false
          if (!vigente) return
          setLeida((previa) => (previa?.carpeta === carpeta && previa.rama === rama ? previa : { carpeta, rama }))
        })
    }
    leer()
    window.addEventListener('focus', leer)
    const cada = enCurso ? setInterval(() => document.hidden || leer(), CADA_MS) : undefined
    return () => {
      vigente = false
      window.removeEventListener('focus', leer)
      clearInterval(cada)
    }
  }, [carpeta, revision, enCurso])

  // Mientras llega la de la carpeta nueva, la anterior ya no vale.
  return leida !== null && leida.carpeta === carpeta ? leida.rama : null
}
