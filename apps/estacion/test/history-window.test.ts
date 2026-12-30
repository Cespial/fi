import { expect, test } from 'vitest'
import type { ChatEvent, ChatHistoryPage } from '@estacion/protocol'
import {
  applyHistoryPage,
  beginHistoryLoad,
  finishHistoryLoad,
  historyWindowForTranscript,
  MAX_OLDER_HISTORY_BYTES,
} from '../src/renderer/history-window.js'

test('distingue un tail paginable de un replay 3.2 truncado localmente', () => {
  const events: ChatEvent[] = [{ t: 'texto-final', texto: 'reciente' }]
  expect(historyWindowForTranscript(events, 40, true)).toMatchObject({ firstSeq: 41, hasOlder: true })
  expect(historyWindowForTranscript(events, 0, true)).toMatchObject({ firstSeq: 1, hasOlder: false })
  expect(historyWindowForTranscript([], 0, false)).toMatchObject({ firstSeq: 1, hasOlder: false })
})

test('pagina hacia atrás sin alterar la cola live ni aceptar una respuesta stale', () => {
  const initial = historyWindowForTranscript([{ t: 'texto-final', texto: 'tail' }], 5, true)
  const loading = beginHistoryLoad(initial)
  expect(loading).toMatchObject({ loading: true, firstSeq: 6 })
  const page: ChatHistoryPage = {
    type: 'chat-history-page',
    id: '0123456789abcdef',
    beforeSeq: 1,
    eventos: [{ t: 'turno-usuario', texto: 'antiguo' }],
    secuencias: [1],
    hasOlder: false,
  }
  const accepted = applyHistoryPage(loading!, 6, page)
  expect(accepted).toMatchObject({ accepted: true, state: { firstSeq: 1, hasOlder: false, loading: false } })
  expect(accepted.state?.olderEvents).toEqual(page.eventos)
  expect(applyHistoryPage(loading!, 7, page)).toEqual({ state: loading, accepted: false })
})

test('el límite visible falla cerrado y conserva un retry de error sin resucitar estado', () => {
  const current = {
    ...historyWindowForTranscript([{ t: 'texto-final', texto: 'tail' }], 2, true),
    olderBytes: MAX_OLDER_HISTORY_BYTES,
  }
  const result = applyHistoryPage(current, 3, {
    type: 'chat-history-page',
    id: '0123456789abcdef',
    beforeSeq: 2,
    eventos: [{ t: 'texto-final', texto: 'no cabe' }],
    secuencias: [2],
    hasOlder: true,
  })
  expect(result).toMatchObject({ accepted: false, state: { limited: true, hasOlder: false, loading: false } })
  expect(finishHistoryLoad(undefined)).toBeNull()
  expect(beginHistoryLoad(result.state ?? undefined)).toBeNull()
})
