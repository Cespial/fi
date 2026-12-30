import { describe, expect, it } from 'vitest'
import { ANCHO_MAXIMO, ANCHO_MINIMO, anchoTrasArrastre } from '../src/renderer/sidebar-ancho.js'

describe('anchoTrasArrastre', () => {
  it('suma el desplazamiento al ancho inicial', () => {
    expect(anchoTrasArrastre(232, 20)).toBe(252)
    expect(anchoTrasArrastre(232, -20)).toBe(212)
  })

  it('no baja del mínimo', () => {
    expect(anchoTrasArrastre(200, -100)).toBe(ANCHO_MINIMO)
  })

  it('no sube del máximo', () => {
    expect(anchoTrasArrastre(300, 100)).toBe(ANCHO_MAXIMO)
  })

  it('redondea a un entero de píxeles', () => {
    expect(Number.isInteger(anchoTrasArrastre(200.4, 0.37))).toBe(true)
  })
})
