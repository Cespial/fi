// Importar el módulo de límites directamente mantiene este validador apto para
// Chromium. El entrypoint raíz también exporta socket-path/frames y arrastraría
// built-ins de Node al bundle del renderer.
import { MAX_SESSION_ATTENTION_ITEMS, sessionAttentionSchema } from '../../../../packages/protocol/src/atencion.js'
import { MAX_RUTINAS_EN_TOTAL } from '../../../../packages/protocol/src/proyectos.js'
import {
  entradaIdSchema,
  entradaSchema,
  huellaSchema,
  MAX_BANDEJA,
  rutinaIdSchema,
  rutinaVistaSchema,
} from '../../../../packages/protocol/src/rutinas.js'
import { approvalContextSchema } from '../../../../packages/protocol/src/chat.js'
import { trackedChangesConsentSchema } from '../../../../packages/protocol/src/worktree.js'
import {
  MAX_CHAT_LIST_TOTAL_ITEMS,
  MAX_PTY_COLUMNS,
  MAX_PTY_ROWS,
  MAX_PTY_SNAPSHOT_BYTES,
  MAX_TRANSCRIPT_PAGE_BYTES,
  MAX_TRANSCRIPT_PAGE_EVENTS,
} from '../../../../packages/protocol/src/version.js'
import {
  esArranqueGlobal,
  esListaDeAgentes,
  esListaDeAvisos,
  esListaDeProyectos,
  esTema,
  MAX_BYTES_ARRANQUE,
} from './config-tipos.js'
import { esDictadoConfig, esEventoDictado, esIdDictado } from './dictado.js'

const ID_INTERNO = /^[a-f0-9]{16}$/
const CODIGOS_PROTOCOLO = new Set([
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
  'WORKTREE_SOURCE_CHANGED',
  'WORKTREE_EMPTY_REPOSITORY',
  'OVERLOADED',
  'INTERNAL_ERROR',
  'CLIENT_DISCONNECTED',
  'REQUEST_TIMEOUT',
  'REQUEST_OUTCOME_UNKNOWN',
  'LEGACY_QUARANTINE_PURGE_INCOMPLETE',
])

export interface EstacionErrorPayload {
  message: string
  code: string | null
  retryable: boolean
}

const NOMBRE_ERROR_ESTACION = 'EstacionError'
const PREFIJO_ERROR_ESTACION = '[ESTACION_ERROR_V1'

/**
 * `contextBridge` conserva `Error.message`, pero puede descartar nombre y
 * campos propios al cruzar del mundo aislado al renderer. El prefijo se quita
 * siempre antes de mostrar el mensaje y solo restaura códigos de la allowlist.
 * `code` y `retryable` se mantienen además para callers del mismo realm.
 */
export function crearErrorEstacion(
  payload: EstacionErrorPayload,
): Error & Pick<EstacionErrorPayload, 'code' | 'retryable'> {
  const framed = `${PREFIJO_ERROR_ESTACION}:${payload.code ?? ''}:${payload.retryable ? '1' : '0'}]\n${payload.message}`
  const error = new Error(framed) as Error & Pick<EstacionErrorPayload, 'code' | 'retryable'>
  error.name = `${NOMBRE_ERROR_ESTACION}:${payload.code ?? ''}:${payload.retryable ? '1' : '0'}`
  error.code = payload.code
  error.retryable = payload.retryable
  return error
}

export function leerErrorEstacion(error: unknown): EstacionErrorPayload {
  const rawMessage =
    error instanceof Error
      ? error.message
      : esRegistro(error) && typeof error.message === 'string'
        ? error.message
        : String(error)
  const framed = /^\[ESTACION_ERROR_V1:([A-Z_]*):([01])\]\n([\s\S]*)$/.exec(rawMessage)
  const encodedCode = framed?.[1] ?? ''
  const framedCode = encodedCode !== '' && CODIGOS_PROTOCOLO.has(encodedCode) ? encodedCode : null
  const validFrame = framed !== null && (encodedCode === '' || framedCode !== null)
  const message = validFrame ? (framed[3] ?? '') : rawMessage
  if (!esRegistro(error)) {
    return validFrame
      ? { message, code: framedCode, retryable: framed[2] === '1' }
      : { message, code: null, retryable: false }
  }

  const directCode = typeof error.code === 'string' && CODIGOS_PROTOCOLO.has(error.code) ? error.code : null
  const directRetryable = error.retryable === true
  if (directCode !== null || typeof error.retryable === 'boolean') {
    return { message, code: directCode, retryable: directRetryable }
  }

  if (validFrame) return { message, code: framedCode, retryable: framed[2] === '1' }

  const name = typeof error.name === 'string' ? error.name : ''
  const match = /^EstacionError:([A-Z_]*):([01])$/.exec(name)
  if (match === null) return { message, code: null, retryable: false }
  const nameCode = match[1] ?? ''
  if (nameCode !== '' && !CODIGOS_PROTOCOLO.has(nameCode)) {
    return { message, code: null, retryable: false }
  }
  const code = nameCode === '' ? null : nameCode
  return { message, code, retryable: match[2] === '1' }
}

