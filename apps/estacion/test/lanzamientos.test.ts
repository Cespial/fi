// @vitest-environment jsdom

import { beforeEach, expect, it } from 'vitest'
import type { LanzamientoAqui } from '../src/renderer/agentes.js'
import { guardarLanzamientos, leerLanzamientos } from '../src/renderer/lanzamientos.js'
import { AGENTES_POR_DEFECTO } from '../src/shared/config-tipos.js'

const CLAVE = 'fi.lanzamientos'
const agente = AGENTES_POR_DEFECTO[0]!
const lanzamiento: LanzamientoAqui = { agente, modelo: 'opus', cerrados: 3 }

beforeEach(() => localStorage.clear())

it('vuelve lo que se guardó', () => {
  guardarLanzamientos(new Map([['a', lanzamiento]]))
  expect(leerLanzamientos()).toEqual(new Map([['a', lanzamiento]]))
})

it('descarta lo que no cuadra sin llevarse lo demás, y lo corrupto entero', () => {
  localStorage.setItem(
    CLAVE,
    JSON.stringify({
      a: lanzamiento,
      b: { ...lanzamiento, cerrados: '3' },
      c: { ...lanzamiento, modelo: 1 },
      d: { ...lanzamiento, agente: { ...agente, comando: 'a\nb' } },
      e: null,
    }),
  )
  expect([...leerLanzamientos().keys()]).toEqual(['a'])
  for (const crudo of ['{', 'null', '[]']) {
    localStorage.setItem(CLAVE, crudo)
    expect(leerLanzamientos().size).toBe(0)
  }
})
