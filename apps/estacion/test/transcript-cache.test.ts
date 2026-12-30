import { expect, test } from 'vitest'
import type { ChatEvent } from '@estacion/protocol'
import { evacuarTranscript } from '../src/renderer/transcript-cache.js'

test('navegar por muchos chats conserva como máximo el transcript activo', () => {
  let transcripts: Record<string, ChatEvent[]> = {}
  const lastSeq = new Map<string, number>()
  let previous: string | null = null

  for (let index = 0; index < 2_000; index++) {
    if (previous !== null) transcripts = evacuarTranscript(transcripts, lastSeq, previous)
    const id = index.toString(16).padStart(16, '0')
    transcripts = { ...transcripts, [id]: [{ t: 'texto-final', texto: `chat-${index}` }] }
    lastSeq.set(id, index + 1)
    previous = id
    expect(Object.keys(transcripts)).toHaveLength(1)
    expect(lastSeq.size).toBe(1)
  }
})
