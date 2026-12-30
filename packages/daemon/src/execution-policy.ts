import { realpathSync, statSync } from 'node:fs'
import { lstat, readlink, realpath } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { HookJSONOutput, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk'
import type { ExecutionProfile } from '@estacion/protocol'

export type { ExecutionProfile } from '@estacion/protocol'

export interface ManagedFilesystemAccess {
  /** Raíces validadas que el runtime necesita consultar, pero nunca mutar. */
  readOnlyRoots: string[]
  /** Raíces validadas auxiliares que puede mutar además del workspace. */
  writeRoots: string[]
}

const SAFE_ENV_KEYS = new Set(['HOME', 'LANG', 'LOGNAME', 'NO_COLOR', 'TERM', 'TMPDIR', 'USER'])

const SYSTEM_TOOL_ROOTS = [
  '/bin',
  '/sbin',
  '/usr/bin',
  '/usr/sbin',
  '/usr/local',
  '/opt/homebrew',
  '/System/Cryptexes/App/usr/bin',
  '/Library/Apple',
  '/Library/Frameworks',
  '/Library/TeX',
]

const USER_TOOL_ROOTS = [
  ['.local', 'bin'],
  ['.bun', 'bin'],
  ['.cargo', 'bin'],
  ['.volta', 'bin'],
  ['.nvm', 'versions', 'node'],
  ['.asdf', 'shims'],
  ['.pyenv', 'shims'],
  ['Library', 'Android', 'sdk'],
]

// Lecturas mínimas para que un binario macOS pueda cargar dyld, librerías,
// locale y dispositivos no sensibles después de negar `/`. No se reabren
// `/Library`, `/private`, `/Volumes` ni directorios de usuario completos.
const SYSTEM_RUNTIME_READ_ROOTS = [
  '/bin',
  '/sbin',
  '/usr/bin',
  '/usr/sbin',
  '/usr/lib',
  '/usr/share',
  '/System/Library',
  '/System/Cryptexes',
  '/dev/null',
  '/dev/random',
  '/dev/urandom',
]

const NEVER_INHERIT = new Set(['ELECTRON_RUN_AS_NODE', 'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT'])

const PATH_FIELDS = new Set(['file_path', 'notebook_path', 'path', 'directory', 'cwd'])
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const MAX_SYMLINK_HOPS = 40

/**
 * Archivos de un gitdir que deciden de dónde lee Git su configuración y sus
 * hooks. Con `commondir` reescrito, el siguiente `git status` del usuario, ya
 * fuera del sandbox, ejecuta el `core.fsmonitor` que haya elegido el agente.
 */
const GIT_CONTROL_ENTRIES = ['commondir', 'gitdir', 'config', 'config.worktree', 'hooks']

function inside(root: string, candidate: string): boolean {
  const fromRoot = relative(root, candidate)
  return fromRoot === '' || (!fromRoot.startsWith('..') && !isAbsolute(fromRoot))
}

function trustedDirectoryChain(root: string, candidate: string, uid: number | undefined): boolean {
  if (!inside(root, candidate)) return false
  let current = candidate
  for (;;) {
    const stat = statSync(current)
    if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== uid) || (stat.mode & 0o002) !== 0) return false
    if (current === root) return true
    const parent = dirname(current)
    if (parent === current || !inside(root, parent)) return false
    current = parent
  }
}

function managedPath(inheritedPath: string | undefined): string {
  const accountHome = resolve(userInfo().homedir)
  const allowedRoots = [...SYSTEM_TOOL_ROOTS, ...USER_TOOL_ROOTS.map((segments) => join(accountHome, ...segments))]
    .map((root) => {
      try {
        return realpathSync(resolve(root))
      } catch {
        return undefined
      }
    })
    .filter((root): root is string => root !== undefined)
  const candidates = [...(inheritedPath ?? '').split(delimiter), '/usr/bin', '/bin', '/usr/sbin', '/sbin']
  const seen = new Set<string>()
  const trusted: string[] = []
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined

  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) continue
    try {
      const real = realpathSync(candidate)
      // Nunca se resuelve un comando desde una ruta cuyo directorio o alguno
      // de sus ancestros confiados sea escribible por todo el sistema. Esto
      // también impide aliases APFS como /System/Volumes/Data/private/tmp.
      if (!allowedRoots.some((root) => trustedDirectoryChain(root, real, uid))) continue
      if (!seen.has(real)) {
        seen.add(real)
        trusted.push(real)
      }
    } catch {
      // Una entrada ausente, enlazada de forma rota o inaccesible no entra en
      // la frontera del agente.
    }
  }
  return trusted.join(delimiter)
}

