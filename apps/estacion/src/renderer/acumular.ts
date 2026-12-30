import type { ChatEvent } from '@estacion/protocol'

export const MAX_STREAMING_ACTIVO = 512 * 1024
export const MARCADOR_STREAM_TRUNCADO = '\n… streaming truncado por seguridad …'
export const MAX_EVENTOS_TRANSCRIPT = 10_000
export const MAX_CARACTERES_TRANSCRIPT = 4 * 1024 * 1024
export const MENSAJE_HISTORIAL_TRUNCADO = 'Se muestra solo la parte más reciente del historial.'
const MAX_CHUNKS_SIN_COMPACTAR = 1_024
const MAX_ENTRADAS_PENDIENTES = 2_048
const MAX_CARACTERES_BATCH_PENDIENTE = 1024 * 1024
const pesosTranscript = new WeakMap<ChatEvent[], number>()
const idsVentana = new WeakMap<ChatEvent[], number>()
let siguienteIdVentana = 1

export function transcriptWindowId(eventos: ChatEvent[]): number {
  let id = idsVentana.get(eventos)
  if (id === undefined) {
    id = siguienteIdVentana++
    idsVentana.set(eventos, id)
  }
  return id
}

function pesoEvento(event: ChatEvent): number {
  return JSON.stringify(event).length
}

function pesoTranscript(eventos: ChatEvent[]): number {
  const known = pesosTranscript.get(eventos)
  if (known !== undefined) return known
  let weight = 0
  for (const event of eventos) weight += pesoEvento(event)
  pesosTranscript.set(eventos, weight)
  return weight
}

function esMarcadorHistorial(event: ChatEvent | undefined): boolean {
  return event?.t === 'error' && event.mensaje === MENSAJE_HISTORIAL_TRUNCADO
}

/** Ventana lógica del transcript; conserva siempre el extremo más reciente. */
export function acotarTranscript(eventos: ChatEvent[], truncadoAntes = false): ChatEvent[] {
  return acotarTranscriptConPeso(eventos, pesoTranscript(eventos), truncadoAntes)
}

export interface PrependHistoryResult {
  eventos: ChatEvent[]
  accepted: boolean
}

/**
 * Añade una página histórica sin sacrificar el extremo live. Si la página no
 * cabe completa, conserva la ventana actual y falla cerrado: avanzar el cursor
 * habiendo descartado parte de la página crearía un hueco imposible de pedir.
 */
export function prependHistoryPage(
  actuales: ChatEvent[],
  anteriores: readonly ChatEvent[],
  hasOlder: boolean,
): PrependHistoryResult {
  const contenido = esMarcadorHistorial(actuales[0]) ? actuales.slice(1) : actuales
  const combinado = [...anteriores, ...contenido]
  if (combinado.length > MAX_EVENTOS_TRANSCRIPT || pesoTranscript(combinado) > MAX_CARACTERES_TRANSCRIPT) {
    return { eventos: acotarTranscript(contenido, true), accepted: false }
  }
  return { eventos: acotarTranscript(combinado, hasOlder), accepted: true }
}

function acotarTranscriptConPeso(eventos: ChatEvent[], pesoCompleto: number, truncadoAntes: boolean): ChatEvent[] {
  if (!truncadoAntes && eventos.length <= MAX_EVENTOS_TRANSCRIPT && pesoCompleto <= MAX_CARACTERES_TRANSCRIPT) {
    pesosTranscript.set(eventos, pesoCompleto)
    return eventos
  }

  const yaMarcado = esMarcadorHistorial(eventos[0])
  const inicioContenido = yaMarcado ? 1 : 0
  const marcador: ChatEvent = { t: 'error', mensaje: MENSAJE_HISTORIAL_TRUNCADO }
  const pesoMarcador = pesoEvento(marcador)
  const presupuesto = MAX_CARACTERES_TRANSCRIPT - pesoMarcador
  let peso = 0
  let inicio = eventos.length
  let cantidad = 0
  for (let index = eventos.length - 1; index >= inicioContenido; index--) {
    const event = eventos[index]!
    const eventWeight = pesoEvento(event)
    if (cantidad >= MAX_EVENTOS_TRANSCRIPT - 1 || eventWeight > presupuesto - peso) break
    inicio = index
    cantidad++
    peso += eventWeight
  }
  const result = [marcador, ...eventos.slice(inicio)]
  pesosTranscript.set(result, pesoMarcador + peso)
  transcriptWindowId(result)
  return result
}

