import { acotarFuente, FUENTE_MAX, FUENTE_MIN } from '../shared/config-tipos.js'

/** Las tres acciones del menú Vista que tocan el tamaño de la fuente. */
export type AccionDeFuente = 'fuente-mas' | 'fuente-menos' | 'fuente-normal'

const ACCIONES: ReadonlySet<string> = new Set<AccionDeFuente>(['fuente-mas', 'fuente-menos', 'fuente-normal'])

export function esAccionDeFuente(accion: string): accion is AccionDeFuente {
  return ACCIONES.has(accion)
}

/**
 * Tamaño resultante de una acción del menú, dado el tamaño en curso y el que
 * dice `~/.fi/config.json`.
 *
 * «Tamaño original» vuelve al tamaño CONFIGURADO, no a la constante del
 * código: con `{"fontSize": 18}` en el archivo, Cmd+0 saltaba a 13 y el tamaño
 * que el usuario había configurado quedaba inalcanzable sin volver a editar el
 * archivo. El configurado se acota igual que todo lo demás porque puede venir
 * de un default en memoria mientras el archivo aún no ha llegado.
 */
export function tamanoTrasAccion(accion: AccionDeFuente, actual: number, configurado: number): number {
  if (accion === 'fuente-mas') return Math.min(actual + 1, FUENTE_MAX)
  if (accion === 'fuente-menos') return Math.max(actual - 1, FUENTE_MIN)
  return acotarFuente(configurado)
}
