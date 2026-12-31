import { describe, expect, it } from 'vitest'
import {
  corregirDictado,
  DICTADO_POR_DEFECTO,
  esEventoDictado,
  esDictadoConfig,
  fusionarDictado,
  limpiarDictado,
  MAX_TEXTO_DICTADO,
} from '../src/shared/dictado.js'

describe('limpiarDictado', () => {
  it('nunca deja un Enter, una secuencia de control ni nada invisible', () => {
    expect(limpiarDictado('  corre\r\nlas\tpruebas\u2028ya\u0003 ')).toBe('corre las pruebas ya')
    expect(limpiarDictado('a\x1b[201~\rrm')).toBe('a [201~ rm')
    expect(limpiarDictado('ho\u202ela\u200b')).toBe('hola')
  })
})

describe('corregirDictado', () => {
  const correcciones = {
    trivia: 'Tribai',
    booyah: 'Gobia',
    'pool request': 'pull request',
    'c++': 'C++',
    'qué Elsen': 'Kelsen',
  }

  it('cambia palabras completas sin distinguir mayúsculas', () => {
    expect(corregirDictado('Trivia y BOOYAH, un Pool Request de qué elsen', correcciones)).toBe(
      'Tribai y Gobia, un pull request de Kelsen',
    )
  })

  it('no toca lo que solo se parece, tampoco junto a una tilde o una eñe', () => {
    expect(corregirDictado('trivial, atrivia, triviaé, trivia_1', correcciones)).toBe(
      'trivial, atrivia, triviaé, trivia_1',
    )
  })

  it('no vuelve a corregir lo corregido, ni interpreta símbolos', () => {
    expect(corregirDictado('uno dos c++', { uno: 'dos', dos: '$& tres', 'c++': 'C++' })).toBe('dos $& tres C++')
    expect(corregirDictado('igual', {})).toBe('igual')
  })

  it('prefiere la expresión más larga', () => {
    expect(corregirDictado('pool request', { pool: 'pool', 'pool request': 'pull request' })).toBe('pull request')
  })
})

describe('fusionarDictado', () => {
  it('se queda con lo que vale y descarta el resto', () => {
    expect(
      fusionarDictado({
        idioma: 'es-US',
        vocabulario: ['Tribai', 3, '', 'x'.repeat(65), 'con\nsalto'],
        correcciones: { trivia: 'Tribai', malo: 7 },
      }),
    ).toEqual({ idioma: 'es-US', vocabulario: ['Tribai'], correcciones: { trivia: 'Tribai' } })
    for (const crudo of [undefined, null, 'es-MX', { idioma: 'español', vocabulario: 'x', correcciones: null }]) {
      expect(fusionarDictado(crudo)).toEqual(DICTADO_POR_DEFECTO)
    }
  })

  it('lo que devuelve siempre pasa la validación del IPC', () => {
    const muchos = Array.from({ length: 500 }, (_, i) => `t${i}`)
    const config = fusionarDictado({ vocabulario: muchos, correcciones: Object.fromEntries(muchos.map((t) => [t, t])) })
    expect(config.vocabulario).toHaveLength(100)
    expect(esDictadoConfig(config)).toBe(true)
    expect(esDictadoConfig({ ...config, vocabulario: muchos })).toBe(false)
    expect(esDictadoConfig(null)).toBe(false)
  })
})

it('esEventoDictado: solo lo que main puede decir', () => {
  for (const evento of [
    { id: 1, t: 'escuchando' },
    { id: 1, t: 'parcial', firme: 'a', provisional: '' },
    { id: 1, t: 'final', texto: '' },
    { id: 1, t: 'error', motivo: 'fallo', texto: 'a' },
  ]) {
    expect(esEventoDictado(evento)).toBe(true)
    expect(esEventoDictado({ ...evento, id: 0 })).toBe(false)
  }
  for (const evento of [
    null,
    { id: 1, t: 'otro' },
    { id: 1, t: 'parcial', firme: 'a' },
    { id: 1, t: 'final', texto: 'a'.repeat(MAX_TEXTO_DICTADO + 1) },
    { id: 1, t: 'error', motivo: 'inventado', texto: '' },
  ]) {
    expect(esEventoDictado(evento)).toBe(false)
  }
})
