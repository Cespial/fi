import type { SessionAttention } from '@estacion/protocol'
import { useSyncExternalStore } from 'react'

export interface ResumenAtencion {
  /** Terminales no visibles en `needs-you`. */
  necesitan: number
  /** Cuál te necesita, si es una sola. */
  quien: string | null
}

let estados: readonly SessionAttention[] | null = null
let porId = new Map<string, SessionAttention>()
const suscriptores = new Set<() => void>()

function suscribir(avisar: () => void): () => void {
  suscriptores.add(avisar)
  return () => {
    suscriptores.delete(avisar)
  }
}

const iguales = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/**
 * Sustituye la lista entera, como llega por `onAtencion`; `null` = el daemon no
 * informa. El daemon la repite tras cada `list`, y por IPC siempre llega con
 * objetos nuevos: se conserva la identidad de lo que no cambió para no repintar.
 */
export function publicarAtencion(nuevos: readonly SessionAttention[] | null): void {
  if (iguales(estados, nuevos)) return
  const previos = porId
  porId = new Map(
    nuevos?.map((estado) => {
      const previo = previos.get(estado.id)
      return [estado.id, previo !== undefined && iguales(previo, estado) ? previo : estado]
    }),
  )
  estados = nuevos === null ? null : [...porId.values()]
  for (const avisar of suscriptores) avisar()
}

/** `null`: esa terminal no tiene estado, o el daemon no informa. */
export function leerAtencion(sessionId: string): SessionAttention | null {
  return porId.get(sessionId) ?? null
}

export function useAtencion(sessionId: string | null): SessionAttention | null {
  return useSyncExternalStore(suscribir, () => (sessionId === null ? null : leerAtencion(sessionId)))
}

/** La lista completa, con identidad estable entre publicaciones; `null` = el daemon no informa. */
export function useEstadosAtencion(): readonly SessionAttention[] | null {
  return useSyncExternalStore(suscribir, () => estados)
}

const sinVer = ({ state, seen }: SessionAttention): boolean => state === 'done' && !seen
const necesita = ({ state }: SessionAttention): boolean => state === 'needs-you'

/**
 * La `needs-you` más antigua; si no hay, la `done` sin ver más antigua. Si
 * `excluir` ya está en la cola se pasa a la que le sigue, dando la vuelta: una
 * que espera permiso no sale de la cola por mirarla, y saltar siempre a la más
 * antigua alternaría entre dos sin llegar nunca a la tercera.
 */
export function siguienteQueNecesita(lista: readonly SessionAttention[], excluir: string | null): string | null {
  for (const enCola of [necesita, sinVer]) {
    const cola = lista.filter(enCola).sort((a, b) => a.since - b.since)
    const siguiente = cola[(cola.findIndex(({ id }) => id === excluir) + 1) % cola.length]
    if (siguiente !== undefined && siguiente.id !== excluir) return siguiente.id
  }
  return null
}

export function resumenAtencion(lista: readonly SessionAttention[], visibles: ReadonlySet<string>): ResumenAtencion {
  const otras = lista.filter(({ id }) => !visibles.has(id))
  const necesitan = otras.filter(necesita)
  return {
    necesitan: necesitan.length,
    quien: necesitan.length === 1 ? necesitan[0]!.id : null,
  }
}

/** `trabaja`, `en curso`, `te necesita` o `terminó`; `null` en reposo. Es el `estado` que recibe la paleta. */
export function textoDeAtencion(estado: SessionAttention | null): string | null {
  if (estado === null) return null
  // Con solo marcas OSC 133 se sabe que hay un comando, no si trabaja o espera.
  if (estado.state === 'busy') return estado.source === 'mark' ? 'en curso' : 'trabaja'
  if (necesita(estado)) return 'te necesita'
  return sinVer(estado) ? 'terminó' : null
}