export function buildAgentEnvironment(
  profile: ExecutionProfile,
  inherited: NodeJS.ProcessEnv = process.env,
  explicit: Record<string, string> = {},
): Record<string, string> {
  const result: Record<string, string> = {}

  if (profile === 'native-compat') {
    for (const [key, value] of Object.entries(inherited)) {
      if (value !== undefined) result[key] = value
    }
    Object.assign(result, explicit)
  } else {
    for (const [key, value] of Object.entries(inherited)) {
      if (value === undefined) continue
      if (SAFE_ENV_KEYS.has(key) || key.startsWith('LC_')) result[key] = value
    }
    // Solo valores que el host decidió pasar de forma explícita. El entorno
    // del shell del usuario no se copia como efecto lateral.
    for (const [key, value] of Object.entries(explicit)) {
      if (key.startsWith('ESTACION_AGENT_')) result[key] = value
    }
    result.PATH = managedPath(inherited.PATH)
    result.SHELL = '/bin/zsh'
  }

  for (const key of Object.keys(result)) {
    if (NEVER_INHERIT.has(key) || key.startsWith('CLAUDE_CODE_')) delete result[key]
  }
  return result
}

export function sandboxFor(cwd: string, access?: ManagedFilesystemAccess) {
  const workspace = resolve(cwd)
  const readOnlyRoots = (access?.readOnlyRoots ?? []).map((path) => resolve(path))
  const writeRoots = (access?.writeRoots ?? []).map((path) => resolve(path))
  // Una raíz de escritura dentro de la metadata de solo lectura es el gitdir
  // del worktree: necesita index y locks, nunca los archivos de control.
  const gitDirs = writeRoots.filter((path) => readOnlyRoots.some((root) => inside(root, path)))

  return {
    enabled: true,
    failIfUnavailable: true,
    autoAllowBashIfSandboxed: false,
    allowUnsandboxedCommands: false,
    network: {
      allowedDomains: [] as string[],
      strictAllowlist: true,
      allowManagedDomainsOnly: true,
      allowAllUnixSockets: false,
      allowLocalBinding: false,
    },
    filesystem: {
      // `allowRead` no es una allowlist: solo vuelve a abrir rutas que ya
      // estaban dentro de `denyRead`. Se niegan los datos de todas las cuentas,
      // volúmenes externos y temporales compartidos; luego se reabren solo las
      // raíces revalidadas del turno y su TMPDIR privado.
      allowRead: [...new Set([workspace, ...readOnlyRoots, ...writeRoots, ...SYSTEM_RUNTIME_READ_ROOTS])],
      allowWrite: [...new Set([workspace, ...writeRoots])],
      // En un worktree `.git` es un puntero: cambiarlo equivale a cambiar todo
      // el gitdir. managed-safe siempre corre dentro de un worktree.
      denyWrite: [
        join(workspace, '.git'),
        ...gitDirs.flatMap((path) => GIT_CONTROL_ENTRIES.map((entry) => join(path, entry))),
      ],
      allowManagedReadPathsOnly: true,
      denyRead: ['/'],
    },
    credentials: {
      envVars: [
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'AWS_ACCESS_KEY_ID',
        'AWS_SECRET_ACCESS_KEY',
        'AWS_SESSION_TOKEN',
        'GOOGLE_APPLICATION_CREDENTIALS',
        'GITHUB_TOKEN',
        'GH_TOKEN',
        'NPM_TOKEN',
      ].map((name) => ({ name, mode: 'deny' as const })),
    },
  }
}

/** El CLI recorta la ruta y expande `~` antes de abrirla; aquí igual. */
function expandHome(path: string): string {
  const trimmed = path.trim()
  return trimmed === '~' || trimmed.startsWith('~/') ? join(homedir(), trimmed.slice(1)) : trimmed
}

/**
 * Directorio del que parte un patrón de Glob, o null si después del primer
 * comodín puede salir de él (`*\/../..`, `{..,src}`, `{/etc,src}`).
 */