export function mensajeErrorEstacion(error: unknown): string {
  return leerErrorEstacion(error).message
}

export const MAX_TEXTO_TERMINAL = 1024 * 1024
export const MAX_TEXTO_CHAT = 256 * 1024
export const MAX_RESPUESTA_CHAT = 64 * 1024
export const MAX_SNAPSHOT_TERMINAL = MAX_PTY_SNAPSHOT_BYTES
export const MAX_TRANSCRIPT_CHAT = MAX_TRANSCRIPT_PAGE_BYTES
export const MAX_EVENTOS_TRANSCRIPT_RENDERER = MAX_TRANSCRIPT_PAGE_EVENTS
/** Debe coincidir con MAX_SESSION_LIST_TOTAL_ITEMS del protocolo. */
export const MAX_SESIONES_RENDERER = 10_000
export const MAX_LISTA_SESIONES_RENDERER = 8 * 1024 * 1024
/** Terminales a la vista a la vez que el renderer puede declarar. */
export const MAX_VISIBLES = 8
export const MAX_ORIGENES = 64
/** Carpetas por consulta: las terminales que se reabren de una vez. */
export const MAX_CARPETAS_CONSULTA = 16
/** Debe coincidir con `prefill` en el `create` del protocolo. */
export const MAX_PREFILL = 4_096

function esRegistro(valor: unknown): valor is Record<string, unknown> {
  return typeof valor === 'object' && valor !== null && !Array.isArray(valor)
}

function esCadena(valor: unknown, maximo: number): valor is string {
  return typeof valor === 'string' && valor.length <= maximo
}

function cabeEnUtf8(valor: string, maximo: number): boolean {
  let bytes = 0
  for (let index = 0; index < valor.length; index++) {
    const code = valor.charCodeAt(index)
    if (code <= 0x7f) bytes += 1
    else if (code <= 0x7ff) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < valor.length) {
      const low = valor.charCodeAt(index + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4
        index++
      } else bytes += 3
    } else bytes += 3
    if (bytes > maximo) return false
  }
  return true
}

function esCadenaUtf8(valor: unknown, maximo: number): valor is string {
  return esCadena(valor, maximo) && cabeEnUtf8(valor, maximo)
}

function esCadenaVisible(valor: unknown, maximo: number): valor is string {
  if (!esCadena(valor, maximo)) return false
  for (const caracter of valor) {
    const codigo = caracter.charCodeAt(0)
    if (codigo <= 0x1f || codigo === 0x7f) return false
  }
  return true
}

function esRutaAbsoluta(valor: unknown): valor is string {
  return esCadena(valor, 4096) && valor.startsWith('/') && !valor.includes('\0')
}

/** Ruta de un archivo soltado en la terminal: se escribe en una línea, así que sin saltos ni controles. */
export function esRutaDeArchivo(valor: unknown): valor is string {
  return esRutaAbsoluta(valor) && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(valor)
}

/** Nombre de una rama o commit corto, listo para pintar: ni espacios, ni controles, ni bidireccionales. */
export function esRamaGit(valor: unknown): valor is string {
  // `.invalid` es lo que escribe Git en HEAD cuando la rama está en otra parte (reftable).
  return typeof valor === 'string' && /^[^\p{C}\p{Z}]{1,255}$/u.test(valor) && valor !== '.invalid'
}

function esDimension(valor: unknown): valor is number {
  return Number.isInteger(valor) && Number(valor) >= 1 && Number(valor) <= 1000
}

