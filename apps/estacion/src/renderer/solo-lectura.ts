import type { Terminal } from '@xterm/xterm'

const NUMEROS = '\\d{1,5}(?:;\\d{1,5})*'
const COLOR = 'rgba?:[0-9a-f]{1,4}(?:/[0-9a-f]{1,4}){2,3}'
/**
 * Lo que xterm contesta por su cuenta a una consulta del programa, y nada más:
 * posición del cursor (R), estado (0n), qué terminal es (c), si un modo está
 * activo ($y) y los colores (OSC 4, 10, 11 y 12).
 */
const RESPUESTA = new RegExp(
  `^\\x1b(?:\\[\\??${NUMEROS}R|\\[0n|\\[[?>]${NUMEROS}c|\\[\\??${NUMEROS}\\$y|\\](?:4;\\d{1,3}|1[0-2]);${COLOR}\\x1b\\\\)$`,
)

export function esRespuestaDelEmulador(datos: string): boolean {
  return RESPUESTA.test(datos)
}

/**
 * Decide qué puede salir hacia el proceso en solo lectura. `disableStdin` no
 * sirve: calla también las respuestas del emulador, y una TUI que pregunta
 * dónde está el cursor se queda esperando.
 */
export function crearFiltroSoloLectura(term: Pick<Terminal, 'onKey'>): (datos: string) => boolean {
  // ⇧F3 produce los mismos bytes que una posición de cursor. xterm anuncia la
  // tecla justo antes de emitirla; las respuestas salen al leer la salida, en otra tarea.
  let deTecla = false
  term.onKey(() => {
    deTecla = true
    queueMicrotask(() => {
      deTecla = false
    })
  })
  return (datos) => !deTecla && esRespuestaDelEmulador(datos)
}
