import { z } from 'zod'
import { MAX_SESSION_METADATA_LENGTH, SESSION_ID_LENGTH } from './version.js'

/** Tope de estados en una notificación `session-attention`. */
export const MAX_SESSION_ATTENTION_ITEMS = 512

export const sessionAttentionSchema = z
  .object({
    id: z
      .string()
      .length(SESSION_ID_LENGTH)
      .regex(/^[0-9a-f]+$/),
    /** unknown: fi no ha visto ninguna señal. idle: prompt del shell o agente con hooks esperando. */
    state: z.enum(['unknown', 'idle', 'busy', 'needs-you', 'done']),
    /** De dónde sale `state`. hook = cierto; mark (OSC 133) y sequence (OSC 7501, BEL, OSC 9/777/9;4) = dicho por el PTY. */
    source: z.enum(['none', 'hook', 'mark', 'sequence']),
    /** `auth`, desde 3.12: el daemon la cambia por `waiting` para un cliente anterior. */
    reason: z
      .enum(['permission', 'question', 'auth', 'waiting', 'bell', 'turn', 'command', 'error', 'loop-ok', 'loop-failed'])
      .nullable(),
    /** Solo con reason `command`; `null` si no se supo. */
    exitCode: z.number().int().min(0).max(255).nullable(),
    /** ms epoch de la última transición. */
    since: z.number().int().nonnegative(),
    /** Sube en cada transición. */
    seq: z.number().int().nonnegative(),
    seen: z.boolean(),
    /** Solo con hooks de Claude activos. `configDir` = CLAUDE_CONFIG_DIR del proceso, si lo había. */
    agentSession: z
      .object({ ref: z.string().uuid(), configDir: z.string().min(1).max(MAX_SESSION_METADATA_LENGTH).nullable() })
      .strict()
      .nullable(),
  })
  .strict()
export type SessionAttention = z.infer<typeof sessionAttentionSchema>

/**
 * Eventos que llegan al socket de señales del daemon: los escriben `fi-senal`
 * (hooks de Claude) y `fi-bucle`. No viajan por el protocolo cliente-daemon.
 */
export const EVENTOS_SENAL = [
  'inicio',
  'prompt',
  'permiso',
  'pregunta',
  'inactivo',
  'fin',
  'fallo',
  'salida',
  'bucle-vuelta',
  'bucle-ok',
  'bucle-fallo',
] as const
export type EventoSenal = (typeof EVENTOS_SENAL)[number]

/** Línea v1 de quien no aporta sesión de agente: `1 <sesión> <token> <evento> - -`. */
export function lineaDeSenal(sesion: string, token: string, evento: EventoSenal): string {
  return `1 ${sesion} ${token} ${evento} - -\n`
}