function esColumnasPty(valor: unknown): valor is number {
  return Number.isInteger(valor) && Number(valor) >= 1 && Number(valor) <= MAX_PTY_COLUMNS
}

function esFilasPty(valor: unknown): valor is number {
  return Number.isInteger(valor) && Number(valor) >= 1 && Number(valor) <= MAX_PTY_ROWS
}

function esIdInterno(valor: unknown): valor is string {
  return typeof valor === 'string' && ID_INTERNO.test(valor)
}

function esIdProveedor(valor: unknown): valor is string {
  return esCadenaVisible(valor, 256) && valor.length > 0
}

function esRuntimeId(valor: unknown): valor is string {
  return typeof valor === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(valor)
}

function esPerfil(valor: unknown): valor is 'managed-safe' | 'native-compat' {
  return valor === 'managed-safe' || valor === 'native-compat'
}

function esNombre(valor: unknown, maximo = 256): valor is string | null {
  return valor === null || esCadenaVisible(valor, maximo)
}

export function esPrefill(valor: unknown): valor is string {
  return esCadena(valor, MAX_PREFILL) && /^[^\p{Cc}\p{Zl}\p{Zp}]+$/u.test(valor)
}

/** Debe coincidir con `arranque` en el `create` del protocolo. */
function esArranque(valor: unknown): valor is string {
  return esCadenaUtf8(valor, MAX_BYTES_ARRANQUE) && /^(?:[\n\t]|\P{Cc})+$/u.test(valor)
}

function esCreateOptions(valor: unknown): boolean {
  if (!esRegistro(valor)) return false
  return (
    esRutaAbsoluta(valor.cwd) &&
    (valor.command === null || (esCadena(valor.command, MAX_RESPUESTA_CHAT) && !valor.command.includes('\0'))) &&
    esColumnasPty(valor.cols) &&
    esFilasPty(valor.rows) &&
    (valor.prefill === undefined || (valor.command === null && esPrefill(valor.prefill))) &&
    (valor.arranque === undefined || (valor.command !== null && esArranque(valor.arranque))) &&
    (valor.encabezado === undefined || valor.encabezado === true)
  )
}

const esReferenciaDeRutina = (proyecto: unknown, rutina: unknown): boolean =>
  rutinaIdSchema.safeParse(proyecto).success && rutinaIdSchema.safeParse(rutina).success

