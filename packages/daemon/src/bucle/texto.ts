import { stripVTControlCharacters } from 'node:util'

/**
 * Texto que `fi-bucle` compone a partir de datos ajenos: sin secuencias de
 * escape, controles (salvo salto y tabulador) ni marcas de dirección Unicode.
 */
export function sanear(texto: string): string {
  return stripVTControlCharacters(texto).replace(/(?![\n\t])\p{Cc}|[\u202a-\u202e\u2066-\u2069]/gu, '')
}

export function enUnaLinea(texto: string, maximo: number): string {
  const linea = sanear(texto).replace(/\s+/g, ' ').trim()
  return linea.length <= maximo ? linea : `${linea.slice(0, maximo - 1)}…`
}

/** Texto de un modelo o de otro programa en una línea: sin controles ni caracteres de formato, que cambian lo que se lee. */
export function fraseSegura(texto: string, maximo: number): string {
  return enUnaLinea(texto.replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, ' '), maximo)
}

export function duracion(ms: number): string {
  const segundos = Math.round(ms / 1_000)
  if (segundos < 60) return `${segundos} s`
  if (segundos < 3_600) return `${Math.floor(segundos / 60)} min ${segundos % 60} s`
  return `${Math.floor(segundos / 3_600)} h ${Math.floor((segundos % 3_600) / 60)} min`
}

const MAX_COLA = 64 * 1024

/** El final de una salida que puede ser enorme. */
export class Cola {
  #trozos: Buffer[] = []
  #bytes = 0

  agregar(trozo: Buffer): void {
    this.#trozos.push(trozo)
    this.#bytes += trozo.length
    // Se compacta al doblar el tope: así no se copia en cada trozo.
    if (this.#bytes > 2 * MAX_COLA) {
      this.#trozos = [Buffer.concat(this.#trozos).subarray(-MAX_COLA)]
      this.#bytes = MAX_COLA
    }
  }

  /** Últimas líneas ya saneadas; de una barra de progreso queda lo último que se veía. */
  ultimas(lineas: number, maxBytes: number): string {
    const texto = Buffer.concat(this.#trozos)
      .toString('utf8')
      .split('\n')
      .map((linea) => linea.replace(/\r+$/, ''))
      .map((linea) => sanear(linea.slice(linea.lastIndexOf('\r') + 1)))
      .join('\n')
      .trimEnd()
      .split('\n')
      .slice(-lineas)
      .join('\n')
    return Buffer.from(texto)
      .subarray(-maxBytes)
      .toString('utf8')
      .replace(/^\ufffd+/, '')
  }
}
