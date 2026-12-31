// Importar el módulo de límites directamente mantiene este validador apto para
// Chromium. El entrypoint raíz también exporta socket-path/frames y arrastraría
// built-ins de Node al bundle del renderer.
import { MAX_SESSION_ATTENTION_ITEMS, sessionAttentionSchema } from '../../../../packages/protocol/src/atencion.js'
import { respuestaSchema, type Rechazo } from '../../../../packages/protocol/src/mesa.js'
import {
  encargarSchema,
  encargoVistaSchema,
  intentoIdSchema,
  intentoVistaSchema,
  MAX_ENCARGOS_GUARDADOS,
  planSchema,
  type IntentoVista,
  type PlanDeIntentos,
} from '../../../../packages/protocol/src/intentos.js'
import { MAX_RUTINAS_EN_TOTAL } from '../../../../packages/protocol/src/proyectos.js'
import {
  entradaIdSchema,
  entradaSchema,
  huellaSchema,
  MAX_BANDEJA,
  rutinaIdSchema,
  rutinaVistaSchema,
} from '../../../../packages/protocol/src/rutinas.js'
import { MAX_PTY_COLUMNS, MAX_PTY_ROWS, MAX_PTY_SNAPSHOT_BYTES } from '../../../../packages/protocol/src/version.js'
import {
  esArranqueGlobal,
  esListaDeAgentes,
  esListaDeAvisos,
  esListaDeProyectos,
  esTema,
  MAX_BYTES_ARRANQUE,
} from './config-tipos.js'
import { esTandaConversaciones, MAX_CONSULTA } from './conversaciones.js'
import { esDictadoConfig, esEventoDictado, esIdDictado } from './dictado.js'
import {
  esCarpetaDeEncargos,
  esEstadoEncargos,
  esFirmaDeEncargo,
  esHuellaDeEncargo,
  esIdDeEncargo,
  esTextoParaGrok,
} from './encargos.js'

const ID_INTERNO = /^[a-f0-9]{16}$/
const CODIGOS_PROTOCOLO = new Set([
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
  'CLIENT_DISCONNECTED',
  'REQUEST_TIMEOUT',
  'REQUEST_OUTCOME_UNKNOWN',
])

export interface EstacionErrorPayload {
  message: string
  code: string | null
  retryable: boolean
}

/** De una respuesta desde la mesa; `null` = escrita. `sin-conexion`: no se sabe si llegó a escribirse. */
export type ResultadoDeRespuesta = Rechazo | 'sin-conexion' | null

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
/** Un comando o un mensaje de error. */
export const MAX_TEXTO_CORTO = 64 * 1024
export const MAX_SNAPSHOT_TERMINAL = MAX_PTY_SNAPSHOT_BYTES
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
    (valor.command === null || (esCadena(valor.command, MAX_TEXTO_CORTO) && !valor.command.includes('\0'))) &&
    esColumnasPty(valor.cols) &&
    esFilasPty(valor.rows) &&
    (valor.prefill === undefined || (valor.command === null && esPrefill(valor.prefill))) &&
    (valor.arranque === undefined || (valor.command !== null && esArranque(valor.arranque))) &&
    (valor.encabezado === undefined || valor.encabezado === true)
  )
}

export const esPlanDeIntentos = (valor: unknown): valor is PlanDeIntentos => planSchema.safeParse(valor).success
export const esIntentoVista = (valor: unknown): valor is IntentoVista => intentoVistaSchema.safeParse(valor).success

const esReferenciaDeRutina = (proyecto: unknown, rutina: unknown): boolean =>
  rutinaIdSchema.safeParse(proyecto).success && rutinaIdSchema.safeParse(rutina).success

