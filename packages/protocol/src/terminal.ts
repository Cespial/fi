/**
 * Líneas de scrollback. Vive aquí porque la comparten dos emuladores: el del
 * demonio (que serializa el snapshot) y el del visor (que lo pinta). Cuando
 * divergieron, el visor tiraba 9.000 de las 10.000 líneas que recibía.
 */
import { MAX_PTY_SCROLLBACK_LINES } from './version.js'

export const LINEAS_DE_SCROLLBACK = MAX_PTY_SCROLLBACK_LINES
