import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SessionAttention, SessionInfo } from '@estacion/protocol'
import { expandirCarpeta, type AgenteConfig, type ProyectoConfig } from '../shared/config-tipos.js'
import { MAX_CONSULTA, type ConversacionHallada, type TandaConversaciones } from '../shared/conversaciones.js'
import { lineaParaReanudar } from './agentes.js'
import { shortenPath } from './display-name.js'
import { esperarTerminal, noHabraTerminal } from './guardia-teclas.js'
import type { Destino, Fila } from './PaletaComandos.js'
import { comandoTerminado, textoVisible } from './proyectos.js'
import type { Reabierta, Reabiertas } from './reabiertas.js'
import { tiempoRelativo } from './tiempo-relativo.js'

/** Lo que se halló antes sigue a la vista mientras llega lo nuevo, y no más: ya no es lo que se busca. */
const RELEVO_MS = 150

/** Lo que la paleta necesita para buscar en las conversaciones guardadas. */
export interface PropsConversaciones {
  halladas: readonly ConversacionHallada[]
  /** `null`: sigue buscando. */
  fin: TandaConversaciones['fin']
  /** Con el campo vacío, solo se prepara. */
  onBuscar: (consulta: string, proyecto: ProyectoConfig | null) => void
  onDejar: () => void
  onRetomar: (hallada: ConversacionHallada, destino: Destino) => void
  /** El nombre de su proyecto o, si no es de ninguno, el de su carpeta. */
  lugarDe: (hallada: ConversacionHallada) => string
}

export function filasDeConversaciones(props: PropsConversaciones, conProyecto: boolean, ahora: number): Fila[] {
  return props.halladas.map((hallada) => ({
    id: `conversacion-${hallada.id}`,
    titulo: textoVisible(hallada.titulo, 160),
    detalle: hallada.trozo === null ? undefined : textoVisible(hallada.trozo, 200),
    estado: [conProyecto && props.lugarDe(hallada), tiempoRelativo(hallada.fecha, ahora)].filter(Boolean).join(' · '),
    ejecutar: (cmd) => props.onRetomar(hallada, cmd ? 'derecha' : 'foco'),
  }))
}

export interface ContextoConversaciones {
  proyectos: readonly ProyectoConfig[]
  agentes: readonly AgenteConfig[]
  sesiones: readonly SessionInfo[]
  estados: readonly SessionAttention[] | null
  home: string
  avisarEnBarra: (texto: string) => void
  mostrar: (id: string, destino: Destino) => void
  crear: (terminal: { cwd: string; command: null; prefill: string }, destino: Destino) => void
  reabiertas: Reabiertas
  /** La próxima terminal que se abra en esa carpeta trae esa línea escrita. */
  dejarEscrita: (cwd: string, linea: Pick<Reabierta, 'prefill' | 'agente'>) => void
}

/** La terminal donde esa conversación está abierta, o escrita y sin enviar. Lo dicen los hooks de Claude o la línea. */
async function dondeEstaAbierta(
  { id }: ConversacionHallada,
  { sesiones, estados, reabiertas }: Pick<ContextoConversaciones, 'sesiones' | 'estados' | 'reabiertas'>,
): Promise<string | null> {
  const vivas = sesiones.filter(({ alive }) => alive)
  const estadoDe = (sesion: SessionInfo) => estados?.find((estado) => estado.id === sesion.id) ?? null
  const conHooks = vivas.find((sesion) => estadoDe(sesion)?.agentSession?.ref === id)
  if (conHooks !== undefined) return conHooks.id
  const esSuya = (linea: string | null | undefined) => linea?.split(/\s+/).includes(id) === true
  const escrita = vivas.find((sesion) => {
    const reabierta = reabiertas.get(sesion.id)
    // Tocada puede estar ya borrada: volver a ella no la recuperaría.
    return reabierta?.fase === 'escrita' && !reabierta.tocada && esSuya(reabierta.prefill)
  })
  if (escrita !== undefined) return escrita.id
  const corriendo = vivas.filter((sesion) => {
    const estado = estadoDe(sesion)
    // Con otra conversación a la vista, la línea ya no dice cuál es.
    return estado !== null && estado.source !== 'none' && !comandoTerminado(estado) && estado.agentSession === null
  })
  const lineas = await Promise.all(
    corriendo.map((sesion) => window.estacion.ultimoComando(sesion.id).catch(() => null)),
  )
  return corriendo.find((_sesion, indice) => esSuya(lineas[indice]))?.id ?? null
}

