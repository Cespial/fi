import type { SessionAttention, SessionInfo } from '@estacion/protocol'
import { esRemoto } from '@estacion/protocol/proyectos'
import { citar, comandoDeAgente, lanzamientoDeComando, type Lanzamiento } from './agentes.js'
import type { Disposicion } from './paneles.js'
import { comandoTerminado, refDeBucle } from './proyectos.js'

export const CLAVE_ESPACIO = 'fi.espacio'
export const MAX_TERMINALES_GUARDADAS = 16
export const DIAS_ESPACIO_GUARDADO = 14
/** Los cambios se escriben agrupados. */
export const ESPERA_GUARDADO_MS = 500
/** Al apagar el Mac los shells mueren uno a uno: una baja solo cuenta pasado este tiempo. */
export const ESPERA_BAJA_MS = 10_000

export interface TerminalGuardada {
  /** Id de sesión de entonces. */
  id: string
  /** `liveCwd` */
  carpeta: string
  /** `SessionInfo.name` */
  nombre: string | null
  /** Lo que se deja escrito, sin enviar, al reabrir; `null` = shell limpio. */
  prefill: string | null
  /** `prefill` reanuda la conversación de un agente: ni un proceso ni otra CLI. */
  reanuda: boolean
  /** `id` del agente que arranca con `prefill`, si es uno de la configuración. */
  agente: string | null
  /** Con qué se creó: por aquí se la reconoce como proceso o bucle de un proyecto. */
  origen: OrigenTerminal | null
}

export interface OrigenTerminal {
  /** `SessionInfo.cwd` */
  cwd: string
  /** `SessionInfo.command` */
  command: string
}

export interface EspacioGuardado {
  v: 1
  /** ms epoch */
  guardado: number
  terminales: TerminalGuardada[]
  disposicion: Disposicion
}

/** La disposición llega tal como se leyó: la valida quien restaura, con `sanear` y `reasignarSesiones`. */
export type PlanDeRestauracion = Omit<EspacioGuardado, 'disposicion'> & {
  disposicion: unknown
  /** Terminales que no caben en el tope: el aviso lo dice. */
  omitidas: number
}

/** Mismo límite que `create.prefill` en el protocolo: un salto de línea lo ejecutaría. */
export function leerPrefill(valor: unknown): string | null {
  const vale = typeof valor === 'string' && valor.length <= 4_096 && /^[^\p{Cc}\p{Zl}\p{Zp}]+$/u.test(valor)
  return vale ? valor : null
}

export function leerOrigen(valor: unknown): OrigenTerminal | null {
  if (typeof valor !== 'object' || valor === null) return null
  const { cwd, command } = valor as Record<string, unknown>
  return typeof cwd === 'string' && typeof command === 'string' ? { cwd, command } : null
}

export interface TerminalEnCurso {
  sesion: SessionInfo
  /** El de `lanzamientoEnCurso`: `null` si fi no lanzó un agente ahí o ya salió. */
  lanzamiento: Lanzamiento | null
  atencion: SessionAttention | null
  /** Comandos terminados en esa terminal: tras el primero, `sesion.command` ya no es lo que corre. */
  cerrados: number
}

/** Lo que se dejará escrito al reabrir la terminal, y de quién es. */
export function loQueCorria({
  sesion,
  lanzamiento,
  atencion,
  cerrados,
}: TerminalEnCurso): Pick<TerminalGuardada, 'prefill' | 'reanuda' | 'agente' | 'origen'> {
  const { cwd, command } = sesion
  const reanudacion = lineaDeReanudacion()
  const prefill = leerPrefill(reanudacion ?? lineaPropia())
  // Un agente escrito después en la terminal de un proceso: ya no es aquel proceso.
  const otro = lanzamiento !== null && lanzamientoDeComando(command, [lanzamiento.agente]) === null
  return {
    prefill,
    reanuda: prefill !== null && reanudacion !== null,
    agente: prefill === null ? null : (lanzamiento?.agente.id ?? null),
    origen: command === null || otro ? null : { cwd, command },
  }

  function lineaDeReanudacion(): string | null {
    if (comandoTerminado(atencion)) return null
    const agente = lanzamiento?.agente
    const base = agente === undefined ? null : comandoDeAgente(agente, null)

    const conversacion = atencion?.agentSession ?? null
    if (conversacion !== null) {
      const { ref, configDir } = conversacion
      // La conversación vive en la carpeta de su cuenta: pasar por la envoltura del agente podría elegir otra.
      const remoto = agente !== undefined && esRemoto(agente) ? ' --remote-control' : ''
      if (configDir !== null) return `CLAUDE_CONFIG_DIR=${citar(configDir)} claude${remoto} --resume ${ref}`
      return `${agente?.integracion === 'claude' ? base : 'claude'} --resume ${ref}`
    }
    if (agente?.integracion === 'claude') return `${base} --continue`
    if (agente?.integracion === 'codex') return `${base} resume --last`
    return null
  }

  function lineaPropia(): string | null {
    if (comandoTerminado(atencion)) return null
    if (lanzamiento !== null) return comandoDeAgente(lanzamiento.agente, lanzamiento.modelo)
    if (cerrados > 0 || command === null) return null
    return refDeBucle(command) !== null ? null : command
  }
}

const ULTIMA_DE_CODEX = ' resume --last'

/**
 * `codex resume --last` toma la última conversación de la carpeta. Si ahí hay
 * más de un Codex, todos volverían a la misma: se escribe el selector y no se
 * reanudan en lote, porque hay que elegir.
 */
