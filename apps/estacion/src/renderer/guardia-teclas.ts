/** Lo que separa las dos pulsaciones de un doble toque: la segunda es de quien recibió la primera. */
const MARGEN_MS = 300
/** Si la terminal pedida no llega, nada se retiene para siempre. */
const ESPERA_TERMINAL_MS = 5_000

const MODIFICADORES = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn', 'FnLock'])

/** Dónde empezó cada tecla que sigue abajo; `null`: fuera de las terminales. */
const abajo = new Map<string, Element | null>()
/** La última pulsación, sin contar los rebotes de esta. `fuera`: no era para ninguna terminal. `hora`: la última vez que se la vio abajo. */
let ultima: { tecla: string; fuera: boolean; hora: number; suelta: boolean } | null = null
/** Lo que se aceptó con `tecla` está abriendo una terminal que no es ninguna de `antes`. */
let espera: { tecla: string; antes: ReadonlySet<Element>; hasta: number } | null = null
/** Dónde cayó el primer clic. */
let primerClic: Element | null = null

const codigo = (evento: KeyboardEvent) => evento.code || evento.key
const terminalDe = (destino: EventTarget | null): Element | null =>
  destino instanceof Element ? destino.closest('.terminal-host') : null
const reciente = () => ultima !== null && performance.now() - ultima.hora < MARGEN_MS

/** La última pulsación fue fuera de las terminales y su segundo toque aún puede venir de camino. */
const vieneDeFuera = (tecla: string) =>
  (ultima?.fuera === true && ultima.tecla === tecla && reciente()) ||
  (espera !== null && espera.tecla === tecla && performance.now() < espera.hasta)

/** Cuándo se repitió por última vez una tecla mantenida. */
let repetida = -Infinity

function alPulsar(evento: KeyboardEvent): void {
  repetida = evento.repeat ? performance.now() : -Infinity
  if (MODIFICADORES.has(evento.key)) return
  const tecla = codigo(evento)
  if (evento.repeat) {
    if (ultima?.tecla === tecla && !ultima.suelta) ultima.hora = performance.now()
    return
  }
  const terminal = terminalDe(evento.target)
  if (terminal !== null && vieneDeFuera(tecla)) {
    // Sin alargar el margen: quien siga pulsando la misma tecla ya le habla a la terminal.
    abajo.set(tecla, null)
    return
  }
  abajo.set(tecla, terminal)
  ultima = { tecla, fuera: terminal === null, hora: performance.now(), suelta: false }
}

function alSoltar(evento: KeyboardEvent): void {
  const tecla = codigo(evento)
  abajo.delete(tecla)
  // macOS no avisa de que se suelta una tecla mientras ⌘ sigue abajo: se sabe al soltar ⌘.
  if (ultima === null || ultima.suelta) return
  if (ultima.tecla === tecla || (evento.key === 'Meta' && abajo.delete(ultima.tecla))) {
    ultima.hora = performance.now()
    ultima.suelta = true
  }
}

function alEnfocar(evento: FocusEvent): void {
  const terminal = terminalDe(evento.target)
  if (terminal === null) return
  const llego = espera !== null && !espera.antes.has(terminal)
  // El margen cuenta desde que hay una terminal que pueda recibir el segundo toque.
  if (ultima?.fuera && (reciente() || (llego && ultima.tecla === espera!.tecla))) ultima.hora = performance.now()
  if (llego) espera = null
}

function alHacerClic(evento: MouseEvent): void {
  const terminal = terminalDe(evento.target)
  if (evento.detail < 2) primerClic = terminal
  else if (terminal !== null && terminal !== primerClic) {
    evento.preventDefault()
    evento.stopPropagation()
  }
}

/**
 * Lo que se acepta en la franja, en la búsqueda o en un diálogo devuelve el
 * teclado a una terminal con la tecla aún abajo. Ni sus repeticiones ni el
 * segundo toque de esa tecla son de la terminal: ejecutarían lo que hay escrito
 * en ella. Tampoco el segundo clic de un doble clic.
 */
export function vigilarTeclas(): () => void {
  // En captura: se anota antes de que nadie cierre nada.
  window.addEventListener('keydown', alPulsar, true)
  window.addEventListener('keyup', alSoltar, true)
  window.addEventListener('focusin', alEnfocar, true)
  window.addEventListener('mousedown', alHacerClic, true)
  // Lo que se suelte en otra app no se sabrá.
  const olvidar = () => abajo.clear()
  window.addEventListener('blur', olvidar)
  return () => {
    window.removeEventListener('keydown', alPulsar, true)
    window.removeEventListener('keyup', alSoltar, true)
    window.removeEventListener('focusin', alEnfocar, true)
    window.removeEventListener('mousedown', alHacerClic, true)
    window.removeEventListener('blur', olvidar)
    olvidar()
    ultima = espera = primerClic = null
  }
}

/** Lo que se pide ahora lo repite una tecla que sigue abajo; nadie lo está pidiendo otra vez. */
export const teclaMantenida = (): boolean => performance.now() - repetida < MARGEN_MS

/** Si esa pulsación empezó en la terminal que la recibe. */
export function empezoAqui(evento: KeyboardEvent): boolean {
  // Un atajo de menú mantenido (⌥⌘→) va pasando de terminal en terminal; ⌘↵, en cambio, xterm lo envía.
  if (evento.metaKey && evento.key !== 'Enter') return true
  const donde = abajo.get(codigo(evento))
  // Sin rastro de su principio (empezó en otra app), una repetición no es de nadie.
  return donde === undefined ? !evento.repeat : donde === terminalDe(evento.target)
}

/** Lo que se acaba de aceptar abrirá una terminal: hasta que tenga el foco, esa tecla no es de ninguna otra. */
export function esperarTerminal(): void {
  const ahora = performance.now()
  const hasta = ahora + ESPERA_TERMINAL_MS
  if (espera !== null && ahora < espera.hasta) espera.hasta = hasta
  else if (ultima?.fuera && (reciente() || abajo.has(ultima.tecla))) {
    espera = { tecla: ultima.tecla, antes: new Set(document.querySelectorAll('.terminal-host')), hasta }
  }
}

/** No se va a abrir ninguna. */
export function noHabraTerminal(): void {
  espera = null
}

/** fi atendió esa pulsación aunque el teclado estuviera en una terminal: ni sus repeticiones ni su segundo toque son de ella. */
export function noEsDeLaTerminal(evento: KeyboardEvent): void {
  const tecla = codigo(evento)
  abajo.set(tecla, null)
  ultima = { tecla, fuera: true, hora: performance.now(), suelta: false }
}

/** Se respondió a un diálogo de macOS, cuyas teclas no pasan por aquí: su Enter tampoco es de la terminal. */
export function trasDialogoNativo(): void {
  ultima = { tecla: 'Enter', fuera: true, hora: performance.now(), suelta: true }
}
