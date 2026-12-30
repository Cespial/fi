import { PassThrough, Writable } from 'node:stream'
import { expect, test, vi } from 'vitest'
import {
  CLAUDE_HELPER_MAX_FRAME_BYTES,
  CLAUDE_HELPER_PROTOCOL_VERSION,
  ClaudeHelperLineDecoder,
  claudeHelperInboundSchema,
  claudeHelperOutboundSchema,
  encodeClaudeHelperFrame,
  writeClaudeHelperFrame,
} from '../src/claude-helper-protocol.js'

const start = {
  v: CLAUDE_HELPER_PROTOCOL_VERSION as 1,
  t: 'start' as const,
  options: {
    prompt: 'hola',
    cwd: '/private/worktree',
    resume: null,
    env: { ESTACION_AGENT_TMPDIR: '/private/tmp' },
    profile: 'managed-safe' as const,
  },
}

test('codifica y decodifica varias tramas fragmentadas sin confundir newlines JSON', () => {
  const first = encodeClaudeHelperFrame('inbound', start)
  const second = encodeClaudeHelperFrame('inbound', { v: 1, t: 'abort' })
  const decoder = new ClaudeHelperLineDecoder()

  expect(decoder.push(first.subarray(0, 7))).toEqual([])
  expect(decoder.push(Buffer.concat([first.subarray(7), second]))).toEqual([start, { v: 1, t: 'abort' }])
  expect(() => decoder.finish()).not.toThrow()
})

test('el decoder conserva segmentos y procesa un frame byte a byte sin Buffer.concat', () => {
  const fragmented = {
    ...start,
    options: { ...start.options, prompt: 'x'.repeat(8 * 1024) },
  }
  const encoded = encodeClaudeHelperFrame('inbound', fragmented)
  const concatenate = vi.spyOn(Buffer, 'concat')
  const decoder = new ClaudeHelperLineDecoder()
  const decoded: unknown[] = []
  try {
    for (let index = 0; index < encoded.length; index++) {
      decoded.push(...decoder.push(encoded.subarray(index, index + 1)))
    }
  } finally {
    concatenate.mockRestore()
  }

  expect(decoded).toEqual([fragmented])
  expect(concatenate).not.toHaveBeenCalled()
  expect(() => decoder.finish()).not.toThrow()
})

test('rechaza versión, campos adicionales, JSON roto, truncado, vacío y frames gigantes', () => {
  expect(claudeHelperInboundSchema.safeParse({ ...start, v: 2 }).success).toBe(false)
  expect(claudeHelperInboundSchema.safeParse({ ...start, secreto: 'no' }).success).toBe(false)
  expect(
    claudeHelperOutboundSchema.safeParse({ v: 1, t: 'event', event: { t: 'texto-final', texto: 'ok', extra: true } })
      .success,
  ).toBe(false)

  expect(() => new ClaudeHelperLineDecoder().push('{no-json}\n')).toThrow(/JSON inválido/)
  expect(() => new ClaudeHelperLineDecoder().push('\n')).toThrow(/vacía/)
  const truncated = new ClaudeHelperLineDecoder()
  truncated.push('{"v":1')
  expect(() => truncated.finish()).toThrow(/truncada/)
  expect(() => new ClaudeHelperLineDecoder().push(Buffer.alloc(CLAUDE_HELPER_MAX_FRAME_BYTES + 1, 0x61))).toThrow(
    /demasiado grande/,
  )
  expect(() =>
    new ClaudeHelperLineDecoder().push(
      Buffer.concat([Buffer.alloc(CLAUDE_HELPER_MAX_FRAME_BYTES + 1, 0x61), Buffer.from('\n')]),
    ),
  ).toThrow(/demasiado grande/)
  expect(new ClaudeHelperLineDecoder().push(Buffer.alloc(0))).toEqual([])

  expect(
    claudeHelperInboundSchema.safeParse({
      ...start,
      options: {
        ...start.options,
        env: Object.fromEntries(Array.from({ length: 129 }, (_, index) => [`KEY_${index}`, 'value'])),
      },
    }).success,
  ).toBe(false)
  expect(
    claudeHelperInboundSchema.safeParse({
      v: 1,
      t: 'approval-result',
      requestId: 'large',
      response: { permitir: true, entradaActualizada: { value: 'x'.repeat(256 * 1024 + 1) } },
    }).success,
  ).toBe(false)
  expect(() =>
    encodeClaudeHelperFrame('inbound', {
      ...start,
      options: {
        ...start.options,
        managedFilesystem: {
          readOnlyRoots: Array.from({ length: 256 }, (_, index) => `/${index}/${'x'.repeat(8_000)}`),
          writeRoots: [],
        },
      },
    }),
  ).toThrow(/demasiado grande/)
})

test('write espera drain y falla con timeout o pipe cerrado', async () => {
  let releaseDrain!: () => void
  const blocked = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      releaseDrain = callback
    },
  })
  const write = writeClaudeHelperFrame(blocked, 'inbound', { v: 1, t: 'abort' }, 1_000)
  await Promise.resolve()
  releaseDrain()
  await expect(write).resolves.toBeUndefined()

  vi.useFakeTimers()
  const hanging = new Writable({
    highWaterMark: 1,
    write() {
      // Intencionalmente no libera backpressure.
    },
  })
  const timedOut = writeClaudeHelperFrame(hanging, 'inbound', { v: 1, t: 'abort' }, 10)
  const timeoutExpectation = expect(timedOut).rejects.toThrow(/timeout/)
  await vi.advanceTimersByTimeAsync(10)
  await timeoutExpectation
  vi.useRealTimers()

  const closed = new PassThrough()
  closed.destroy()
  await expect(writeClaudeHelperFrame(closed, 'inbound', { v: 1, t: 'abort' }, 10)).rejects.toThrow(/cerrado/)

  const throwing = new Writable({
    write() {
      throw 'write roto'
    },
  })
  await expect(writeClaudeHelperFrame(throwing, 'outbound', { v: 1, t: 'complete' }, 10)).rejects.toThrow(/write roto/)
})
