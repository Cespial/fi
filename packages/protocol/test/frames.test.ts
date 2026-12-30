import { expect, test } from 'vitest'
import { encodeControl, encodeData, FrameDecoder } from '../src/frames.js'
import { requestMessage } from '../src/messages.js'

const ID = 'a1b2c3d4e5f60718'
const LIST = requestMessage('list-1', { t: 'list' })

test('ida y vuelta de una trama de control', () => {
  const decoder = new FrameDecoder()
  const frames = decoder.push(encodeControl(LIST))
  expect(frames).toEqual([{ kind: 'control', message: LIST }])
})

test('ida y vuelta de una trama de datos preservando los bytes', () => {
  const decoder = new FrameDecoder()
  const payload = Buffer.from([0x1b, 0x5b, 0x41, 0x00, 0xff])
  const frames = decoder.push(encodeData(ID, payload))
  expect(frames).toHaveLength(1)
  expect(frames[0]).toMatchObject({ kind: 'data', id: ID })
  expect((frames[0] as { payload: Buffer }).payload.equals(payload)).toBe(true)
})

test('reensambla una trama partida en pedazos arbitrarios', () => {
  const decoder = new FrameDecoder()
  const whole = encodeData(ID, Buffer.from('hola mundo'))
  const out = []
  for (const byte of whole) out.push(...decoder.push(Buffer.from([byte])))
  expect(out).toHaveLength(1)
  expect((out[0] as { payload: Buffer }).payload.toString()).toBe('hola mundo')
})

test('reensambla linealmente una trama grande recibida byte a byte', () => {
  const decoder = new FrameDecoder()
  const payload = Buffer.alloc(512 * 1024, 0x61)
  const whole = encodeData(ID, payload)
  const out = []

  for (let index = 0; index < whole.length; index++) {
    out.push(...decoder.push(whole.subarray(index, index + 1)))
  }

  expect(out).toHaveLength(1)
  expect((out[0] as { payload: Buffer }).payload.equals(payload)).toBe(true)
  expect(decoder.bufferedBytes).toBe(0)
}, 5_000)

test('una cabecera de 16 MiB no reserva el cuerpo antes de recibirlo', () => {
  const decoder = new FrameDecoder()
  const header = Buffer.alloc(5)
  header.writeUInt32BE(16 * 1024 * 1024, 0)
  header.writeUInt8(0x02, 4)

  expect(decoder.push(header)).toEqual([])
  expect(decoder.bufferedBytes).toBe(5)
})

test('separa varias tramas llegadas en un solo chunk', () => {
  const decoder = new FrameDecoder()
  const chunk = Buffer.concat([
    encodeControl(LIST),
    encodeData(ID, Buffer.from('x')),
    encodeControl(requestMessage('kill-1', { t: 'kill', id: ID })),
  ])
  expect(decoder.push(chunk)).toHaveLength(3)
})

test('una carga útil vacía es una trama válida', () => {
  const decoder = new FrameDecoder()
  const frames = decoder.push(encodeData(ID, Buffer.alloc(0)))
  expect((frames[0] as { payload: Buffer }).payload).toHaveLength(0)
})

test('un id de longitud distinta a 16 es un error del emisor', () => {
  expect(() => encodeData('corto', Buffer.from('x'))).toThrow(/16/)
})

test('una carga ilegible no envenena el flujo: la trama siguiente se decodifica', () => {
  const decoder = new FrameDecoder()
  // Trama bien enmarcada cuya carga de control no es JSON válido.
  const rota = Buffer.concat([Buffer.alloc(5), Buffer.from('{esto no es json')])
  rota.writeUInt32BE(1 + '{esto no es json'.length, 0)
  rota.writeUInt8(0x01, 4)

  const frames = decoder.push(Buffer.concat([rota, encodeControl(LIST)]))

  expect(frames).toHaveLength(2)
  expect(frames[0]).toMatchObject({ kind: 'invalid' })
  expect(frames[1]).toEqual({ kind: 'control', message: LIST })
})

test('un tipo de trama desconocido tampoco envenena el flujo', () => {
  const decoder = new FrameDecoder()
  const rara = Buffer.concat([Buffer.alloc(5), Buffer.from('carga')])
  rara.writeUInt32BE(1 + 'carga'.length, 0)
  rara.writeUInt8(0x7f, 4)

  const frames = decoder.push(Buffer.concat([rara, encodeControl(LIST)]))

  expect(frames[0]).toMatchObject({ kind: 'invalid' })
  // Un tipo desconocido hace imposible confiar en los bytes restantes del
  // mismo chunk; se purgan. Una trama nueva sí vuelve a decodificarse.
  expect(frames).toHaveLength(1)
  expect(decoder.push(encodeControl(LIST))).toEqual([{ kind: 'control', message: LIST }])
})

test('una longitud declarada de 0 no desincroniza: se reporta y el buffer se purga', () => {
  const decoder = new FrameDecoder()
  const cero = Buffer.alloc(5)
  cero.writeUInt32BE(0, 0)
  const frames = decoder.push(cero)
  expect(frames[0]).toMatchObject({ kind: 'invalid' })
  // Tras purgar, una trama nueva en el siguiente push se decodifica normal.
  expect(decoder.push(encodeControl(LIST))).toEqual([{ kind: 'control', message: LIST }])
})

test('una longitud gigante no acumula memoria: se reporta y el buffer se purga', () => {
  const decoder = new FrameDecoder()
  const gigante = Buffer.alloc(5)
  gigante.writeUInt32BE(0x70000000, 0)
  gigante.writeUInt8(0x01, 4)
  expect(decoder.push(gigante)[0]).toMatchObject({ kind: 'invalid' })
  expect(decoder.push(encodeControl(LIST))).toEqual([{ kind: 'control', message: LIST }])
})

test('rechaza una trama de control mayor de 1 MiB antes de escribirla', () => {
  expect(() =>
    encodeControl(
      requestMessage('large-1', {
        t: 'chat-create',
        cwd: '/p',
        prompt: 'x'.repeat(1024 * 1024),
        runtimeId: 'claude-agent-sdk',
        profile: 'managed-safe',
      }),
    ),
  ).toThrow(/excede/)
})
