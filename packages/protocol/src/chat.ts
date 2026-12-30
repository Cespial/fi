import { z } from 'zod'
import { MAX_INLINE_TOOL_PAYLOAD_LENGTH, MAX_TRANSCRIPT_PAGE_EVENTS } from './version.js'
import { executionProfileSchema, managedWorktreeBindingSchema } from './runtime.js'

/** Ciclo de vida de una herramienta, más rico que un booleano (práctica vibe-kanban). */
export const estadoHerramientaSchema = z.enum(['ok', 'fallo', 'denegado', 'timeout', 'respondido'])
export type EstadoHerramienta = z.infer<typeof estadoHerramientaSchema>

/** Lo que la sidebar pinta como punto de color. */
export const estadoChatSchema = z.enum(['working', 'needs-approval', 'waiting'])
export type EstadoChat = z.infer<typeof estadoChatSchema>

const textoCorto = z.string().max(MAX_INLINE_TOOL_PAYLOAD_LENGTH)
const id = z.string().min(1).max(128)
export const approvalScopeSchema = z.enum(['once', 'turn', 'session'])
export type ApprovalScope = z.infer<typeof approvalScopeSchema>

export const approvalClassificationSchema = z.enum([
  'command-execution',
  'filesystem-read',
  'filesystem-write',
  'network-access',
  'permission-escalation',
  'external-tool',
  'unknown',
])
export type ApprovalClassification = z.infer<typeof approvalClassificationSchema>

export const approvalEnvironmentActionSchema = z.enum(['set', 'unset', 'append', 'prepend', 'unknown'])
export type ApprovalEnvironmentAction = z.infer<typeof approvalEnvironmentActionSchema>

const MAX_APPROVAL_CONTEXT_ITEMS = 128
const approvalEnvironmentChangeSchema = z
  .object({
    /** Solo el nombre: el protocolo no admite el valor de una variable. */
    nombre: z.string().min(1).max(1_024),
    accion: approvalEnvironmentActionSchema,
  })
  .strict()

/**
 * Contexto portable que el usuario revisa antes de un efecto. `null` significa
 * que el provider no expuso ese campo; un array vacío significa que sí informó
 * que no había elementos. Esta distinción impide presentar inferencias como
 * hechos.
 */
export const approvalContextSchema = z
  .object({
    clasificacion: approvalClassificationSchema,
    herramienta: z.string().min(1).max(8_192),
    cwd: textoCorto.nullable(),
    comando: textoCorto.nullable(),
    diff: textoCorto.nullable(),
    rutas: z.array(textoCorto).max(MAX_APPROVAL_CONTEXT_ITEMS).nullable(),
    dominios: z.array(z.string().min(1).max(8_192)).max(MAX_APPROVAL_CONTEXT_ITEMS).nullable(),
    cambiosEntorno: z.array(approvalEnvironmentChangeSchema).max(MAX_APPROVAL_CONTEXT_ITEMS).nullable(),
    reglaAplicada: textoCorto.nullable(),
  })
  .strict()
  .superRefine((context, issue) => {
    if (new TextEncoder().encode(JSON.stringify(context)).byteLength > MAX_INLINE_TOOL_PAYLOAD_LENGTH) {
      issue.addIssue({
        code: 'custom',
        message: 'contexto de aprobación mayor a 256 KiB',
      })
    }
  })
export type ApprovalContext = z.infer<typeof approvalContextSchema>

/** Contexto explícito para importar transcript legacy, nunca para adapters nuevos. */
export function unknownApprovalContext(herramienta = 'no informado'): ApprovalContext {
  return {
    clasificacion: 'unknown',
    herramienta,
    cwd: null,
    comando: null,
    diff: null,
    rutas: null,
    dominios: null,
    cambiosEntorno: null,
    reglaAplicada: null,
  }
}

/** Solo una vista previa viaja en cada actualización de la sidebar. */
export const MAX_CHAT_PREVIEW_LENGTH = 512

/**
 * Acota vistas previas sin dejar un surrogate UTF-16 huérfano. Se mantiene
 * aquí, junto al schema, para que migraciones, daemon y UI apliquen exactamente
 * el mismo contrato.
 */
export function truncateChatPreview(text: string, maximum = MAX_CHAT_PREVIEW_LENGTH): string {
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw new Error('límite de vista previa inválido')
  if (text.length <= maximum) return text
  let end = maximum - 1
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end--
  return `${text.slice(0, end)}…`
}

const partialTextEventSchema = z.object({ t: z.literal('texto-parcial'), delta: textoCorto }).strict()
const thoughtEventSchema = z.object({ t: z.literal('pensamiento'), texto: textoCorto }).strict()

