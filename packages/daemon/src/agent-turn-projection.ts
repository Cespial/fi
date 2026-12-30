import { createHash } from 'node:crypto'
import {
  durableChatEventSchema,
  type AgentItemKind,
  type AgentPayload,
  type ChatEvent,
  type DurableChatEvent,
} from '@estacion/protocol'
import { projectAgentSignalToLegacy, type AgentProviderSignal, type RuntimeThreadRef } from './agent-runtime.js'
import type { AgentApprovalDecision, AgentMutation } from './chat-store.js'
import { sanitizeAgentPayload, sanitizeChatEvent, type ExactValueRedactor } from './redaction.js'

type ApprovalRequestedSignal = Extract<AgentProviderSignal, { type: 'approval.requested' }>
type ApprovalResolvedSignal = Extract<AgentProviderSignal, { type: 'approval.resolved' }>

interface ProviderItem {
  id: string
  kind: AgentItemKind
  status: 'streaming' | 'completed'
}

interface PendingProviderApproval {
  signal: ApprovalRequestedSignal
  publicId: string | null
  decision: AgentApprovalDecision | null
}

export interface AgentProjectionResult {
  mutations: AgentMutation[]
  ephemeralEvents: ChatEvent[]
  bindThread?: { nativeThreadId: string; modelId: string | null }
  terminal: boolean
}

function digest(...parts: string[]): string {
  const hash = createHash('sha256')
  for (const part of parts) {
    hash.update(String(Buffer.byteLength(part, 'utf8')))
    hash.update(':')
    hash.update(part)
    hash.update('\0')
  }
  return hash.digest('hex')
}

function portableItemId(prefix: string, threadId: string, turnId: string, nativeId: string): string {
  return `${prefix}-${digest(threadId, turnId, nativeId).slice(0, 48)}`
}

function durable(event: ChatEvent | undefined, exactValues?: ExactValueRedactor): DurableChatEvent | undefined {
  if (event === undefined) return undefined
  const sanitized = sanitizeChatEvent(event, exactValues)
  const parsed = durableChatEventSchema.safeParse(sanitized)
  return parsed.success ? parsed.data : undefined
}

function approvalCallbackId(signal: ApprovalRequestedSignal | ApprovalResolvedSignal): string {
  return signal.requestOrdinal === null
    ? signal.providerRequestId
    : `${signal.providerRequestId}-${signal.requestOrdinal}`
}

function withNativeCorrelation(
  payload: AgentPayload,
  nativeThreadId: string,
  nativeTurnId: string,
  nativeItemId?: string | null,
): AgentPayload {
  return {
    ...payload,
    nativeThreadId,
    nativeTurnId,
    ...(nativeItemId === undefined || nativeItemId === null ? {} : { nativeItemId }),
  }
}

/**
 * Proyector por turno. Conserva correlaciones nativas solo como payload y usa
 * IDs portables deterministas para evitar colisiones entre providers/turns.
 * No escribe en SQLite: ChatSession mantiene la frontera persist-first.
 */
export class AgentTurnProjection {
  readonly thread: RuntimeThreadRef
  readonly turnId: string

  #nativeThreadId: string | null
  #nativeTurnId: string | null = null
  #items = new Map<string, ProviderItem>()
  #approvals = new Map<string, PendingProviderApproval>()
  #errorOrdinal = 0
  #usageOrdinal = 0
  #terminal = false

  constructor(thread: RuntimeThreadRef, turnId: string) {
    this.thread = { ...thread }
    this.turnId = turnId
    this.#nativeThreadId = thread.nativeThreadId
  }

