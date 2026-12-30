import { Writable } from 'node:stream'
import { approvalContextSchema, chatEventSchema, executionProfileSchema, type ChatEvent } from '@estacion/protocol'
import { z } from 'zod'
import type { PeticionAprobacion, RespuestaAprobacion } from './agent-adapter.js'

export const CLAUDE_HELPER_PROTOCOL_VERSION = 1
export const CLAUDE_HELPER_MAX_FRAME_BYTES = 1024 * 1024
export const CLAUDE_HELPER_MAX_BUFFERED_FRAMES = 512
export const CLAUDE_HELPER_MAX_BUFFERED_BYTES = 8 * 1024 * 1024

const idSchema = z.string().min(1).max(128)
const shortTextSchema = z.string().max(256 * 1024)
const pathSchema = z.string().min(1).max(32_768)
const environmentSchema = z
  .record(z.string().min(1).max(256), z.string().max(256 * 1024))
  .superRefine((environment, context) => {
    if (Object.keys(environment).length > 128) {
      context.addIssue({ code: 'custom', message: 'demasiadas variables de entorno' })
    }
  })
const jsonObjectSchema = z.record(z.string().max(4_096), z.unknown()).superRefine((value, context) => {
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 256 * 1024) {
    context.addIssue({ code: 'custom', message: 'objeto JSON demasiado grande' })
  }
})

const approvalRequestSchema = z
  .object({
    id: idSchema,
    herramientaId: z.string().max(128),
    nombre: shortTextSchema,
    titulo: shortTextSchema,
    descripcion: shortTextSchema,
    detalle: shortTextSchema,
    contexto: approvalContextSchema,
    esPregunta: z.boolean(),
    opciones: z.array(shortTextSchema).max(100),
    respuestaSecreta: z.boolean().optional(),
    alcance: z.enum(['once', 'turn', 'session']).optional(),
  })
  .strict()

const approvalResponseSchema = z.union([
  z
    .object({
      permitir: z.literal(true),
      entradaActualizada: jsonObjectSchema.optional(),
      esRespuesta: z.literal(false).optional(),
    })
    .strict(),
  z.object({ permitir: z.literal(false), razon: shortTextSchema, esRespuesta: z.literal(false).optional() }).strict(),
  z.object({ permitir: z.literal(true), respuesta: shortTextSchema, esRespuesta: z.literal(true) }).strict(),
])

const startOptionsSchema = z
  .object({
    prompt: shortTextSchema,
    cwd: pathSchema,
    resume: idSchema.nullable(),
    env: environmentSchema,
    profile: executionProfileSchema,
    managedFilesystem: z
      .object({
        readOnlyRoots: z.array(pathSchema).max(256),
        writeRoots: z.array(pathSchema).max(256),
      })
      .strict()
      .optional(),
  })
  .strict()

const versionSchema = z.literal(CLAUDE_HELPER_PROTOCOL_VERSION)

export const claudeHelperInboundSchema = z.discriminatedUnion('t', [
  z.object({ v: versionSchema, t: z.literal('start'), options: startOptionsSchema }).strict(),
  z
    .object({
      v: versionSchema,
      t: z.literal('approval-result'),
      requestId: idSchema,
      response: approvalResponseSchema,
    })
    .strict(),
  z.object({ v: versionSchema, t: z.literal('abort') }).strict(),
])

export const claudeHelperOutboundSchema = z.discriminatedUnion('t', [
  z
    .object({
      v: versionSchema,
      t: z.literal('ready'),
      sdkVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    })
    .strict(),
  z.object({ v: versionSchema, t: z.literal('event'), event: chatEventSchema }).strict(),
  z
    .object({
      v: versionSchema,
      t: z.literal('approval'),
      requestId: idSchema,
      request: approvalRequestSchema,
    })
    .strict(),
  z.object({ v: versionSchema, t: z.literal('complete') }).strict(),
  z.object({ v: versionSchema, t: z.literal('error'), message: shortTextSchema }).strict(),
])

export type ClaudeHelperInbound = z.infer<typeof claudeHelperInboundSchema>
export type ClaudeHelperOutbound = z.infer<typeof claudeHelperOutboundSchema>
export type ClaudeHelperStartOptions = z.infer<typeof startOptionsSchema>

// Estas asignaciones hacen que el schema y el contrato interno diverjan en
// compile time si se cambia uno sin el otro.
const _approvalRequestContract: PeticionAprobacion = {} as z.infer<typeof approvalRequestSchema>
const _approvalResponseContract: RespuestaAprobacion = {} as z.infer<typeof approvalResponseSchema>
const _eventContract: ChatEvent = {} as z.infer<typeof chatEventSchema>
void [_approvalRequestContract, _approvalResponseContract, _eventContract]

export class ClaudeHelperProtocolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ClaudeHelperProtocolError'
  }
}

export class ClaudeHelperLineDecoder {
  #segments: Buffer[] = []
  #length = 0
  #scannedSegments = 0
  #scannedBytes = 0

