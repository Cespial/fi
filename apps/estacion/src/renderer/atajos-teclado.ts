import { emitirAccion } from './acciones.js'

type Pulsacion = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>

/**
 * Los atajos que no llegan al menú. xterm se queda ⌃Tab, que manda al shell como
 * tabulador, y ⇧⌘↵, que ejecutaría la línea a medio escribir. ⌘↑ y ⌘↓ se los queda
 * el campo oculto de la terminal, para mover su cursor.
 */
export function atajoDePulsacion({ key, ctrlKey, metaKey, altKey, shiftKey }: Pulsacion): string | null {
  if (altKey) return null
  if (key === 'Tab' && ctrlKey && !metaKey && !shiftKey) return 'terminal-anterior'
  if (key === 'Enter' && metaKey && shiftKey && !ctrlKey) return 'ampliar-panel'
  if (metaKey && !shiftKey && !ctrlKey) {
    if (key === 'ArrowUp') return 'comando-anterior'
    if (key === 'ArrowDown') return 'comando-siguiente'
  }
  return null
}

/** ⌘↑ y ⌘↓ son de quien tenga el teclado, salvo la terminal con sus comandos a la vista (no una TUI). */
const esDeOtro = (accion: string, destino: EventTarget | null) =>
  accion.startsWith('comando-') &&
  !(destino instanceof Element && destino.closest('.terminal-wrap:not(.en-alterna) .terminal-host') !== null)

/** Los atiende antes que nadie. Devuelve cómo soltarlos. */
export function escucharAtajos(): () => void {
  const alPulsar = (evento: KeyboardEvent) => {
    const accion = atajoDePulsacion(evento)
    if (accion === null || esDeOtro(accion, evento.target)) return
    evento.preventDefault()
    evento.stopImmediatePropagation()
    // Mantenidos, los demás irían y vendrían sin parar.
    if (!evento.repeat || accion.startsWith('comando-')) emitirAccion(accion)
  }
  window.addEventListener('keydown', alPulsar, true)
  return () => window.removeEventListener('keydown', alPulsar, true)
}

const SOLO_MODIFICAN = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn', 'FnLock'])

/**
 * Si una pulsación en la terminal puede cambiar lo que hay escrito en el
 * prompt. Ante la duda, sí. El Enter solo no cuenta: envía la línea tal como está.
 */
export function cambiaLaLinea(pulsacion: Pulsacion): boolean {
  const { key, ctrlKey, metaKey, altKey, shiftKey } = pulsacion
  if (SOLO_MODIFICAN.has(key) || atajoDePulsacion(pulsacion) !== null) return false
  if (key === 'Enter') return ctrlKey || metaKey || altKey || shiftKey
  // xterm no manda al proceso ⌘ con una letra o una flecha; con las demás teclas, sí (⌘⌫).
  return !metaKey || !(key.length === 1 || key.startsWith('Arrow'))
}
