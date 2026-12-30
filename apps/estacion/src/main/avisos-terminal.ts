import type { SessionAttention, SessionInfo } from '@estacion/protocol'
import type { ProyectoConfig } from '../shared/config-tipos.js'
import { nombreParaAviso } from '../shared/nombre-aviso.js'

/** Lo que el aviso necesita de Electron y del cliente, para probarlo sin ellos. */
export interface DepsAvisosTerminal {
  /** `titulo` ya pasó por `nombreParaAviso`; `cuerpo` es uno de los textos fijos. */
  mostrar: (aviso: { id: string; titulo: string; cuerpo: string }) => void
  /** Terminales en `needs-you`; 0 retira la insignia del Dock. */
  ponerInsignia: (cuantas: number) => void
  /** `client.attentionSeen`. */
  marcarVista: (id: string, seq: number) => void
  ventanaConFoco: () => boolean
  /** «Gobia · runner» si la sesión es un proceso de proyecto. La conoce `renderer/proyectos.ts`. */
  nombreDeProceso: (sesion: SessionInfo, proyectos: readonly ProyectoConfig[]) => string | null
  /** ms epoch */
  reloj: () => number
}

export interface AvisosTerminal {
  /** `null` = el daemon no informa del estado. */
  alCambiar: (
    estados: readonly SessionAttention[] | null,
    sesiones: readonly SessionInfo[],
    proyectos: readonly ProyectoConfig[],
  ) => void
  /** Las que declara el renderer por `estacion:visibles`. */
  alCambiarVisibles: (ids: readonly string[]) => void
  /** La ventana ganó o perdió el foco: se vuelve a leer `ventanaConFoco`. */
  alCambiarFoco: () => void
}

const ESPERA_POR_TERMINAL_MS = 10_000
const VENTANA_GLOBAL_MS = 60_000
const MAX_AVISOS_POR_VENTANA = 6

const CUERPOS: Record<Exclude<SessionAttention['reason'], 'command' | null>, string> = {
  permission: 'Necesita tu permiso.',
  question: 'Te hizo una pregunta.',
  auth: 'Necesita que inicies sesión.',
  waiting: 'Espera tu respuesta.',
  bell: 'Pide tu atención.',
  turn: 'Terminó su turno.',
  error: 'Se detuvo por un error.',
  'loop-ok': 'Bucle en verde.',
  'loop-failed': 'Bucle detenido sin quedar en verde.',
}

function cuerpoDe({ state, reason, exitCode }: SessionAttention): string {
  if (reason !== null && reason !== 'command') return CUERPOS[reason]
  if (state === 'needs-you') return CUERPOS.bell
  return exitCode === null || exitCode === 0 ? 'Terminó.' : `Terminó con error (código ${exitCode}).`
}

/** Pide algo del usuario que aún no ha visto. */
function pendiente({ state, seen }: SessionAttention): boolean {
  return (state === 'needs-you' || state === 'done') && !seen
}

export function crearAvisosTerminal(deps: DepsAvisosTerminal): AvisosTerminal {
  const arranque = deps.reloj()
  let estados: readonly SessionAttention[] = []
  let visibles: ReadonlySet<string> = new Set()
  let insignia = 0
  // Último `seq` que ya se decidió, sonara o no, y último que se mandó marcar como visto.
  const decididos = new Map<string, number>()
  const marcados = new Map<string, number>()
  const ultimoAviso = new Map<string, number>()
  let recientes: number[] = []
  let sesiones: readonly SessionInfo[] = []
  let proyectos: readonly ProyectoConfig[] = []
  let reintento: ReturnType<typeof setTimeout> | undefined

  const marcarALaVista = (): void => {
    if (!deps.ventanaConFoco()) return
    for (const estado of estados) {
      const { id, seq } = estado
      if (!pendiente(estado) || !visibles.has(id) || marcados.get(id) === seq) continue
      marcados.set(id, seq)
      decididos.set(id, seq)
      deps.marcarVista(id, seq)
    }
  }

  /** Cuánto falta para que quepa; 0 = ya. */
  const esperaDe = ({ id, source }: SessionAttention, ahora: number): number => {
    const porTope =
      recientes.length < MAX_AVISOS_POR_VENTANA ? 0 : recientes.at(-MAX_AVISOS_POR_VENTANA)! + VENTANA_GLOBAL_MS - ahora
    // Lo que dice el PTY lo puede repetir cualquier `cat`; un hook, no.
    const previo = ultimoAviso.get(id)
    const porTerminal = source === 'hook' || previo === undefined ? 0 : previo + ESPERA_POR_TERMINAL_MS - ahora
    return Math.max(0, porTope, porTerminal)
  }

  const avisar = (): void => {
    clearTimeout(reintento)
    const ahora = deps.reloj()
    recientes = recientes.filter((momento) => ahora - momento < VENTANA_GLOBAL_MS)
    // Primero quien lleva más sin avisar: una terminal que pita sin parar no
    // puede quedarse con todos los huecos.
    const candidatos = estados
      .filter(
        // Lo anterior a esta ventana no es una novedad: ya lo cuentan la barra y el Dock.
        (estado) => pendiente(estado) && estado.since >= arranque && decididos.get(estado.id) !== estado.seq,
      )
      .sort((a, b) => (ultimoAviso.get(a.id) ?? 0) - (ultimoAviso.get(b.id) ?? 0))
    let proximo = Infinity
    for (const estado of candidatos) {
      const { id, seq } = estado
      const sesion = sesiones.find((candidata) => candidata.id === id)
      // Su lista aún no ha llegado; se decide cuando llegue.
      if (sesion === undefined) continue
      // Un agente parado hasta que respondas suena siempre, y no gasta el cupo de los demás.
      const urgente = estado.state === 'needs-you' && estado.source === 'hook'
      const espera = urgente ? 0 : esperaDe(estado, ahora)
      if (espera > 0) {
        proximo = Math.min(proximo, espera)
        continue
      }
      decididos.set(id, seq)
      ultimoAviso.set(id, ahora)
      if (!urgente) recientes.push(ahora)
      const titulo = nombreParaAviso(sesion, deps.nombreDeProceso(sesion, proyectos))
      deps.mostrar({ id, titulo, cuerpo: cuerpoDe(estado) })
    }
    if (proximo !== Infinity) reintento = setTimeout(avisar, proximo)
  }

  return {
    alCambiar(nuevos, sesionesNuevas, proyectosNuevos) {
      estados = nuevos ?? []
      sesiones = sesionesNuevas
      proyectos = proyectosNuevos
      const cuantas = estados.filter(({ state }) => state === 'needs-you').length
      if (cuantas !== insignia) {
        insignia = cuantas
        deps.ponerInsignia(cuantas)
      }
      if (nuevos === null) {
        // Sin conexión, un «visto» recién enviado pudo perderse. Lo ya avisado
        // se recuerda: al reconectar llegan los mismos `seq`.
        marcados.clear()
        clearTimeout(reintento)
        return
      }
      const existentes = new Set(estados.map(({ id }) => id))
      for (const memoria of [decididos, marcados, ultimoAviso]) {
        for (const id of memoria.keys()) if (!existentes.has(id)) memoria.delete(id)
      }

      marcarALaVista()
      avisar()
    },
    alCambiarVisibles(ids) {
      visibles = new Set(ids)
      marcarALaVista()
    },
    alCambiarFoco: marcarALaVista,
  }
}