const durableChatEventOptions = [
  /** El SDK reportó su session_id: con él se encadenan los turnos por `resume`. */
  z.object({ t: z.literal('sesion-agente'), sessionId: id }).strict(),
  z.object({ t: z.literal('turno-usuario'), texto: textoCorto }).strict(),
  z.object({ t: z.literal('texto-final'), texto: textoCorto }).strict(),
  z
    .object({
      t: z.literal('uso-herramienta'),
      id,
      nombre: textoCorto,
      resumen: textoCorto,
      detalle: textoCorto,
    })
    .strict(),
  z
    .object({
      t: z.literal('resultado-herramienta'),
      id,
      estado: estadoHerramientaSchema,
      razon: textoCorto.nullable(),
      resumen: textoCorto,
      detalle: textoCorto,
    })
    .strict(),
  z
    .object({
      t: z.literal('pide-aprobacion'),
      id,
      herramientaId: id,
      titulo: textoCorto,
      descripcion: textoCorto,
      detalle: textoCorto,
      contexto: approvalContextSchema,
      /** Alcance exacto que el runtime aplicará si el usuario acepta. */
      alcance: approvalScopeSchema.default('once'),
    })
    .strict(),
  z
    .object({
      t: z.literal('pide-respuesta'),
      id,
      pregunta: textoCorto,
      opciones: z.array(textoCorto).max(100),
      secreta: z.boolean().default(false),
    })
    .strict(),
  z
    .object({
      t: z.literal('solicitud-resuelta'),
      id,
      resultado: z.enum(['aprobada', 'denegada', 'respondida', 'cancelada']),
    })
    .strict(),
  z
    .object({
      t: z.literal('uso-tokens'),
      totales: z.number().int().nonnegative(),
      ventana: z.number().int().nonnegative(),
    })
    .strict(),
  z.object({ t: z.literal('turno-completo'), costoUsd: z.number().nonnegative().nullable() }).strict(),
  z.object({ t: z.literal('error'), mensaje: textoCorto }).strict(),
] as const

/** Deltas solo live: nunca aparecen en SQLite, replay ni un `seq` durable. */
export const ephemeralChatEventSchema = z.discriminatedUnion('t', [partialTextEventSchema, thoughtEventSchema])
export type EphemeralChatEvent = z.infer<typeof ephemeralChatEventSchema>

export const durableChatEventSchema = z.discriminatedUnion('t', durableChatEventOptions)
export type DurableChatEvent = z.infer<typeof durableChatEventSchema>

export const chatEventSchema = z.discriminatedUnion('t', [
  ...durableChatEventOptions,
  partialTextEventSchema,
  thoughtEventSchema,
])
export type ChatEvent = z.infer<typeof chatEventSchema>

export const chatInfoSchema = z
  .object({
    id: z.string().regex(/^[0-9a-f]{16}$/),
    runtimeId: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9][a-z0-9-]*$/),
    profile: executionProfileSchema,
    /** Checkout/directorio elegido por el usuario antes de aislar el turno. */
    sourceCwd: z.string().min(1).max(32_768),
    /** Directorio efectivo del runtime: worktree gestionado o sourceCwd. */
    cwd: z.string().min(1).max(32_768),
    worktree: managedWorktreeBindingSchema.nullable(),
    /** Derivado del primer prompt; `name` lo pisa cuando el usuario renombra. */
    titulo: z.string().max(4_096),
    name: z.string().max(4_096).nullable(),
    ultimoMensaje: z.string().max(MAX_CHAT_PREVIEW_LENGTH),
    estado: estadoChatSchema,
    createdAt: z.number().int().nonnegative(),
    ultimaActividad: z.number().int().nonnegative(),
    /** session_id del SDK; null hasta que llegue el primer `sesion-agente`. */
    sessionId: id.nullable(),
  })
  .strict()
export type ChatInfo = z.infer<typeof chatInfoSchema>

export const chatHistoryPageSchema = z
  .object({
    type: z.literal('chat-history-page'),
    id: z.string().regex(/^[0-9a-f]{16}$/),
    beforeSeq: z.number().int().positive(),
    eventos: z.array(durableChatEventSchema).max(MAX_TRANSCRIPT_PAGE_EVENTS),
    secuencias: z.array(z.number().int().positive()).max(MAX_TRANSCRIPT_PAGE_EVENTS),
    hasOlder: z.boolean(),
  })
  .strict()
  .refine((value) => value.eventos.length === value.secuencias.length, {
    message: 'eventos y secuencias deben tener la misma longitud',
  })
export type ChatHistoryPage = z.infer<typeof chatHistoryPageSchema>

export function esEventoDeTexto(evento: ChatEvent): boolean {
  return evento.t === 'texto-final' || evento.t === 'texto-parcial'
}
