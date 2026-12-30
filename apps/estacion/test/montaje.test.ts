import { describe, expect, it } from 'vitest'
import { marcarAbierta } from '../src/renderer/montaje.js'

describe('marcarAbierta', () => {
  it('añade el id abierto', () => {
    expect([...marcarAbierta(new Set(), 'a')]).toEqual(['a'])
  })

  it('acumula sin perder los anteriores', () => {
    const uno = marcarAbierta(new Set(), 'a')
    expect([...marcarAbierta(uno, 'b')].sort()).toEqual(['a', 'b'])
  })

  it('devuelve EL MISMO conjunto si el id ya estaba', () => {
    // La identidad importa: un Set nuevo en cada pasada re-monta el árbol.
    const previo = marcarAbierta(new Set(), 'a')
    expect(marcarAbierta(previo, 'a')).toBe(previo)
  })

  it('devuelve el mismo conjunto si no hay nada abierto', () => {
    const previo = marcarAbierta(new Set(), 'a')
    expect(marcarAbierta(previo, null)).toBe(previo)
  })
})
