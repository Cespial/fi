import { z } from 'zod'
import { MAX_SESSION_ATTENTION_ITEMS, sessionAttentionSchema } from './atencion.js'
import { chatHistoryPageSchema, chatInfoSchema, durableChatEventSchema, ephemeralChatEventSchema } from './chat.js'
import { MAX_BYTES_ARRANQUE, MAX_RUTINAS_EN_TOTAL } from './proyectos.js'
import {
  entradaIdSchema,
  entradaSchema,
  huellaSchema,
  MAX_BANDEJA,
  rutinaIdSchema,
  rutinaVistaSchema,
} from './rutinas.js'
import { executionProfileSchema, runtimeDescriptorSchema, runtimeProbeSchema } from './runtime.js'
import { trackedChangesConsentSchema, worktreeDiffReviewSchema, worktreeSourceInspectionSchema } from './worktree.js'
import {
  MAX_CONTROL_BODY_LENGTH,
  MAX_CHAT_LIST_PAGE_ITEMS,
  MAX_CHAT_LIST_TOTAL_ITEMS,
  MAX_LEGACY_QUARANTINE_BYTES,
  MAX_LEGACY_QUARANTINE_RECORDS,
  MAX_SESSION_LIST_PAGE_ITEMS,
  MAX_SESSION_LIST_TOTAL_ITEMS,
  MAX_SESSION_METADATA_LENGTH,
  MAX_PTY_SNAPSHOT_BYTES,
  MAX_PTY_SNAPSHOT_CHUNKS,
  MAX_PTY_COLUMNS,
  MAX_PTY_ROWS,
  MAX_TRANSCRIPT_PAGE_EVENTS,
  PROTOCOL_MAJOR,
  PROTOCOL_MINOR,
  SESSION_ID_LENGTH,
} from './version.js'

const sessionIdSchema = z
  .string()
  .length(SESSION_ID_LENGTH)
  .regex(/^[0-9a-f]+$/)
const requestIdSchema = z.string().min(1).max(128)
export const subscriptionIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)
export type SubscriptionId = z.infer<typeof subscriptionIdSchema>
export const installationTokenSchema = z.string().regex(/^[0-9a-f]{64}$/)
const pathSchema = z.string().min(1).max(MAX_SESSION_METADATA_LENGTH)
const textSchema = z.string().max(256 * 1024)
const snapshotSchema = z.string().max(MAX_CONTROL_BODY_LENGTH - 1024)
const columnSchema = z.number().int().min(1).max(MAX_PTY_COLUMNS)
const rowSchema = z.number().int().min(1).max(MAX_PTY_ROWS)
const runtimeIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/)

export const sessionInfoSchema = z
  .object({
    id: sessionIdSchema,
    name: z.string().max(4_096).nullable(),
    cwd: pathSchema,
    title: z.string().max(MAX_SESSION_METADATA_LENGTH),
    liveCwd: pathSchema,
    command: textSchema.nullable(),
    createdAt: z.number().int().nonnegative(),
    alive: z.boolean(),
    exitCode: z.number().int().nullable(),
  })
  .strict()
export type SessionInfo = z.infer<typeof sessionInfoSchema>

export const legacyOrphanQuarantineSummarySchema = z
  .object({
    orphanRecords: z.number().int().nonnegative().max(MAX_LEGACY_QUARANTINE_RECORDS),
    orphanBytes: z.number().int().nonnegative().max(MAX_LEGACY_QUARANTINE_BYTES),
  })
  .strict()
export type LegacyOrphanQuarantineSummary = z.infer<typeof legacyOrphanQuarantineSummarySchema>
const legacyOrphanQuarantineSummaryResultSchema = legacyOrphanQuarantineSummarySchema.extend({
  type: z.literal('legacy-quarantine-summary'),
})

export const protocolCapabilitySchema = z.enum([
  'request-response',
  'sequenced-chat-replay',
  'binary-pty',
  'agent-runtimes',
  'managed-worktrees',
  'chunked-pty-snapshot',
  'ephemeral-chat-deltas',
  'paged-chat-list',
  'paged-session-list',
  'chat-subscriptions',
  'backward-chat-pagination',
  'managed-worktree-review',
  'authoritative-ui-commands',
  'legacy-quarantine-maintenance',
  'session-attention',
  'routines',
])
export type ProtocolCapability = z.infer<typeof protocolCapabilitySchema>
const offeredCapabilitySchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/)