  start(prompt: Extract<DurableChatEvent, { t: 'turno-usuario' }>, exactValues?: ExactValueRedactor): AgentMutation[] {
    const legacyEvent = sanitizeChatEvent(prompt, exactValues)
    const userItemId = portableItemId('user', this.thread.threadId, this.turnId, 'host-input')
    const userPayload = sanitizeAgentPayload({ role: 'user', text: legacyEvent.texto }, exactValues)
    return [
      {
        mutationId: `turn-start-${this.turnId}`,
        threadId: this.thread.threadId,
        turnId: this.turnId,
        type: 'turn.started',
        payload: { source: 'host', inputItemId: userItemId },
        legacyEvent,
      },
      {
        mutationId: `user-item-start-${this.turnId}`,
        threadId: this.thread.threadId,
        turnId: this.turnId,
        type: 'item.started',
        payload: userPayload,
        item: { id: userItemId, kind: 'user-message', status: 'streaming', payload: userPayload },
      },
      {
        mutationId: `user-item-complete-${this.turnId}`,
        threadId: this.thread.threadId,
        turnId: this.turnId,
        type: 'item.completed',
        payload: { status: 'completed', payload: userPayload },
        item: { id: userItemId, kind: 'user-message', status: 'completed', payload: userPayload },
      },
    ]
  }