/** Valida todos los mensajes que cruzan renderer → main. */
export function validarIpcDesdeRenderer(canal: string, args: readonly unknown[]): boolean {
  switch (canal) {
    case 'estacion:list':
    case 'estacion:chat-list':
    case 'estacion:runtime-list':
    case 'estacion:legacy-quarantine-summary':
    case 'estacion:legacy-quarantine-purge':
    case 'estacion:accessibility-support-enabled':
    case 'estacion:config-pedir':
    case 'estacion:portapapeles-leer':
    case 'estacion:elegir-directorio':
    case 'estacion:admite-arranque':
    case 'estacion:actualizacion-pendiente':
    case 'estacion:actualizacion-terminar':
    case 'estacion:dictado-disponible':
      return args.length === 0
    case 'estacion:runtime-probe':
      return (
        args.length === 0 ||
        (args.length === 1 && esRuntimeId(args[0])) ||
        (args.length === 2 && (args[0] === null || esRuntimeId(args[0])) && esPerfil(args[1]))
      )
    case 'estacion:worktree-source-inspect':
    case 'estacion:worktree-source-init':
    case 'estacion:rama-git':
      return args.length === 1 && esRutaAbsoluta(args[0])
    case 'estacion:worktree-diff':
    case 'estacion:ultimo-comando':
      return args.length === 1 && esIdInterno(args[0])
    case 'estacion:create':
      return args.length === 1 && esCreateOptions(args[0])
    case 'estacion:attach':
    case 'estacion:resize':
      return args.length === 3 && esIdInterno(args[0]) && esColumnasPty(args[1]) && esFilasPty(args[2])
    case 'estacion:detach':
    case 'estacion:kill':
    case 'estacion:clear':
    case 'estacion:chat-detener':
    case 'estacion:chat-borrar':
      return args.length === 1 && esIdInterno(args[0])
    case 'estacion:attached-ack':
      return args.length === 2 && esIdInterno(args[0]) && esSecuenciaPty(args[1])
    case 'estacion:output-ack':
      return args.length === 3 && esIdInterno(args[0]) && esSecuenciaPty(args[1]) && esSecuenciaPty(args[2])
    case 'estacion:chat-suscribir':
      return (
        args.length === 2 &&
        esIdInterno(args[0]) &&
        (args[1] === null || (Number.isSafeInteger(args[1]) && Number(args[1]) >= 0))
      )
    case 'estacion:chat-history-before':
      return args.length === 2 && esIdInterno(args[0]) && Number.isSafeInteger(args[1]) && Number(args[1]) > 0
    case 'estacion:chat-desuscribir':
      return args.length === 1 && esIdInterno(args[0])
    case 'estacion:input':
      return args.length === 2 && esIdInterno(args[0]) && esCadenaUtf8(args[1], MAX_TEXTO_TERMINAL)
    case 'estacion:input-bytes':
      return (
        args.length === 2 &&
        esIdInterno(args[0]) &&
        args[1] instanceof Uint8Array &&
        args[1].byteLength <= MAX_TEXTO_TERMINAL
      )
    case 'estacion:rename':
    case 'estacion:chat-renombrar':
      return args.length === 2 && esIdInterno(args[0]) && esNombre(args[1])
    case 'estacion:chat-create':
      return (
        (args.length === 4 || args.length === 5) &&
        esRutaAbsoluta(args[0]) &&
        esCadena(args[1], MAX_TEXTO_CHAT) &&
        esRuntimeId(args[2]) &&
        esPerfil(args[3]) &&
        (args.length === 4 || args[4] === null || trackedChangesConsentSchema.safeParse(args[4]).success)
      )
    case 'estacion:chat-input':
      return args.length === 2 && esIdInterno(args[0]) && esCadena(args[1], MAX_TEXTO_CHAT)
    case 'estacion:chat-aprobar':
      return (
        args.length === 4 &&
        esIdInterno(args[0]) &&
        esIdProveedor(args[1]) &&
        typeof args[2] === 'boolean' &&
        (args[3] === null || esCadena(args[3], MAX_RESPUESTA_CHAT))
      )
    case 'estacion:chat-responder':
      return (
        args.length === 3 && esIdInterno(args[0]) && esIdProveedor(args[1]) && esCadena(args[2], MAX_RESPUESTA_CHAT)
      )
    case 'estacion:dictado-empezar':
      return (
        args.length === 3 &&
        esIdDictado(args[0]) &&
        typeof args[1] === 'boolean' &&
        (args[2] === null || esRamaGit(args[2]))
      )
    case 'estacion:dictado-terminar':
    case 'estacion:dictado-cancelar':
      return args.length === 1 && esIdDictado(args[0])
    case 'estacion:rutina-activar':
      return (
        args.length === 3 &&
        esReferenciaDeRutina(args[0], args[1]) &&
        (args[2] === null || huellaSchema.safeParse(args[2]).success)
      )
    case 'estacion:rutina-correr':
      return args.length === 3 && esReferenciaDeRutina(args[0], args[1]) && huellaSchema.safeParse(args[2]).success
    case 'estacion:bandeja-vista':
      return args.length === 1 && entradaIdSchema.safeParse(args[0]).success
    case 'estacion:visibles':
      return args.length === 1 && Array.isArray(args[0]) && args[0].length <= MAX_VISIBLES && args[0].every(esIdInterno)
    case 'estacion:origenes':
      return (
        args.length === 1 &&
        Array.isArray(args[0]) &&
        args[0].length <= MAX_ORIGENES &&
        args[0].every(
          (origen) =>
            esRegistro(origen) &&
            esIdInterno(origen.id) &&
            esRutaAbsoluta(origen.cwd) &&
            esCadena(origen.command, MAX_PREFILL),
        )
      )
    case 'estacion:carpetas-que-existen':
      return (
        args.length === 1 &&
        Array.isArray(args[0]) &&
        args[0].length <= MAX_CARPETAS_CONSULTA &&
        args[0].every(esRutaAbsoluta)
      )
    case 'estacion:notificar':
      return (
        args.length === 3 && esCadenaVisible(args[0], 512) && esCadena(args[1], 4096) && typeof args[2] === 'boolean'
      )
    case 'estacion:abrir-url':
      return args.length === 1 && esCadena(args[0], 2048)
    case 'estacion:menu-contextual':
      return args.length === 1 && typeof args[0] === 'boolean'
    case 'estacion:menu-fila':
      return args.length === 2 && (args[0] === 'chat' || args[0] === 'terminal') && esIdInterno(args[1])
    case 'estacion:portapapeles-escribir':
      return args.length === 1 && esCadenaUtf8(args[0], MAX_TEXTO_TERMINAL)
    default:
      return false
  }
}