export const protocolVersionSchema = z
  .object({
    major: z.number().int().nonnegative(),
    minor: z.number().int().nonnegative(),
  })
  .strict()

export const initializeMessageSchema = z
  .object({
    t: z.literal('initialize'),
    id: requestIdSchema,
    token: installationTokenSchema,
    protocol: protocolVersionSchema,
    client: z.object({ name: z.string().min(1).max(128), version: z.string().min(1).max(128) }).strict(),
    // El servidor acepta IDs futuros y negocia solo su intersección conocida.
    // Si aquí se usara el enum local, añadir una capability minor haría que
    // un daemon anterior rechazara initialize antes de poder negociarla.
    capabilities: z.array(offeredCapabilitySchema).max(32),
  })
  .strict()
export type InitializeMessage = z.infer<typeof initializeMessageSchema>

/** Una línea de shell que se puede dejar escrita: sin saltos ni controles, que la ejecutarían o la cambiarían. */
export const prefillSchema = z
  .string()
  .min(1)
  .max(4_096)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)

const clientCommandSchemas = [
  z.object({ t: z.literal('list') }).strict(),
  z
    .object({
      t: z.literal('create'),
      cwd: pathSchema,
      command: textSchema.nullable(),
      cols: columnSchema,
      rows: rowSchema,
      /** Queda escrito en el prompt, sin Enter. Exige `session-attention`: un daemon anterior rechaza el campo. */
      prefill: prefillSchema.optional(),
      /** Encargo con el que nace el agente de `command`; no se ve en la línea. Exige `session-attention` y 3.9. */
      arranque: z
        .string()
        .min(1)
        .max(MAX_BYTES_ARRANQUE)
        .regex(/^(?:[\n\t]|\P{Cc})+$/u)
        .refine((texto) => new TextEncoder().encode(texto).byteLength <= MAX_BYTES_ARRANQUE)
        .optional(),
      /** Empieza con la línea de fi: es la terminal que abre la ventana al arrancar. Exige 3.10. */
      encabezado: z.literal(true).optional(),
    })
    .strict()
    .refine((value) => value.prefill === undefined || value.command === null, {
      message: 'command y prefill son mutuamente excluyentes',
      path: ['prefill'],
    })
    .refine((value) => value.arranque === undefined || value.command !== null, {
      message: 'arranque solo vale con command',
      path: ['arranque'],
    }),
  z.object({ t: z.literal('attach'), id: sessionIdSchema, cols: columnSchema, rows: rowSchema }).strict(),
  z.object({ t: z.literal('detach'), id: sessionIdSchema }).strict(),
  z.object({ t: z.literal('resize'), id: sessionIdSchema, cols: columnSchema, rows: rowSchema }).strict(),
  z.object({ t: z.literal('rename'), id: sessionIdSchema, name: z.string().max(4_096).nullable() }).strict(),
  z.object({ t: z.literal('clear'), id: sessionIdSchema }).strict(),
  z.object({ t: z.literal('kill'), id: sessionIdSchema }).strict(),
  /** La última línea que ejecutó esa terminal. Exige 3.11. */
  z.object({ t: z.literal('last-command'), id: sessionIdSchema }).strict(),
  z.object({ t: z.literal('attention-seen'), id: sessionIdSchema, seq: z.number().int().nonnegative() }).strict(),
  /** Activa la rutina con esa definición exacta, o la pausa (`huella: null`). Exige `routines`, como las dos siguientes. */
  z
    .object({
      t: z.literal('routine-set'),
      proyecto: rutinaIdSchema,
      rutina: rutinaIdSchema,
      huella: huellaSchema.nullable(),
    })
    .strict(),
  /** Una ejecución ahora, sin activarla. Cuenta para los topes. */
  z
    .object({
      t: z.literal('routine-run'),
      proyecto: rutinaIdSchema,
      rutina: rutinaIdSchema,
      huella: huellaSchema,
    })
    .strict(),
  z.object({ t: z.literal('inbox-seen'), id: entradaIdSchema }).strict(),
  z.object({ t: z.literal('chat-list') }).strict(),
  z.object({ t: z.literal('legacy-quarantine-summary') }).strict(),
  z.object({ t: z.literal('legacy-quarantine-purge') }).strict(),
  z.object({ t: z.literal('runtime-list') }).strict(),
  z
    .object({
      t: z.literal('runtime-probe'),
      runtimeId: runtimeIdSchema.optional(),
      // Ausente conserva la semántica de peers 3.1: managed-safe.
      profile: executionProfileSchema.optional(),
    })
    .strict(),
  z
    .object({
      t: z.literal('chat-create'),
      cwd: pathSchema,
      prompt: textSchema,
      runtimeId: runtimeIdSchema,
      profile: executionProfileSchema,
      trackedChangesConsent: trackedChangesConsentSchema.optional(),
    })
    .strict()
    .refine((value) => value.trackedChangesConsent === undefined || value.profile === 'managed-safe', {
      message: 'trackedChangesConsent solo es válido con managed-safe',
      path: ['trackedChangesConsent'],
    }),
  z.object({ t: z.literal('worktree-source-inspect'), cwd: pathSchema }).strict(),
  z.object({ t: z.literal('worktree-source-init'), cwd: pathSchema }).strict(),
  z.object({ t: z.literal('worktree-diff'), id: sessionIdSchema }).strict(),
  z.object({ t: z.literal('chat-input'), id: sessionIdSchema, texto: textSchema }).strict(),
  z
    .object({
      t: z.literal('chat-abrir'),
      id: sessionIdSchema,
      afterSeq: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).max(MAX_TRANSCRIPT_PAGE_EVENTS).optional(),
    })
    .strict(),
  z
    .object({
      t: z.literal('chat-subscribe'),
      id: sessionIdSchema,
      subscriptionId: subscriptionIdSchema,
      afterSeq: z.number().int().nonnegative().optional(),
      replay: z
        .object({ kind: z.literal('tail') })
        .strict()
        .optional(),
      limit: z.number().int().min(1).max(MAX_TRANSCRIPT_PAGE_EVENTS).optional(),
    })
    .strict()
    .refine((value) => value.replay?.kind !== 'tail' || value.afterSeq === undefined, {
      message: 'tail y afterSeq son mutuamente excluyentes',
    }),
  z
    .object({
      t: z.literal('chat-history-before'),
      id: sessionIdSchema,
      beforeSeq: z.number().int().positive(),
      limit: z.number().int().min(1).max(MAX_TRANSCRIPT_PAGE_EVENTS).optional(),
    })
    .strict(),
  z
    .object({
      t: z.literal('chat-unsubscribe'),
      id: sessionIdSchema,
      subscriptionId: subscriptionIdSchema,
    })
    .strict(),
  z
    .object({
      t: z.literal('chat-aprobar'),
      id: sessionIdSchema,
      aprobacionId: requestIdSchema,
      permitir: z.boolean(),
      razon: textSchema.nullable(),
    })
    .strict(),
  z
    .object({
      t: z.literal('chat-responder'),
      id: sessionIdSchema,
      preguntaId: requestIdSchema,
      respuesta: textSchema,
    })
    .strict(),
  z.object({ t: z.literal('chat-detener'), id: sessionIdSchema }).strict(),
  z.object({ t: z.literal('chat-renombrar'), id: sessionIdSchema, name: z.string().max(4_096).nullable() }).strict(),
  z.object({ t: z.literal('chat-borrar'), id: sessionIdSchema }).strict(),
] as const

