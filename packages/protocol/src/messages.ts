import { z } from 'zod'
import { MAX_SESSION_ATTENTION_ITEMS, sessionAttentionSchema } from './atencion.js'
import { MAX_BYTES_ARRANQUE, MAX_RUTINAS_EN_TOTAL } from './proyectos.js'
import {
  encargarSchema,
  encargoVistaSchema,
  intentoIdSchema,
  intentoVistaSchema,
  MAX_ENCARGOS_GUARDADOS,
  planSchema,
} from './intentos.js'
import {
  entradaIdSchema,
  entradaSchema,
  huellaSchema,
  MAX_BANDEJA,
  rutinaIdSchema,
  rutinaVistaSchema,
} from './rutinas.js'
import { rechazoSchema, respuestaSchema, vistazoSchema } from './mesa.js'
import {
  MAX_CONTROL_BODY_LENGTH,
  MAX_SESSION_LIST_PAGE_ITEMS,
  MAX_SESSION_LIST_TOTAL_ITEMS,
  MAX_SESSION_METADATA_LENGTH,
  MAX_PTY_SNAPSHOT_BYTES,
  MAX_PTY_SNAPSHOT_CHUNKS,
  MAX_PTY_COLUMNS,
  MAX_PTY_ROWS,
  PROTOCOL_MAJOR,
  PROTOCOL_MINOR,
  SESSION_ID_LENGTH,
} from './version.js'

const sessionIdSchema = z
  .string()
  .length(SESSION_ID_LENGTH)
  .regex(/^[0-9a-f]+$/)
const requestIdSchema = z.string().min(1).max(128)
export const installationTokenSchema = z.string().regex(/^[0-9a-f]{64}$/)
const pathSchema = z.string().min(1).max(MAX_SESSION_METADATA_LENGTH)
const textSchema = z.string().max(256 * 1024)
const snapshotSchema = z.string().max(MAX_CONTROL_BODY_LENGTH - 1024)
const columnSchema = z.number().int().min(1).max(MAX_PTY_COLUMNS)
const rowSchema = z.number().int().min(1).max(MAX_PTY_ROWS)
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

export const protocolCapabilitySchema = z.enum([
  'request-response',
  // Sin uso desde 3.14: un cliente anterior no conecta si el daemon no la negocia.
  'sequenced-chat-replay',
  'binary-pty',
  'chunked-pty-snapshot',
  'paged-session-list',
  'authoritative-ui-commands',
  'session-attention',
  'routines',
  'attempts',
  'desk',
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
  /** Las últimas líneas de una terminal, sin engancharse. Exige `desk`, como la siguiente. */
  z.object({ t: z.literal('peek'), id: sessionIdSchema }).strict(),
  /** Escribe a un agente y lo envía, si su atención sigue siendo la que se veía. Nunca a uno que te necesita. */
  respuestaSchema.extend({ t: z.literal('reply'), id: sessionIdSchema }),
  /** Lo que se haría con un encargo en ese proyecto. Exige `attempts`, como las cuatro siguientes. */
  z.object({ t: z.literal('attempt-plan'), proyecto: rutinaIdSchema }).strict(),
  encargarSchema,
  /** Guarda en su rama lo que haya en su carpeta y lo vuelve a contar. */
  z.object({ t: z.literal('attempt-review'), id: intentoIdSchema }).strict(),
  /** Borra su copia, si `marca` sigue siendo la de lo último que se vio; `null` = se sabe que no se pudo medir. */
  z
    .object({
      t: z.literal('attempt-discard'),
      id: intentoIdSchema,
      marca: intentoVistaSchema.shape.marca,
    })
    .strict(),
  z.object({ t: z.literal('attempt-seen'), encargo: intentoIdSchema }).strict(),
  /** Lo manda un cliente anterior a 3.14, que espera un `chats`. */
  z.object({ t: z.literal('chat-list') }).strict(),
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
  'UNSUPPORTED_CAPABILITY',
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
          z.object({ type: z.literal('last-command'), command: prefillSchema.nullable() }).strict(),
          vistazoSchema,
          /** `rechazo: null` = se escribió. */
          z.object({ type: z.literal('reply'), rechazo: rechazoSchema.nullable() }).strict(),
          z.object({ type: z.literal('attempt-plan'), plan: planSchema }).strict(),
          z.object({ type: z.literal('attempt-review'), intento: intentoVistaSchema }).strict(),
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
  // Todos, solo para quien negoció `attempts`: tras cada `list` y en cada cambio.
  z.object({ t: z.literal('attempts'), encargos: z.array(encargoVistaSchema).max(MAX_ENCARGOS_GUARDADOS) }).strict(),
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
  // Del chat que hubo hasta 3.13: un daemon de entonces las difunde sin que se las pidan. No se leen.
  z.looseObject({ t: z.enum(['chats', 'chats-page', 'chat-list-error']) }),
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
      'binary-pty',
      'chunked-pty-snapshot',
      'paged-session-list',
      'authoritative-ui-commands',
      'session-attention',
      'routines',
      'attempts',
      'desk',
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
