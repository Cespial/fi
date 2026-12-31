import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  crearInsercion,
  escribirDictado,
  recibirDictado,
  retenerEntrada,
  soltarEntrada,
  trasElDictado,
  trozosDeDictado,
} from '../src/renderer/insertar-dictado.js'

const LARGO = 'palabra '.repeat(200)

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

it('parte por espacios, por debajo de lo que Claude Code colapsa, y sin perder nada', () => {
  const trozos = trozosDeDictado(LARGO)
  expect(trozos.length).toBeGreaterThan(2)
  expect(trozos.every((trozo) => trozo.length <= 700 && trozo.endsWith(' '))).toBe(true)
  expect(trozos.join('')).toBe(LARGO)
  expect(trozosDeDictado('a'.repeat(1500)).map(({ length }) => length)).toEqual([700, 700, 100])
  expect(trozosDeDictado('corto')).toEqual(['corto'])
})

it('espacia los trozos', () => {
  const pegar = vi.fn()
  crearInsercion(pegar).escribir(LARGO)
  expect(pegar).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(249)
  expect(pegar).toHaveBeenCalledTimes(1)
  vi.runAllTimers()
  expect(pegar.mock.calls.flat().join('')).toBe(LARGO)
})

it('si se teclea a mitad, lo que falta va antes', () => {
  const pegar = vi.fn()
  const insercion = crearInsercion(pegar)
  insercion.escribir(LARGO)
  insercion.vaciar()
  expect(pegar.mock.calls.flat().join('')).toBe(LARGO)
  insercion.vaciar()
  vi.runAllTimers()
  expect(pegar).toHaveBeenCalledTimes(2)
})

it('solo escribe en la terminal que se ofreció', () => {
  const primera = vi.fn(() => true)
  const segunda = vi.fn(() => true)
  const retirar = recibirDictado('a', primera)
  // Al remontarse una vista, la nueva se ofrece antes de que la vieja se retire.
  const retirarSegunda = recibirDictado('a', segunda)
  retirar()
  expect(escribirDictado('a', 'x')).toBe(true)
  expect(primera).not.toHaveBeenCalled()
  retirarSegunda()
  expect(escribirDictado('a', 'x')).toBe(false)
})

it('lo tecleado mientras llega el dictado espera, en orden y solo en esa terminal', () => {
  const salidas: string[] = []
  const teclear = (sesion: string, tecla: string) => trasElDictado(sesion, () => salidas.push(sesion + tecla))
  retenerEntrada('a')
  teclear('a', '1')
  teclear('b', '1')
  teclear('a', '2')
  expect(salidas).toEqual(['b1'])
  soltarEntrada('a')
  teclear('a', '3')
  soltarEntrada('a')
  expect(salidas).toEqual(['b1', 'a1', 'a2', 'a3'])
})

it('y si el dictado tarda, no espera más de dos segundos', () => {
  const salir = vi.fn()
  retenerEntrada('a')
  trasElDictado('a', salir)
  vi.advanceTimersByTime(1_999)
  expect(salir).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(salir).toHaveBeenCalledOnce()
})
