import type { SessionAttention, SessionInfo } from '@estacion/protocol'
import {
  expandirCarpeta,
  type AgenteConfig,
  type BucleConfig,
  type ProcesoConfig,
  type ProyectoConfig,
} from '../shared/config-tipos.js'
import { comandoDeAgente } from './agentes.js'
import { arranqueDeProceso, cabeArranque } from './arranque.js'
import { textoDeAtencion } from './atencion-store.js'
import { shortenPath } from './display-name.js'
import { esperarTerminal, noHabraTerminal } from './guardia-teclas.js'
import type { Destino, PropsProyectos } from './PaletaComandos.js'
import {
  bucleTerminado,
  comandoTerminado,
  lineaDeBucle,
  lineaDeProceso,
  procesoDeSesion,
  sesionDeBucle,
  sesionDeProceso,
  textoVisible,
} from './proyectos.js'

export interface ContextoProyectos {
  proyectos: ProyectoConfig[]
  agentes: AgenteConfig[]
  /** El encargo global con el que se abre un agente. */
  arranque: string | null
  /** Con su comando efectivo: el de antes, en las reabiertas (`conOrigen`). */
  sesiones: readonly SessionInfo[]
  /** Reabierta con su línea escrita y sin Enter: está ahí, pero no corre nada. */
  sinEnviar: (id: string) => boolean
  home: string
  conectado: boolean
  /** `null` = el daemon no informa: ni integración, ni bucles, ni se sabe si un comando terminó. */
  estados: readonly SessionAttention[] | null
  avisar: (contexto: string, mensaje: string) => void
  avisarEnBarra: (texto: string) => void
  /** Pone una terminal que ya existe a la vista. */
  mostrar: (id: string, destino: Destino) => void
  /** Abre una terminal nueva; `derecha`: en otro panel, si cabe. */
  crear: (terminal: TerminalNueva, destino: Destino) => void
}

interface TerminalNueva {
  cwd: string
  command: string | null
  /** El encargo inicial de su agente. */
  arranque?: string
}

/**
 * Abrir o enfocar los procesos y bucles de la configuración. Uno que terminó se
 * abre en una terminal nueva: en la suya pudo cambiar la carpeta, o seguir algo vivo.
 */
