/**
 * Registra que una vista se abrió. Devuelve el MISMO conjunto cuando no hay
 * nada que registrar: un `Set` nuevo en cada pasada haría re-renderizar el
 * panel entero sesenta veces por segundo.
 */
export function marcarAbierta(abiertas: ReadonlySet<string>, id: string | null): ReadonlySet<string> {
  if (id === null || abiertas.has(id)) return abiertas
  const siguiente = new Set(abiertas)
  siguiente.add(id)
  return siguiente
}
