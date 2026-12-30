import {
  runtimeDescriptorSchema,
  runtimeProbeSchema,
  type AgentItemKind,
  type AgentPayload,
  type ChatEvent,
  type ExecutionProfile,
  type RuntimeCapabilities,
  type RuntimeDescriptor,
  type RuntimeProbe,
} from '@estacion/protocol'
import type { AgentAdapter, TurnoOpciones } from './agent-adapter.js'

function probeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return (message.trim() || 'error de runtime desconocido').slice(0, 16_384)
}

export type { RuntimeCapabilities, RuntimeDescriptor, RuntimeProbe } from '@estacion/protocol'

export interface RuntimeThreadRef {
  /** Identidad durable de Estación. */
  threadId: string
  providerId: string
  modelId: string | null
  /** Identidad opaca del runtime oficial, si ya existe. */
  nativeThreadId: string | null
}

export interface RuntimeCreateThreadOptions {
  threadId: string
  providerId: string
  modelId: string | null
  cwd: string
  profile: ExecutionProfile
}

export interface RuntimeResumeThreadOptions extends RuntimeCreateThreadOptions {
  nativeThreadId: string
}

export interface RuntimeForkThreadOptions extends RuntimeResumeThreadOptions {
  forkThreadId: string
}

export interface AgentTurnOptions extends TurnoOpciones {
  thread: RuntimeThreadRef
  turnId: string
}

export interface RuntimeApprovalDecision {
  threadId: string
  turnId: string
  approvalId: string
  allow: boolean
  reason?: string
}

/**
 * Señales internas provider→host. A diferencia de `AgentEvent`, no contienen
 * `seq` ni `timestamp`: ambos pertenecen al host y se asignan al confirmar la
 * mutación durable. Las identidades `native*` son opacas y nunca deben usarse
 * obligatoriamente como claves globales del dominio portable.
 */
export type AgentProviderSignal =
  | {
      type: 'thread.ready'
      nativeThreadId: string
      /** `null` significa que el provider no informó el modelo efectivo. */
      modelId: string | null
    }
  | {
      type: 'turn.started'
      nativeThreadId: string
      nativeTurnId: string
      payload: AgentPayload
    }
  | {
      type: 'turn.completed'
      nativeThreadId: string
      nativeTurnId: string
      payload: AgentPayload
    }
  | {
      type: 'turn.interrupted'
      nativeThreadId: string
      nativeTurnId: string
      message: string
      payload: AgentPayload
    }
  | {
      type: 'turn.failed'
      nativeThreadId: string
      nativeTurnId: string
      message: string
      payload: AgentPayload
    }
  | {
      type: 'item.started'
      nativeThreadId: string
      nativeTurnId: string
      nativeItemId: string
      itemKind: AgentItemKind
      status: 'streaming'
      payload: AgentPayload
      /** Proyección legacy ya acotada/redactada; ausencia significa que no hay equivalente honesto. */
      legacyEvent?: ChatEvent
    }
  | {
      /** Siempre efímera: un consumidor no debe enviarla al event store. */
      type: 'item.delta'
      nativeThreadId: string
      nativeTurnId: string
      nativeItemId: string
      itemKind: AgentItemKind
      payload: AgentPayload
      legacyEvent?: ChatEvent
    }
  | {
      type: 'item.completed'
      nativeThreadId: string
      nativeTurnId: string
      nativeItemId: string
      itemKind: AgentItemKind
      status: 'completed' | 'failed' | 'denied' | 'interrupted'
      payload: AgentPayload
      legacyEvent?: ChatEvent
    }
  | {
      type: 'approval.requested'
      nativeThreadId: string
      nativeTurnId: string
      /** ID exacto del request JSON-RPC del provider. */
      providerRequestId: string
      /** Correlación nativa opcional; nunca se reemplaza con un ID fabricado. */
      nativeItemId: string | null
      providerQuestionId: string | null
      /** Ordinal local únicamente para desambiguar preguntas sin ID nativo. */
      requestOrdinal: number | null
      itemKind: 'approval'
      status: 'waiting-approval'
      payload: AgentPayload
      legacyEvent?: ChatEvent
    }
  | {
      type: 'approval.resolved'
      nativeThreadId: string
      nativeTurnId: string
      providerRequestId: string
      nativeItemId: string | null
      providerQuestionId: string | null
      requestOrdinal: number | null
      itemKind: 'approval'
      status: 'completed' | 'failed' | 'denied'
      payload: AgentPayload
      legacyEvent?: ChatEvent
    }
  | {
      type: 'usage.updated'
      nativeThreadId: string
      nativeTurnId: string
      totalTokens: number
      contextWindow: number
      payload: AgentPayload
      legacyEvent?: ChatEvent
    }
  | {
      type: 'runtime.error'
      nativeThreadId: string
      nativeTurnId: string
      message: string
      /** Un error reintentable no es un terminal del turno. */
      willRetry: boolean
      payload: AgentPayload
    }