export function accionesDeProyectos(ctx: ContextoProyectos): PropsProyectos & {
  /** Abre ese agente en la carpeta del proyecto con el encargo ya enviado, si hay; `false` = no se pudo, y no se abrió nada. */
  encargar: (proyecto: ProyectoConfig, agente: AgenteConfig, encargo: string) => Promise<boolean>
} {
  const { proyectos, agentes, sesiones, home, estados } = ctx
  const atencionDe = (id: string) => estados?.find((estado) => estado.id === id) ?? null
  // En el prompt con su línea sin enviar no ha terminado: aún no empieza.
  const sesionDe = (proyecto: ProyectoConfig, proceso: ProcesoConfig) =>
    sesionDeProceso(
      proyecto,
      proceso,
      sesiones,
      home,
      agentes,
      ({ id }) => !ctx.sinEnviar(id) && comandoTerminado(atencionDe(id)),
    )
  const sesionDelBucle = (proyecto: ProyectoConfig, bucle: BucleConfig) =>
    sesionDeBucle(proyecto, bucle, sesiones, home, ({ id }) => bucleTerminado(atencionDe(id)))
  const estadoDe = (suya: { sesion: SessionInfo; terminada: boolean } | null) => {
    if (suya === null) return null
    const { id } = suya.sesion
    if (suya.terminada) return { sesion: id, texto: 'terminó' }
    if (ctx.sinEnviar(id)) return { sesion: id, texto: 'sin enviar' }
    const texto = textoDeAtencion(atencionDe(id))
    // `en curso` no dice nada que `abierto` no diga.
    return { sesion: id, texto: texto === null || texto === 'en curso' ? 'abierto' : texto }
  }

  const arranqueDe = (proyecto: ProyectoConfig, proceso: ProcesoConfig) =>
    arranqueDeProceso(ctx.arranque, proyecto, proceso, agentes, home)
  /** Lo que se abre para un proceso; `null` si su agente ya no está. */
  const terminalDe = (proyecto: ProyectoConfig, proceso: ProcesoConfig, sinInforme = false) => {
    const command = lineaDeProceso(proceso, agentes)
    if (command === null) return null
    return { command, arranque: (sinInforme ? null : arranqueDe(proyecto, proceso)) ?? undefined }
  }
  /** Las mismas, sin el encargo que no se puede entregar; se dice en la barra. */
  const conArranquePosible = async <T extends { arranque?: string }>(
    proyecto: ProyectoConfig,
    terminales: T[],
  ): Promise<T[]> => {
    if (terminales.every(({ arranque }) => arranque === undefined)) return terminales
    const admite = await window.estacion.admiteArranque().catch(() => false)
    const cabe = ({ arranque }: T) => arranque === undefined || (admite && cabeArranque(arranque))
    if (terminales.every(cabe)) return terminales
    const motivo = admite ? 'su texto de arranque pasa de 4.096 bytes' : 'falta terminar la actualización de fi'
    ctx.avisarEnBarra(`${textoVisible(proyecto.nombre, 64)} se abrió sin informe: ${motivo}.`)
    return terminales.map((terminal) => (cabe(terminal) ? terminal : { ...terminal, arranque: undefined }))
  }

  const crear = async (
    proyecto: ProyectoConfig,
    terminales: Array<Omit<TerminalNueva, 'cwd'>>,
    destino: Destino = 'foco',
  ): Promise<boolean> => {
    if (!ctx.conectado) return false
    esperarTerminal()
    const cwd = expandirCarpeta(proyecto.carpeta, home)
    const existentes = await window.estacion.carpetasQueExisten([cwd]).catch((): string[] => [])
    if (!existentes.includes(cwd)) {
      noHabraTerminal()
      ctx.avisar('Proyectos', `La carpeta ${textoVisible(shortenPath(cwd, home), 120)} no existe.`)
      return false
    }
    for (const { command, arranque } of await conArranquePosible(proyecto, terminales)) {
      ctx.crear({ cwd, command, ...(arranque !== undefined && { arranque }) }, destino)
    }
    return true
  }

  return {
    proyectos,
    home,
    encargar: async (proyecto, agente, encargo) => {
      esperarTerminal()
      const command = comandoDeAgente(agente, null)
      if (encargo === '') return crear(proyecto, [{ command }])
      if (cabeArranque(encargo) && (await window.estacion.admiteArranque().catch(() => false))) {
        return crear(proyecto, [{ command, arranque: encargo }])
      }
      noHabraTerminal()
      return false
    },
    puedeIniciarBucles: estados !== null,
    estadoDeProceso: (proyecto, proceso) => estadoDe(sesionDe(proyecto, proceso)),
    estadoDeBucle: (proyecto, bucle) => estadoDe(sesionDelBucle(proyecto, bucle)),
    conInforme: (proyecto, proceso) => {
      const suya = sesionDe(proyecto, proceso)
      if (suya !== null && !suya.terminada) return false
      const arranque = arranqueDe(proyecto, proceso)
      return arranque !== null && cabeArranque(arranque)
    },
    onAbrirProceso: (proyecto, proceso, destino, sinInforme) => {
      const terminal = terminalDe(proyecto, proceso, sinInforme)
      if (terminal === null) return
      const suya = sesionDe(proyecto, proceso)
      if (suya === null || suya.terminada) void crear(proyecto, [terminal], destino)
      else ctx.mostrar(suya.sesion.id, destino)
    },
    onAbrirTodo: (proyecto) => {
      const faltan = proyecto.procesos.filter((proceso) => sesionDe(proyecto, proceso) === null)
      const terminales = faltan.map((proceso) => terminalDe(proyecto, proceso))
      void crear(
        proyecto,
        terminales.filter((terminal) => terminal !== null),
      )
    },
    onAbrirCarpeta: (proyecto, destino) => void crear(proyecto, [{ command: null }], destino),
    onIniciarBucle: (proyecto, bucle, destino) => {
      const suya = sesionDelBucle(proyecto, bucle)
      if (suya === null || suya.terminada) void crear(proyecto, [{ command: lineaDeBucle(proyecto, bucle) }], destino)
      else ctx.mostrar(suya.sesion.id, destino)
    },
  }
}

/** Las terminales de procesos marcados `soloLectura`. */
export function sesionesDeSoloLectura({
  sesiones,
  proyectos,
  home,
  agentes,
}: Pick<ContextoProyectos, 'sesiones' | 'proyectos' | 'home' | 'agentes'>): ReadonlySet<string> {
  return new Set(
    sesiones.filter((s) => procesoDeSesion(s, proyectos, home, agentes)?.proceso.soloLectura).map(({ id }) => id),
  )
}