export const clientCommandSchema = z.discriminatedUnion('t', clientCommandSchemas)
export type ClientCommand = z.infer<typeof clientCommandSchema>

export const requestMessageSchema = z
  .object({
    t: z.literal('request'),
    id: requestIdSchema,
    command: clientCommandSchema,
  })
  .strict()
export type RequestMessage = z.infer<typeof requestMessageSchema>

export const clientMessageSchema = z.union([initializeMessageSchema, requestMessageSchema])
export type ClientMessage = z.infer<typeof clientMessageSchema>

export const protocolErrorCodeSchema = z.enum([
  'INVALID_MESSAGE',
  'INITIALIZE_REQUIRED',
  'ALREADY_INITIALIZED',
  'VERSION_MISMATCH',
  'AUTHENTICATION_FAILED',
  'DUPLICATE_REQUEST',
  'UNKNOWN_RESOURCE',
  'UNKNOWN_RUNTIME',
  'UNSUPPORTED_CAPABILITY',
  'RUNTIME_UNAVAILABLE',
  'MANAGED_WORKTREE_REQUIRED',
  'NOT_A_GIT_REPOSITORY',
  'WORKTREE_EMPTY_REPOSITORY',
  'WORKTREE_SOURCE_CHANGED',
  'LEGACY_QUARANTINE_PURGE_INCOMPLETE',
  'OVERLOADED',
  'INTERNAL_ERROR',
])
export type ProtocolErrorCode = z.infer<typeof protocolErrorCodeSchema>

