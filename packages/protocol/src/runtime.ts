import { z } from 'zod'

const runtimeId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/)
const version = z.string().min(1).max(128)
const domainId = z.string().min(1).max(256)
const timestamp = z.number().int().nonnegative()

/**
 * `managed-safe` es una promesa de Estación: checkout aislado, configuración
 * controlada y entorno mínimo. `native-compat` delega más comportamiento al
 * runtime y por eso debe ser un opt-in visible por sesión.
 */
export const executionProfileSchema = z.enum(['managed-safe', 'native-compat'])
export type ExecutionProfile = z.infer<typeof executionProfileSchema>

export const runtimeCapabilitiesSchema = z
  .object({
    streaming: z.boolean(),
    structuredTools: z.boolean(),
    approvals: z.boolean(),
    approvalScopes: z
      .array(z.enum(['once', 'turn', 'session']))
      .max(3)
      .refine((scopes) => new Set(scopes).size === scopes.length, 'los alcances de aprobación deben ser únicos'),
    /**
     * `true` solo cuando el contrato oficial permite que Estación vea y
     * decida cada invocación antes del efecto. Tener eventos de aprobación no
     * basta para declarar esta garantía.
     */
    perToolApprovalGuaranteed: z.boolean(),
    resume: z.boolean(),
    fork: z.boolean(),
    checkpoints: z.boolean(),
    usage: z.boolean(),
    cost: z.boolean(),
    modelSwitch: z.boolean(),
    subagents: z.boolean(),
    nativeSandbox: z.boolean(),
  })
  .strict()
  .superRefine((capabilities, context) => {
    if (capabilities.perToolApprovalGuaranteed && !capabilities.approvals) {
      context.addIssue({
        code: 'custom',
        path: ['perToolApprovalGuaranteed'],
        message: 'no puede garantizar aprobaciones si approvals es false',
      })
    }
    if (!capabilities.approvals && capabilities.approvalScopes.length > 0) {
      context.addIssue({
        code: 'custom',
        path: ['approvalScopes'],
        message: 'un runtime sin approvals no puede declarar alcances',
      })
    }
  })
export type RuntimeCapabilities = z.infer<typeof runtimeCapabilitiesSchema>

export const runtimeModelSchema = z
  .object({
    providerId: runtimeId,
    modelId: z.string().min(1).max(256),
    displayName: z.string().min(1).max(256),
  })
  .strict()
export type RuntimeModel = z.infer<typeof runtimeModelSchema>

export const runtimeDescriptorSchema = z
  .object({
    runtimeId,
    displayName: z.string().min(1).max(256),
    version,
    providerIds: z
      .array(runtimeId)
      .min(1)
      .max(32)
      .refine((providers) => new Set(providers).size === providers.length, 'providerIds debe ser único'),
    models: z.array(runtimeModelSchema).max(1_000),
    capabilities: runtimeCapabilitiesSchema,
  })
  .strict()
  .superRefine((descriptor, context) => {
    const providers = new Set(descriptor.providerIds)
    const modelKeys = new Set<string>()
    descriptor.models.forEach((model, index) => {
      if (!providers.has(model.providerId)) {
        context.addIssue({
          code: 'custom',
          path: ['models', index, 'providerId'],
          message: `provider no declarado por el runtime: ${model.providerId}`,
        })
      }
      const key = `${model.providerId}\0${model.modelId}`
      if (modelKeys.has(key)) {
        context.addIssue({
          code: 'custom',
          path: ['models', index, 'modelId'],
          message: `modelo duplicado: ${model.providerId}/${model.modelId}`,
        })
      }
      modelKeys.add(key)
    })
  })
export type RuntimeDescriptor = z.infer<typeof runtimeDescriptorSchema>

export const runtimeProbeSchema = z
  .object({
    runtimeId,
    available: z.boolean(),
    version: version.nullable(),
    error: z.string().min(1).max(16_384).nullable(),
  })
  .strict()
  .superRefine((probe, context) => {
    if (probe.available && probe.version === null) {
      context.addIssue({ code: 'custom', path: ['version'], message: 'un runtime disponible debe declarar versión' })
    }
    if (probe.available && probe.error !== null) {
      context.addIssue({ code: 'custom', path: ['error'], message: 'un runtime disponible no puede declarar error' })
    }
    if (!probe.available && probe.error === null) {
      context.addIssue({ code: 'custom', path: ['error'], message: 'un runtime no disponible debe explicar el error' })
    }
  })
export type RuntimeProbe = z.infer<typeof runtimeProbeSchema>

export const managedWorktreeBindingSchema = z
  .object({
    repositoryRoot: z.string().min(1).max(32_768),
    path: z.string().min(1).max(32_768),
    branch: z.string().min(1).max(4_096),
    baseCommit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
    includedTrackedChanges: z.boolean(),
  })
  .strict()
export type ManagedWorktreeBinding = z.infer<typeof managedWorktreeBindingSchema>

/**
 * Selección portable de ejecución. Estas identidades nunca son aliases entre
 * sí: un runtime puede servir varios providers y cada provider varios modelos.
 * `modelId: null` conserva honestamente los threads legacy donde el runtime no
 * informó el modelo efectivo.
 */