function esNumeroFinito(valor: unknown): valor is number {
  return typeof valor === 'number' && Number.isFinite(valor)
}

function esSecuenciaPty(valor: unknown): valor is number {
  return Number.isSafeInteger(valor) && Number(valor) > 0
}

function esSessionInfo(valor: unknown): boolean {
  if (!esRegistro(valor)) return false
  return (
    esIdInterno(valor.id) &&
    esNombre(valor.name, 4096) &&
    esRutaAbsoluta(valor.cwd) &&
    esCadena(valor.title, 4096) &&
    esRutaAbsoluta(valor.liveCwd) &&
    (valor.command === null || esCadena(valor.command, MAX_TEXTO_CHAT)) &&
    esNumeroFinito(valor.createdAt) &&
    typeof valor.alive === 'boolean' &&
    (valor.exitCode === null || Number.isInteger(valor.exitCode))
  )
}

function esChatInfo(valor: unknown): boolean {
  if (!esRegistro(valor)) return false
  const worktreeValido =
    valor.worktree === null ||
    (esRegistro(valor.worktree) &&
      esRutaAbsoluta(valor.worktree.repositoryRoot) &&
      esRutaAbsoluta(valor.worktree.path) &&
      esCadenaVisible(valor.worktree.branch, 4096) &&
      typeof valor.worktree.baseCommit === 'string' &&
      /^[0-9a-f]{40,64}$/.test(valor.worktree.baseCommit) &&
      typeof valor.worktree.includedTrackedChanges === 'boolean')
  return (
    esIdInterno(valor.id) &&
    esRuntimeId(valor.runtimeId) &&
    esPerfil(valor.profile) &&
    esRutaAbsoluta(valor.sourceCwd) &&
    esRutaAbsoluta(valor.cwd) &&
    worktreeValido &&
    esCadena(valor.titulo, 4096) &&
    esNombre(valor.name, 4096) &&
    esCadena(valor.ultimoMensaje, MAX_TEXTO_CHAT) &&
    (valor.estado === 'working' || valor.estado === 'needs-approval' || valor.estado === 'waiting') &&
    esNumeroFinito(valor.createdAt) &&
    esNumeroFinito(valor.ultimaActividad) &&
    (valor.sessionId === null || esIdProveedor(valor.sessionId))
  )
}

function tieneClaves(valor: Record<string, unknown>, ...claves: string[]): boolean {
  const presentes = Object.keys(valor)
  return presentes.length === claves.length && claves.every((clave) => Object.hasOwn(valor, clave))
}

function esTextoEvento(valor: unknown): valor is string {
  return esCadena(valor, MAX_TEXTO_CHAT)
}

function esContextoAprobacion(valor: unknown): boolean {
  return approvalContextSchema.safeParse(valor).success
}

