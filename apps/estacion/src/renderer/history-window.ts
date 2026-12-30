import type { ChatEvent, ChatHistoryPage } from '@estacion/protocol'

export interface HistoryWindow {
  firstSeq: number
  hasOlder: boolean
  loading: boolean
  olderEvents: ChatEvent[]
  olderBytes: number
  limited: boolean
}

export const MAX_OLDER_HISTORY_EVENTS = 8_000
export const MAX_OLDER_HISTORY_BYTES = 3 * 1024 * 1024

function serializedEventBytes(events: readonly ChatEvent[]): number {
  let bytes = 0
  for (const event of events) bytes += JSON.stringify(event).length
  return bytes
}

export function historyWindowForTranscript(
  events: readonly ChatEvent[],
  startSeq: number,
  truncated: boolean,
): HistoryWindow {
  return {
    firstSeq: events.length === 0 ? 1 : startSeq + 1,
    // Solo el tail 3.3 entrega un cursor inicial >0. Un peer 3.2 puede
    // recortar localmente un replay forward, pero no sabe paginar atrás.
    hasOlder: truncated && startSeq > 0,
    loading: false,
    olderEvents: [],
    olderBytes: 0,
    limited: false,
  }
}

export function beginHistoryLoad(current: HistoryWindow | undefined): HistoryWindow | null {
  if (current === undefined || current.loading || !current.hasOlder || current.limited) return null
  return { ...current, loading: true }
}

export function finishHistoryLoad(current: HistoryWindow | undefined): HistoryWindow | null {
  return current ? { ...current, loading: false } : null
}

export function applyHistoryPage(
  current: HistoryWindow | undefined,
  requestedBeforeSeq: number,
  page: ChatHistoryPage,
): { state: HistoryWindow | null; accepted: boolean } {
  if (current === undefined || current.firstSeq !== requestedBeforeSeq)
    return { state: current ?? null, accepted: false }
  const pageBytes = serializedEventBytes(page.eventos)
  if (
    current.olderEvents.length + page.eventos.length > MAX_OLDER_HISTORY_EVENTS ||
    current.olderBytes + pageBytes > MAX_OLDER_HISTORY_BYTES
  ) {
    return {
      state: { ...current, loading: false, hasOlder: false, limited: true },
      accepted: false,
    }
  }
  return {
    state: {
      firstSeq: page.beforeSeq,
      hasOlder: page.hasOlder,
      loading: false,
      olderEvents: [...page.eventos, ...current.olderEvents],
      olderBytes: current.olderBytes + pageBytes,
      limited: false,
    },
    accepted: true,
  }
}
