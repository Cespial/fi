import { expect, it } from 'vitest'
import { MAX_VISTAS_MONTADAS, siguientesMontadas } from '../src/renderer/vistas-montadas.js'

const existentes = new Set('ABCDEFGHIJKL')

it('pone delante las visibles y expulsa la usada hace más tiempo', () => {
  const llenas = [...'ABCDEFGH'].reduce<string[]>((previas, id) => siguientesMontadas(previas, [id], existentes), [])
  expect(llenas).toEqual([...'HGFEDCBA'])
  expect(siguientesMontadas(llenas, ['A'], existentes)).toEqual([...'AHGFEDCB'])
  expect(siguientesMontadas(llenas, ['I'], existentes)).toEqual([...'IHGFEDCB'])
})

it('nunca expulsa una visible ni conserva una que ya no existe', () => {
  const muchas = [...'ABCDEFGHI']
  expect(muchas.length).toBeGreaterThan(MAX_VISTAS_MONTADAS)
  expect(siguientesMontadas(['J'], muchas, existentes)).toEqual(muchas)
  expect(siguientesMontadas(['A', 'Z', 'B'], ['Y', 'B'], existentes)).toEqual(['B', 'A'])
})

it('sin cambios devuelve el mismo array', () => {
  const previas = ['B', 'A']
  expect(siguientesMontadas(previas, ['B'], existentes)).toBe(previas)
  expect(siguientesMontadas(previas, [], existentes)).toBe(previas)
})