function concatenarAcotado(actual: string, delta: string): string | null {
  if (actual.endsWith(MARCADOR_STREAM_TRUNCADO)) return null
  const contenidoMaximo = MAX_STREAMING_ACTIVO - MARCADOR_STREAM_TRUNCADO.length
  const restante = Math.max(0, contenidoMaximo - actual.length)
  if (delta.length <= restante) return actual + delta
  return actual + delta.slice(0, restante) + MARCADOR_STREAM_TRUNCADO
}

/**
 * Funde streaming consecutivo con límite fijo. Tras escribir el marcador, un
 * delta adicional devuelve la misma referencia y no copia el bloque saturado.
 */
export function acumular(previos: ChatEvent[], evento: ChatEvent): ChatEvent[] {
  const ultimo = previos.at(-1)

  if (evento.t === 'texto-parcial') {
    if (ultimo?.t === 'texto-parcial') {
      const delta = concatenarAcotado(ultimo.delta, evento.delta)
      return delta === null ? previos : [...previos.slice(0, -1), { t: 'texto-parcial', delta }]
    }
    const delta = concatenarAcotado('', evento.delta)
    return [...previos, { t: 'texto-parcial', delta: delta ?? MARCADOR_STREAM_TRUNCADO }]
  }

  if (evento.t === 'pensamiento') {
    if (ultimo?.t === 'pensamiento') {
      const texto = concatenarAcotado(ultimo.texto, evento.texto)
      return texto === null ? previos : [...previos.slice(0, -1), { t: 'pensamiento', texto }]
    }
    const texto = concatenarAcotado('', evento.texto)
    return [...previos, { t: 'pensamiento', texto: texto ?? MARCADOR_STREAM_TRUNCADO }]
  }

  // El texto final llega completo: sustituye al parcial que lo venía dibujando.
  if (evento.t === 'texto-final' && ultimo?.t === 'texto-parcial') {
    return [...previos.slice(0, -1), evento]
  }

  return [...previos, evento]
}

/** Reduce un lote en O(eventos + bytes nuevos), reutilizando el peso anterior. */
export function acumularLoteAcotado(
  previos: ChatEvent[],
  eventos: readonly ChatEvent[],
  truncadoAntes = false,
): ChatEvent[] {
  if (eventos.length === 0) return acotarTranscriptConPeso(previos, pesoTranscript(previos), truncadoAntes)
  const result = [...previos]
  let weight = pesoTranscript(previos)
  let changed = false
  for (const event of eventos) {
    const previousLength = result.length
    const previousLast = result.at(-1)
    let eventChanged = true
    if (event.t === 'texto-parcial') {
      if (previousLast?.t === 'texto-parcial') {
        const delta = concatenarAcotado(previousLast.delta, event.delta)
        if (delta === null) eventChanged = false
        else result[result.length - 1] = { t: 'texto-parcial', delta }
      } else {
        const delta = concatenarAcotado('', event.delta)
        result.push({ t: 'texto-parcial', delta: delta ?? MARCADOR_STREAM_TRUNCADO })
      }
    } else if (event.t === 'pensamiento') {
      if (previousLast?.t === 'pensamiento') {
        const texto = concatenarAcotado(previousLast.texto, event.texto)
        if (texto === null) eventChanged = false
        else result[result.length - 1] = { t: 'pensamiento', texto }
      } else {
        const texto = concatenarAcotado('', event.texto)
        result.push({ t: 'pensamiento', texto: texto ?? MARCADOR_STREAM_TRUNCADO })
      }
    } else if (event.t === 'texto-final' && previousLast?.t === 'texto-parcial') {
      result[result.length - 1] = event
    } else {
      result.push(event)
    }
    if (!eventChanged) continue
    const nextLast = result.at(-1)
    if (result.length === previousLength + 1 && nextLast !== undefined) {
      weight += pesoEvento(nextLast)
    } else if (result.length === previousLength && previousLast !== undefined && nextLast !== undefined) {
      weight += pesoEvento(nextLast) - pesoEvento(previousLast)
    } else {
      weight = pesoTranscript(result)
    }
    changed = true
  }
  if (!changed) return acotarTranscriptConPeso(previos, weight, truncadoAntes)
  pesosTranscript.set(result, weight)
  idsVentana.set(result, transcriptWindowId(previos))
  return acotarTranscriptConPeso(result, weight, truncadoAntes)
}

