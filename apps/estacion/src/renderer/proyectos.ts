import type { SessionAttention, SessionInfo } from '@estacion/protocol'
import {
  expandirCarpeta,
  type AgenteConfig,
  type BucleConfig,
  type ProcesoConfig,
  type ProyectoConfig,
} from '../shared/config-tipos.js'
import { comandoDeAgente, esComandoDeAgente } from './agentes.js'

/**
 * Texto del archivo de configuración, listo para pintar en una línea: sin
 * controles ni caracteres de formato (los bidireccionales cambian lo que se
 * lee) y recortado.
 */
export function textoVisible(texto: string, maximo: number): string {
  const limpio = texto
    .replace(/\s+/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim()
  // Por puntos de código: cortar por unidades UTF-16 parte los emojis.
  const letras = Array.from(limpio)
  return letras.length <= maximo ? limpio : `${letras.slice(0, maximo).join('')}…`
}

/**
 * Lo que se escribe en el shell; `null` si su agente ya no está en la configuración.
 */
export function lineaDeProceso(p: ProcesoConfig, agentes: readonly AgenteConfig[]): string | null {
  if (p.comando !== null) return p.comando
  const agente = agentes.find(({ id }) => id === p.agente)
  return agente === undefined ? null : comandoDeAgente(agente, null)
}

/** `fi-bucle gobia/verde`: el daemon pone `fi-bucle` al alcance de sus terminales. */
export function lineaDeBucle(proyecto: ProyectoConfig, bucle: BucleConfig): string {
  return `fi-bucle ${proyecto.id}/${bucle.id}`
}

/** El `proyecto/bucle` de una línea de bucle, también en la forma con que fi las abría antes. */
export function refDeBucle(command: string | null): string | null {
  return /^(?:fi-bucle|"\$FI_BUCLE") (\S+)$/.exec(command ?? '')?.[1] ?? null
}

function esDeBucle(s: SessionInfo, proyecto: ProyectoConfig, bucle: BucleConfig, home: string): boolean {
  return s.cwd === expandirCarpeta(proyecto.carpeta, home) && refDeBucle(s.command) === `${proyecto.id}/${bucle.id}`
}

/**
 * El comando de la terminal ya acabó, según las marcas del shell. Sin estado
 * (daemon anterior) no se sabe: `false`. Es un indicio que cualquier salida puede
 * falsificar: sirve para decidir qué se muestra, nunca para escribir en ella.
 */
export function comandoTerminado(atencion: SessionAttention | null): boolean {
  return atencion?.source === 'mark' && (atencion.state === 'idle' || atencion.state === 'done')
}

/**
 * Un bucle acaba con su propia señal, que manda sobre la marca del shell:
 * mientras corre siempre está ocupado.
 */
export function bucleTerminado(atencion: SessionAttention | null): boolean {
  return atencion?.state === 'idle' || atencion?.state === 'done'
}

function esDeProceso(
  s: SessionInfo,
  proyecto: ProyectoConfig,
  p: ProcesoConfig,
  home: string,
  agentes: readonly AgenteConfig[],
): boolean {
  if (s.command === null || s.cwd !== expandirCarpeta(proyecto.carpeta, home)) return false
  if (p.comando !== null) return s.command === p.comando
  const agente = agentes.find(({ id }) => id === p.agente)
  return agente !== undefined && esComandoDeAgente(s.command, agente, null)
}

/** La que sigue corriendo; si todas terminaron, la más reciente. */
function preferida(
  sesiones: readonly SessionInfo[],
  terminada: (sesion: SessionInfo) => boolean,
): { sesion: SessionInfo; terminada: boolean } | null {
  const corriendo = sesiones.find((s) => !terminada(s))
  if (corriendo !== undefined) return { sesion: corriendo, terminada: false }
  const [reciente] = [...sesiones].sort((a, b) => b.createdAt - a.createdAt)
  return reciente === undefined ? null : { sesion: reciente, terminada: true }
}

/**
 * La sesión viva con `cwd` igual a la carpeta expandida y `command` igual a la
 * línea del proceso, también en su forma anterior: pudo abrirla otra versión de fi.
 */
export function sesionDeProceso(
  proyecto: ProyectoConfig,
  p: ProcesoConfig,
  sesiones: readonly SessionInfo[],
  home: string,
  agentes: readonly AgenteConfig[],
  terminada: (sesion: SessionInfo) => boolean,
): { sesion: SessionInfo; terminada: boolean } | null {
  return preferida(
    sesiones.filter((s) => s.alive && esDeProceso(s, proyecto, p, home, agentes)),
    terminada,
  )
}

/** Lo mismo para la sesión viva creada para ese bucle. */
export function sesionDeBucle(
  proyecto: ProyectoConfig,
  bucle: BucleConfig,
  sesiones: readonly SessionInfo[],
  home: string,
  terminada: (sesion: SessionInfo) => boolean,
): { sesion: SessionInfo; terminada: boolean } | null {
  return preferida(
    sesiones.filter((s) => s.alive && esDeBucle(s, proyecto, bucle, home)),
    terminada,
  )
}

/** También con la sesión ya muerta: su panel conserva el nombre. */
export function procesoDeSesion(
  s: SessionInfo,
  proyectos: readonly ProyectoConfig[],
  home: string,
  agentes: readonly AgenteConfig[],
): { proyecto: ProyectoConfig; proceso: ProcesoConfig } | null {
  for (const proyecto of proyectos) {
    const proceso = proyecto.procesos.find((p) => esDeProceso(s, proyecto, p, home, agentes))
    if (proceso !== undefined) return { proyecto, proceso }
  }
  return null
}

/** «Gobia · runner (mini)» o «Gobia · bucle Pruebas en verde»; `null` si no es de un proyecto. Es el `proceso` de `nombreVisible` y `nombreParaAviso`. */
export function nombreDeProceso(
  s: SessionInfo,
  proyectos: readonly ProyectoConfig[],
  home: string,
  agentes: readonly AgenteConfig[],
): string | null {
  const encontrado = procesoDeSesion(s, proyectos, home, agentes)
  if (encontrado === null) return nombreDeBucle(s, proyectos, home)
  return `${textoVisible(encontrado.proyecto.nombre, 64)} · ${textoVisible(encontrado.proceso.nombre, 64)}`
}

function nombreDeBucle(s: SessionInfo, proyectos: readonly ProyectoConfig[], home: string): string | null {
  for (const proyecto of proyectos) {
    const bucle = proyecto.bucles.find((candidato) => esDeBucle(s, proyecto, candidato, home))
    if (bucle !== undefined) return `${textoVisible(proyecto.nombre, 64)} · bucle ${textoVisible(bucle.nombre, 64)}`
  }
  return null
}

/** «Gobia» en la carpeta de un proyecto y «Gobia · api» dentro de ella; `null` fuera de todos. */
export function nombreDeCarpeta(s: SessionInfo, proyectos: readonly ProyectoConfig[], home: string): string | null {
  const suyos = proyectos.flatMap(({ nombre, carpeta }) => {
    const raiz = expandirCarpeta(carpeta, home).replace(/\/+$/, '')
    return s.liveCwd === raiz || s.liveCwd.startsWith(`${raiz}/`) ? [{ nombre, raiz }] : []
  })
  // Uno puede estar dentro de otro: manda el más cercano.
  const suyo = suyos.sort((a, b) => b.raiz.length - a.raiz.length)[0]
  if (suyo === undefined) return null
  const nombre = textoVisible(suyo.nombre, 64)
  return s.liveCwd === suyo.raiz ? nombre : `${nombre} · ${textoVisible(s.liveCwd.split('/').at(-1)!, 64)}`
}
