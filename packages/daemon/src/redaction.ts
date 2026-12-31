const REDACTED = '[REDACTADO POR ESTACIÓN]'
const MIN_ENV_SECRET_BYTES = 8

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

// `KEY=$OTRA`, `--key=2`, `private=true` o el esquema `Bearer` no llevan un secreto.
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

// El entorno del proceso ya está fijado cuando se carga el entrypoint del daemon.
const DAEMON_ENV_SECRET_PATTERN = environmentSecretPattern(process.env)

export function redactSensitiveText(value: string, environment?: NodeJS.ProcessEnv): string {
  const environmentPattern =
    environment === undefined ? DAEMON_ENV_SECRET_PATTERN : environmentSecretPattern(environment)
  const withoutKnownValues = environmentPattern === null ? value : value.replace(environmentPattern, REDACTED)
  const withoutPatterns = SECRET_PATTERNS.reduce(
    (text, [pattern, replacement]) => text.replace(pattern, replacement),
    withoutKnownValues,
  )
  const withoutAssignments = redactSensitiveAssignments(withoutPatterns)
  return withoutAssignments.replace(URL_CREDENTIAL_PATTERN, `$1${REDACTED}@`)
}
