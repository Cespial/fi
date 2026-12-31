import type { SessionAttention, SessionInfo } from '@estacion/protocol'
import { lineaVisible } from '@estacion/protocol/mesa'
import { siguienteQueNecesita } from './atencion-store.js'
import { textoVisible } from './proyectos.js'

/** Lo que otro dejó para ti y no es una terminal: el informe de una rutina, un encargo. */
export interface FilaAjena {
  id: string
  titulo: string
  detalle: string
  /** ms epoch; `null` = no se sabe. */
  cuando: number | null
  /** Todavía corre: va con los que trabajan. */
  enMarcha?: boolean
  /** Lo escrito en el campo le sirve a `abrir`; ausente = no hay campo. */
  admiteTexto?: boolean
  /** Su texto se lee completo y tal cual, con desplazamiento: ya viene saneado, con lo invisible a la vista. */
  entero?: boolean
  /** Lo que se lee de ella al elegirla. */
  vistazo: readonly string[]
  /** `texto`: lo que hubiera escrito en el campo, si lo admite. */
  abrir: (texto: string) => void
  /** Darla por vista sin abrirla; ausente = no se quita así. */
  descartar?: () => void
}

export interface FilaMesa extends FilaAjena {
  /** La terminal a la que se responde; `null` = es de otra fuente. */
  sesion: string | null
  necesita: boolean
  /** Te necesita, terminó sin que la vieras o la dejó otro para ti. */
  urge: boolean
}

export interface ContextoMesa {
  sesiones: readonly SessionInfo[]
  estados: readonly SessionAttention[]
  ajenas: readonly FilaAjena[]
  nombreDe: (sesion: SessionInfo) => string
  /** Corre en ella un agente que abrió fi, aunque no diga su estado. */
  esAgente: (sesion: SessionInfo) => boolean
  esBucle: (sesion: SessionInfo) => boolean
  /** Su número de ⌘1…⌘9; `null` = no tiene. */
  numeroDe: (id: string) => number | null
  irATerminal: (id: string) => void
  darPorVista: (id: string, seq: number) => void
}

const ESPERA: Partial<Record<NonNullable<SessionAttention['reason']>, string>> = {
  permission: ': permiso',
  question: ': pregunta',
  auth: ': iniciar sesión',
}

export function textoDeEstado({ state, reason, exitCode, seen, source }: SessionAttention, esBucle: boolean): string {
  if (state === 'needs-you') return `te necesita${ESPERA[reason ?? 'bell'] ?? ''}`
  if (state === 'done' && !seen) {
    if (reason === 'error' || reason === 'loop-failed') return 'falló'
    return exitCode ? `terminó · código ${exitCode}` : 'terminó'
  }
  if (state === 'busy') return esBucle ? 'corriendo' : source === 'mark' ? 'en curso' : 'trabajando'
  return 'en reposo'
}

/** Te necesita, terminó sin ver, lo que dejaron otros, trabajando y en reposo; dentro, lo más antiguo primero. */
const orden = ({ state, seen }: SessionAttention): number =>
  state === 'needs-you' ? 0 : state === 'done' && !seen ? 1 : state === 'busy' ? 3 : 4

/** Una por agente, bucle o terminal que espera algo, y las de otras fuentes. */
export function filasDeMesa(ctx: ContextoMesa): FilaMesa[] {
  const deTerminales = ctx.estados.flatMap((estado) => {
    const sesion = ctx.sesiones.find(({ id }) => id === estado.id)
    if (sesion === undefined) return []
    const grupo = orden(estado)
    const esBucle = ctx.esBucle(sesion)
    // Un shell en su prompt o con un comando en marcha no es de la mesa hasta que diga algo.
    const loDice = estado.source === 'hook' || estado.source === 'sequence' || estado.agentSession !== null
    if (grupo > 1 && (!sesion.alive || !(loDice || esBucle || ctx.esAgente(sesion)))) return []
    // Un permiso no se va por mirarlo; un pitido y un final, sí.
    const seQuita = grupo === 1 || (grupo === 0 && estado.source === 'sequence' && estado.reason === 'bell')
    const fila: FilaMesa = {
      id: `terminal-${estado.id}`,
      sesion: estado.id,
      titulo: textoVisible(ctx.nombreDe(sesion), 64),
      detalle: textoDeEstado(estado, esBucle),
      cuando: estado.since,
      necesita: grupo === 0,
      urge: grupo <= 1,
      vistazo: [],
      abrir: () => ctx.irATerminal(estado.id),
      ...(seQuita && { descartar: () => ctx.darPorVista(estado.id, estado.seq) }),
    }
    return [{ grupo, fila }]
  })
  const deOtros = ctx.ajenas.map((ajena) => ({
    grupo: ajena.enMarcha ? 3 : 2,
    fila: {
      ...ajena,
      titulo: textoVisible(ajena.titulo, 130),
      detalle: textoVisible(ajena.detalle, 200),
      // Sin juntar espacios: una comparación viene en columnas.
      vistazo: ajena.entero ? ajena.vistazo : ajena.vistazo.map((linea) => lineaVisible(linea)),
      sesion: null,
      necesita: false,
      urge: !ajena.enMarcha,
    },
  }))
  return distinguir(
    [...deTerminales, ...deOtros]
      .sort((a, b) => a.grupo - b.grupo || (a.fila.cuando ?? Infinity) - (b.fila.cuando ?? Infinity))
      .map(({ fila }) => fila),
    ctx,
  )
}

/** Lo que dice de sí misma: el título que puso su agente, sin el adorno que va girando. */
function tituloVivo({ title, command }: SessionInfo): string {
  const limpio = textoVisible(title.replace(/^[^\p{L}\p{N}]+/u, ''), 28)
  return command?.split(' ')[0]?.split('/').at(-1) === limpio ? '' : limpio
}

/** Dos agentes del mismo proyecto se llaman igual: se añade su título, si los separa, o su atajo. */
function distinguir(filas: FilaMesa[], { sesiones, numeroDe }: ContextoMesa): FilaMesa[] {
  return filas.map((fila) => {
    const iguales = filas.filter(({ sesion, titulo }) => sesion !== null && titulo === fila.titulo)
    if (fila.sesion === null || iguales.length < 2) return fila
    const vivos = iguales.map(({ sesion }) => tituloVivo(sesiones.find(({ id }) => id === sesion)!))
    const separan = new Set(vivos).size === vivos.length && !vivos.includes('')
    const numero = numeroDe(fila.sesion)
    const seña = separan ? vivos[iguales.indexOf(fila)]! : numero === null ? fila.sesion.slice(0, 4) : `⌘${numero}`
    return { ...fila, titulo: `${fila.titulo} · ${seña}` }
  })
}

/** A cuál se pasa tras responder: el mismo turno que ⌘U. `null` = no queda ninguna. */
export function siguienteFila(
  filas: readonly FilaMesa[],
  estados: readonly SessionAttention[],
  respondida: string,
): string | null {
  const enMesa = estados.filter(({ id }) => id !== respondida && filas.some(({ sesion }) => sesion === id))
  const siguiente = siguienteQueNecesita(enMesa, null)
  return siguiente === null ? null : `terminal-${siguiente}`
}
