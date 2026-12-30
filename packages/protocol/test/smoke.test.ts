import { expect, test } from 'vitest'
import { PROTOCOL_VERSION } from '../src/index.js'

test('el arnés de pruebas corre y el paquete se resuelve', () => {
  expect(PROTOCOL_VERSION).toBe(3)
})
