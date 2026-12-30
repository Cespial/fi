import type { ApprovalContext, ChatEvent } from '@estacion/protocol'
import type { ExecutionProfile, ManagedFilesystemAccess } from './execution-policy.js'

/** Lo que el agente pide autorizar; `esPregunta` separa permisos de preguntas. */
export interface PeticionAprobacion {
  id: string
  herramientaId: string
  nombre: string
  titulo: string
  descripcion: string
  detalle: string
  /** Evidencia estructurada que AgentHost persistirá antes del efecto. */
  contexto: ApprovalContext
  esPregunta: boolean
  opciones: string[]
  respuestaSecreta?: boolean
  /** Semántica efectiva del provider; nunca puede diferir del texto mostrado. */
  alcance?: 'once' | 'turn' | 'session'
  /**
   * Motivo por el que `contexto.comando` no refleja lo que se ejecutaría. Lo
   * informa el adapter que ya redactó el texto; el host deniega sin consultar.
   */
  comandoNoMostrable?: string
}

export type RespuestaAprobacion =
  /** `entradaActualizada` viaja al SDK como updatedInput: así la respuesta del usuario llega al agente. */
  | { permitir: true; entradaActualizada?: Record<string, unknown>; esRespuesta?: false }
  | { permitir: false; razon: string; esRespuesta?: false }
  /** Una respuesta ejecuta AskUserQuestion; no es una denegación disfrazada. */
  | { permitir: true; respuesta: string; esRespuesta: true }

export interface TurnoOpciones {
  prompt: string
  cwd: string
  /** session_id del turno anterior, o null en el primer turno. */
  resume: string | null
  env: Record<string, string>
  /** managed-safe es el default; native-compat requiere opt-in visible. */
  profile?: ExecutionProfile
  /** Acceso adicional derivado y revalidado por AgentHost, nunca por el provider. */
  managedFilesystem?: ManagedFilesystemAccess
  abort: AbortSignal
  /** Resuelve solo cuando el usuario responde. Nunca por timeout. */
  pedirAprobacion: (peticion: PeticionAprobacion) => Promise<RespuestaAprobacion>
}

/** Contrato que aísla al agente: Codex (v2) implementa esto mismo. */
export interface AgentAdapter {
  ejecutarTurno(opciones: TurnoOpciones): AsyncIterable<ChatEvent>
}