/** Proyección temporal al stream `ChatEvent`; nunca consume ni lanza un segundo proceso. */
export function projectAgentSignalToLegacy(signal: AgentProviderSignal): ChatEvent[] {
  switch (signal.type) {
    case 'thread.ready':
      return [{ t: 'sesion-agente', sessionId: signal.nativeThreadId }]
    case 'turn.started':
      return []
    case 'approval.requested':
    case 'approval.resolved':
    case 'item.started':
    case 'item.delta':
    case 'item.completed':
    case 'usage.updated':
      return signal.legacyEvent === undefined ? [] : [signal.legacyEvent]
    case 'turn.completed':
      return [{ t: 'turno-completo', costoUsd: null }]
    case 'turn.interrupted':
    case 'turn.failed':
      return [
        { t: 'error', mensaje: signal.message },
        { t: 'turno-completo', costoUsd: null },
      ]
    case 'runtime.error':
      return [{ t: 'error', mensaje: signal.message }]
  }
}

export interface AgentRuntime {
  descriptor(): RuntimeDescriptor
  probe(profile?: ExecutionProfile): Promise<RuntimeProbe>
  /**
   * Borde legacy aún consumido por ChatSession. Resume, interrupción y
   * aprobaciones viajan en TurnoOpciones; no se convierten en capabilities
   * imperativas que el provider no ofrezca.
   */
  startTurn(options: TurnoOpciones): AsyncIterable<ChatEvent>
  /** Operaciones del dominio nuevo. Ausencia significa unsupported, nunca emulación. */
  createThread?(options: RuntimeCreateThreadOptions): Promise<RuntimeThreadRef>
  resumeThread?(options: RuntimeResumeThreadOptions): Promise<RuntimeThreadRef>
  forkThread?(options: RuntimeForkThreadOptions): Promise<RuntimeThreadRef>
  startAgentTurn?(options: AgentTurnOptions): AsyncIterable<AgentProviderSignal>
  interruptTurn?(threadId: string, turnId: string): Promise<void>
  decideApproval?(decision: RuntimeApprovalDecision): Promise<void>
  dispose?(): void | Promise<void>
}

export class AgentHostError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'DUPLICATE_RUNTIME'
      | 'UNKNOWN_RUNTIME'
      | 'UNSUPPORTED_CAPABILITY'
      | 'RUNTIME_UNAVAILABLE'
      | 'MANAGED_WORKTREE_REQUIRED'
      | 'UNSUPPORTED_OPERATION',
  ) {
    super(message)
    this.name = 'AgentHostError'
  }
}

/**
 * Registry autoritativo de runtimes. Mantiene la traducción legacy
 * `AgentAdapter` en el borde mientras el protocolo público migra a
 * Thread/Turn/Item.
 */
export class AgentHost {
  #runtimes = new Map<string, { runtime: AgentRuntime; descriptor: RuntimeDescriptor }>()

  register(runtime: AgentRuntime): void {
    const descriptor = runtimeDescriptorSchema.parse(runtime.descriptor())
    if (this.#runtimes.has(descriptor.runtimeId)) {
      throw new AgentHostError(`runtime duplicado: ${descriptor.runtimeId}`, 'DUPLICATE_RUNTIME')
    }
    // El descriptor se congela lógicamente al registrar: un runtime no puede
    // cambiar después su identidad/capabilities y evadir una decisión previa.
    this.#runtimes.set(descriptor.runtimeId, { runtime, descriptor })
  }

  descriptors(): RuntimeDescriptor[] {
    return [...this.#runtimes.values()].map(({ descriptor }) => runtimeDescriptorSchema.parse(descriptor))
  }

  async probeAll(profile: ExecutionProfile = 'managed-safe'): Promise<RuntimeProbe[]> {
    return Promise.all(
      [...this.#runtimes.values()].map(async ({ runtime, descriptor }) => {
        try {
          const probe = runtimeProbeSchema.parse(await runtime.probe(profile))
          if (probe.runtimeId !== descriptor.runtimeId) {
            throw new Error(`probe devolvió un runtimeId distinto: ${probe.runtimeId}`)
          }
          return probe
        } catch (error) {
          return {
            runtimeId: descriptor.runtimeId,
            available: false,
            version: null,
            error: probeError(error),
          }
        }
      }),
    )
  }