  accept(signal: AgentProviderSignal, exactValues?: ExactValueRedactor): AgentProjectionResult {
    if (this.#terminal) throw new Error('el provider emitió una señal después del terminal durable')
    if (signal.type === 'thread.ready') {
      if (this.#nativeThreadId !== null && this.#nativeThreadId !== signal.nativeThreadId) {
        throw new Error('el provider cambió el nativeThreadId durante resume')
      }
      this.#nativeThreadId = signal.nativeThreadId
      return {
        mutations: [],
        ephemeralEvents: [],
        bindThread: { nativeThreadId: signal.nativeThreadId, modelId: signal.modelId },
        terminal: false,
      }
    }

    this.#assertCorrelation(signal.nativeThreadId, signal.nativeTurnId)
    switch (signal.type) {
      case 'turn.started':
        return { mutations: [], ephemeralEvents: [], terminal: false }
      case 'item.started':
        return this.#itemStarted(signal, exactValues)
      case 'item.delta': {
        const item = this.#items.get(signal.nativeItemId)
        if (item === undefined || item.kind !== signal.itemKind || item.status !== 'streaming') {
          throw new Error(`delta de AgentItem desconocido o divergente: ${signal.nativeItemId}`)
        }
        const legacy = signal.legacyEvent === undefined ? [] : [sanitizeChatEvent(signal.legacyEvent, exactValues)]
        return { mutations: [], ephemeralEvents: legacy, terminal: false }
      }
      case 'item.completed':
        return this.#itemCompleted(signal, exactValues)
      case 'approval.requested': {
        const key = approvalCallbackId(signal)
        const existing = this.#approvals.get(key)
        if (existing !== undefined && JSON.stringify(existing.signal) !== JSON.stringify(signal)) {
          throw new Error(`approval nativa divergente: ${key}`)
        }
        if (existing === undefined) this.#approvals.set(key, { signal, publicId: null, decision: null })
        return { mutations: [], ephemeralEvents: [], terminal: false }
      }
      case 'approval.resolved':
        this.#observeApprovalResolution(signal)
        return { mutations: [], ephemeralEvents: [], terminal: false }
      case 'usage.updated': {
        const payload = sanitizeAgentPayload(
          withNativeCorrelation(signal.payload, signal.nativeThreadId, signal.nativeTurnId),
          exactValues,
        )
        const ordinal = ++this.#usageOrdinal
        return {
          mutations: [
            {
              mutationId: `usage-${this.turnId}-${ordinal}`,
              threadId: this.thread.threadId,
              turnId: this.turnId,
              type: 'usage.updated',
              payload,
              legacyEvent: durable(signal.legacyEvent, exactValues),
            },
          ],
          ephemeralEvents: [],
          terminal: false,
        }
      }
      case 'runtime.error':
        return this.#errorItem(signal.message, signal.payload, signal, exactValues)
      case 'turn.completed':
      case 'turn.failed':
      case 'turn.interrupted':
        return this.#terminalSignal(signal, exactValues)
    }
  }

  claimApproval(
    callbackId: string,
    publicId: string,
    request: Extract<DurableChatEvent, { t: 'pide-aprobacion' | 'pide-respuesta' }>,
    exactValues?: ExactValueRedactor,
  ): AgentMutation {
    const pending = this.#approvals.get(callbackId)
    if (pending === undefined) throw new Error(`el provider no anunció la aprobación ${callbackId}`)
    if (pending.publicId !== null && pending.publicId !== publicId) {
      throw new Error(`la aprobación ${callbackId} ya pertenece a otro ID público`)
    }
    pending.publicId = publicId
    const legacyEvent = sanitizeChatEvent(request, exactValues)
    const signal = pending.signal
    const payload = sanitizeAgentPayload(
      {
        approvalId: publicId,
        providerRequestId: signal.providerRequestId,
        nativeThreadId: signal.nativeThreadId,
        nativeTurnId: signal.nativeTurnId,
        ...(signal.nativeItemId === null ? {} : { nativeItemId: signal.nativeItemId }),
        ...(signal.providerQuestionId === null ? {} : { providerQuestionId: signal.providerQuestionId }),
        requestOrdinal: signal.requestOrdinal,
        request: signal.payload,
      },
      exactValues,
    )
    return {
      mutationId: `approval-request-${publicId}`,
      threadId: this.thread.threadId,
      turnId: this.turnId,
      type: 'approval.requested',
      payload,
      item: { id: publicId, kind: 'approval', status: 'waiting-approval', payload },
      legacyEvent,
      approval: { kind: 'request', approvalId: publicId },
    }
  }

  resolveApproval(
    publicId: string,
    decision: AgentApprovalDecision,
    resolution: Extract<DurableChatEvent, { t: 'solicitud-resuelta' }>,
    cancelReason?: string,
  ): AgentMutation {
    const entry = [...this.#approvals.values()].find((candidate) => candidate.publicId === publicId)
    if (entry === undefined) throw new Error(`la aprobación pública ${publicId} no tiene correlación nativa`)
    entry.decision = decision
    const signal = entry.signal
    const payload: AgentPayload = {
      approvalId: publicId,
      decision,
      providerRequestId: signal.providerRequestId,
      nativeTurnId: signal.nativeTurnId,
      ...(signal.nativeItemId === null ? {} : { nativeItemId: signal.nativeItemId }),
    }
    return {
      mutationId: `${decision === 'cancelled' ? 'approval-cancel' : 'approval-resolve'}-${publicId}-${decision}`,
      threadId: this.thread.threadId,
      turnId: this.turnId,
      type: 'approval.resolved',
      payload,
      item: { id: publicId, kind: 'approval', status: this.#approvalStatus(decision), payload },
      legacyEvent: resolution,
      approval:
        decision === 'cancelled'
          ? { kind: 'cancel', approvalId: publicId, reason: cancelReason ?? 'host-cancelled' }
          : { kind: 'resolve', approvalId: publicId, decision },
    }
  }

  syntheticTerminal(
    kind: 'failed' | 'interrupted',
    message: string,
    exactValues?: ExactValueRedactor,
  ): AgentProjectionResult {
    if (this.#terminal) return { mutations: [], ephemeralEvents: [], terminal: true }
    const nativeThreadId = this.#nativeThreadId ?? this.thread.nativeThreadId
    const nativeTurnId = this.#nativeTurnId
    const payload = sanitizeAgentPayload(
      {
        source: 'host',
        message,
        ...(nativeThreadId === null ? {} : { nativeThreadId }),
        ...(nativeTurnId === null ? {} : { nativeTurnId }),
      },
      exactValues,
    )
    return this.#terminalResult(
      kind === 'failed' ? 'turn.failed' : 'turn.interrupted',
      payload,
      [
        { t: 'error', mensaje: message },
        { t: 'turno-completo', costoUsd: null },
      ],
      exactValues,
    )
  }

  #itemStarted(
    signal: Extract<AgentProviderSignal, { type: 'item.started' }>,
    exactValues?: ExactValueRedactor,
  ): AgentProjectionResult {
    const item = this.#providerItem(signal.nativeItemId, signal.itemKind)
    if (item.status !== 'streaming') {
      throw new Error(`AgentItem ${signal.nativeItemId} ya alcanzó un estado terminal`)
    }
    const payload = sanitizeAgentPayload(
      withNativeCorrelation(signal.payload, signal.nativeThreadId, signal.nativeTurnId, signal.nativeItemId),
      exactValues,
    )
    return {
      mutations: [
        {
          mutationId: `item-start-${digest(this.thread.threadId, this.turnId, signal.nativeItemId).slice(0, 48)}`,
          threadId: this.thread.threadId,
          turnId: this.turnId,
          type: 'item.started',
          payload,
          item: { id: item.id, kind: item.kind, status: 'streaming', payload },
          legacyEvent: durable(signal.legacyEvent, exactValues),
        },
      ],
      ephemeralEvents: [],
      terminal: false,
    }
  }

  #itemCompleted(
    signal: Extract<AgentProviderSignal, { type: 'item.completed' }>,
    exactValues?: ExactValueRedactor,
  ): AgentProjectionResult {
    const existing = this.#items.get(signal.nativeItemId)
    if (existing !== undefined && existing.kind !== signal.itemKind) {
      throw new Error(`terminal de AgentItem divergente: ${signal.nativeItemId}`)
    }
    // Algunos providers solo exponen el snapshot terminal (Codex hace esto
    // para ciertos agentMessage). No se fabrica un item.started que el
    // provider nunca anunció: Store materializa el item directamente junto al
    // AgentEvent item.completed.
    const item = existing ?? this.#providerItem(signal.nativeItemId, signal.itemKind, 'completed')
    item.status = 'completed'
    const payload = sanitizeAgentPayload(
      withNativeCorrelation(signal.payload, signal.nativeThreadId, signal.nativeTurnId, signal.nativeItemId),
      exactValues,
    )
    return {
      mutations: [
        {
          mutationId: `item-complete-${digest(this.thread.threadId, this.turnId, signal.nativeItemId).slice(0, 48)}`,
          threadId: this.thread.threadId,
          turnId: this.turnId,
          type: 'item.completed',
          payload: { status: signal.status, payload },
          item: { id: item.id, kind: item.kind, status: signal.status, payload },
          legacyEvent: durable(signal.legacyEvent, exactValues),
        },
      ],
      ephemeralEvents: [],
      terminal: false,
    }
  }

  #errorItem(
    message: string,
    rawPayload: AgentPayload,
    correlation: { nativeThreadId: string; nativeTurnId: string } | null,
    exactValues?: ExactValueRedactor,
  ): AgentProjectionResult {
    const ordinal = ++this.#errorOrdinal
    const itemId = portableItemId('error', this.thread.threadId, this.turnId, String(ordinal))
    const payload = sanitizeAgentPayload(
      correlation === null
        ? rawPayload
        : withNativeCorrelation(rawPayload, correlation.nativeThreadId, correlation.nativeTurnId),
      exactValues,
    )
    const legacyEvent = sanitizeChatEvent({ t: 'error', mensaje: message }, exactValues)
    return {
      mutations: [
        {
          mutationId: `error-item-start-${this.turnId}-${ordinal}`,
          threadId: this.thread.threadId,
          turnId: this.turnId,
          type: 'item.started',
          payload,
          item: { id: itemId, kind: 'error', status: 'streaming', payload },
        },
        {
          mutationId: `error-item-complete-${this.turnId}-${ordinal}`,
          threadId: this.thread.threadId,
          turnId: this.turnId,
          type: 'item.completed',
          payload: { status: 'failed', payload },
          item: { id: itemId, kind: 'error', status: 'failed', payload },
          legacyEvent,
        },
      ],
      ephemeralEvents: [],
      terminal: false,
    }
  }

