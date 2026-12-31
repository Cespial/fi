import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'

export const MAX_LOG = 5 * 1024 * 1024
export const MAX_CORRIDAS = 20

const CORRIDA = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d(-\d+)?$/

function marcaDeTiempo(fecha: Date): string {
  const dos = (n: number) => String(n).padStart(2, '0')
  const dia = `${fecha.getFullYear()}-${dos(fecha.getMonth() + 1)}-${dos(fecha.getDate())}`
  return `${dia}T${dos(fecha.getHours())}-${dos(fecha.getMinutes())}-${dos(fecha.getSeconds())}`
}

export interface Log {
  escribir(trozo: Buffer): void
  cerrar(): void
}

/**
 * Carpeta de una corrida, de un bucle o de una rutina. Crearla puede fallar; después, un disco lleno no
 * la detiene: se avisa una vez y se deja de escribir.
 */
export class Registro {
  readonly carpeta: string
  readonly #alFallar: (motivo: string) => void
  #roto = false

  constructor(base: string, ahora: Date, encargo: string, alFallar: (motivo: string) => void, maximo = MAX_CORRIDAS) {
    this.#alFallar = alFallar
    mkdirSync(base, { recursive: true, mode: 0o700 })
    this.carpeta = this.#crear(join(base, marcaDeTiempo(ahora)))
    writeFileSync(join(this.carpeta, 'encargo.txt'), encargo, { mode: 0o600 })
    const corridas = readdirSync(base, { withFileTypes: true })
      .filter((entrada) => entrada.isDirectory() && CORRIDA.test(entrada.name))
      .map(({ name }) => name)
      .sort()
    for (const vieja of corridas.slice(0, -maximo)) rmSync(join(base, vieja), { recursive: true, force: true })
  }

  /** Dos corridas del mismo bucle pueden empezar en el mismo segundo. */
  #crear(ruta: string): string {
    for (let intento = 1; ; intento++) {
      const candidata = intento === 1 ? ruta : `${ruta}-${intento}`
      try {
        mkdirSync(candidata, { mode: 0o700 })
        return candidata
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
  }

  evento(evento: string, datos: Record<string, unknown> = {}): void {
    const linea = JSON.stringify({ ts: new Date().toISOString(), evento, ...datos })
    this.#intentar(() => appendFileSync(join(this.carpeta, 'registro.jsonl'), `${linea}\n`, { mode: 0o600 }))
  }

  log(nombre: string): Log {
    let archivo: number | undefined
    let quedan = MAX_LOG
    this.#intentar(() => (archivo = openSync(join(this.carpeta, nombre), 'w', 0o600)))
    return {
      escribir: (trozo) => {
        if (archivo === undefined || quedan < 0) return
        const cabe = trozo.subarray(0, quedan)
        quedan -= trozo.length
        this.#intentar(() => {
          writeSync(archivo!, cabe)
          if (quedan < 0) writeSync(archivo!, '\n[registro cortado: la salida pasó de 5 MiB]\n')
        })
      },
      cerrar: () => {
        if (archivo !== undefined) closeSync(archivo)
        archivo = undefined
      },
    }
  }

  #intentar(escribir: () => void): void {
    if (this.#roto) return
    try {
      escribir()
    } catch (error) {
      this.#roto = true
      this.#alFallar((error as Error).message)
    }
  }
}
