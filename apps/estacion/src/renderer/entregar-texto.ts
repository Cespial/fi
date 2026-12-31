import type { SessionAttention } from '@estacion/protocol'
import { accesoA } from './acceso-terminal.js'
import { leerAtencion } from './atencion-store.js'
import { escribirDictado } from './insertar-dictado.js'

const CADA_MS = 200
/** Una CLI que no dice su estado ya pintó su campo cuando lleva esto sin escribir nada. */
const QUIETA_MS = 1_500
/** La que lo dice puede estar aún terminando de pintar. */
const PINTADA_MS = 300
const PLAZO_MS = 60_000
/** Mientras pregunta algo (si se confía en la carpeta, iniciar sesión) se espera a que la contesten. */
const PLAZO_PREGUNTANDO_MS = 600_000
const PLAZO_VERSE_MS = 3_000

const junto = (texto: string) => texto.replace(/\s+/gu, '')

type Paso = 'esperar' | 'escribir' | 'dejarlo'

/** `corrio`: ya se vio al agente arrancar; antes, el prompt es el del shell. */
function paso(id: string, estado: SessionAttention | null, corrio: boolean): Paso {
  if (!corrio || estado === null || estado.state === 'needs-you') return 'esperar'
  const { state, source } = estado
  // De vuelta en el shell: lo que se escribiera sería un comando.
  if (source === 'mark' && state !== 'busy') return 'dejarlo'
  // Alguien le habló antes.
  if (source === 'hook' && state !== 'idle') return 'dejarlo'
  const acceso = accesoA(id)
  if (acceso?.admitePegado() !== true) return 'esperar'
  const espera = state === 'idle' ? PINTADA_MS : source === 'mark' ? QUIETA_MS : Infinity
  return acceso.quietaHace() >= espera ? 'escribir' : 'esperar'
}

/**
 * Deja `texto`, de una línea, en el campo del agente que arranca en esa
 * terminal, sin enviarlo. Nunca en el shell. `false`: no se vio aparecer.
 */
export function entregarTexto(id: string, texto: string): Promise<boolean> {
  const principio = junto(texto).slice(0, 20)
  const final = junto(texto).slice(-20)
  return new Promise((resolver) => {
    let corrio = false
    let escrito = false
    let queda = PLAZO_MS
    let quedaPreguntando = PLAZO_PREGUNTANDO_MS
    const acabar = (visto: boolean) => {
      clearInterval(reloj)
      resolver(visto)
    }
    const reloj = setInterval(() => {
      const estado = leerAtencion(id)
      if (escrito) {
        const pantalla = junto(accesoA(id)?.pantalla() ?? '')
        // Un campo bajo solo enseña el final; un pegado largo, `[Pasted text]`.
        if (pantalla.includes(principio) || pantalla.includes(final) || pantalla.includes('[Pasted'))
          return acabar(true)
        queda -= CADA_MS
        if (queda <= 0) acabar(false)
        return
      }
      if (estado?.state === 'needs-you') quedaPreguntando -= CADA_MS
      else queda -= CADA_MS
      if (queda <= 0 || quedaPreguntando <= 0) return acabar(false)
      corrio ||=
        estado !== null && (estado.state === 'busy' || estado.source === 'hook' || estado.source === 'sequence')
      const que = paso(id, estado, corrio)
      if (que === 'dejarlo') return acabar(false)
      if (que === 'esperar') return
      if (!escribirDictado(id, texto)) return
      escrito = true
      queda = PLAZO_VERSE_MS
    }, CADA_MS)
  })
}
