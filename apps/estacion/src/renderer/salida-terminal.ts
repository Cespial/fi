import type { IBuffer } from '@xterm/xterm'
import { MAX_TEXTO_TERMINAL } from '../shared/ipc-seguro.js'

export interface Salida {
  texto: string
  lineas: number
  /** Su principio ya salió del scrollback. */
  recortada: boolean
}

/**
 * Sin salto de línea final, zsh señala el corte con un `%` en vídeo inverso (`#`
 * si es root) y baja rellenando de espacios: el prompt cae en una fila que es
 * continuación de la anterior. Solo se ve recién llegado al prompt: después zsh
 * borra esa fila.
 */
export function acabaEnMarcaDeZsh(buffer: IBuffer): boolean {
  const fila = buffer.baseY + buffer.cursorY
  if (buffer.cursorX !== 0 || buffer.getLine(fila)?.isWrapped !== true) return false
  const anterior = buffer.getLine(fila - 1)
  const ultima = anterior?.translateToString(true).trimEnd()
  if (anterior === undefined || (!ultima?.endsWith('%') && !ultima?.endsWith('#'))) return false
  for (let x = anterior.length - 1; x >= 0; x--) {
    const celda = anterior.getCell(x)
    if (celda !== undefined && celda.getChars().trim() !== '') return celda.isInverse() !== 0
  }
  return false
}

/**
 * El texto de `desde` a `hasta` (sin incluirla, salvo sus primeras `columnas`),
 * con cada línea que la terminal partió vuelta a unir.
 */
export function leerFilas(buffer: IBuffer, desde: number, hasta: number, columnas: number): string {
  const lineas: string[] = []
  for (let y = desde; y < hasta + (columnas > 0 ? 1 : 0); y++) {
    const fila = buffer.getLine(y)
    if (fila === undefined) break
    const texto = fila.translateToString(true, 0, y === hasta ? columnas : undefined)
    if (fila.isWrapped && lineas.length > 0) lineas.push(lineas.pop()! + texto)
    else lineas.push(texto)
  }
  return lineas.join('\n')
}

/** Lo que ⇧⌘C encontró: `null`, ningún comando terminado; `en-curso`, el elegido o el último no ha terminado. */
export type SalidaPedida = Salida | 'en-curso' | null

export async function copiarSalida(
  salida: SalidaPedida,
  avisar: (texto: string) => void,
  fallar: (contexto: string, error: unknown) => void,
): Promise<void> {
  try {
    if (salida !== null && salida !== 'en-curso' && salida.texto !== '') {
      if (new TextEncoder().encode(salida.texto).byteLength > MAX_TEXTO_TERMINAL) throw new Error('pasa de 1 MB')
      await window.estacion.escribirPortapapeles(salida.texto)
      const lineas = `${salida.lineas.toLocaleString('es-CO')} ${salida.lineas === 1 ? 'línea' : 'líneas'}`
      return avisar(`copiado · ${lineas}${salida.recortada ? ' · falta el principio' : ''}`)
    }
    // La misma acción retira el aviso anterior: este va después.
    await Promise.resolve()
    if (salida === null) avisar('no hay ningún comando que copiar')
    else avisar(salida === 'en-curso' ? 'ese comando no ha terminado' : 'ese comando no imprimió nada')
  } catch (error) {
    fallar('Copiar salida', error)
  }
}
