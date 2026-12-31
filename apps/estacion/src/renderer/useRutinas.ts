import { useEffect, useState } from 'react'
import type { EstadoRutinas } from '@estacion/protocol'
import { citar } from './agentes.js'
import { nombreDeRutina, type PropsRutinas } from './filas-rutinas.js'
import type { FilaAjena } from './filas-mesa.js'

interface Contexto {
  home: string
  ahora: number
  /** `false`: no se pudo abrir. */
  abrirTerminal: (command: string) => boolean
  abrirRutinas: () => void
  fallar: (contexto: string, error: unknown) => void
}

/** Las rutinas del daemon y lo que dejaron para ti, que se ve en la mesa. */
export function useRutinas(ctx: Contexto): {
  deRutinas: PropsRutinas
  pendientes: FilaAjena[]
} {
  const [estado, setEstado] = useState<EstadoRutinas | null>(null)
  useEffect(() => window.estacion.onRutinas(setEstado), [])

  const pedir = (operacion: Promise<void>) => {
    operacion.catch((error: unknown) => ctx.fallar('Rutinas', error))
  }
  const pendientes = (estado?.bandeja ?? []).map((entrada): FilaAjena => {
    const { id, registro, frase, cuando } = entrada
    const descartar = () => window.estacion.bandejaVista(id)
    return {
      id: `rutina-${id}`,
      titulo: nombreDeRutina(entrada),
      detalle: frase,
      cuando,
      vistazo: [frase],
      abrir: () => {
        // Sin informe, lo que hay que mirar es su definición.
        if (registro === null) ctx.abrirRutinas()
        else if (ctx.abrirTerminal(`less ${citar(registro)}`)) descartar()
      },
      descartar,
    }
  })
  return {
    deRutinas: {
      vistas: estado?.rutinas ?? [],
      home: ctx.home,
      ahora: ctx.ahora,
      onActivar: ({ proyecto, rutina }, huella) => pedir(window.estacion.activarRutina(proyecto, rutina, huella)),
      onCorrer: ({ proyecto, rutina }, huella) => pedir(window.estacion.correrRutina(proyecto, rutina, huella)),
    },
    pendientes,
  }
}