function globBase(pattern: string): string | null {
  const segments = pattern.split('/')
  const firstMagic = segments.findIndex((segment) => /[*?[\]{}()!]/.test(segment))
  if (firstMagic === -1) return pattern
  const rest = segments.slice(firstMagic).join('/')
  if (/(?:^|[/{,(|])\.\.(?:$|[/},)|])/.test(rest) || /[{,(|]\s*[/~]/.test(rest)) return null
  return segments.slice(0, firstMagic).join('/') + (firstMagic === 1 && segments[0] === '' ? '/' : '')
}

/** Rutas que la herramienta va a tocar; null si alguna no se puede acotar. */
function pathValues(toolName: string, input: unknown): string[] | null {
  if (typeof input !== 'object' || input === null) return []
  // Herramientas conocidas del SDK. Para MCP/skills desconocidos no se
  // pretende adivinar semántica: siguen pasando por aprobación y el sandbox
  // es la frontera efectiva.
  if (!['Read', 'Glob', 'Grep'].includes(toolName) && !WRITE_TOOLS.has(toolName)) return []
  const fields = input as Record<string, unknown>
  const values: string[] = []
  for (const [key, value] of Object.entries(fields)) {
    if (PATH_FIELDS.has(key) && typeof value === 'string' && value !== '') values.push(expandHome(value))
  }
  // El patrón de Glob también es una ruta. El de Grep es una expresión regular
  // y su `glob` solo filtra dentro de `path`.
  if (toolName === 'Glob' && typeof fields.pattern === 'string') {
    const base = globBase(expandHome(fields.pattern))
    if (base === null) return null
    const directory = typeof fields.path === 'string' ? expandHome(fields.path) : ''
    values.push(isAbsolute(base) || directory === '' ? base : `${directory}/${base}`)
  }
  return values
}

/**
 * Ruta física a la que llegaría el kernel, exista o no el final. A diferencia
 * de `realpath`, sigue un symlink colgante: escribir en él crea su destino.
 */
async function physicalPath(base: string, path: string, hops = { count: 0 }): Promise<string> {
  let current = isAbsolute(path) ? sep : base
  for (const segment of path.split(sep)) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      current = dirname(current)
      continue
    }
    const next = join(current, segment)
    let isLink: boolean
    try {
      isLink = (await lstat(next)).isSymbolicLink()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      isLink = false
    }
    if (!isLink) {
      current = next
      continue
    }
    if (++hops.count > MAX_SYMLINK_HOPS) throw new Error(`demasiados symlinks al resolver ${path}`)
    current = await physicalPath(current, await readlink(next), hops)
  }
  return current
}

async function isAllowed(cwd: string, sessionCwd: string, candidate: string, writes: boolean): Promise<boolean> {
  const root = await realpath(cwd)
  const base = await physicalPath(root, sessionCwd)
  // El CLI normaliza `..` como texto y el kernel lo hace sobre la ruta física;
  // con un symlink de por medio difieren, así que ambas deben quedar dentro.
  for (const path of [candidate, resolve(base, candidate)]) {
    const physical = await physicalPath(base, path)
    if (!inside(root, physical)) return false
    // APFS no distingue mayúsculas: `.GIT/config` es el mismo archivo.
    if (writes && relative(root, physical).toLowerCase().split(sep).includes('.git')) return false
  }
  return true
}

function deny(reason: string): HookJSONOutput {
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }
}

/**
 * Hook del perfil gestionado. Si no puede evaluar una ruta lanza, y quien lo
 * registra debe convertir ese error en denegación. `ask` fuerza el recorrido por
 * canUseTool; una ruta conocida que escapa del workspace se deniega antes.
 */
export async function evaluatePreToolUse(cwd: string, input: PreToolUseHookInput): Promise<HookJSONOutput> {
  const paths = pathValues(input.tool_name, input.tool_input)
  if (paths === null) return deny('Estación bloqueó un patrón que puede salir del workspace')
  for (const path of paths) {
    if (!(await isAllowed(cwd, input.cwd, path, WRITE_TOOLS.has(input.tool_name)))) {
      return deny(`Estación bloqueó una ruta fuera del workspace o dentro de .git: ${path}`)
    }
  }

  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: 'El perfil managed-safe exige una decisión explícita',
    },
  }
}
