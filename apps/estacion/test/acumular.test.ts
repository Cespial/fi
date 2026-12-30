import { expect, test } from 'vitest'
import type { ChatEvent } from '@estacion/protocol'
import {
  acumular,
  acumularLoteAcotado,
  ChatEventBatcher,
  MARCADOR_STREAM_TRUNCADO,
  MAX_CARACTERES_TRANSCRIPT,
  MAX_EVENTOS_TRANSCRIPT,
  MAX_STREAMING_ACTIVO,
  MENSAJE_HISTORIAL_TRUNCADO,
  prependHistoryPage,
  transcriptWindowId,
} from '../src/renderer/acumular.js'

test('los deltas seguidos se funden en un solo bloque', () => {
  let t: ChatEvent[] = []
  for (const delta of ['Hola', ' ', 'mundo']) t = acumular(t, { t: 'texto-parcial', delta })
  expect(t).toEqual([{ t: 'texto-parcial', delta: 'Hola mundo' }])
})

test('el texto final sustituye al parcial que lo venía pintando', () => {
  let t: ChatEvent[] = acumular([], { t: 'texto-parcial', delta: 'Hola mun' })
  t = acumular(t, { t: 'texto-final', texto: 'Hola mundo' })
  expect(t).toEqual([{ t: 'texto-final', texto: 'Hola mundo' }])
})

test('un evento de otro tipo corta la fusión', () => {
  let t: ChatEvent[] = acumular([], { t: 'texto-parcial', delta: 'antes' })
  t = acumular(t, { t: 'uso-herramienta', id: 'tu_1', nombre: 'Read', resumen: 'a.ts', detalle: '{}' })
  t = acumular(t, { t: 'texto-parcial', delta: 'después' })
  expect(t).toHaveLength(3)
  expect(t.at(-1)).toEqual({ t: 'texto-parcial', delta: 'después' })
})

test('el turno del usuario nunca se funde', () => {
  const t = acumular([{ t: 'turno-usuario', texto: 'uno' }], { t: 'turno-usuario', texto: 'dos' })
  expect(t).toHaveLength(2)
})

test('un texto final sin parcial previo se anexa tal cual', () => {
  expect(acumular([{ t: 'turno-usuario', texto: 'hola' }], { t: 'texto-final', texto: 'respuesta' })).toEqual([
    { t: 'turno-usuario', texto: 'hola' },
    { t: 'texto-final', texto: 'respuesta' },
  ])
})

test('pensamientos consecutivos se coalescen y el límite deja de copiar al saturarse', () => {
  let transcript = acumular([], { t: 'pensamiento', texto: 'a' })
  transcript = acumular(transcript, { t: 'pensamiento', texto: 'b' })
  expect(transcript).toEqual([{ t: 'pensamiento', texto: 'ab' }])

  const saturated = acumular([], { t: 'texto-parcial', delta: 'x'.repeat(MAX_STREAMING_ACTIVO * 2) })
  const text = (saturated[0] as Extract<ChatEvent, { t: 'texto-parcial' }>).delta
  expect(text).toHaveLength(MAX_STREAMING_ACTIVO)
  expect(text.endsWith(MARCADOR_STREAM_TRUNCADO)).toBe(true)
  expect(acumular(saturated, { t: 'texto-parcial', delta: 'no debe copiar' })).toBe(saturated)
})

test('miles de deltas y pensamientos producen un solo flush acotado', () => {
  const scheduled: Array<() => void> = []
  const flushes: Array<ReadonlyMap<string, readonly ChatEvent[]>> = []
  const batcher = new ChatEventBatcher(
    (batch) => flushes.push(batch),
    (flush) => scheduled.push(flush),
  )
  for (let index = 0; index < 30_000; index++) batcher.push('chat', { t: 'texto-parcial', delta: '1234567890' })
  for (let index = 0; index < 30_000; index++) batcher.push('chat', { t: 'pensamiento', texto: 'abcdefghij' })

  expect(scheduled).toHaveLength(1)
  scheduled[0]!()
  expect(flushes).toHaveLength(1)
  const events = flushes[0]!.get('chat') ?? []
  expect(events).toHaveLength(2)
  const logicalLength = events.reduce(
    (total, event) =>
      total + (event.t === 'texto-parcial' ? event.delta.length : event.t === 'pensamiento' ? event.texto.length : 0),
    0,
  )
  expect(logicalLength).toBeLessThanOrEqual(MAX_STREAMING_ACTIVO)
  expect(events.at(-1)).toMatchObject({ t: 'pensamiento', texto: expect.stringContaining(MARCADOR_STREAM_TRUNCADO) })
})

