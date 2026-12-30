import { describe, expect, it } from 'vitest'
import { tiempoRelativo } from '../src/renderer/tiempo-relativo.js'

const MINUTO = 60_000
const HORA = 60 * MINUTO
const DIA = 24 * HORA

describe('tiempoRelativo', () => {
  it('dice "ahora" para menos de un minuto', () => {
    expect(tiempoRelativo(1000, 1000)).toBe('ahora')
    expect(tiempoRelativo(1000, 1000 + MINUTO - 1)).toBe('ahora')
  })

  it('cuenta minutos entre 1 y 59', () => {
    expect(tiempoRelativo(0, MINUTO)).toBe('1 min')
    expect(tiempoRelativo(0, 45 * MINUTO)).toBe('45 min')
  })

  it('cuenta horas entre 1 y 23', () => {
    expect(tiempoRelativo(0, HORA)).toBe('1 h')
    expect(tiempoRelativo(0, 20 * HORA)).toBe('20 h')
  })

  it('dice "ayer" entre 24 y 48 horas', () => {
    expect(tiempoRelativo(0, DIA)).toBe('ayer')
    expect(tiempoRelativo(0, 2 * DIA - 1)).toBe('ayer')
  })

  it('más allá de 48 horas, muestra día y mes abreviado en español', () => {
    // Construidas en hora LOCAL las dos, para que la resta de días no cruce
    // una medianoche distinta según la zona horaria de quien corra la prueba.
    const momento = new Date(2026, 7, 1).getTime() // 1 de agosto
    const ahora = momento + 3 * DIA
    expect(tiempoRelativo(momento, ahora)).toBe('1 ago')
  })

  it('no revienta con un momento en el futuro (reloj desfasado)', () => {
    expect(tiempoRelativo(1000, 500)).toBe('ahora')
  })
})