interface PendingStream {
  kind: 'texto-parcial' | 'pensamiento'
  segments: string[]
  chunks: string[]
}

type PendingEntry = { event: ChatEvent } | { stream: PendingStream }

interface StreamBudget {
  content: number
  truncated: boolean
}

export type ChatEventBatch = ReadonlyMap<string, readonly ChatEvent[]>

/** Cola por frame/microtask con construcción por segmentos, no por token. */
export class ChatEventBatcher {
  #pending = new Map<string, PendingEntry[]>()
  #pendingCharacters = new Map<string, number>()
  #pendingTotalCharacters = 0
  #budgets = new Map<string, StreamBudget>()
  #scheduled = false
  #disposed = false

  constructor(
    private readonly onFlush: (batch: ChatEventBatch) => void,
    private readonly schedule: (flush: () => void) => void,
  ) {}

  push(chatId: string, event: ChatEvent): void {
    if (this.#disposed) return
    if (event.t === 'turno-usuario') this.#budgets.delete(chatId)
    const bounded = event.t === 'texto-parcial' || event.t === 'pensamiento' ? this.#bound(chatId, event) : event
    if (
      bounded !== null &&
      (bounded.t === 'texto-parcial' || bounded.t === 'pensamiento') &&
      (bounded.t === 'texto-parcial' ? bounded.delta.length === 0 : bounded.texto.length === 0)
    ) {
      return
    }
    if (bounded !== null && this.#wouldOverflowWithStreamTransition(chatId, bounded)) {
      const budget = this.#budgets.get(chatId)
      if (budget !== undefined) budget.truncated = true
      const marker: ChatEvent = { t: 'error', mensaje: 'Streaming truncado por exceso de fragmentación.' }
      this.#ensureBatchCapacity(chatId, marker)
      this.#append(chatId, marker)
    } else if (bounded !== null) {
      if (this.#pending.get(chatId)?.length === MAX_ENTRADAS_PENDIENTES) this.#flush()
      this.#ensureBatchCapacity(chatId, bounded)
      this.#append(chatId, bounded)
    }
    if (event.t === 'turno-completo' || event.t === 'error') this.#budgets.delete(chatId)
    if (bounded === null || this.#scheduled) return
    this.#scheduled = true
    this.schedule(() => this.#flush())
  }

  drop(chatId: string): void {
    this.#pending.delete(chatId)
    this.#pendingTotalCharacters -= this.#pendingCharacters.get(chatId) ?? 0
    this.#pendingCharacters.delete(chatId)
    this.#budgets.delete(chatId)
  }

  /** Fuerza el batch pendiente antes de fijar un high-watermark de replay. */
  flush(): void {
    this.#flush()
  }

  resetStream(chatId: string): void {
    this.#budgets.delete(chatId)
  }

  dispose(): void {
    this.#disposed = true
    this.#pending.clear()
    this.#pendingCharacters.clear()
    this.#pendingTotalCharacters = 0
    this.#budgets.clear()
  }

  #bound(
    chatId: string,
    event: Extract<ChatEvent, { t: 'texto-parcial' | 'pensamiento' }>,
  ): Extract<ChatEvent, { t: 'texto-parcial' | 'pensamiento' }> | null {
    const budget = this.#budgets.get(chatId) ?? { content: 0, truncated: false }
    this.#budgets.set(chatId, budget)
    if (budget.truncated) return null
    const text = event.t === 'texto-parcial' ? event.delta : event.texto
    const contentLimit = MAX_STREAMING_ACTIVO - MARCADOR_STREAM_TRUNCADO.length
    const remaining = Math.max(0, contentLimit - budget.content)
    if (text.length <= remaining) {
      budget.content += text.length
      return event
    }
    budget.content = contentLimit
    budget.truncated = true
    const bounded = text.slice(0, remaining) + MARCADOR_STREAM_TRUNCADO
    return event.t === 'texto-parcial' ? { t: 'texto-parcial', delta: bounded } : { t: 'pensamiento', texto: bounded }
  }

  #append(chatId: string, event: ChatEvent): void {
    const entries = this.#pending.get(chatId) ?? []
    this.#pending.set(chatId, entries)
    if (event.t !== 'texto-parcial' && event.t !== 'pensamiento') {
      entries.push({ event })
      this.#recordPendingCharacters(chatId, pesoEvento(event))
      return
    }
    const last = entries.at(-1)
    const text = event.t === 'texto-parcial' ? event.delta : event.texto
    if (last !== undefined && 'stream' in last && last.stream.kind === event.t) {
      this.#recordPendingCharacters(chatId, text.length)
      this.#appendChunk(last.stream, text)
      return
    }
    const stream: PendingStream = { kind: event.t, segments: [], chunks: [] }
    this.#appendChunk(stream, text)
    entries.push({ stream })
    this.#recordPendingCharacters(chatId, pesoEvento(event))
  }

  #ensureBatchCapacity(chatId: string, event: ChatEvent): void {
    const additional = this.#additionalPendingCharacters(chatId, event)
    if (
      this.#pendingTotalCharacters > 0 &&
      additional > MAX_CARACTERES_BATCH_PENDIENTE - this.#pendingTotalCharacters
    ) {
      this.#flush()
    }
  }

  #additionalPendingCharacters(chatId: string, event: ChatEvent): number {
    if (event.t !== 'texto-parcial' && event.t !== 'pensamiento') return pesoEvento(event)
    const last = this.#pending.get(chatId)?.at(-1)
    if (last !== undefined && 'stream' in last && last.stream.kind === event.t) {
      return event.t === 'texto-parcial' ? event.delta.length : event.texto.length
    }
    return pesoEvento(event)
  }