const initializedMessageSchema = z
  .object({
    t: z.literal('initialized'),
    id: requestIdSchema,
    protocol: protocolVersionSchema,
    daemon: z.object({ name: z.literal('estacion-daemon'), version: z.string().min(1).max(128) }).strict(),
    capabilities: z.array(protocolCapabilitySchema).max(32),
  })
  .strict()

const responseMessageSchema = z.union([
  z
    .object({
      t: z.literal('response'),
      id: requestIdSchema,
      ok: z.literal(true),
      result: z
        .discriminatedUnion('type', [
          z.object({ type: z.literal('runtime-list'), runtimes: z.array(runtimeDescriptorSchema).max(128) }).strict(),
          z.object({ type: z.literal('runtime-probe'), probes: z.array(runtimeProbeSchema).max(128) }).strict(),
          z.object({ type: z.literal('last-command'), command: prefillSchema.nullable() }).strict(),
          z.object({ type: z.literal('chat-created'), chat: chatInfoSchema }).strict(),
          worktreeSourceInspectionSchema,
          worktreeDiffReviewSchema,
          chatHistoryPageSchema,
          legacyOrphanQuarantineSummaryResultSchema,
        ])
        .optional(),
    })
    .strict(),
  z
    .object({
      t: z.literal('response'),
      id: requestIdSchema,
      ok: z.literal(false),
      error: z
        .object({
          code: protocolErrorCodeSchema,
          message: textSchema,
          retryable: z.boolean(),
        })
        .strict(),
    })
    .strict(),
])

