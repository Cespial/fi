import {
  AGENTES_POR_DEFECTO,
  expandirCarpeta,
  type AgenteConfig,
  type ProyectoConfig,
} from '@estacion/protocol/proyectos'
import { DICTADO_POR_DEFECTO, type DictadoConfig } from './dictado.js'

// Las reglas viven en el protocolo porque `fi-bucle` lee el mismo archivo.
export {
  AGENTES_POR_DEFECTO,
  esAgenteConfig,
  esArranqueGlobal,
  esListaDeAgentes,
  esListaDeAvisos,
  esListaDeProyectos,
  expandirCarpeta,
  MAX_AGENTES,
  MAX_BYTES_ARRANQUE,
} from '@estacion/protocol/proyectos'
export type {
  AgenteConfig,
  BucleConfig,
  IntegracionAgente,
  ProcesoConfig,
  ProyectoConfig,
} from '@estacion/protocol/proyectos'

export type Tema = 'oscuro' | 'claro'

export interface Config {
  fontFamily: string
  fontSize: number
  copiarAlSeleccionar: boolean
  tema: Tema
  /** Los colores que pidan los programas. Por defecto, la terminal también es en blanco y negro. */
  color: boolean
  agentes: AgenteConfig[]
  proyectos: ProyectoConfig[]
  /** Encargo con el que se abre un agente desde ⌘P; `null` = sin informe. */
  arranque: string | null
  dictado: DictadoConfig
  /** Carpeta donde otras apps dejan encargos, como se escribió; `null` = apagado. */
  encargos: string | null
  /** Lo que se descartó al leer el archivo. Los genera main; no se leen del archivo. */
  avisos: string[]
}

/**
 * Topes del tamaño de fuente. Viven aquí, con el default, porque los comparten
 * los tres lados: el archivo de configuración los usa para acotar lo que el
 * usuario escribió, y los atajos del menú Vista para no pasarse. Cuando cada
 * lado tenía su copia, el archivo y el menú podían discrepar sin que nada lo
 * dijera.
 */
export const FUENTE_MIN = 9
export const FUENTE_MAX = 24

/**
 * Fuente de verdad de los valores por defecto. `fontSize` NO debe copiarse a
 * mano en ningún otro sitio: cuando estaba duplicado, «Tamaño original» volvía
 * a la constante del código en vez de al tamaño configurado, y con
 * `{"fontSize": 18}` en el archivo Cmd+0 saltaba a 13 dejando el tamaño
 * configurado inalcanzable sin volver a editar el archivo.
 */
export const CONFIG_POR_DEFECTO: Config = {
  fontFamily: '"Berkeley Mono", "Geist Mono", "JetBrains Mono", ui-monospace, Menlo, monospace',
  fontSize: 11,
  copiarAlSeleccionar: true,
  tema: 'oscuro',
  color: false,
  agentes: AGENTES_POR_DEFECTO,
  proyectos: [],
  arranque: null,
  dictado: DICTADO_POR_DEFECTO,
  encargos: null,
  avisos: [],
}

/** Acota un tamaño al rango del menú, redondeado a un entero de píxeles. */
export function acotarFuente(tamano: number): number {
  return Math.min(FUENTE_MAX, Math.max(FUENTE_MIN, Math.round(tamano)))
}

export function esTema(valor: unknown): valor is Tema {
  return valor === 'oscuro' || valor === 'claro'
}

/** El encargo con el que se abren los agentes de un proyecto; `null` = ninguno. */
export function textoDeArranque(global: string | null, proyecto: ProyectoConfig, home: string): string | null {
  if (proyecto.arranque === false) return null
  const partes = [global, proyecto.arranque].filter((parte) => typeof parte === 'string')
  if (partes.length === 0) return null
  const valores = { proyecto: proyecto.id, carpeta: expandirCarpeta(proyecto.carpeta, home) }
  // De una pasada: lo sustituido no se vuelve a leer.
  return partes.join('\n\n').replace(/\{(proyecto|carpeta)\}/g, (_, cual: keyof typeof valores) => valores[cual])
}