  require(runtimeId: string): AgentRuntime {
    const registered = this.#runtimes.get(runtimeId)
    if (!registered) throw new AgentHostError(`runtime desconocido: ${runtimeId}`, 'UNKNOWN_RUNTIME')
    return registered.runtime
  }

  descriptor(runtimeId: string): RuntimeDescriptor {
    const registered = this.#runtimes.get(runtimeId)
    if (!registered) throw new AgentHostError(`runtime desconocido: ${runtimeId}`, 'UNKNOWN_RUNTIME')
    return runtimeDescriptorSchema.parse(registered.descriptor)
  }

  async probe(runtimeId?: string, profile: ExecutionProfile = 'managed-safe'): Promise<RuntimeProbe[]> {
    if (runtimeId === undefined) return this.probeAll(profile)
    const runtime = this.require(runtimeId)
    try {
      const probe = runtimeProbeSchema.parse(await runtime.probe(profile))
      if (probe.runtimeId !== runtimeId) throw new Error(`probe devolvió un runtimeId distinto: ${probe.runtimeId}`)
      return [probe]
    } catch (error) {
      return [
        {
          runtimeId,
          available: false,
          version: null,
          error: probeError(error),
        },
      ]
    }
  }

  requireCapability(runtimeId: string, capability: keyof RuntimeCapabilities): void {
    const descriptor = this.descriptor(runtimeId)
    const supported = descriptor.capabilities[capability]
    if (supported === false || (Array.isArray(supported) && supported.length === 0)) {
      throw new AgentHostError(`${descriptor.displayName} no soporta ${capability}`, 'UNSUPPORTED_CAPABILITY')
    }
  }

  requireOperation<Operation extends keyof AgentRuntime>(
    runtimeId: string,
    operation: Operation,
  ): NonNullable<AgentRuntime[Operation]> {
    const runtime = this.require(runtimeId)
    const implementation = runtime[operation]
    if (typeof implementation !== 'function') {
      throw new AgentHostError(
        `${this.descriptor(runtimeId).displayName} no implementa ${String(operation)}`,
        'UNSUPPORTED_OPERATION',
      )
    }
    return implementation.bind(runtime) as NonNullable<AgentRuntime[Operation]>
  }

  async createThread(runtimeId: string, options: RuntimeCreateThreadOptions): Promise<RuntimeThreadRef> {
    return await this.requireOperation(runtimeId, 'createThread')(options)
  }

  async resumeThread(runtimeId: string, options: RuntimeResumeThreadOptions): Promise<RuntimeThreadRef> {
    this.requireCapability(runtimeId, 'resume')
    return await this.requireOperation(runtimeId, 'resumeThread')(options)
  }

  async forkThread(runtimeId: string, options: RuntimeForkThreadOptions): Promise<RuntimeThreadRef> {
    this.requireCapability(runtimeId, 'fork')
    return await this.requireOperation(runtimeId, 'forkThread')(options)
  }

  startAgentTurn(runtimeId: string, options: AgentTurnOptions): AsyncIterable<AgentProviderSignal> {
    return this.requireOperation(runtimeId, 'startAgentTurn')(options)
  }

  /** Consulta no mutante para que el host elija el corte nuevo sin introspección ni excepciones. */
  supportsAgentTurns(runtimeId: string): boolean {
    return typeof this.require(runtimeId).startAgentTurn === 'function'
  }

  async interruptTurn(runtimeId: string, threadId: string, turnId: string): Promise<void> {
    await this.requireOperation(runtimeId, 'interruptTurn')(threadId, turnId)
  }

  async decideApproval(runtimeId: string, decision: RuntimeApprovalDecision): Promise<void> {
    this.requireCapability(runtimeId, 'approvals')
    await this.requireOperation(runtimeId, 'decideApproval')(decision)
  }

  /** Compatibilidad temporal con ChatManager; no pierde eventos nativos. */
  adapter(runtimeId: string): AgentAdapter {
    return {
      ejecutarTurno: (options) => this.require(runtimeId).startTurn(options),
    }
  }

  async dispose(): Promise<void> {
    const settled = await Promise.allSettled(
      [...this.#runtimes.values()].map(({ runtime }) => Promise.resolve(runtime.dispose?.())),
    )
    this.#runtimes.clear()
    const failures = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map((failure) => failure.reason),
        `${failures.length} runtime(s) fallaron al cerrar`,
      )
    }
  }
}
