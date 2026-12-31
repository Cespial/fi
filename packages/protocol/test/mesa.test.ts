import { expect, it } from 'vitest'
import { clientCommandSchema } from '../src/messages.js'
import { vistazoSchema } from '../src/mesa.js'

it('una respuesta: texto acotado y sin controles; nada más', () => {
  const responder = { t: 'reply', id: '0'.repeat(16), seq: 1, texto: 'sigue' }
  const vale = (cambios: object) => clientCommandSchema.safeParse({ ...responder, ...cambios }).success
  for (const texto of ['sigue', 'dos\n\tlíneas', 'a'.repeat(8_000)]) expect(vale({ texto })).toBe(true)
  for (const texto of ['', 'a'.repeat(8_001), 'a\x1b[201~b', 'a\rb', 'a\x03']) expect(vale({ texto })).toBe(false)
  expect(vale({ tecla: true })).toBe(false)
})

it('un vistazo: ocho líneas de texto plano', () => {
  const vale = (lineas: string[]) => vistazoSchema.safeParse({ type: 'peek', lineas, seq: 1, responde: false }).success
  expect(vale(Array<string>(8).fill('😀 texto'))).toBe(true)
  expect(vale(['👩‍💻', '🏳️‍🌈 y 👩🏽‍💻'])).toBe(true)
  expect(vale(Array<string>(9).fill('a'))).toBe(false)
  for (const linea of ['a\nb', '\x1b[31m', 'a\u202eb', 'a\u200bb', 'a\u200db', '👩\u200d', '\u200d💻', 'a'.repeat(801)])
    expect(vale([linea])).toBe(false)
})
