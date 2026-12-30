/**
 * Texto del contador de la barra de búsqueda. El addon entrega `resultIndex`
 * en base 0 y a veces −1 (sabe cuántos hay, no en cuál está), así que la
 * traducción a algo legible vive aquí y no en el componente.
 */
export function etiquetaResultados(indice: number, total: number, buscado = false): string {
  if (total === 0) return buscado ? 'sin resultados' : ''
  if (indice < 0) return `${total} resultados`
  return `${indice + 1} de ${total}`
}