export function aclararCodex(terminales: readonly TerminalGuardada[]): TerminalGuardada[] {
  const deCodex = terminales.filter(({ prefill }) => prefill?.endsWith(ULTIMA_DE_CODEX))
  return terminales.map((terminal) => {
    const comparte = deCodex.filter(({ carpeta }) => carpeta === terminal.carpeta).length > 1
    if (!comparte || !deCodex.includes(terminal)) return terminal
    return { ...terminal, prefill: terminal.prefill!.slice(0, -' --last'.length), reanuda: false }
  })
}

export interface GuardadoDeEspacio {
  /** Las terminales vivas en `ordenVisual`, en cada cambio de sesiones, atención o disposición. */
  actualizar: (vivas: readonly TerminalGuardada[], disposicion: Disposicion) => void
  /** El usuario terminó esa terminal desde fi: baja inmediata. */
  cerrar: (id: string) => void
  /** fi o el Mac se están cerrando: escribe ya lo pendiente y no aplica más bajas. */
  congelar: () => void
}

/**
 * Decide qué se escribe y cuándo. Mientras una baja espera, la terminal sigue
 * en su sitio y se conserva la disposición de antes: la de ahora ya perdió su panel.
 */
export function crearGuardado(escribir: (espacio: EspacioGuardado) => void): GuardadoDeEspacio {
  let guardadas: TerminalGuardada[] = []
  let ultima: Disposicion = { raiz: null, foco: null }
  let vigente = ultima
  let escritura: ReturnType<typeof setTimeout> | undefined
  let congelado = false
  const bajas = new Map<string, ReturnType<typeof setTimeout> | undefined>()
  /** Cerradas por el usuario que aún salen en la lista del daemon. */
  const cerradas = new Set<string>()

  const volcar = () => {
    clearTimeout(escritura)
    escritura = undefined
    escribir({ v: 1, guardado: Date.now(), terminales: guardadas, disposicion: vigente })
  }
  const programar = () => {
    if (bajas.size === 0) vigente = ultima
    escritura ??= setTimeout(volcar, ESPERA_GUARDADO_MS)
  }
  const retirar = (id: string) => {
    clearTimeout(bajas.get(id))
    bajas.delete(id)
    guardadas = guardadas.filter((terminal) => terminal.id !== id)
    programar()
  }

  return {
    actualizar(vivas, disposicion) {
      // Lo que se apaga deja de correr antes de morir: tampoco eso cuenta.
      if (congelado) return
      ultima = disposicion
      const presentes = new Set(vivas.map(({ id }) => id))
      for (const id of cerradas) if (!presentes.has(id)) cerradas.delete(id)
      const lista = vivas.filter(({ id }) => !cerradas.has(id))
      // Nada guardado ni nada que guardar: no se pisa lo que haya de la vez anterior.
      if (guardadas.length === 0 && lista.length === 0) return
      guardadas.forEach((terminal, indice) => {
        if (presentes.has(terminal.id)) return
        const previa = guardadas[indice - 1]
        lista.splice(previa === undefined ? 0 : lista.findIndex(({ id }) => id === previa.id) + 1, 0, terminal)
        if (bajas.has(terminal.id)) return
        bajas.set(terminal.id, congelado ? undefined : setTimeout(() => retirar(terminal.id), ESPERA_BAJA_MS))
      })
      for (const id of presentes) {
        clearTimeout(bajas.get(id))
        bajas.delete(id)
      }
      guardadas = lista
      programar()
    },
    cerrar(id) {
      cerradas.add(id)
      retirar(id)
    },
    congelar() {
      congelado = true
      for (const [id, espera] of bajas) {
        clearTimeout(espera)
        bajas.set(id, undefined)
      }
      if (escritura !== undefined) volcar()
    },
  }
}

export function escribirEspacio(espacio: EspacioGuardado): void {
  try {
    localStorage.setItem(CLAVE_ESPACIO, JSON.stringify(espacio))
  } catch {
    // Sin sitio o sin permiso: la próxima vez no habrá qué reabrir.
  }
}

/** Lo guardado, sin validar: es la entrada de `planDeRestauracion`. */
export function leerEspacio(): unknown {
  try {
    return JSON.parse(localStorage.getItem(CLAVE_ESPACIO) ?? 'null')
  } catch {
    return null
  }
}

function leerTerminal(valor: unknown): TerminalGuardada[] {
  if (typeof valor !== 'object' || valor === null) return []
  const { id, carpeta, nombre, prefill, reanuda, agente, origen } = valor as Record<string, unknown>
  const valida =
    typeof id === 'string' &&
    typeof carpeta === 'string' &&
    carpeta.startsWith('/') &&
    (nombre === null || (typeof nombre === 'string' && nombre.length <= 4_096)) &&
    (prefill === null || leerPrefill(prefill) !== null)
  if (!valida) return []
  return [
    {
      id,
      carpeta,
      nombre,
      prefill: leerPrefill(prefill),
      // Lo guardado por una versión anterior no los trae.
      reanuda: reanuda === true,
      agente: typeof agente === 'string' ? agente : null,
      origen: leerOrigen(origen),
    },
  ]
}

/** Valida lo leído; como mucho 16 terminales y 14 días. */
export function planDeRestauracion(e: unknown, ahora: number): PlanDeRestauracion | null {
  if (typeof e !== 'object' || e === null) return null
  const { v, guardado, terminales, disposicion } = e as Record<string, unknown>
  if (v !== 1 || typeof guardado !== 'number' || !Array.isArray(terminales)) return null
  if (ahora - guardado > DIAS_ESPACIO_GUARDADO * 86_400_000) return null
  const validas = terminales.flatMap(leerTerminal)
  if (validas.length === 0) return null
  return {
    v,
    guardado,
    terminales: validas.slice(0, MAX_TERMINALES_GUARDADAS),
    disposicion,
    omitidas: Math.max(0, validas.length - MAX_TERMINALES_GUARDADAS),
  }
}
