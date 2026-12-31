import { describe, expect, it } from 'vitest'
import { conProyecto, sinProyecto } from '../src/main/editar-json.js'

const NUEVO = { id: 'web', nombre: 'Web', procesos: [] }
const EN_LINEA = JSON.stringify(NUEVO)
const pintado = (sangria: string, unidad = '  ') => JSON.stringify(NUEVO, null, unidad).replaceAll('\n', `\n${sangria}`)

describe('conProyecto', () => {
  it('conserva letra por letra lo que JSON.stringify cambiaría', () => {
    const antes = [
      '{',
      '\t"fontSize": 11.0,   "10": "\\u00e9",',
      '\t"9": 12345678901234567890,',
      '\t"doble": 1, "doble": { "a]": "}\\"," },',
      '\t"proyectos": [',
      '\t\t{ "id": "a", "extraño": [1,2 ,3] },',
      '\t\t{"id":"b"}',
      '\t],',
      '\t"tema" : "claro"',
      '}',
      '',
      '',
    ].join('\n')
    const texto = conProyecto(antes, NUEVO)
    expect(texto).toBe(antes.replace('{"id":"b"}', `{"id":"b"},\n\t\t${pintado('\t\t', '\t')}`))
    expect(sinProyecto(texto, 2)).toBe(antes)
  })

  it.each([
    ['{}\n', `{\n  "proyectos": [\n    ${pintado('    ')}\n  ]\n}\n`],
    [' { } ', ` {\n  "proyectos": [\n    ${pintado('    ')}\n  ]\n} `],
    ['{"tema":"claro"}', `{"tema":"claro","proyectos":[${EN_LINEA}]}`],
    ['{"proyectos":[]}', `{"proyectos":[${EN_LINEA}]}`],
    ['{"proyectos":[{"id":"a"}],"b":true}', `{"proyectos":[{"id":"a"},${EN_LINEA}],"b":true}`],
    [
      '{\n    "tema": "claro"\n}',
      `{\n    "tema": "claro",\n    "proyectos": [\n        ${pintado('        ', '    ')}\n    ]\n}`,
    ],
    ['{\n  "proyectos": [ ],\n  "a": 1\n}', `{\n  "proyectos": [\n    ${pintado('    ')}\n  ],\n  "a": 1\n}`],
    ['{\n  "proyectos": [{\n    "id": "a"\n  }]\n}', `{\n  "proyectos": [{\n    "id": "a"\n  },${pintado('  ')}]\n}`],
  ])('sigue el estilo de %j', (antes, despues) => {
    expect(conProyecto(antes, NUEVO)).toBe(despues)
    expect(JSON.parse(despues).proyectos.at(-1)).toEqual(NUEVO)
  })

  it('con saltos de Windows escribe saltos de Windows', () => {
    const texto = conProyecto('{\r\n  "tema": "claro"\r\n}\r\n', NUEVO)
    expect(texto.replaceAll('\r\n', '')).not.toMatch(/[\r\n]/)
  })

  it('de una clave repetida, o escrita con escapes, usa la que se lee', () => {
    const texto = conProyecto('{"proyectos":[1],"proyecto\\u0073":[2]}', NUEVO)
    expect(texto).toBe(`{"proyectos":[1],"proyecto\\u0073":[2,${EN_LINEA}]}`)
  })
})

it('sinProyecto quita uno con su coma, esté donde esté', () => {
  const texto = '{ "proyectos": [ {"id":1}, "],", [3] ] }'
  expect(sinProyecto(texto, 0)).toBe('{ "proyectos": [ "],", [3] ] }')
  expect(sinProyecto(texto, 1)).toBe('{ "proyectos": [ {"id":1}, [3] ] }')
  expect(sinProyecto(texto, 2)).toBe('{ "proyectos": [ {"id":1}, "]," ] }')
  expect(sinProyecto('{"proyectos": [ {"id":1} ]}', 0)).toBe('{"proyectos": []}')
})
