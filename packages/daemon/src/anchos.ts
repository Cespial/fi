import { reserva } from './sin-reserva.js'
import { UnicodeGraphemesAddon } from '@xterm/addon-unicode-graphemes'

// El addon 0.4.0 lee sus tablas desde el principio del `ArrayBuffer`, y un `Buffer`
// pequeño empieza a mitad de una reserva compartida: leía bytes ajenos, y 🔴 medía
// 1 o 2 según lo que hubiera ahí. Sin reserva, cada uno tiene el suyo.
Buffer.poolSize = reserva

export { UnicodeGraphemesAddon }
