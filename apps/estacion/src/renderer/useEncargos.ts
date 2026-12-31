import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { SessionInfo } from '@estacion/protocol'
import { expandirCarpeta, type AgenteConfig, type ProyectoConfig } from '../shared/config-tipos.js'
import type { Encargo, EstadoEncargos } from '../shared/encargos.js'
import { comandoDeAgente } from './agentes.js'
import { shortenPath } from './display-name.js'
import { entregarTexto } from './entregar-texto.js'
import { agenteParaEncargos, filasDeEncargos, lineaDeEncargo } from './filas-encargos.js'
import type { FilaAjena } from './filas-mesa.js'
import { esperarTerminal, noHabraTerminal } from './guardia-teclas.js'
import { textoVisible } from './proyectos.js'

interface Contexto {
  /** La de `config.json`; `null` = apagado. */
  carpeta: string | null
  /** La lista está a la vista: se mira ya. */
  mirando: boolean
  proyectos: readonly ProyectoConfig[]
  agentes: readonly AgenteConfig[]
  sesiones: readonly SessionInfo[]
  home: string
  conectado: boolean
  /** `false`: no cabe. */
  crear: (terminal: { cwd: string; command: string }) => boolean
  avisarEnBarra: (texto: string) => void
  fallar: (contexto: string, error: unknown) => void
}

interface PorEntregar {
  encargo: Encargo
  /** Dónde está lo que se enseñó. */
  copia: string
  cwd: string
  command: string
  previas: Set<string>
}

const APARECER_MS = 15_000
const SIN_ENCARGOS: EstadoEncargos = { problema: null, encargos: [] }

export function useEncargos(ctx: Contexto): {
  filas: FilaAjena[]
  /** Los que cuenta la barra. */
  nuevos: number
} {
  const { carpeta, mirando, sesiones, avisarEnBarra, fallar } = ctx
  const actual = useRef(ctx)
  useLayoutEffect(() => {
    actual.current = ctx
  })
  const [estado, setEstado] = useState(SIN_ENCARGOS)
  /** Lo último que se eligió en la lista. `proyecto: null`: traerlo de Drive. */
  const [pedido, setPedido] = useState<{ encargo: Encargo; proyecto: ProyectoConfig | null } | null>(null)
  const porEntregar = useRef<PorEntregar[]>([])
  /** Mientras se abre uno, otro ↵ no lo abre dos veces. */
  const abriendo = useRef(new Set<string>())
  const descargando = useRef<string | null>(null)

  useEffect(
    () =>
      window.estacion.onEncargos((nuevo) => {
        setEstado(nuevo)
        const id = descargando.current
        const este = nuevo.encargos.find((uno) => uno.id === id)
        if (id === null || (este?.estado === 'sin-descargar' && nuevo.problema === null)) return
        descargando.current = null
        if (este?.estado === 'listo') avisarEnBarra('encargo descargado · ya se puede abrir')
        else if (nuevo.problema !== null) fallar('Encargos', 'Drive no entregó el archivo')
      }),
    [avisarEnBarra, fallar],
  )
  // También al soltarla: así la lista se vacía.
  useEffect(() => window.estacion.mirarEncargos(null), [carpeta])
  useEffect(() => {
    if (mirando && carpeta !== null) window.estacion.mirarEncargos(null)
  }, [carpeta, mirando])

  useEffect(() => {
    // Dos del mismo proyecto esperan terminales iguales: cada una es de uno solo.
    const tomadas = new Set<string>()
    porEntregar.current = porEntregar.current.filter((una) => {
      const { encargo, copia, cwd, command, previas } = una
      const sesion = sesiones.find(
        (s) => !tomadas.has(s.id) && !previas.has(s.id) && s.cwd === cwd && s.command === command,
      )
      if (sesion === undefined) return true
      tomadas.add(sesion.id)
      void entregarTexto(sesion.id, lineaDeEncargo(encargo, copia)).then((escrito) => {
        abriendo.current.delete(encargo.id)
        if (escrito) window.estacion.encargoVisto(encargo.id, encargo.firma)
        else fallar('Encargo', 'el agente no lo recibió; sigue en la mesa')
      })
      return false
    })
    for (const { previas } of porEntregar.current) for (const id of tomadas) previas.add(id)
  }, [fallar, sesiones])

  const abrir = useCallback(async (encargo: Encargo, proyecto: ProyectoConfig) => {
    const { conectado, agentes, home, fallar } = actual.current
    if (!conectado || abriendo.current.has(encargo.id)) return
    const agente = agenteParaEncargos(proyecto, agentes)
    if (agente === null) return fallar('Encargo', 'no hay ningún agente en config.json')
    abriendo.current.add(encargo.id)
    esperarTerminal()
    const cwd = expandirCarpeta(proyecto.carpeta, home)
    const existentes = await window.estacion.carpetasQueExisten([cwd]).catch((): string[] => [])
    const noSeAbre = (porque: string) => {
      abriendo.current.delete(encargo.id)
      noHabraTerminal()
      fallar('Encargo', porque)
    }
    if (!existentes.includes(cwd)) {
      return noSeAbre(`la carpeta ${textoVisible(shortenPath(cwd, home), 120)} no existe`)
    }
    let copia: string | null
    try {
      copia = await window.estacion.copiarEncargo(encargo.id, encargo.huella)
    } catch {
      return noSeAbre('no se pudo guardar su copia en ~/.fi/encargos')
    }
    if (copia === null) return noSeAbre('cambió mientras lo abrías; míralo otra vez')
    const command = comandoDeAgente(agente, null)
    const una = {
      encargo,
      copia,
      cwd,
      command,
      previas: new Set(actual.current.sesiones.map(({ id }) => id)),
    }
    const olvidar = () => {
      if (!porEntregar.current.includes(una)) return
      porEntregar.current = porEntregar.current.filter((otra) => otra !== una)
      abriendo.current.delete(encargo.id)
    }
    porEntregar.current.push(una)
    if (actual.current.crear({ cwd, command })) return void setTimeout(olvidar, APARECER_MS)
    olvidar()
    noHabraTerminal()
  }, [])
  const descargar = useCallback(({ id }: Encargo) => {
    descargando.current = id
    actual.current.avisarEnBarra('descargando el encargo de Drive…')
    window.estacion.mirarEncargos(id)
  }, [])

  useEffect(() => {
    if (pedido === null) return
    if (pedido.proyecto === null) descargar(pedido.encargo)
    else void abrir(pedido.encargo, pedido.proyecto)
  }, [abrir, descargar, pedido])

  const filas = filasDeEncargos(estado, {
    proyectos: ctx.proyectos,
    abrir: (encargo, proyecto) => setPedido({ encargo, proyecto }),
    descargar: (encargo) => setPedido({ encargo, proyecto: null }),
    explicar: avisarEnBarra,
    mirar: () => window.estacion.mirarEncargos(null),
    descartar: ({ id, firma }) => window.estacion.encargoVisto(id, firma),
  })
  return { filas, nuevos: estado.encargos.length }
}
