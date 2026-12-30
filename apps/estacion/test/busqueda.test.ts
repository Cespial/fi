import { describe, expect, it } from 'vitest'
import { etiquetaResultados } from '../src/renderer/busqueda.js'

describe('etiquetaResultados', () => {
  it('no dice nada mientras no se ha buscado', () => {
    expect(etiquetaResultados(-1, 0)).toBe('')
  })

  it('avisa cuando la búsqueda no encontró nada', () => {
    expect(etiquetaResultados(-1, 0, true)).toBe('sin resultados')
  })

  it('numera desde 1, no desde 0', () => {
    expect(etiquetaResultados(0, 12)).toBe('1 de 12')
    expect(etiquetaResultados(11, 12)).toBe('12 de 12')
  })

  it('cuenta los resultados aunque el addon no sepa en cuál está', () => {
    expect(etiquetaResultados(-1, 5)).toBe('5 resultados')
  })
})