function esEventoChat(valor: unknown): boolean {
  if (!esRegistro(valor) || typeof valor.t !== 'string') return false
  switch (valor.t) {
    case 'sesion-agente':
      return tieneClaves(valor, 't', 'sessionId') && esIdProveedor(valor.sessionId)
    case 'turno-usuario':
    case 'texto-final':
    case 'pensamiento':
      return tieneClaves(valor, 't', 'texto') && esTextoEvento(valor.texto)
    case 'texto-parcial':
      return tieneClaves(valor, 't', 'delta') && esTextoEvento(valor.delta)
    case 'uso-herramienta':
      return (
        tieneClaves(valor, 't', 'id', 'nombre', 'resumen', 'detalle') &&
        esIdProveedor(valor.id) &&
        esTextoEvento(valor.nombre) &&
        esTextoEvento(valor.resumen) &&
        esTextoEvento(valor.detalle)
      )
    case 'resultado-herramienta':
      return (
        tieneClaves(valor, 't', 'id', 'estado', 'razon', 'resumen', 'detalle') &&
        esIdProveedor(valor.id) &&
        typeof valor.estado === 'string' &&
        ['ok', 'fallo', 'denegado', 'timeout', 'respondido'].includes(valor.estado) &&
        (valor.razon === null || esTextoEvento(valor.razon)) &&
        esTextoEvento(valor.resumen) &&
        esTextoEvento(valor.detalle)
      )
    case 'pide-aprobacion':
      return (
        tieneClaves(valor, 't', 'id', 'herramientaId', 'titulo', 'descripcion', 'detalle', 'contexto', 'alcance') &&
        esIdProveedor(valor.id) &&
        esIdProveedor(valor.herramientaId) &&
        esTextoEvento(valor.titulo) &&
        esTextoEvento(valor.descripcion) &&
        esTextoEvento(valor.detalle) &&
        esContextoAprobacion(valor.contexto) &&
        typeof valor.alcance === 'string' &&
        ['once', 'turn', 'session'].includes(valor.alcance)
      )
    case 'pide-respuesta':
      return (
        tieneClaves(valor, 't', 'id', 'pregunta', 'opciones', 'secreta') &&
        esIdProveedor(valor.id) &&
        esTextoEvento(valor.pregunta) &&
        Array.isArray(valor.opciones) &&
        valor.opciones.length <= 100 &&
        valor.opciones.every(esTextoEvento) &&
        typeof valor.secreta === 'boolean'
      )
    case 'solicitud-resuelta':
      return (
        tieneClaves(valor, 't', 'id', 'resultado') &&
        esIdProveedor(valor.id) &&
        typeof valor.resultado === 'string' &&
        ['aprobada', 'denegada', 'respondida', 'cancelada'].includes(valor.resultado)
      )
    case 'uso-tokens':
      return (
        tieneClaves(valor, 't', 'totales', 'ventana') &&
        Number.isSafeInteger(valor.totales) &&
        Number(valor.totales) >= 0 &&
        Number.isSafeInteger(valor.ventana) &&
        Number(valor.ventana) >= 0
      )
    case 'turno-completo':
      return (
        tieneClaves(valor, 't', 'costoUsd') &&
        (valor.costoUsd === null || (esNumeroFinito(valor.costoUsd) && valor.costoUsd >= 0))
      )
    case 'error':
      return tieneClaves(valor, 't', 'mensaje') && esTextoEvento(valor.mensaje)
    default:
      return false
  }
}

function esEventoStreaming(valor: unknown): boolean {
  return esRegistro(valor) && (valor.t === 'texto-parcial' || valor.t === 'pensamiento')
}

function cabeEnJson(valor: unknown, maximo: number): boolean {
  try {
    const json = JSON.stringify(valor)
    return typeof json === 'string' && json.length <= maximo
  } catch {
    return false
  }
}

function cabeEnJsonUtf8(valor: unknown, maximo: number): boolean {
  try {
    const json = JSON.stringify(valor)
    return typeof json === 'string' && cabeEnUtf8(json, maximo)
  } catch {
    return false
  }
}

function esListaValida(
  valor: unknown,
  maximo: number,
  esquema: { safeParse: (elemento: unknown) => { success: boolean } },
): boolean {
  return (
    Array.isArray(valor) && valor.length <= maximo && valor.every((elemento) => esquema.safeParse(elemento).success)
  )
}

