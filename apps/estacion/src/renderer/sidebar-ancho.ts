export const ANCHO_MINIMO = 180
export const ANCHO_MAXIMO = 320
export const ANCHO_POR_DEFECTO = 264

/** Ancho tras arrastrar el borde `deltaX` píxeles desde `inicio`, acotado al rango del panel. */
export function anchoTrasArrastre(inicio: number, deltaX: number): number {
  return Math.min(ANCHO_MAXIMO, Math.max(ANCHO_MINIMO, Math.round(inicio + deltaX)))
}
