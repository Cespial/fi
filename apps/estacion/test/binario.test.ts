import { describe, expect, it } from 'vitest'
import { bytesDeBinario } from '../src/renderer/binario.js'

describe('bytesDeBinario', () => {
  it('conserva los bytes ASCII', () => {
    expect([...bytesDeBinario('\x1b[M')]).toEqual([0x1b, 0x5b, 0x4d])
  })

  it('conserva los bytes por encima de 0x7f, que UTF-8 partiría en dos', () => {
    // Un clic en la columna 200 codifica 0xe8 en el modo legacy de ratón.
    expect([...bytesDeBinario('\xe8')]).toEqual([0xe8])
  })

  it('trunca a un byte lo que exceda 0xff', () => {
    expect([...bytesDeBinario('Ł')]).toEqual([0x41])
  })

  it('devuelve un buffer vacío para la cadena vacía', () => {
    expect(bytesDeBinario('')).toEqual(new Uint8Array(0))
  })
})
