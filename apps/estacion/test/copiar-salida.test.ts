import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { copiarSalida } from '../src/renderer/salida-terminal.js'
import { MAX_TEXTO_TERMINAL } from '../src/shared/ipc-seguro.js'

const escribirPortapapeles = vi.fn(async (_texto: string) => undefined)
const avisar = vi.fn()
const fallar = vi.fn()

beforeEach(() => {
  vi.stubGlobal('window', { estacion: { escribirPortapapeles } })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it.each([
  [{ texto: 'a', lineas: 1, recortada: false }, 'copiado · 1 línea'],
  [{ texto: 'a', lineas: 42, recortada: false }, 'copiado · 42 líneas'],
  [{ texto: 'a', lineas: 9_998, recortada: true }, 'copiado · 9.998 líneas · falta el principio'],
])('copia y lo dice: %j', async (salida, aviso) => {
  await copiarSalida(salida, avisar, fallar)
  expect(escribirPortapapeles).toHaveBeenCalledExactlyOnceWith('a')
  expect(avisar).toHaveBeenCalledExactlyOnceWith(aviso)
})

it.each([
  [null, 'no hay ningún comando que copiar'],
  ['en-curso' as const, 'ese comando no ha terminado'],
  [{ texto: '', lineas: 1, recortada: false }, 'ese comando no imprimió nada'],
])('sin nada que copiar no toca el portapapeles: %j', async (salida, aviso) => {
  await copiarSalida(salida, avisar, fallar)
  expect(escribirPortapapeles).not.toHaveBeenCalled()
  expect(avisar).toHaveBeenCalledExactlyOnceWith(aviso)
})

it('si no se pudo copiar, no dice que sí', async () => {
  escribirPortapapeles.mockRejectedValueOnce(new Error('sin foco'))
  await copiarSalida({ texto: 'a', lineas: 1, recortada: false }, avisar, fallar)
  expect(fallar).toHaveBeenLastCalledWith('Copiar salida', new Error('sin foco'))
  await copiarSalida({ texto: 'ñ'.repeat(MAX_TEXTO_TERMINAL / 2 + 1), lineas: 1, recortada: false }, avisar, fallar)
  expect(fallar).toHaveBeenLastCalledWith('Copiar salida', new Error('pasa de 1 MB'))
  expect(escribirPortapapeles).toHaveBeenCalledOnce()
  expect(avisar).not.toHaveBeenCalled()
})
