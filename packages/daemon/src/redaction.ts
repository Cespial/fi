import type { AgentPayload, ChatEvent } from '@estacion/protocol'

const REDACTED = '[REDACTADO POR ESTACIÓN]'
const MAX_LONG_TEXT_BYTES = 192 * 1024
const MAX_SHORT_TEXT_BYTES = 8 * 1024
const MAX_OPTION_BYTES = 2 * 1024
const MIN_ENV_SECRET_BYTES = 8
const MAX_AGENT_PAYLOAD_BYTES = 256 * 1024
const MAX_AGENT_PAYLOAD_DEPTH = 24
const MAX_AGENT_PAYLOAD_NODES = 4_096
const MAX_AGENT_COLLECTION_ITEMS = 256

const COMMON_ENV_VALUES = new Set([
  'default',
  'development',
  'disabled',
  'enabled',
  'external',
  'false',
  'internal',
  'local',
  'localhost',
  'none',
  'null',
  'optional',
  'production',
  'required',
  'test',
  'testing',
  'true',
  'undefined',
])

const SENSITIVE_ENV_SEGMENT =
  /(?:^|[_-])(?:token|key|secret|password|passwd|cookie|credentials?|auth|authorization|private)(?:$|[_-])/i
const SENSITIVE_ENV_COMPOUND = /(?:api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|session[_-]?cookie)$/i
const DATABASE_URL_KEY = /^(?:(?:[a-z0-9]+[_-])*)?(?:database|db)[_-]?(?:url|uri)$/i
const ASSIGNMENT_PATTERN =
  /(?<![a-z0-9_-])(["']?)([a-z_][a-z0-9_-]{0,255})\1(\s*[:=]\s*)("(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'|(?:\[REDACTADO POR ESTACIÓN\]|[^\s,;\]}])+)/gi
const URL_CREDENTIAL_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)[^/?#\s@]+@/gi

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/gi,
    REDACTED,
  ],
  [/\b(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/gi, REDACTED],
  [/(\bBearer\s+)[a-z0-9._~+/=-]{12,}/gi, `$1${REDACTED}`],
]

function hasUrlCredentials(value: string): boolean {
  try {
    const url = new URL(value)
    return url.username !== '' || url.password !== ''
  } catch {
    return false
  }
}

function isSensitiveEnvironmentEntry(name: string, value: string): boolean {
  if (Buffer.byteLength(value, 'utf8') < MIN_ENV_SECRET_BYTES) return false
  if (COMMON_ENV_VALUES.has(value.trim().toLowerCase())) return false
  return (
    SENSITIVE_ENV_SEGMENT.test(name) ||
    SENSITIVE_ENV_COMPOUND.test(name) ||
    DATABASE_URL_KEY.test(name) ||
    hasUrlCredentials(value)
  )
}

function isSensitiveAssignmentKey(name: string): boolean {
  return SENSITIVE_ENV_SEGMENT.test(name) || SENSITIVE_ENV_COMPOUND.test(name) || DATABASE_URL_KEY.test(name)
}

// `KEY=$OTRA`, `--key=2`, `private=true` o el esquema `Bearer` no llevan un secreto; taparlos solo
// escondería parte del comando que alguien debe aprobar.
const NOT_A_SECRET = /^(?:\$[a-z_]\w*|\$\{[a-z_]\w*\}?|\d{1,3}|bearer|basic)$/i

function redactSensitiveAssignments(value: string): string {
  return value.replace(ASSIGNMENT_PATTERN, (assignment, keyQuote, key, separator, rawValue) => {
    if (!isSensitiveAssignmentKey(key)) return assignment
    const valueQuote = rawValue[0] === '"' || rawValue[0] === "'" ? rawValue[0] : ''
    const content = valueQuote === '' ? rawValue : rawValue.slice(1, -1)
    if (NOT_A_SECRET.test(content) || COMMON_ENV_VALUES.has(content.toLowerCase())) return assignment
    return `${keyQuote}${key}${keyQuote}${separator}${valueQuote}${REDACTED}${valueQuote}`
  })
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function environmentSecretPattern(environment: NodeJS.ProcessEnv): RegExp | null {
  const secrets = new Set<string>()
  for (const [name, value] of Object.entries(environment)) {
    if (value !== undefined && isSensitiveEnvironmentEntry(name, value)) secrets.add(value)
  }
  if (secrets.size === 0) return null
  return new RegExp(
    [...secrets]
      .sort((left, right) => right.length - left.length)
      .map(escapeRegExp)
      .join('|'),
    'g',
  )
}

// El entorno del proceso ya está fijado cuando se carga el entrypoint del
// daemon. Compilar una sola vez evita recorrerlo por cada delta de streaming.
const DAEMON_ENV_SECRET_PATTERN = environmentSecretPattern(process.env)

export interface ExactValueRedactor {
  readonly size: number
  add(value: string): void
  redact(value: string): string
  clear(): void
}

/**
 * Redactor efímero para valores que solo Estación conoce durante un turno
 * (por ejemplo, una respuesta privada). Nunca serializa, registra ni deriva
 * hashes de esos valores. Los valores muy cortos sustituyen el campo completo:
 * evita amplificación y falsos fragmentos al intentar reemplazarlos carácter a
 * carácter.
 */
export function createExactValueRedactor(): ExactValueRedactor {
  const values = new Set<string>()
  let ordered: string[] = []
  return {
    get size() {
      return values.size
    },
    add(value) {
      if (value === '' || values.has(value)) return
      values.add(value)
      ordered = [...values].sort((left, right) => right.length - left.length)
    },
    redact(value) {
      let result = value
      for (const secret of ordered) {
        if (!result.includes(secret)) continue
        if (Buffer.byteLength(secret, 'utf8') < 4) return REDACTED
        result = result.replaceAll(secret, REDACTED)
      }
      return result
    },
    clear() {
      values.clear()
      ordered = []
    },
  }
}

export function redactSensitiveText(
  value: string,
  environment?: NodeJS.ProcessEnv,
  exactValues?: ExactValueRedactor,
): string {
  const environmentPattern =
    environment === undefined ? DAEMON_ENV_SECRET_PATTERN : environmentSecretPattern(environment)
  const withoutExactValues = exactValues?.redact(value) ?? value
  const withoutKnownValues =
    environmentPattern === null ? withoutExactValues : withoutExactValues.replace(environmentPattern, REDACTED)
  const withoutPatterns = SECRET_PATTERNS.reduce(
    (text, [pattern, replacement]) => text.replace(pattern, replacement),
    withoutKnownValues,
  )
  const withoutAssignments = redactSensitiveAssignments(withoutPatterns)
  return withoutAssignments.replace(URL_CREDENTIAL_PATTERN, `$1${REDACTED}@`)
}

export interface ComandoParaAprobar {
  /** Lo que enseña la tarjeta, ya redactado y acotado. */
  texto: string
  /** Por qué `texto` no es el comando completo; null si se puede aprobar. */
  motivo: string | null
}

/**
 * Única fuente del comando que ve quien aprueba y de la decisión de si puede
 * aprobarlo: ambas salen de la misma pasada, así que no pueden discrepar.
 *
 * Cualquier cosa tapada impide aprobar. No se intenta distinguir un secreto
 * literal de código: el shell ejecuta lo que sigue a `KEY= ` y puede ejecutar
 * después lo asignado en `KEY=valor`.
 */
export function comandoParaAprobar(comando: string, exactValues?: ExactValueRedactor): ComandoParaAprobar {
  const visible = makeInvisiblesVisible(comando)
  const redacted = redactSensitiveText(visible, undefined, exactValues)
  const texto = truncateUtf8(redacted, MAX_LONG_TEXT_BYTES)
  if (redacted !== visible || visible.includes(REDACTED)) {
    return {
      texto,
      motivo: 'la redacción de secretos ocultaría parte del comando; pase el secreto por una variable ya definida',
    }
  }
  if (texto !== redacted) {
    return {
      texto,
      motivo: 'el comando es demasiado largo para mostrarlo completo; divídalo o guárdelo en un archivo revisable',
    }
  }
  return { texto, motivo: null }
}

// Controles (salvo tab y saltos), marcas bidireccionales y caracteres de ancho
// cero: hacen que se lea algo distinto de lo que recibe el shell.
const INVISIBLE_TEXT = /[\p{Cc}\p{Cf}]/gu

function makeInvisiblesVisible(value: string): string {
  return value.replace(INVISIBLE_TEXT, (character) =>
    character === '\t' || character === '\n' || character === '\r'
      ? character
      : `\\u{${character.codePointAt(0)!.toString(16)}}`,
  )
}

function decodeUtf8Prefix(bytes: Buffer, maxBytes: number): string {
  let end = Math.min(bytes.length, Math.max(0, maxBytes))
  const decoder = new TextDecoder('utf-8', { fatal: true })
  while (end > 0) {
    try {
      return decoder.decode(bytes.subarray(0, end))
    } catch {
      end--
    }
  }
  return ''
}

export function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= maxBytes) return value
  const marker = '\n… [truncado]'
  const markerBytes = Buffer.byteLength(marker)
  if (markerBytes >= maxBytes) return decodeUtf8Prefix(Buffer.from(marker), maxBytes)
  const bodyLimit = Math.max(0, maxBytes - markerBytes)
  const body = decodeUtf8Prefix(bytes, bodyLimit)
  return `${body}${marker}`
}

function long(value: string, exactValues?: ExactValueRedactor): string {
  return truncateUtf8(redactSensitiveText(value, undefined, exactValues), MAX_LONG_TEXT_BYTES)
}

function short(value: string, exactValues?: ExactValueRedactor): string {
  return truncateUtf8(redactSensitiveText(value, undefined, exactValues), MAX_SHORT_TEXT_BYTES)
}

/**
 * Frontera equivalente para el event store Thread/Turn/Item. Los adapters
 * entregan JSON estructurado, pero siguen siendo una fuente no confiable: se
 * limita profundidad/nodos, se redacta cada string y se degrada a un preview
 * seguro si el objeto completo excede el presupuesto durable.
 */
export function sanitizeAgentPayload(payload: AgentPayload, exactValues?: ExactValueRedactor): AgentPayload {
  let nodes = 0
  let truncated = false

  const visit = (value: unknown, depth: number): unknown => {
    nodes++
    if (nodes > MAX_AGENT_PAYLOAD_NODES || depth > MAX_AGENT_PAYLOAD_DEPTH) {
      truncated = true
      return '… [estructura truncada]'
    }
    if (typeof value === 'string') return long(value, exactValues)
    if (value === null || typeof value === 'boolean') return value
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    if (Array.isArray(value)) {
      if (value.length > MAX_AGENT_COLLECTION_ITEMS) truncated = true
      return value.slice(0, MAX_AGENT_COLLECTION_ITEMS).map((entry) => visit(entry, depth + 1))
    }
    if (typeof value === 'object') {
      const entries = Object.entries(value as Record<string, unknown>)
      if (entries.length > MAX_AGENT_COLLECTION_ITEMS) truncated = true
      return Object.fromEntries(
        entries.slice(0, MAX_AGENT_COLLECTION_ITEMS).map(([key, entry]) => [key, visit(entry, depth + 1)]),
      )
    }
    truncated = true
    return null
  }

  const sanitized = visit(payload, 0) as AgentPayload
  if (truncated && !Object.hasOwn(sanitized, '_estacionTruncated')) sanitized._estacionTruncated = true
  const serialized = JSON.stringify(sanitized)
  if (Buffer.byteLength(serialized, 'utf8') <= MAX_AGENT_PAYLOAD_BYTES) return sanitized

  return {
    _estacionTruncated: true,
    preview: truncateUtf8(redactSensitiveText(serialized, undefined, exactValues), MAX_LONG_TEXT_BYTES),
  }
}

/** Frontera única previa al event store; ningún adapter puede saltársela. */
export function sanitizeChatEvent<T extends ChatEvent>(event: T, exactValues?: ExactValueRedactor): T
export function sanitizeChatEvent(event: ChatEvent, exactValues?: ExactValueRedactor): ChatEvent {
  switch (event.t) {
    case 'turno-usuario':
      return { ...event, texto: long(event.texto, exactValues) }
    case 'texto-parcial':
      return { ...event, delta: long(event.delta, exactValues) }
    case 'texto-final':
    case 'pensamiento':
      return { ...event, texto: long(event.texto, exactValues) }
    case 'uso-herramienta':
      return {
        ...event,
        nombre: short(event.nombre, exactValues),
        resumen: short(event.resumen, exactValues),
        detalle: long(event.detalle, exactValues),
      }
    case 'resultado-herramienta':
      return {
        ...event,
        razon: event.razon === null ? null : short(event.razon, exactValues),
        resumen: short(event.resumen, exactValues),
        detalle: long(event.detalle, exactValues),
      }
    case 'pide-aprobacion':
      return {
        ...event,
        titulo: short(makeInvisiblesVisible(event.titulo), exactValues),
        descripcion: short(makeInvisiblesVisible(event.descripcion), exactValues),
        detalle: long(makeInvisiblesVisible(event.detalle), exactValues),
        contexto: {
          ...event.contexto,
          herramienta: short(event.contexto.herramienta, exactValues),
          cwd: event.contexto.cwd === null ? null : long(makeInvisiblesVisible(event.contexto.cwd), exactValues),
          comando:
            event.contexto.comando === null ? null : comandoParaAprobar(event.contexto.comando, exactValues).texto,
          diff: event.contexto.diff === null ? null : long(makeInvisiblesVisible(event.contexto.diff), exactValues),
          rutas:
            event.contexto.rutas === null
              ? null
              : event.contexto.rutas.slice(0, 128).map((value) => long(makeInvisiblesVisible(value), exactValues)),
          dominios:
            event.contexto.dominios === null
              ? null
              : event.contexto.dominios.slice(0, 128).map((value) => short(value, exactValues)),
          cambiosEntorno:
            event.contexto.cambiosEntorno === null
              ? null
              : event.contexto.cambiosEntorno.slice(0, 128).map((change) => ({
                  ...change,
                  nombre: short(change.nombre, exactValues),
                })),
          reglaAplicada:
            event.contexto.reglaAplicada === null ? null : short(event.contexto.reglaAplicada, exactValues),
        },
      }
    case 'pide-respuesta':
      return {
        ...event,
        pregunta: short(event.pregunta, exactValues),
        opciones: event.opciones.map((option) =>
          truncateUtf8(redactSensitiveText(option, undefined, exactValues), MAX_OPTION_BYTES),
        ),
      }
    case 'error':
      return { ...event, mensaje: short(event.mensaje, exactValues) }
    case 'sesion-agente':
    case 'uso-tokens':
    case 'turno-completo':
    case 'solicitud-resuelta':
      return event
  }
}