/** Valida mensajes main → renderer antes y después del context bridge. */
export function validarIpcHaciaRenderer(canal: string, args: readonly unknown[]): boolean {
  switch (canal) {
    case 'estacion:sessions':
      return (
        args.length === 1 &&
        Array.isArray(args[0]) &&
        args[0].length <= MAX_SESIONES_RENDERER &&
        args[0].every(esSessionInfo) &&
        cabeEnJson(args[0], MAX_LISTA_SESIONES_RENDERER)
      )
    case 'estacion:atencion':
      // `null`: el daemon no negoció `session-attention`.
      return (
        args.length === 1 &&
        (args[0] === null ||
          (Array.isArray(args[0]) &&
            args[0].length <= MAX_SESSION_ATTENTION_ITEMS &&
            args[0].every((estado) => sessionAttentionSchema.safeParse(estado).success)))
      )
    case 'estacion:rutinas':
      // `null`: sin conexión no se sabe.
      return (
        args.length === 1 &&
        (args[0] === null ||
          (esRegistro(args[0]) &&
            tieneClaves(args[0], 'rutinas', 'bandeja') &&
            esListaValida(args[0].rutinas, MAX_RUTINAS_EN_TOTAL, rutinaVistaSchema) &&
            esListaValida(args[0].bandeja, MAX_BANDEJA, entradaSchema)))
      )
    case 'estacion:attached':
      return (
        args.length === 3 &&
        esIdInterno(args[0]) &&
        esCadena(args[1], MAX_SNAPSHOT_TERMINAL) &&
        cabeEnUtf8(args[1], MAX_SNAPSHOT_TERMINAL) &&
        esSecuenciaPty(args[2])
      )
    case 'estacion:output':
      return (
        args.length === 4 &&
        esIdInterno(args[0]) &&
        esSecuenciaPty(args[1]) &&
        esSecuenciaPty(args[2]) &&
        args[3] instanceof Uint8Array &&
        args[3].byteLength <= MAX_TEXTO_TERMINAL
      )
    case 'estacion:pty-resync':
      return args.length === 2 && esIdInterno(args[0]) && esCadenaVisible(args[1], 512)
    case 'estacion:status':
      return args.length === 1 && (args[0] === 'connected' || args[0] === 'disconnected')
    case 'estacion:accessibility-support-changed':
      return args.length === 1 && typeof args[0] === 'boolean'
    case 'estacion:error':
      return (
        args.length === 1 &&
        esRegistro(args[0]) &&
        tieneClaves(args[0], 'message', 'code', 'retryable') &&
        esCadena(args[0].message, MAX_RESPUESTA_CHAT) &&
        (args[0].code === null || (typeof args[0].code === 'string' && CODIGOS_PROTOCOLO.has(args[0].code))) &&
        typeof args[0].retryable === 'boolean'
      )
    case 'estacion:chats':
      return (
        args.length === 1 &&
        Array.isArray(args[0]) &&
        args[0].length <= MAX_CHAT_LIST_TOTAL_ITEMS &&
        args[0].every(esChatInfo)
      )
    case 'estacion:chat-event':
      return (
        args.length === 3 &&
        esIdInterno(args[0]) &&
        esEventoChat(args[1]) &&
        (args[2] === null
          ? esEventoStreaming(args[1])
          : Number.isSafeInteger(args[2]) && Number(args[2]) > 0 && !esEventoStreaming(args[1])) &&
        cabeEnJsonUtf8(args[1], MAX_TEXTO_CHAT)
      )
    case 'estacion:chat-transcript':
      return (
        args.length === 5 &&
        esIdInterno(args[0]) &&
        Array.isArray(args[1]) &&
        args[1].length <= MAX_EVENTOS_TRANSCRIPT_RENDERER &&
        args[1].every((evento) => esEventoChat(evento) && !esEventoStreaming(evento)) &&
        cabeEnJsonUtf8(args, MAX_TRANSCRIPT_CHAT) &&
        Number.isSafeInteger(args[2]) &&
        Number(args[2]) >= 0 &&
        Number.isSafeInteger(args[3]) &&
        Number(args[3]) >= Number(args[2]) &&
        typeof args[4] === 'boolean'
      )
    case 'estacion:chat-transcript-error':
      return args.length === 2 && esIdInterno(args[0]) && esCadena(args[1], MAX_RESPUESTA_CHAT)
    case 'estacion:menu':
      return args.length === 1 && esCadenaVisible(args[0], 512)
    case 'estacion:dictado':
      return args.length === 1 && esEventoDictado(args[0])
    case 'estacion:config':
      return (
        args.length === 1 &&
        esRegistro(args[0]) &&
        esCadenaVisible(args[0].fontFamily, 1024) &&
        esDimension(args[0].fontSize) &&
        typeof args[0].copiarAlSeleccionar === 'boolean' &&
        esTema(args[0].tema) &&
        typeof args[0].color === 'boolean' &&
        typeof args[0].chatPropio === 'boolean' &&
        esListaDeAgentes(args[0].agentes) &&
        esListaDeProyectos(args[0].proyectos) &&
        esArranqueGlobal(args[0].arranque) &&
        esDictadoConfig(args[0].dictado) &&
        esListaDeAvisos(args[0].avisos)
      )
    default:
      return false
  }
}
