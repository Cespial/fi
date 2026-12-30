export const MAX_VISTAS_MONTADAS = 8

/**
 * Visibles siempre; el resto por uso reciente; nunca una sesión que ya no
 * existe. De más a menos reciente. Sin cambios devuelve el mismo array, para
 * poder usarlo como estado de React sin re-render.
 */
export function siguientesMontadas(
  previas: readonly string[],
  visibles: readonly string[],
  existentes: ReadonlySet<string>,
): string[] {
  const enPantalla = new Set(visibles.filter((id) => existentes.has(id)))
  const siguientes = [...new Set([...enPantalla, ...previas.filter((id) => existentes.has(id))])].slice(
    0,
    Math.max(MAX_VISTAS_MONTADAS, enPantalla.size),
  )
  const iguales = siguientes.length === previas.length && siguientes.every((id, i) => id === previas[i])
  return iguales ? (previas as string[]) : siguientes
}
