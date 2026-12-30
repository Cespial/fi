import type { ChatEvent } from '@estacion/protocol'

/** Evacúa el transcript al perder actividad; su high-watermark sale con él. */
export function evacuarTranscript(
  transcripts: Record<string, ChatEvent[]>,
  lastSeq: Map<string, number>,
  chatId: string,
): Record<string, ChatEvent[]> {
  lastSeq.delete(chatId)
  if (!Object.hasOwn(transcripts, chatId)) return transcripts
  const next = { ...transcripts }
  delete next[chatId]
  return next
}
