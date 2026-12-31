import { useEffect, useState } from 'react'
import type { EstadoRutinas, SessionAttention, SessionInfo } from '@estacion/protocol'
import { citar } from './agentes.js'
import { nombreDeRutina, type Pendiente, type PropsBandeja, type PropsRutinas } from './filas-rutinas.js'

interface Contexto {
  home: string
  ahora: number
  estados: readonly SessionAttention[] | null
  sesiones: readonly SessionInfo[]
  nombreDe: (sesion: SessionInfo) => string
  avisosConfig: readonly string[]
  /** `false`: no se pudo abrir. */
  abrirTerminal: (command: string) => boolean
  irATerminal: (id: string) => void
  abrirRutinas: () => void
  verAvisosConfig: () => void
  fallar: (contexto: string, error: unknown) => void
}

/** Las rutinas del daemon y la bandeja: lo que espera una decisión, de lo más antiguo a lo más nuevo. */
export function useRutinas(ctx: Contexto): {
  deRutinas: PropsRutinas
  deBandeja: PropsBandeja
  /** Las que dejó una rutina: son las que cuenta la barra. Terminales y avisos ya tienen allí su sitio. */
  deLasRutinas: number
} {
  const [estado, setEstado] = useState<EstadoRutinas | null>(null)
  useEffect(() => window.estacion.onRutinas(setEstado), [])

  const pedir = (operacion: Promise<void>) => {
    operacion.catch((error: unknown) => ctx.fallar('Rutinas', error))
  }
  const deRutinas = (estado?.bandeja ?? []).map((entrada): Pendiente => {
    const { id, registro, frase, cuando } = entrada
    const descartar = () => window.estacion.bandejaVista(id)
    return {
      id: `rutina-${id}`,
      titulo: nombreDeRutina(entrada),
      detalle: frase,
      cuando,
      abrir: () => {
        // Sin informe, lo que hay que mirar es su definición.
        if (registro === null) ctx.abrirRutinas()
        else if (ctx.abrirTerminal(`less ${citar(registro)}`)) descartar()
      },
      descartar,
    }
  })
  const deTerminales = (ctx.estados ?? []).flatMap(({ id, state, since }): Pendiente[] => {
    const sesion = ctx.sesiones.find((candidata) => candidata.id === id)
    if (state !== 'needs-you' || sesion === undefined) return []
    const abrir = () => ctx.irATerminal(id)
    return [{ id: `terminal-${id}`, titulo: ctx.nombreDe(sesion), detalle: 'te necesita', cuando: since, abrir }]
  })
  const deConfig = ctx.avisosConfig.map((aviso, indice): Pendiente => ({
    id: `config-${indice}`,
    titulo: 'config.json',
    detalle: aviso,
    cuando: null,
    abrir: ctx.verAvisosConfig,
  }))

  return {
    deRutinas: {
      vistas: estado?.rutinas ?? [],
      home: ctx.home,
      ahora: ctx.ahora,
      onActivar: ({ proyecto, rutina }, huella) => pedir(window.estacion.activarRutina(proyecto, rutina, huella)),
      onCorrer: ({ proyecto, rutina }, huella) => pedir(window.estacion.correrRutina(proyecto, rutina, huella)),
    },
    deBandeja: {
      pendientes: [...[...deRutinas, ...deTerminales].sort((a, b) => a.cuando! - b.cuando!), ...deConfig],
      ahora: ctx.ahora,
    },
    deLasRutinas: deRutinas.length,
  }
}