const serverNotificationSchema = z.union([
  z
    .object({ t: z.literal('sessions'), sessions: z.array(sessionInfoSchema).max(MAX_SESSION_LIST_TOTAL_ITEMS) })
    .strict(),
  z
    .object({
      t: z.literal('sessions-page'),
      listId: requestIdSchema,
      page: z.number().int().nonnegative(),
      totalItems: z.number().int().nonnegative().max(MAX_SESSION_LIST_TOTAL_ITEMS),
      hasMore: z.boolean(),
      sessions: z.array(sessionInfoSchema).max(MAX_SESSION_LIST_PAGE_ITEMS),
    })
    .strict(),
  z
    .object({
      t: z.literal('session-list-error'),
      listId: requestIdSchema,
      code: protocolErrorCodeSchema,
      message: textSchema,
      retryable: z.boolean(),
    })
    .strict(),
  z.object({ t: z.literal('attached'), id: sessionIdSchema, snapshot: snapshotSchema }).strict(),
  z
    .object({
      t: z.literal('attached'),
      id: sessionIdSchema,
      snapshot: z.literal(''),
      transfer: z
        .object({
          id: requestIdSchema,
          totalBytes: z.number().int().positive().max(MAX_PTY_SNAPSHOT_BYTES),
          chunks: z.number().int().positive().max(MAX_PTY_SNAPSHOT_CHUNKS),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      t: z.literal('attached-complete'),
      id: sessionIdSchema,
      transferId: requestIdSchema,
      totalBytes: z.number().int().positive().max(MAX_PTY_SNAPSHOT_BYTES),
      chunks: z.number().int().positive().max(MAX_PTY_SNAPSHOT_CHUNKS),
    })
    .strict(),
  // Lista completa, solo para quien negoció `session-attention`.
  z
    .object({
      t: z.literal('session-attention'),
      states: z.array(sessionAttentionSchema).max(MAX_SESSION_ATTENTION_ITEMS),
    })
    .strict(),
  // Todo de una vez, solo para quien negoció `routines`: tras cada `list` y en cada cambio.
  z
    .object({
      t: z.literal('routines'),
      rutinas: z.array(rutinaVistaSchema).max(MAX_RUTINAS_EN_TOTAL),
      bandeja: z.array(entradaSchema).max(MAX_BANDEJA),
    })
    .strict(),
  z.object({ t: z.literal('exit'), id: sessionIdSchema, exitCode: z.number().int() }).strict(),
  z
    .object({
      t: z.literal('error'),
      requestId: requestIdSchema,
      code: protocolErrorCodeSchema,
      message: textSchema,
      retryable: z.boolean(),
    })
    .strict(),
  z.object({ t: z.literal('chats'), chats: z.array(chatInfoSchema).max(10_000) }).strict(),
  z
    .object({
      t: z.literal('chats-page'),
      listId: requestIdSchema,
      page: z.number().int().nonnegative(),
      totalItems: z.number().int().nonnegative().max(MAX_CHAT_LIST_TOTAL_ITEMS),
      hasMore: z.boolean(),
      chats: z.array(chatInfoSchema).max(MAX_CHAT_LIST_PAGE_ITEMS),
    })
    .strict(),
  z
    .object({
      t: z.literal('chat-list-error'),
      listId: requestIdSchema,
      code: protocolErrorCodeSchema,
      message: textSchema,
      retryable: z.boolean(),
    })
    .strict(),
  z
    .object({
      t: z.literal('chat-event'),
      id: sessionIdSchema,
      subscriptionId: subscriptionIdSchema.optional(),
      seq: z.number().int().positive(),
      evento: durableChatEventSchema,
    })
    .strict(),
  z
    .object({
      t: z.literal('chat-delta'),
      id: sessionIdSchema,
      subscriptionId: subscriptionIdSchema.optional(),
      evento: ephemeralChatEventSchema,
    })
    .strict(),
  z
    .object({
      t: z.literal('chat-transcript'),
      id: sessionIdSchema,
      subscriptionId: subscriptionIdSchema.optional(),
      eventos: z.array(durableChatEventSchema).max(MAX_TRANSCRIPT_PAGE_EVENTS),
      secuencias: z.array(z.number().int().positive()).max(MAX_TRANSCRIPT_PAGE_EVENTS),
      nextSeq: z.number().int().nonnegative(),
      hasMore: z.boolean(),
    })
    .strict()
    .refine((value) => value.eventos.length === value.secuencias.length, {
      message: 'eventos y secuencias deben tener la misma longitud',
    }),
  z
    .object({
      t: z.literal('chat-tail'),
      id: sessionIdSchema,
      subscriptionId: subscriptionIdSchema,
      eventos: z.array(durableChatEventSchema).max(MAX_TRANSCRIPT_PAGE_EVENTS),
      secuencias: z.array(z.number().int().positive()).max(MAX_TRANSCRIPT_PAGE_EVENTS),
      throughSeq: z.number().int().nonnegative(),
      hasOlder: z.boolean(),
    })
    .strict()
    .refine((value) => value.eventos.length === value.secuencias.length, {
      message: 'eventos y secuencias deben tener la misma longitud',
    }),
  z
    .object({
      t: z.literal('protocol-error'),
      code: protocolErrorCodeSchema,
      message: textSchema,
      retryable: z.boolean(),
    })
    .strict(),
])

export const serverMessageSchema = z.union([initializedMessageSchema, responseMessageSchema, serverNotificationSchema])
export type ServerMessage = z.infer<typeof serverMessageSchema>
export type ResponseResult = Extract<ServerMessage, { t: 'response'; ok: true }>['result']

export function initializeMessage(
  id: string,
  token: string,
  name = 'estacion-client',
  version = '0.0.0',
): InitializeMessage {
  return {
    t: 'initialize',
    id,
    token,
    protocol: { major: PROTOCOL_MAJOR, minor: PROTOCOL_MINOR },
    client: { name, version },
    capabilities: [
      'request-response',
      'sequenced-chat-replay',
      'binary-pty',
      'agent-runtimes',
      'managed-worktrees',
      'chunked-pty-snapshot',
      'ephemeral-chat-deltas',
      'paged-chat-list',
      'paged-session-list',
      'chat-subscriptions',
      'backward-chat-pagination',
      'managed-worktree-review',
      'authoritative-ui-commands',
      'legacy-quarantine-maintenance',
      'session-attention',
      'routines',
    ],
  }
}

export function requestMessage(id: string, command: ClientCommand): RequestMessage {
  return { t: 'request', id, command }
}

export function parseClientMessage(input: unknown): ClientMessage {
  return clientMessageSchema.parse(input)
}

export function parseServerMessage(input: unknown): ServerMessage {
  return serverMessageSchema.parse(input)
}