  #recordPendingCharacters(chatId: string, amount: number): void {
    this.#pendingCharacters.set(chatId, (this.#pendingCharacters.get(chatId) ?? 0) + amount)
    this.#pendingTotalCharacters += amount
  }

  #wouldOverflowWithStreamTransition(chatId: string, event: ChatEvent): boolean {
    if (event.t !== 'texto-parcial' && event.t !== 'pensamiento') return false
    const entries = this.#pending.get(chatId)
    if (entries === undefined || entries.length < MAX_ENTRADAS_PENDIENTES - 1) return false
    const last = entries.at(-1)
    return last === undefined || !('stream' in last) || last.stream.kind !== event.t
  }

  #appendChunk(stream: PendingStream, chunk: string): void {
    if (chunk.length === 0) return
    stream.chunks.push(chunk)
    if (stream.chunks.length >= MAX_CHUNKS_SIN_COMPACTAR) {
      stream.segments.push(stream.chunks.join(''))
      stream.chunks = []
    }
  }

  #flush(): void {
    this.#scheduled = false
    if (this.#disposed || this.#pending.size === 0) return
    const pending = this.#pending
    this.#pending = new Map()
    this.#pendingCharacters = new Map()
    this.#pendingTotalCharacters = 0
    const batch = new Map<string, ChatEvent[]>()
    for (const [chatId, entries] of pending) {
      const events: ChatEvent[] = []
      for (const entry of entries) {
        if ('event' in entry) {
          events.push(entry.event)
          continue
        }
        const text = [...entry.stream.segments, ...entry.stream.chunks].join('')
        events.push(
          entry.stream.kind === 'texto-parcial'
            ? { t: 'texto-parcial', delta: text }
            : { t: 'pensamiento', texto: text },
        )
      }
      batch.set(chatId, events)
    }
    this.onFlush(batch)
  }
}