test('fragmentos vacíos no crean objetos y alternar fragmentos queda acotado', () => {
  const scheduled: Array<() => void> = []
  const flushes: Array<ReadonlyMap<string, readonly ChatEvent[]>> = []
  const batcher = new ChatEventBatcher(
    (batch) => flushes.push(batch),
    (flush) => scheduled.push(flush),
  )
  for (let index = 0; index < 50_000; index++) {
    batcher.push('chat', index % 2 === 0 ? { t: 'texto-parcial', delta: '' } : { t: 'pensamiento', texto: '' })
  }
  expect(scheduled).toHaveLength(0)

  for (let index = 0; index < 50_000; index++) {
    batcher.push('chat', index % 2 === 0 ? { t: 'texto-parcial', delta: 'x' } : { t: 'pensamiento', texto: 'y' })
  }
  expect(scheduled).toHaveLength(1)
  scheduled[0]!()
  const events = flushes[0]!.get('chat') ?? []
  expect(events.length).toBeLessThanOrEqual(2_048)
  expect(events.at(-1)).toEqual({ t: 'error', mensaje: 'Streaming truncado por exceso de fragmentación.' })
})

test('eventos durables grandes fuerzan batches de bytes acotados', () => {
  const scheduled: Array<() => void> = []
  const flushes: Array<ReadonlyMap<string, readonly ChatEvent[]>> = []
  const batcher = new ChatEventBatcher(
    (batch) => flushes.push(batch),
    (flush) => scheduled.push(flush),
  )
  for (let index = 0; index < 30; index++) {
    batcher.push('chat', { t: 'texto-final', texto: `${index}:${'x'.repeat(220 * 1024)}` })
  }
  for (const flush of scheduled) flush()
  expect(flushes.length).toBeGreaterThan(1)
  for (const batch of flushes) {
    expect(JSON.stringify(batch.get('chat') ?? []).length).toBeLessThan(1_300_000)
  }
})

test('la ventana live conserva tail, marca truncación y solo cambia identidad al evacuar cabeza', () => {
  const empty: ChatEvent[] = []
  const first = acumularLoteAcotado(empty, [{ t: 'texto-final', texto: 'uno' }])
  const second = acumularLoteAcotado(first, [{ t: 'texto-final', texto: 'dos' }])
  expect(transcriptWindowId(second)).toBe(transcriptWindowId(first))

  const many = Array.from({ length: MAX_EVENTOS_TRANSCRIPT + 50 }, (_, index): ChatEvent => ({
    t: 'texto-final',
    texto: `${index}:${'z'.repeat(512)}`,
  }))
  const windowed = acumularLoteAcotado(second, many)
  expect(windowed.length).toBeLessThanOrEqual(MAX_EVENTOS_TRANSCRIPT)
  expect(JSON.stringify(windowed).length).toBeLessThanOrEqual(MAX_CARACTERES_TRANSCRIPT + windowed.length)
  expect(windowed[0]).toEqual({ t: 'error', mensaje: MENSAJE_HISTORIAL_TRUNCADO })
  expect(windowed.at(-1)).toEqual(many.at(-1))
  expect(transcriptWindowId(windowed)).not.toBe(transcriptWindowId(second))
})

test('prepend histórico conserva el extremo live y reemplaza el marcador anterior', () => {
  const marker: ChatEvent = { t: 'error', mensaje: MENSAJE_HISTORIAL_TRUNCADO }
  const live: ChatEvent[] = [marker, { t: 'texto-final', texto: 'tres' }, { t: 'texto-final', texto: 'cuatro' }]
  const previous: ChatEvent[] = [
    { t: 'texto-final', texto: 'uno' },
    { t: 'texto-final', texto: 'dos' },
  ]
  expect(prependHistoryPage(live, previous, false)).toEqual({
    accepted: true,
    eventos: [...previous, ...live.slice(1)],
  })
  expect(prependHistoryPage(live, previous, true).eventos[0]).toEqual(marker)
})

test('prepend que excede la ventana no avanza un cursor invisible', () => {
  const live = Array.from({ length: MAX_EVENTOS_TRANSCRIPT }, (_, index): ChatEvent => ({
    t: 'texto-final',
    texto: `live-${index}`,
  }))
  const result = prependHistoryPage(live, [{ t: 'texto-final', texto: 'demasiado antiguo' }], true)
  expect(result.accepted).toBe(false)
  expect(result.eventos[0]).toEqual({ t: 'error', mensaje: MENSAJE_HISTORIAL_TRUNCADO })
  expect(result.eventos.at(-1)).toEqual(live.at(-1))
})
