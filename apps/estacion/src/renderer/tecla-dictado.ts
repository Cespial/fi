import { alRecibirAccion } from './acciones.js'
import { noEsDeLaTerminal } from './guardia-teclas.js'

/** Menos es un atajo o un toque; más, hablar. */
export const MANTENER_MS = 250
const DOBLE_TOQUE_MS = 400
/** Cada cuánto se mira si acabó el dictado anterior. */
const REINTENTO_MS = 50

export interface ControlDictado {
  /** `null`: no se está dictando. */
  modo: () => 'mantenido' | 'libre' | 'terminando' | null
  /** Hay una terminal a la que hablarle y nada delante de ella. */
  puede: () => boolean
  empezar: (manosLibres: boolean) => void
  terminar: () => void
  /** fi pierde el teclado con la tecla abajo: lo dicho ya no se escribe. */
  dejar: () => void
  cancelar: () => void
}

/**
 * ⌘ derecha sola: mantenida, se dicta hasta soltarla; con dos toques, hasta el
 * siguiente. En cuanto hay otra tecla, un clic o una acción del menú de por medio
 * es un atajo, que sigue su camino. Devuelve cómo soltarlo.
 */
export function escucharTeclaDictado(control: ControlDictado): () => void {
  let espera: ReturnType<typeof setTimeout> | undefined
  /** Abajo y sola desde el principio. */
  let sola = false
  let ultimoToque = -Infinity
  let izquierda = false

  const dejarDeEsperar = () => {
    clearTimeout(espera)
    sola = false
    ultimoToque = -Infinity
  }
  const interrumpir = () => {
    dejarDeEsperar()
    if (control.modo() === 'mantenido') control.cancelar()
  }

  const alPulsar = (evento: KeyboardEvent) => {
    if (evento.code === 'MetaRight') {
      if (evento.repeat) return
      if (izquierda || evento.shiftKey || evento.ctrlKey || evento.altKey) return interrumpir()
      sola = true
      clearTimeout(espera)
      const alMantener = () => {
        // El anterior aún no entrega su texto: se empieza cuando acabe, si sigue abajo.
        if (control.modo() === 'terminando') {
          espera = setTimeout(alMantener, REINTENTO_MS)
          return
        }
        // En manos libres es solo un toque largo: lo que cuenta es que se suelte.
        if (control.modo() !== null) return
        sola = false
        if (control.puede()) control.empezar(false)
      }
      espera = setTimeout(alMantener, MANTENER_MS)
      return
    }
    if (evento.code === 'MetaLeft') izquierda = true
    // Con las manos libres puede haber un diálogo o un campo de fi delante: ese Esc es suyo.
    const esDelDictado = control.modo() === 'mantenido' || (control.modo() !== null && control.puede())
    if (evento.key === 'Escape' && esDelDictado) {
      evento.preventDefault()
      evento.stopImmediatePropagation()
      // Ni sus repeticiones ni un segundo toque interrumpen al agente que hay debajo.
      noEsDeLaTerminal(evento)
      dejarDeEsperar()
      return control.cancelar()
    }
    interrumpir()
  }

  const alSoltar = (evento: KeyboardEvent) => {
    if (evento.code === 'MetaLeft') izquierda = false
    if (evento.code !== 'MetaRight') return
    clearTimeout(espera)
    if (control.modo() === 'mantenido') return control.terminar()
    if (!sola) return
    sola = false
    if (control.modo() === 'libre') return control.terminar()
    const ahora = performance.now()
    if (ahora - ultimoToque < DOBLE_TOQUE_MS && control.modo() === null && control.puede()) {
      ultimoToque = -Infinity
      control.empezar(true)
    } else ultimoToque = ahora
  }

  /** ⌘Tab o ⌘espacio: macOS se queda con la otra tecla, y esto era un atajo o quien dictaba ya se fue. */
  const alSalir = () => {
    dejarDeEsperar()
    izquierda = false
    if (control.modo() === 'mantenido') control.dejar()
  }

  window.addEventListener('keydown', alPulsar, true)
  window.addEventListener('keyup', alSoltar, true)
  window.addEventListener('mousedown', interrumpir, true)
  window.addEventListener('blur', alSalir)
  const offAccion = alRecibirAccion(interrumpir)
  return () => {
    clearTimeout(espera)
    window.removeEventListener('keydown', alPulsar, true)
    window.removeEventListener('keyup', alSoltar, true)
    window.removeEventListener('mousedown', interrumpir, true)
    window.removeEventListener('blur', alSalir)
    offAccion()
  }
}
