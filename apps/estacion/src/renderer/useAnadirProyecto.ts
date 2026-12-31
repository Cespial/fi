import { useCallback, useEffect, useState } from 'react'
import type { ProyectoConfig } from '../shared/config-tipos.js'
import { paraEscribir, type MiradaCarpeta } from '../shared/proyecto-nuevo.js'
import type { PropsAnadir } from './filas-anadir.js'
import { textoVisible } from './proyectos.js'

interface Contexto {
  /** Donde está la terminal con foco; `null` = no hay. */
  carpeta: string | null
  /** ⌘P está abierta: solo entonces se mira. */
  mirando: boolean
  proyectos: readonly ProyectoConfig[]
  avisarEnBarra: (texto: string) => void
  fallar: (contexto: string, error: unknown) => void
}

/** Añadir a fi la carpeta en la que se está, y quitar un proyecto. Escribe el proceso principal. */
export function useAnadirProyecto(ctx: Contexto): PropsAnadir & { onAbrirConfig: () => void } {
  const { carpeta, mirando, proyectos, avisarEnBarra, fallar } = ctx
  const [vista, setVista] = useState<{ carpeta: string; mirada: MiradaCarpeta } | null>(null)
  const [vez, setVez] = useState(0)
  useEffect(() => {
    if (!mirando || carpeta === null) return
    let vigente = true
    void window.estacion
      .mirarCarpeta(carpeta)
      .catch(() => null)
      .then((mirada) => {
        if (vigente) setVista({ carpeta, mirada })
      })
    return () => {
      vigente = false
    }
  }, [carpeta, mirando, proyectos, vez])

  const onAbrirConfig = useCallback(() => {
    window.estacion.abrirConfig().catch((error: unknown) => fallar('Configuración', error))
  }, [fallar])
  const noSePudo = (contexto: string) => (error: unknown) => {
    fallar(contexto, error)
    setVez((actual) => actual + 1)
  }
  return {
    mirada: carpeta !== null && vista?.carpeta === carpeta ? vista.mirada : null,
    onAnadir: async ({ proyecto, huella }) => {
      try {
        const id = await window.estacion.anadirProyecto(carpeta ?? '', huella)
        avisarEnBarra(`${textoVisible(proyecto.nombre, 64)} añadido`)
        return id
      } catch (error) {
        noSePudo('Añadir proyecto')(error)
        return null
      }
    },
    onQuitar: async ({ id, carpeta, nombre }) => {
      try {
        await window.estacion.quitarProyecto(id, carpeta)
        avisarEnBarra(`${textoVisible(nombre, 64)} quitado de fi`)
      } catch (error) {
        noSePudo('Quitar proyecto')(error)
      }
    },
    onCopiar: ({ proyecto }) => {
      window.estacion.escribirPortapapeles(JSON.stringify(paraEscribir(proyecto), null, 2)).then(
        () => avisarEnBarra('copiado; pégalo en «proyectos», en config.json'),
        (error: unknown) => fallar('Copiar', error),
      )
    },
    onAbrirConfig,
  }
}
