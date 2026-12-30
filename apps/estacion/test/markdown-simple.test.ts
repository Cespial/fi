import { expect, test } from 'vitest'
import { parsearInline, parsearMarkdown, partirEnBloques } from '../src/renderer/markdown-simple.js'
import { etiquetaLenguaje, resaltarCodigo } from '../src/renderer/markdown-highlight.js'

test('un texto sin código es un solo bloque de prosa', () => {
  expect(partirEnBloques('hola mundo')).toEqual([{ tipo: 'prosa', texto: 'hola mundo', lenguaje: null }])
})

test('separa un bloque de código cercado con su lenguaje', () => {
  const texto = 'antes\n```ts\nconst a = 1\n```\ndespués'
  expect(partirEnBloques(texto)).toEqual([
    { tipo: 'prosa', texto: 'antes', lenguaje: null },
    { tipo: 'codigo', texto: 'const a = 1', lenguaje: 'ts' },
    { tipo: 'prosa', texto: 'después', lenguaje: null },
  ])
})

test('un cercado sin cerrar se toma como código hasta el final', () => {
  expect(partirEnBloques('texto\n```\nsin cerrar')).toEqual([
    { tipo: 'prosa', texto: 'texto', lenguaje: null },
    { tipo: 'codigo', texto: 'sin cerrar', lenguaje: null },
  ])
})

test('no emite bloques vacíos', () => {
  expect(partirEnBloques('```js\nx\n```')).toEqual([{ tipo: 'codigo', texto: 'x', lenguaje: 'js' }])
})

test('produce un AST estructurado para títulos, listas, tabla y énfasis', () => {
  const blocks = parsearMarkdown(
    '# Informe **final**\n\n- punto `uno`\n- punto *dos*\n\n| Estado | Valor |\n| --- | --- |\n| Seguro | sí |',
  )
  expect(blocks).toEqual([
    {
      tipo: 'titulo',
      nivel: 1,
      contenido: [
        { tipo: 'texto', texto: 'Informe ' },
        { tipo: 'fuerte', contenido: [{ tipo: 'texto', texto: 'final' }] },
      ],
    },
    {
      tipo: 'lista',
      ordenada: false,
      elementos: [
        [
          { tipo: 'texto', texto: 'punto ' },
          { tipo: 'codigo', texto: 'uno' },
        ],
        [
          { tipo: 'texto', texto: 'punto ' },
          { tipo: 'enfasis', contenido: [{ tipo: 'texto', texto: 'dos' }] },
        ],
      ],
    },
    {
      tipo: 'tabla',
      encabezados: [[{ tipo: 'texto', texto: 'Estado' }], [{ tipo: 'texto', texto: 'Valor' }]],
      filas: [[[{ tipo: 'texto', texto: 'Seguro' }], [{ tipo: 'texto', texto: 'sí' }]]],
    },
  ])
})

test('solo convierte HTTPS sin credenciales en enlace y conserva destinos hostiles como texto', () => {
  expect(parsearInline('[seguro](https://example.com/ruta)')).toEqual([
    { tipo: 'enlace', contenido: [{ tipo: 'texto', texto: 'seguro' }], url: 'https://example.com/ruta' },
  ])
  for (const hostile of [
    '[x](javascript:alert(1))',
    '[x](http://example.com)',
    '[x](https://usuario:clave@example.com)',
    '<img src=x onerror=alert(1)>',
  ]) {
    expect(parsearInline(hostile)).toEqual([{ tipo: 'texto', texto: hostile }])
  }
})

test('el streaming incompleto falla como texto visible y se estructura al completarse', () => {
  expect(parsearMarkdown('**resultado')).toEqual([
    { tipo: 'parrafo', contenido: [{ tipo: 'texto', texto: '**resultado' }] },
  ])
  expect(parsearMarkdown('**resultado**')).toEqual([
    {
      tipo: 'parrafo',
      contenido: [{ tipo: 'fuerte', contenido: [{ tipo: 'texto', texto: 'resultado' }] }],
    },
  ])
  expect(parsearInline('foo_bar_baz 2*3*4')).toEqual([{ tipo: 'texto', texto: 'foo_bar_baz 2*3*4' }])
})

test('resalta código común sin alterar su texto ni tratar etiquetas como HTML', () => {
  const source = 'const answer: number = 42 // seguro\n<script>alert("x")</script>'
  const tokens = resaltarCodigo(source, 'ts')
  expect(tokens.map((token) => token.texto).join('')).toBe(source)
  expect(tokens).toContainEqual({ tipo: 'palabra', texto: 'const' })
  expect(tokens).toContainEqual({ tipo: 'numero', texto: '42' })
  expect(tokens.some((token) => token.tipo === 'comentario')).toBe(true)
  expect(etiquetaLenguaje('tsx')).toBe('TypeScript')
})