/** Valida todos los mensajes que cruzan renderer → main. */
export function validarIpcDesdeRenderer(canal: string, args: readonly unknown[]): boolean {
  switch (canal) {
    case 'estacion:list':
    case 'estacion:accessibility-support-enabled':
    case 'estacion:config-pedir':
    case 'estacion:portapapeles-leer':
    case 'estacion:admite-arranque':
    case 'estacion:admite-mesa':
    case 'estacion:actualizacion-pendiente':
    case 'estacion:actualizacion-terminar':
    case 'estacion:dictado-disponible':
    case 'estacion:grok-disponible':
    case 'estacion:config-abrir':
      return args.length === 0
    case 'estacion:enviar-a-grok':
      return args.length === 1 && esTextoParaGrok(args[0])
    case 'estacion:encargos-mirar':
      return args.length === 1 && (args[0] === null || esIdDeEncargo(args[0]))
    case 'estacion:encargo-copiar':
      return args.length === 2 && esIdDeEncargo(args[0]) && esHuellaDeEncargo(args[1])
    case 'estacion:encargo-visto':
      return args.length === 2 && esIdDeEncargo(args[0]) && esFirmaDeEncargo(args[1])
    case 'estacion:proyecto-anadir':
      return args.length === 2 && esRutaAbsoluta(args[0]) && huellaSchema.safeParse(args[1]).success
    case 'estacion:proyecto-quitar':
      return args.length === 2 && rutinaIdSchema.safeParse(args[0]).success && esCadena(args[1], 1_024)
    case 'estacion:rama-git':
    case 'estacion:proyecto-mirar':
      return args.length === 1 && esRutaAbsoluta(args[0])
    case 'estacion:ultimo-comando':
    case 'estacion:mesa-vistazo':
      return args.length === 1 && esIdInterno(args[0])
    case 'estacion:mesa-responder':
      return args.length === 2 && esIdInterno(args[0]) && respuestaSchema.safeParse(args[1]).success
    case 'estacion:atencion-vista':
      return args.length === 2 && esIdInterno(args[0]) && Number.isSafeInteger(args[1]) && Number(args[1]) >= 0
    case 'estacion:create':
      return args.length === 1 && esCreateOptions(args[0])
    case 'estacion:attach':
    case 'estacion:resize':
      return args.length === 3 && esIdInterno(args[0]) && esColumnasPty(args[1]) && esFilasPty(args[2])
    case 'estacion:detach':
    case 'estacion:kill':
    case 'estacion:clear':
      return args.length === 1 && esIdInterno(args[0])
    case 'estacion:attached-ack':
      return args.length === 2 && esIdInterno(args[0]) && esSecuenciaPty(args[1])
    case 'estacion:output-ack':
      return args.length === 3 && esIdInterno(args[0]) && esSecuenciaPty(args[1]) && esSecuenciaPty(args[2])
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
      return args.length === 2 && esIdInterno(args[0]) && esNombre(args[1])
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
    case 'estacion:conversaciones-buscar':
      return (
        args.length === 3 &&
        Number.isSafeInteger(args[0]) &&
        (args[1] === null || esCadena(args[1], MAX_CONSULTA)) &&
        (args[2] === null || esRutaAbsoluta(args[2]))
      )
    case 'estacion:intentos-plan':
      return args.length === 1 && rutinaIdSchema.safeParse(args[0]).success
    case 'estacion:intentos-empezar': {
      const [proyecto, huella, agentes, encargo] = args
      const pedido = { t: 'attempt-start', proyecto, huella, agentes, encargo }
      return args.length === 4 && encargarSchema.safeParse(pedido).success
    }
    case 'estacion:intento-revisar':
    case 'estacion:intentos-vistos':
      return args.length === 1 && intentoIdSchema.safeParse(args[0]).success
    case 'estacion:intento-descartar':
      return (
        args.length === 2 &&
        intentoIdSchema.safeParse(args[0]).success &&
        intentoVistaSchema.shape.marca.safeParse(args[1]).success
      )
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
    case 'estacion:abrir-url':
      return args.length === 1 && esCadena(args[0], 2048)
    case 'estacion:menu-contextual':
      return args.length === 1 && typeof args[0] === 'boolean'
    case 'estacion:menu-fila':
      return args.length === 1 && esIdInterno(args[0])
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
    (valor.command === null || esCadena(valor.command, 256 * 1024)) &&
    esNumeroFinito(valor.createdAt) &&
    typeof valor.alive === 'boolean' &&
    (valor.exitCode === null || Number.isInteger(valor.exitCode))
  )
}

function tieneClaves(valor: Record<string, unknown>, ...claves: string[]): boolean {
  const presentes = Object.keys(valor)
  return presentes.length === claves.length && claves.every((clave) => Object.hasOwn(valor, clave))
}

function cabeEnJson(valor: unknown, maximo: number): boolean {
  try {
    const json = JSON.stringify(valor)
    return typeof json === 'string' && json.length <= maximo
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
    case 'estacion:intentos':
      // `null`: sin conexión no se sabe.
      return (
        args.length === 1 && (args[0] === null || esListaValida(args[0], MAX_ENCARGOS_GUARDADOS, encargoVistaSchema))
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
        esCadena(args[0].message, MAX_TEXTO_CORTO) &&
        (args[0].code === null || (typeof args[0].code === 'string' && CODIGOS_PROTOCOLO.has(args[0].code))) &&
        typeof args[0].retryable === 'boolean'
      )
    case 'estacion:menu':
      return args.length === 1 && esCadenaVisible(args[0], 512)
    case 'estacion:conversaciones':
      return args.length === 1 && esTandaConversaciones(args[0])
    case 'estacion:encargos':
      return args.length === 1 && esEstadoEncargos(args[0])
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
        esListaDeAgentes(args[0].agentes) &&
        esListaDeProyectos(args[0].proyectos) &&
        esArranqueGlobal(args[0].arranque) &&
        esDictadoConfig(args[0].dictado) &&
        (args[0].encargos === null || esCarpetaDeEncargos(args[0].encargos)) &&
        esListaDeAvisos(args[0].avisos)
      )
    default:
      return false
  }
}
