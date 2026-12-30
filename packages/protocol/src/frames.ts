import type { ClientMessage, ServerMessage } from './messages.js'
import { MAX_CONTROL_BODY_LENGTH, MAX_DATA_BODY_LENGTH, SESSION_ID_LENGTH } from './version.js'

const KIND_CONTROL = 0x01
const KIND_DATA = 0x02
const HEADER_LENGTH = 5 // uint32BE de longitud + uint8 de tipo

export type Frame =
  | { kind: 'control'; message: unknown }
  | { kind: 'data'; id: string; payload: Buffer }
  | { kind: 'invalid'; reason: string; fatal: boolean }

function frame(kind: number, body: Buffer): Buffer {
  const out = Buffer.allocUnsafe(HEADER_LENGTH + body.length)
  out.writeUInt32BE(1 + body.length, 0)
  out.writeUInt8(kind, 4)
  body.copy(out, HEADER_LENGTH)
  return out
}

export function encodeControl(message: ClientMessage | ServerMessage): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  if (1 + body.length > MAX_CONTROL_BODY_LENGTH) {
    throw new Error(`la trama de control excede ${MAX_CONTROL_BODY_LENGTH} bytes`)
  }
  return frame(KIND_CONTROL, body)
}

export function encodeData(id: string, payload: Buffer): Buffer {
  if (id.length !== SESSION_ID_LENGTH) {
    throw new Error(`el id de sesión debe tener ${SESSION_ID_LENGTH} caracteres, recibido ${id.length}`)
  }
  if (1 + SESSION_ID_LENGTH + payload.length > MAX_DATA_BODY_LENGTH) {
    throw new Error(`la trama de datos excede ${MAX_DATA_BODY_LENGTH} bytes`)
  }
  return frame(KIND_DATA, Buffer.concat([Buffer.from(id, 'ascii'), payload]))
}

export class FrameDecoder {
  #header = Buffer.allocUnsafe(HEADER_LENGTH)
  #headerLength = 0
  #kind = 0
  #body = Buffer.allocUnsafe(0)
  #bodyLength = 0
  #bodyTarget = 0

  push(chunk: Buffer): Frame[] {
    const frames: Frame[] = []
    let offset = 0

    while (offset < chunk.length) {
      if (this.#headerLength < HEADER_LENGTH) {
        const count = Math.min(HEADER_LENGTH - this.#headerLength, chunk.length - offset)
        chunk.copy(this.#header, this.#headerLength, offset, offset + count)
        this.#headerLength += count
        offset += count
        if (this.#headerLength < HEADER_LENGTH) break

        const bodyLength = this.#header.readUInt32BE(0)
        this.#kind = this.#header.readUInt8(4)
        const maxBodyLength =
          this.#kind === KIND_CONTROL ? MAX_CONTROL_BODY_LENGTH : this.#kind === KIND_DATA ? MAX_DATA_BODY_LENGTH : 0
        const minBodyLength = this.#kind === KIND_DATA ? 1 + SESSION_ID_LENGTH : 1
        if (bodyLength < minBodyLength || maxBodyLength === 0 || bodyLength > maxBodyLength) {
          const invalidKind = this.#kind
          this.#resetFrame()
          const reason =
            maxBodyLength === 0
              ? `tipo de trama desconocido: ${invalidKind}`
              : `longitud de trama fuera de rango: ${bodyLength}`
          frames.push({ kind: 'invalid', reason, fatal: true })
          // Tras una cabecera fatal no hay una frontera confiable para los
          // bytes restantes de este chunk. El siguiente push empieza limpio.
          break
        }
        this.#bodyTarget = bodyLength - 1
      }

      const count = Math.min(this.#bodyTarget - this.#bodyLength, chunk.length - offset)
      if (count > 0) {
        this.#ensureBodyCapacity(this.#bodyLength + count)
        chunk.copy(this.#body, this.#bodyLength, offset, offset + count)
        this.#bodyLength += count
        offset += count
      }
      if (this.#bodyLength < this.#bodyTarget) break

      const kind = this.#kind
      const body = this.#bodyTarget === 0 ? Buffer.alloc(0) : this.#body
      this.#resetFrame()

      if (kind === KIND_CONTROL) {
        try {
          frames.push({ kind: 'control', message: JSON.parse(body.toString('utf8')) })
        } catch (error) {
          frames.push({ kind: 'invalid', reason: `JSON ilegible: ${(error as Error).message}`, fatal: false })
        }
      } else {
        frames.push({
          kind: 'data',
          id: body.subarray(0, SESSION_ID_LENGTH).toString('ascii'),
          payload: body.subarray(SESSION_ID_LENGTH),
        })
      }
    }

    return frames
  }

  /** Bytes recibidos de la trama incompleta actual; útil para observabilidad/tests. */
  get bufferedBytes(): number {
    return this.#headerLength + this.#bodyLength
  }

  #ensureBodyCapacity(required: number): void {
    if (required <= this.#body.length) return
    // Crecimiento geométrico: cada byte se copia O(1) veces amortizadas. No se
    // reserva el tamaño declarado completo hasta que realmente llega, evitando
    // que muchas conexiones pre-auth retengan 16 MiB con solo una cabecera.
    const capacity = Math.min(this.#bodyTarget, Math.max(4_096, required, this.#body.length * 2))
    const next = Buffer.allocUnsafe(capacity)
    if (this.#bodyLength > 0) this.#body.copy(next, 0, 0, this.#bodyLength)
    this.#body = next
  }

  #resetFrame(): void {
    this.#headerLength = 0
    this.#kind = 0
    this.#body = Buffer.allocUnsafe(0)
    this.#bodyLength = 0
    this.#bodyTarget = 0
  }
}
