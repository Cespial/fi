import { afterEach, expect, test, vi } from 'vitest'
import { escribirEnBuffer } from '../src/session.js'

/**
 * Doble del emulador con el mismo contrato que `TerminalBuffer.write`: guarda
 * el callback de cada chunk y solo lo dispara cuando la prueba dice que ese
 * chunk «terminó de parsearse», que es justo el diferido que hace falta para
 * comprobar el orden FIFO de la cola. `falla` simula el throw de
 * `WriteBuffer.write` de xterm cuando se acumulan más de 50 MB sin drenar.
 */
function bufferFalso() {
  const pendientes: Array<() => void> = []
  return {
    falla: false,
    escritos: [] as string[],
    write(data: string, callback?: () => void): void {
      if (this.falla) throw new Error('write data discarded, use flow control to avoid losing data')
      this.escritos.push(data)
      if (callback) pendientes.push(callback)
    },
    /** El chunk más viejo termina de parsearse. */
    parsearMasViejo(): void {
      pendientes.shift()?.()
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

test('encola la marca del visor y la retira cuando el chunk termina de parsearse', () => {
  const buffer = bufferFalso()
  const cola: boolean[] = []

  expect(escribirEnBuffer(buffer, cola, 'hola', true)).toBe(true)
  expect(cola).toEqual([true])
  expect(buffer.escritos).toEqual(['hola'])

  buffer.parsearMasViejo()
  expect(cola).toEqual([])
})

test('respeta el orden FIFO con varios chunks en vuelo', () => {
  const buffer = bufferFalso()
  const cola: boolean[] = []

  escribirEnBuffer(buffer, cola, 'a', false)
  escribirEnBuffer(buffer, cola, 'b', true)
  expect(cola).toEqual([false, true])

  buffer.parsearMasViejo()
  expect(cola).toEqual([true])
})

test('un fallo del buffer no lanza y deja la sesión en pie', () => {
  const buffer = bufferFalso()
  buffer.falla = true
  const cola: boolean[] = []

  expect(() => escribirEnBuffer(buffer, cola, 'x'.repeat(4096), true)).not.toThrow()
  expect(escribirEnBuffer(buffer, cola, 'y', true)).toBe(false)
})

test('un fallo deshace la marca que encoló para ese chunk', () => {
  const buffer = bufferFalso()
  const cola: boolean[] = []

  buffer.falla = true
  escribirEnBuffer(buffer, cola, 'perdido', true)

  // Nada que parsear: el chunk no llegó a entrar, así que su callback no se
  // disparará nunca y una marca olvidada aquí quedaría en la cola para siempre.
  expect(cola).toEqual([])
})

// El caso que dejaba al demonio contestando con el visor equivocado de forma
// permanente: un chunk descartado en medio de dos que sí entran.
test('un fallo intercalado no desalinea la cola de los chunks siguientes', () => {
  const buffer = bufferFalso()
  const cola: boolean[] = []

  escribirEnBuffer(buffer, cola, 'a', false)
  buffer.falla = true
  escribirEnBuffer(buffer, cola, 'descartado', false)
  buffer.falla = false
  escribirEnBuffer(buffer, cola, 'c', true)

  expect(cola).toEqual([false, true])
  buffer.parsearMasViejo()
  // La cabeza es la marca de 'c' (true), no la del chunk descartado.
  expect(cola).toEqual([true])
})

test('un fallo deja rastro en el log diciendo qué se perdió', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const buffer = bufferFalso()
  buffer.falla = true

  escribirEnBuffer(buffer, [], 'z'.repeat(1234), false)

  expect(warn).toHaveBeenCalledTimes(1)
  expect(String(warn.mock.calls[0]?.[0])).toContain('1234')
})