  push(chunk: Buffer | string): unknown[] {
    const incoming = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    if (incoming.length !== 0) {
      this.#segments.push(Buffer.from(incoming))
      this.#length += incoming.length
    }

    const messages: unknown[] = []
    for (;;) {
      const line = this.#takeLine()
      if (line === undefined) break
      if (line.length === 0) throw new ClaudeHelperProtocolError('trama vacía del helper Claude')
      if (line.length > CLAUDE_HELPER_MAX_FRAME_BYTES) {
        throw new ClaudeHelperProtocolError('trama del helper Claude demasiado grande')
      }
      try {
        messages.push(JSON.parse(line.toString('utf8')))
      } catch {
        throw new ClaudeHelperProtocolError('JSON inválido del helper Claude')
      }
    }
    if (this.#length > CLAUDE_HELPER_MAX_FRAME_BYTES) {
      throw new ClaudeHelperProtocolError('trama del helper Claude demasiado grande')
    }
    return messages
  }

  finish(): void {
    if (this.#length !== 0) throw new ClaudeHelperProtocolError('trama truncada del helper Claude')
  }

  #takeLine(): Buffer | undefined {
    let lineLength = this.#scannedBytes
    let newlineSegment = -1
    let newlineOffset = -1
    for (let index = this.#scannedSegments; index < this.#segments.length; index++) {
      const segment = this.#segments[index]!
      const offset = segment.indexOf(0x0a)
      if (offset !== -1) {
        newlineSegment = index
        newlineOffset = offset
        lineLength += offset
        break
      }
      lineLength += segment.length
      if (lineLength > CLAUDE_HELPER_MAX_FRAME_BYTES) {
        throw new ClaudeHelperProtocolError('trama del helper Claude demasiado grande')
      }
    }
    if (newlineSegment === -1) {
      this.#scannedSegments = this.#segments.length
      this.#scannedBytes = lineLength
      return undefined
    }
    if (lineLength > CLAUDE_HELPER_MAX_FRAME_BYTES) {
      throw new ClaudeHelperProtocolError('trama del helper Claude demasiado grande')
    }

    const line = Buffer.allocUnsafe(lineLength)
    let outputOffset = 0
    for (let index = 0; index <= newlineSegment; index++) {
      const segment = this.#segments[index]!
      const end = index === newlineSegment ? newlineOffset : segment.length
      segment.copy(line, outputOffset, 0, end)
      outputOffset += end
    }

    const segmentWithNewline = this.#segments[newlineSegment]!
    const remainder = segmentWithNewline.subarray(newlineOffset + 1)
    this.#segments.splice(0, newlineSegment + 1, ...(remainder.length === 0 ? [] : [Buffer.from(remainder)]))
    this.#length -= lineLength + 1
    this.#scannedSegments = 0
    this.#scannedBytes = 0
    return line
  }
}

export function encodeClaudeHelperFrame(direction: 'inbound', message: ClaudeHelperInbound): Buffer
export function encodeClaudeHelperFrame(direction: 'outbound', message: ClaudeHelperOutbound): Buffer
export function encodeClaudeHelperFrame(
  direction: 'inbound' | 'outbound',
  message: ClaudeHelperInbound | ClaudeHelperOutbound,
): Buffer {
  const parsed =
    direction === 'inbound' ? claudeHelperInboundSchema.parse(message) : claudeHelperOutboundSchema.parse(message)
  const encoded = Buffer.from(`${JSON.stringify(parsed)}\n`, 'utf8')
  if (encoded.length - 1 > CLAUDE_HELPER_MAX_FRAME_BYTES) {
    throw new ClaudeHelperProtocolError('trama del helper Claude demasiado grande')
  }
  return encoded
}

export async function writeClaudeHelperFrame(
  stream: Writable,
  direction: 'inbound' | 'outbound',
  message: ClaudeHelperInbound | ClaudeHelperOutbound,
  timeoutMs: number,
): Promise<void> {
  if (stream.destroyed || !stream.writable) throw new Error('pipe del helper Claude cerrado')
  const encoded =
    direction === 'inbound'
      ? encodeClaudeHelperFrame('inbound', message as ClaudeHelperInbound)
      : encodeClaudeHelperFrame('outbound', message as ClaudeHelperOutbound)
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      clearTimeout(timer)
      stream.off('error', onError)
      stream.off('close', onClose)
    }
    const finish = (error?: Error | null): void => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else resolve()
    }
    const onError = (error: Error): void => {
      finish(error)
    }
    const onClose = (): void => {
      finish(new Error('pipe del helper Claude cerrado durante backpressure'))
    }
    const timer = setTimeout(() => {
      finish(new Error('timeout escribiendo al helper Claude'))
    }, timeoutMs)
    timer.unref?.()
    stream.once('error', onError)
    stream.once('close', onClose)
    try {
      stream.write(encoded, (error) => finish(error))
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)))
    }
  })
}
