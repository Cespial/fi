import { conMarcas, sinInvisibles } from '@estacion/protocol/invisibles'
import { MAX_TEXTO_TERMINAL } from './ipc-seguro.js'

const MAX_CARACTERES_VISTA = 320
const MAX_LINEAS_VISTA = 6

export interface AvisoPegado {
  lineas: number
  mensaje: string
}

/**
 * Quita a los controles C0, DEL y C1 su efecto en la terminal; solo sobreviven
 * tab y saltos de línea. `Terminal.paste` de xterm envuelve el texto sin
 * filtrarlo: un `ESC[201~` dentro del portapapeles cerraría el bracketed paste
 * y lo que siguiera llegaría al shell como si se hubiera tecleado.
 *
 * Se sustituyen por su símbolo visible (ESC → ␛) en vez de borrarse, para que
 * un pegado de una línea, que no pide confirmación, no cambie en silencio.
 */
export function neutralizarControles(texto: string): string {
  return Array.from(texto, (caracter) => {
    const codigo = caracter.charCodeAt(0)
    if (caracter === '\t' || caracter === '\n' || caracter === '\r') return caracter
    if (codigo < 0x20) return String.fromCharCode(0x2400 + codigo)
    if (codigo === 0x7f) return '\u2421'
    return codigo >= 0x80 && codigo <= 0x9f ? '\ufffd' : caracter
  }).join('')
}

/** Lo que se le manda a un agente es justo lo que se ve en el campo: lo invisible se queda fuera. */
export const textoParaAgente = (texto: string): string =>
  sinInvisibles(neutralizarControles(texto)).replace(/\r\n?/g, '\n')

export function motivoPegadoRechazado(texto: string): string | null {
  // El símbolo visible ocupa más bytes que el control: manda lo que se pega.
  if (new TextEncoder().encode(neutralizarControles(texto)).byteLength <= MAX_TEXTO_TERMINAL) return null
  return `El portapapeles supera el límite seguro de ${MAX_TEXTO_TERMINAL / (1024 * 1024)} MiB.`
}

function hacerVisiblesLosControles(texto: string): string {
  return Array.from(texto, (caracter) => {
    const codigo = caracter.charCodeAt(0)
    const esControl =
      codigo <= 0x08 || codigo === 0x0b || codigo === 0x0c || (codigo >= 0x0e && codigo <= 0x1f) || codigo === 0x7f
    return esControl ? '�' : caracter
  }).join('')
}

/** Un salto de línea convierte un pegado en una posible ejecución de comandos; y lo que no se ve se pega sin saberlo. */
export function avisoParaPegado(texto: string, entreCorchetes = false): AvisoPegado | null {
  const normalizado = hacerVisiblesLosControles(texto.replace(/\r\n?/g, '\n'))
  const marcado = conMarcas(normalizado)
  const hayInvisibles = marcado !== normalizado
  const lineas = marcado.split('\n')
  const varias = lineas.length > 1
  // Entre corchetes el programa sabe que es un pegado: lo deja en su campo, no lo ejecuta línea a línea.
  if (!hayInvisibles && (!varias || entreCorchetes)) return null

  const visibles = lineas.slice(0, MAX_LINEAS_VISTA).join('\n')
  const recortada = visibles.length > MAX_CARACTERES_VISTA ? `${visibles.slice(0, MAX_CARACTERES_VISTA)}…` : visibles
  const hayMas = lineas.length > MAX_LINEAS_VISTA || visibles.length > MAX_CARACTERES_VISTA
  const vista = hayMas && !recortada.endsWith('…') ? `${recortada}\n…` : recortada
  const que = varias ? `${lineas.length} líneas` : 'texto con caracteres invisibles'
  const avisos = [
    ...(varias ? ['El pegado puede ejecutar comandos.'] : []),
    ...(hayInvisibles ? ['Lleva caracteres que no se ven: aquí salen como ⟨U+…⟩.'] : []),
  ]

  return {
    lineas: lineas.length,
    mensaje: `¿Pegar ${que} en la terminal?\n\n${vista}\n\n${avisos.join('\n')}`,
  }
}

/**
 * Única decisión de pegado para teclado, menú nativo y menú contextual. `pegar` debe ser
 * `Terminal.paste`, nunca el IPC crudo, para conservar bracketed paste.
 */
export function pegarConConfirmacion(
  original: string,
  pegar: (texto: string) => void,
  confirmar: (mensaje: string) => boolean,
  entreCorchetes = false,
): boolean {
  // Se neutraliza antes de avisar: lo confirmado es lo mismo que se pega.
  const texto = neutralizarControles(original)
  if (texto === '') return false
  if (motivoPegadoRechazado(texto) !== null) return false
  const aviso = avisoParaPegado(texto, entreCorchetes)
  if (aviso !== null && !confirmar(aviso.mensaje)) return false
  pegar(texto)
  return true
}