export const runtimeSelectionSchema = z
  .object({
    runtimeId,
    providerId: runtimeId,
    modelId: z.string().min(1).max(256).nullable(),
  })
  .strict()
export type RuntimeSelection = z.infer<typeof runtimeSelectionSchema>

export const agentThreadSchema = z
  .object({
    id: domainId,
    selection: runtimeSelectionSchema,
    /** Identidad del provider (Claude session_id, Codex thread id), no la de Estación. */
    nativeThreadId: domainId.nullable(),
    status: z.enum(['active', 'archived', 'deleted']),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .strict()
  .refine((thread) => thread.updatedAt >= thread.createdAt, {
    path: ['updatedAt'],
    message: 'updatedAt no puede preceder createdAt',
  })
export type AgentThread = z.infer<typeof agentThreadSchema>

export const agentTurnSchema = z
  .object({
    id: domainId,
    threadId: domainId,
    status: z.enum(['pending', 'running', 'waiting-approval', 'completed', 'interrupted', 'failed']),
    createdAt: timestamp,
    completedAt: timestamp.nullable(),
  })
  .strict()
  .superRefine((turn, context) => {
    const terminal = turn.status === 'completed' || turn.status === 'interrupted' || turn.status === 'failed'
    if (terminal !== (turn.completedAt !== null)) {
      context.addIssue({
        code: 'custom',
        path: ['completedAt'],
        message: terminal ? 'un turno terminal requiere completedAt' : 'un turno vivo no puede tener completedAt',
      })
    }
    if (turn.completedAt !== null && turn.completedAt < turn.createdAt) {
      context.addIssue({ code: 'custom', path: ['completedAt'], message: 'completedAt no puede preceder createdAt' })
    }
  })
export type AgentTurn = z.infer<typeof agentTurnSchema>

export const agentItemKindSchema = z.enum([
  'user-message',
  'agent-message',
  'reasoning',
  'tool-call',
  'tool-result',
  'approval',
  'question',
  'usage',
  'error',
])
export type AgentItemKind = z.infer<typeof agentItemKindSchema>

/** Payload provider-neutral; JSON excluye funciones, buffers y objetos Node. */
export const agentPayloadSchema = z.record(z.string().min(1).max(256), z.json())
export type AgentPayload = z.infer<typeof agentPayloadSchema>

export const agentItemSchema = z
  .object({
    id: domainId,
    threadId: domainId,
    turnId: domainId,
    kind: agentItemKindSchema,
    status: z.enum(['streaming', 'waiting-approval', 'completed', 'failed', 'denied', 'interrupted']),
    createdAt: timestamp,
    completedAt: timestamp.nullable(),
    payload: agentPayloadSchema,
  })
  .strict()
  .superRefine((item, context) => {
    const live = item.status === 'streaming' || item.status === 'waiting-approval'
    if (live === (item.completedAt !== null)) {
      context.addIssue({
        code: 'custom',
        path: ['completedAt'],
        message: live ? 'un item vivo no puede tener completedAt' : 'un item terminal requiere completedAt',
      })
    }
    if (item.completedAt !== null && item.completedAt < item.createdAt) {
      context.addIssue({ code: 'custom', path: ['completedAt'], message: 'completedAt no puede preceder createdAt' })
    }
  })
export type AgentItem = z.infer<typeof agentItemSchema>

export const agentEventTypeSchema = z.enum([
  'turn.started',
  'turn.completed',
  'turn.interrupted',
  'turn.failed',
  'item.started',
  'item.delta',
  'item.completed',
  'approval.requested',
  'approval.resolved',
  'usage.updated',
])
export type AgentEventType = z.infer<typeof agentEventTypeSchema>

/**
 * Sobre durable del event store v1. Los deltas son siempre efímeros; estados
 * completos son durables y reanudables. `seq` pertenece al thread, no al
 * transporte ni al provider. La creación/actualización del thread vive en
 * `AgentThread`; no se anuncia como evento hasta que el contrato pueda
 * representarla sin fabricar un `turnId`.
 */
export const agentEventSchema = z
  .object({
    schemaVersion: z.literal(1),
    threadId: domainId,
    turnId: domainId,
    itemId: domainId.optional(),
    seq: z.number().int().positive(),
    timestamp,
    type: agentEventTypeSchema,
    durability: z.enum(['ephemeral', 'durable']),
    payload: agentPayloadSchema,
  })
  .strict()
  .superRefine((event, context) => {
    if (event.type === 'item.delta' && event.durability !== 'ephemeral') {
      context.addIssue({ code: 'custom', path: ['durability'], message: 'item.delta debe ser efímero' })
    }
    if (event.type !== 'item.delta' && event.durability !== 'durable') {
      context.addIssue({ code: 'custom', path: ['durability'], message: 'solo item.delta puede ser efímero' })
    }
    if ((event.type.startsWith('item.') || event.type.startsWith('approval.')) && event.itemId === undefined) {
      context.addIssue({ code: 'custom', path: ['itemId'], message: `${event.type} requiere itemId` })
    }
  })
export type AgentEvent = z.infer<typeof agentEventSchema>
