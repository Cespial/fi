import { describe, expect, it } from 'vitest'
import { concatenar } from '../src/renderer/cola-salida.js'

describe('concatenar', () => {
  it('devuelve un buffer vacío sin chunks', () => {
    expect(concatenar([])).toEqual(new Uint8Array(0))
  })

  it('devuelve el mismo chunk sin copiarlo cuando solo hay uno', () => {
    const uno = new Uint8Array([1, 2, 3])
    expect(concatenar([uno])).toBe(uno)
  })

  it('concatena en orden', () => {
    const salida = concatenar([new Uint8Array([1, 2]), new Uint8Array([3]), new Uint8Array([4, 5])])
    expect([...salida]).toEqual([1, 2, 3, 4, 5])
  })

  it('preserva un carácter UTF-8 partido entre dos chunks', () => {
    // 'á' = 0xC3 0xA1. Si la unión se hiciera por cadenas, cada mitad se
    // decodificaría por separado y saldrían dos U+FFFD.
    const salida = concatenar([new Uint8Array([0xc3]), new Uint8Array([0xa1])])
    expect(new TextDecoder().decode(salida)).toBe('á')
  })
})