  #terminalSignal(
    signal: Extract<AgentProviderSignal, { type: 'turn.completed' | 'turn.failed' | 'turn.interrupted' }>,
    exactValues?: ExactValueRedactor,
  ): AgentProjectionResult {
    if (signal.type === 'turn.completed' && [...this.#items.values()].some((item) => item.status === 'streaming')) {
      const message = 'el provider terminó el turno con AgentItems vivos'
      const payload = sanitizeAgentPayload(
        withNativeCorrelation(
          { ...signal.payload, source: 'host', providerStatus: 'completed', contractError: message },
          signal.nativeThreadId,
          signal.nativeTurnId,
        ),
        exactValues,
      )
      return this.#terminalResult(
        'turn.failed',
        payload,
        [
          { t: 'error', mensaje: message },
          { t: 'turno-completo', costoUsd: null },
        ],
        exactValues,
      )
    }
    const payload = sanitizeAgentPayload(
      withNativeCorrelation(signal.payload, signal.nativeThreadId, signal.nativeTurnId),
      exactValues,
    )
    const legacyEvents = projectAgentSignalToLegacy(signal).map((event) => sanitizeChatEvent(event, exactValues))
    return this.#terminalResult(signal.type, payload, legacyEvents, exactValues)
  }

  #terminalResult(
    type: 'turn.completed' | 'turn.failed' | 'turn.interrupted',
    payload: AgentPayload,
    legacyEvents: ChatEvent[],
    exactValues?: ExactValueRedactor,
  ): AgentProjectionResult {
    const mutations: AgentMutation[] = []
    const terminalLegacy = legacyEvents.at(-1)
    const errorLegacy = legacyEvents.length > 1 ? legacyEvents[0] : undefined
    if (errorLegacy?.t === 'error') {
      const nativeThreadId = typeof payload.nativeThreadId === 'string' ? payload.nativeThreadId : null
      const nativeTurnId = typeof payload.nativeTurnId === 'string' ? payload.nativeTurnId : null
      mutations.push(
        ...this.#errorItem(
          errorLegacy.mensaje,
          payload,
          nativeThreadId === null || nativeTurnId === null ? null : { nativeThreadId, nativeTurnId },
          exactValues,
        ).mutations,
      )
    }
    mutations.push({
      mutationId: `turn-terminal-${this.turnId}`,
      threadId: this.thread.threadId,
      turnId: this.turnId,
      type,
      payload,
      legacyEvent: durable(terminalLegacy, exactValues),
    })
    this.#terminal = true
    return { mutations, ephemeralEvents: [], terminal: true }
  }

  #providerItem(
    nativeItemId: string,
    kind: AgentItemKind,
    initialStatus: ProviderItem['status'] = 'streaming',
  ): ProviderItem {
    const existing = this.#items.get(nativeItemId)
    if (existing !== undefined) {
      if (existing.kind !== kind) throw new Error(`AgentItem ${nativeItemId} cambió de kind`)
      return existing
    }
    const item = {
      id: portableItemId('provider', this.thread.threadId, this.turnId, nativeItemId),
      kind,
      status: initialStatus,
    }
    this.#items.set(nativeItemId, item)
    return item
  }

  #assertCorrelation(nativeThreadId: string, nativeTurnId: string): void {
    if (this.#nativeThreadId === null) this.#nativeThreadId = nativeThreadId
    if (this.#nativeThreadId !== nativeThreadId) throw new Error('la señal pertenece a otro nativeThreadId')
    if (this.#nativeTurnId === null) this.#nativeTurnId = nativeTurnId
    if (this.#nativeTurnId !== nativeTurnId) throw new Error('la señal pertenece a otro nativeTurnId')
  }

  #observeApprovalResolution(signal: ApprovalResolvedSignal): void {
    const key = approvalCallbackId(signal)
    const pending = this.#approvals.get(key)
    if (pending === undefined || pending.publicId === null || pending.decision === null) {
      throw new Error(`el provider resolvió una aprobación no confirmada por el host: ${key}`)
    }
    const providerDecision: AgentApprovalDecision =
      signal.payload.decision === 'answered'
        ? 'answered'
        : signal.status === 'denied'
          ? 'denied'
          : signal.status === 'failed'
            ? 'denied'
            : 'approved'
    if (pending.decision !== providerDecision && pending.decision !== 'cancelled') {
      throw new Error(`el provider confirmó ${providerDecision} pero el host persistió ${pending.decision}`)
    }
    this.#approvals.delete(key)
  }

  #approvalStatus(decision: AgentApprovalDecision): 'completed' | 'denied' | 'interrupted' {
    if (decision === 'denied') return 'denied'
    if (decision === 'cancelled') return 'interrupted'
    return 'completed'
  }
}