/** Enfoca la conversación si está abierta; si no, deja escrita en su carpeta la línea que la reanuda. */
export async function retomar(
  hallada: ConversacionHallada,
  destino: Destino,
  ctx: ContextoConversaciones,
): Promise<void> {
  if (ctx.estados === null) {
    ctx.avisarEnBarra('para retomar falta terminar la actualización de fi')
    return
  }
  esperarTerminal()
  const abierta = await dondeEstaAbierta(hallada, ctx)
  if (abierta !== null) {
    noHabraTerminal()
    ctx.mostrar(abierta, destino)
    return
  }
  const { carpeta } = hallada
  const existentes = await window.estacion.carpetasQueExisten([carpeta]).catch((): string[] => [])
  const existe = existentes.includes(carpeta)
  if (!existe) {
    ctx.avisarEnBarra(
      `${textoVisible(shortenPath(carpeta, ctx.home), 80)} ya no existe · abierta en tu carpeta personal`,
    )
  }
  const cwd = existe ? carpeta : ctx.home
  const { id, agente, configDir } = hallada
  const configurado = ctx.agentes.find(({ integracion }) => integracion === agente)
  const prefill = lineaParaReanudar(agente, configurado, id, configDir)
  ctx.dejarEscrita(cwd, { prefill, agente: configurado?.id ?? null })
  ctx.crear({ cwd, command: null, prefill }, destino)
}

const SIN_HALLAR: Pick<PropsConversaciones, 'halladas' | 'fin'> = { halladas: [], fin: 'completa' }

export function useConversaciones(contexto: ContextoConversaciones): PropsConversaciones {
  const { home, proyectos } = contexto
  const [resultado, setResultado] = useState(SIN_HALLAR)
  const actual = useRef({ n: 0, respondida: true })
  const relevo = useRef<ReturnType<typeof setTimeout>>(undefined)

  useEffect(() => {
    const off = window.estacion.onConversaciones(({ n, halladas, fin }) => {
      if (n !== actual.current.n) return
      const primera = !actual.current.respondida
      actual.current.respondida = true
      clearTimeout(relevo.current)
      setResultado((previo) => ({ halladas: primera ? halladas : [...previo.halladas, ...halladas], fin }))
    })
    return () => {
      off()
      clearTimeout(relevo.current)
    }
  }, [])

  const onBuscar = useCallback(
    (consulta: string, proyecto: ProyectoConfig | null) => {
      clearTimeout(relevo.current)
      const n = actual.current.n + 1
      const vacia = consulta.trim() === ''
      actual.current = { n, respondida: false }
      if (vacia) setResultado(SIN_HALLAR)
      else {
        setResultado(({ halladas }) => ({ halladas, fin: null }))
        relevo.current = setTimeout(() => setResultado({ halladas: [], fin: null }), RELEVO_MS)
      }
      const carpeta = proyecto && expandirCarpeta(proyecto.carpeta, home)
      window.estacion.buscarConversaciones(n, consulta.slice(0, MAX_CONSULTA), carpeta)
    },
    [home],
  )
  const onDejar = useCallback(() => {
    clearTimeout(relevo.current)
    actual.current = { n: actual.current.n + 1, respondida: false }
    setResultado(SIN_HALLAR)
    window.estacion.buscarConversaciones(actual.current.n, null, null)
  }, [])

  const lugarDe = useMemo(() => {
    const carpetas = proyectos
      .map(({ nombre, carpeta }) => ({ nombre, carpeta: expandirCarpeta(carpeta, home) }))
      // La más larga primero: un proyecto puede estar dentro de otro.
      .sort((a, b) => b.carpeta.length - a.carpeta.length)
    return ({ carpeta }: ConversacionHallada) => {
      const suyo = carpetas.find((uno) => carpeta === uno.carpeta || carpeta.startsWith(`${uno.carpeta}/`))
      const nombre = suyo?.nombre ?? (carpeta === home ? '~' : carpeta.split('/').at(-1)!)
      return textoVisible(nombre, 24)
    }
  }, [home, proyectos])

  return {
    ...resultado,
    onBuscar,
    onDejar,
    lugarDe,
    onRetomar: (hallada, destino) => void retomar(hallada, destino, contexto),
  }
}
