import { useSyncExternalStore } from 'react'

export interface EstadoBloques {
  /** Esta vista ha visto alguna marca OSC 133. */
  hayMarcas: boolean
  /** Último bloque cerrado y ningún comando en curso. */
  enPrompt: boolean
  ultimo: { exit: number | null } | null
  /** Comandos que se han visto terminar en esta terminal. */
  cerrados: number
}

const CLAVE = 'estacion.bloques'

function esEstado(valor: unknown): valor is EstadoBloques {
  if (typeof valor !== 'object' || valor === null) return false
  const { hayMarcas, enPrompt, ultimo, cerrados } = valor as Record<string, unknown>
  if (typeof hayMarcas !== 'boolean' || typeof enPrompt !== 'boolean' || !Number.isSafeInteger(cerrados)) return false
  if (ultimo === null) return true
  if (typeof ultimo !== 'object') return false
  const { exit } = ultimo as Record<string, unknown>
  return exit === null || Number.isFinite(exit)
}

/**
 * Las terminales sobreviven a la ventana, y su snapshot no trae marcas. Sin
 * memoria, reabrir la app volvería a decir «claude» en un shell del que ya se
 * salió, y ⌘↵ quedaría inhabilitado hasta el siguiente prompt.
 */
function leerGuardados(): Map<string, EstadoBloques> {
  try {
    const crudo: unknown = JSON.parse(localStorage.getItem(CLAVE) ?? '{}')
    return new Map(Object.entries(crudo as object).filter((par): par is [string, EstadoBloques] => esEstado(par[1])))
  } catch {
    return new Map()
  }
}

const estados = leerGuardados()

function guardar(): void {
  try {
    localStorage.setItem(CLAVE, JSON.stringify(Object.fromEntries(estados)))
  } catch {
    // Sin espacio o sin almacenamiento: solo se pierde la memoria entre arranques.
  }
}

const suscriptores = new Set<() => void>()

function suscribir(avisar: () => void): () => void {
  suscriptores.add(avisar)
  return () => {
    suscriptores.delete(avisar)
  }
}

/**
 * Publica el estado de una terminal; `null` lo retira. Cada publicación debe
 * traer un objeto nuevo: React compara por identidad para decidir si pinta.
 */
export function publicarBloques(sessionId: string, estado: EstadoBloques | null): void {
  if (estado === null) estados.delete(sessionId)
  else estados.set(sessionId, estado)
  guardar()
  for (const avisar of suscriptores) avisar()
}

/** Lo último que se supo de una terminal, aunque ahora no se esté mirando. */
export function leerBloques(sessionId: string): EstadoBloques | null {
  return estados.get(sessionId) ?? null
}

/** Olvida las terminales que ya no existen. */
export function conservarBloques(vivas: ReadonlySet<string>): void {
  const sobran = [...estados.keys()].filter((id) => !vivas.has(id))
  for (const id of intactas) if (!vivas.has(id)) intactas.delete(id)
  if (sobran.length === 0) return
  for (const id of sobran) estados.delete(id)
  guardar()
  for (const avisar of suscriptores) avisar()
}

/** Avisa en cada publicación, fuera del render de React. */
export function alCambiarBloques(avisar: () => void): () => void {
  return suscribir(avisar)
}

// Terminales que fi acaba de abrir y en las que aún no se ha enviado ninguna línea.
const intactas = new Set<string>()

export function anotarIntacta(sessionId: string): void {
  intactas.add(sessionId)
  for (const avisar of suscriptores) avisar()
}

export function anotarLineaEnviada(sessionId: string): void {
  if (!intactas.delete(sessionId)) return
  for (const avisar of suscriptores) avisar()
}

/**
 * Un shell rápido llega a su primer prompt antes de que la vista se enganche, y
 * esa marca se pierde. Pero si nadie le ha enviado nada, ahí sigue.
 */
export function useIntacta(sessionId: string | null): boolean {
  return useSyncExternalStore(suscribir, () => sessionId !== null && esIntacta(sessionId))
}

export function esIntacta(sessionId: string): boolean {
  return intactas.has(sessionId)
}

export function useEstadoBloques(sessionId: string | null): EstadoBloques | null {
  return useSyncExternalStore(suscribir, () => (sessionId === null ? null : leerBloques(sessionId)))
}
