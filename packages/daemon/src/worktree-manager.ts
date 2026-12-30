import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, statfs } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { TrackedChangesConsent, WorktreeDiffReview, WorktreeSourceInspection } from '@estacion/protocol'
import { MAX_WORKTREE_PATCH_PREVIEW_BYTES } from '@estacion/protocol'

const ID_SEGURO = /^[a-f0-9]{16,64}$/
const GIT_EXECUTABLE = '/usr/bin/git'
const TAR_EXECUTABLE = '/usr/bin/tar'
const COMMAND_TIMEOUT_MS = 30_000
const MATERIALIZE_TIMEOUT_MS = 120_000
const SOURCE_INIT_TIMEOUT_MS = 10_000
const SOURCE_INIT_SCAN_TIMEOUT_MS = 5_000
const MAX_SOURCE_INIT_SCAN_ENTRIES = 100_000
const MAX_SOURCE_INIT_SCAN_DEPTH = 128
const MAX_SOURCE_INIT_OUTPUT_BYTES = 64 * 1024
const SOURCE_CHANGED_MARKER = 'ESTACION_SOURCE_CHANGED'
const SOURCE_CONFLICT_MARKER = 'ESTACION_SOURCE_CONFLICT'
const MAX_STDOUT_BYTES = 1024 * 1024
const MAX_STDERR_BYTES = 256 * 1024
const MAX_PATCH_BYTES = 16 * 1024 * 1024
const MAX_REVIEW_ENTRIES = 10_000
const MAX_REVIEW_CONTENT_BYTES = 64 * 1024 * 1024
const MAX_GIT_POINTER_BYTES = 32 * 1024
const MAX_TREE_LIST_BYTES = 32 * 1024 * 1024
const DEFAULT_MAX_ARCHIVE_ENTRIES = 100_000
const DEFAULT_MAX_MATERIALIZED_BYTES = 2 * 1024 * 1024 * 1024
const DEFAULT_MAX_ARCHIVE_BYTES = 3 * 1024 * 1024 * 1024
const DEFAULT_MIN_FREE_BYTES = 512 * 1024 * 1024
const FILESYSTEM_ENTRY_OVERHEAD_BYTES = 4 * 1024
const TAR_ENTRY_OVERHEAD_BUDGET_BYTES = 8 * 1024
const ARCHIVE_EXPANSION_BUDGET_BYTES = 64 * 1024 * 1024
const GIT_CONFIG_SEGURO = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.sparseCheckout=false',
  '-c',
  'core.sparseCheckoutCone=false',
]
const GIT_DIFF_CONFIG_SEGURO = [
  '-c',
  'core.quotePath=true',
  '-c',
  'diff.noprefix=false',
  '-c',
  'diff.mnemonicPrefix=false',
  '-c',
  'diff.renames=false',
  '-c',
  'diff.external=',
  '-c',
  'diff.algorithm=myers',
  '-c',
  'diff.indentHeuristic=false',
]

export interface WorktreeInfo {
  threadId: string
  repositoryRoot: string
  path: string
  branch: string
  baseCommit: string
  includedTrackedChanges: boolean
}

export interface CreateWorktreeOptions {
  threadId: string
  cwd: string
  title: string
  /** Consentimiento ligado al commit y SHA-256 del patch inspeccionado. */
  trackedChangesConsent?: TrackedChangesConsent
}

export interface WorktreeResourceLimits {
  maxArchiveEntries?: number
  maxMaterializedBytes?: number
  maxArchiveBytes?: number
  minFreeBytes?: number
}

/** @internal Punto de sincronización exclusivo para pruebas deterministas de TOCTOU. */
export interface WorktreeManagerTestHooks {
  beforeSourceInitRevalidation?: (cwd: string) => void | Promise<void>
  beforeSourceInitSpawn?: (cwd: string) => void | Promise<void>
}

export type ValidateWorktreeOptions = WorktreeInfo

export interface ValidatedWorktreeAccess {
  /** Metadata compartida: solo lectura para status/diff/history. */
  commonDir: string
  /** Metadata exclusiva de este worktree: index y locks. */
  gitDir: string
}

interface CommandResult {
  stdout: string
  stderr: string
}

interface BinaryCommandResult {
  stdout: Buffer
  stderr: Buffer
}

function entornoHerramienta(): NodeJS.ProcessEnv {
  return {
    HOME: process.env.HOME,
    PATH: '/usr/bin:/bin',
    TMPDIR: process.env.TMPDIR,
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  }
}

export class WorktreeError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'INVALID_THREAD_ID'
      | 'NOT_A_GIT_REPOSITORY'
      | 'WORKTREE_EMPTY_REPOSITORY'
      | 'WORKTREE_INIT_CONFLICT'
      | 'WORKTREE_EXISTS'
      | 'GIT_FAILED'
      | 'UNSAFE_DATA_ROOT'
      | 'RESOURCE_LIMIT'
      | 'INVALID_WORKTREE_BINDING'
      | 'WORKTREE_SOURCE_CHANGED',
    readonly cause?: unknown,
  ) {
    super(message)
    this.name = 'WorktreeError'
  }
}

function slug(title: string): string {
  const value = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '')
  return value || 'chat'
}

interface CommandOptions {
  input?: string | Buffer
  allowExitCodes?: number[]
  timeoutMs?: number
  maxStdoutBytes?: number
  maxStderrBytes?: number
  maxInputBytes?: number
  env?: NodeJS.ProcessEnv
  cwd?: string
}

interface DirectoryIdentity {
  path: string
  device: number
  inode: number
}

function runToolBuffer(
  command: string,
  label: string,
  args: string[],
  options: CommandOptions = {},
): Promise<BinaryCommandResult> {
  const input = options.input === undefined ? undefined : Buffer.from(options.input)
  const maxInputBytes = options.maxInputBytes ?? MAX_PATCH_BYTES
  if (input !== undefined && input.byteLength > maxInputBytes) {
    return Promise.reject(new WorktreeError(`${label} rechazó una entrada demasiado grande`, 'RESOURCE_LIMIT'))
  }

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...entornoHerramienta(), ...options.env },
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    const timeout = setTimeout(() => {
      fail(new WorktreeError(`${label} excedió el tiempo máximo`, 'RESOURCE_LIMIT'))
    }, options.timeoutMs ?? COMMAND_TIMEOUT_MS)
    timeout.unref()

    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      child.kill('SIGKILL')
      reject(error)
    }
    const capture = (
      chunk: Buffer,
      output: Buffer[],
      currentBytes: number,
      maxBytes: number,
      stream: 'stdout' | 'stderr',
    ): number => {
      const nextBytes = currentBytes + chunk.byteLength
      if (nextBytes > maxBytes) {
        fail(new WorktreeError(`${label} excedió el límite de ${stream}`, 'RESOURCE_LIMIT'))
        return currentBytes
      }
      output.push(chunk)
      return nextBytes
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes = capture(chunk, stdoutChunks, stdoutBytes, options.maxStdoutBytes ?? MAX_STDOUT_BYTES, 'stdout')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes = capture(chunk, stderrChunks, stderrBytes, options.maxStderrBytes ?? MAX_STDERR_BYTES, 'stderr')
    })
    child.on('error', (error) => {
      fail(new WorktreeError(`no se pudo ejecutar ${label}`, 'GIT_FAILED', error))
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      const stdout = Buffer.concat(stdoutChunks, stdoutBytes)
      const stderr = Buffer.concat(stderrChunks, stderrBytes)
      if (code === 0 || (code !== null && options.allowExitCodes?.includes(code))) {
        resolve({ stdout, stderr })
        return
      }
      reject(
        new WorktreeError(
          `${label} falló (${code ?? 'sin código'}): ${stderr.toString('utf8').trim() || stdout.toString('utf8').trim()}`,
          'GIT_FAILED',
        ),
      )
    })
    // Si el proceso termina antes de consumir stdin, `EPIPE` no debe escapar
    // como un evento sin listener; el código de salida sigue siendo autoritativo.
    child.stdin.on('error', () => undefined)
    child.stdin.end(input)
  })
}

async function runTool(
  command: string,
  label: string,
  args: string[],
  options: CommandOptions = {},
): Promise<CommandResult> {
  const result = await runToolBuffer(command, label, args, options)
  return { stdout: result.stdout.toString('utf8'), stderr: result.stderr.toString('utf8') }
}

/** @internal Frontera de subprocess expuesta únicamente para pruebas adversariales del paquete privado. */
export const worktreeTestInternals = { runTool, runToolBuffer, patchPreview }

function runGit(args: string[], options?: CommandOptions): Promise<CommandResult> {
  return runTool(GIT_EXECUTABLE, 'git', args, options)
}

function runGitBuffer(args: string[], options?: CommandOptions): Promise<BinaryCommandResult> {
  return runToolBuffer(GIT_EXECUTABLE, 'git', args, options)
}

async function initializeGitAtIdentity(identity: DirectoryIdentity): Promise<void> {
  // `spawn({ cwd })` fija el directorio de trabajo del hijo antes de ejecutar
  // este script. La comprobación ocurre DESDE ese cwd ya abierto: un rename
  // posterior conserva el inode y un reemplazo anterior no coincide. Git no
  // recibe nunca la ruta mutable que proporcionó el renderer.
  const script = [
    'umask 077',
    `actual=$(/usr/bin/stat -f '%d:%i' .) || { /usr/bin/printf '%s\\n' ${SOURCE_CHANGED_MARKER}; exit 0; }`,
    `if [ "$actual" != "$ESTACION_EXPECTED_SOURCE_ID" ]; then /usr/bin/printf '%s\\n' ${SOURCE_CHANGED_MARKER}; exit 0; fi`,
    `if ! /bin/mkdir .git; then /usr/bin/printf '%s\\n' ${SOURCE_CONFLICT_MARKER}; exit 0; fi`,
    'exec "$@"',
  ].join('\n')
  let result: CommandResult
  try {
    result = await runTool(
      '/bin/sh',
      'git init anclado',
      ['-c', script, 'estacion-git-init', GIT_EXECUTABLE, ...GIT_CONFIG_SEGURO, 'init', '--quiet', '--template='],
      {
        cwd: identity.path,
        env: { ESTACION_EXPECTED_SOURCE_ID: `${identity.device}:${identity.inode}` },
        timeoutMs: SOURCE_INIT_TIMEOUT_MS,
        maxStdoutBytes: MAX_SOURCE_INIT_OUTPUT_BYTES,
        maxStderrBytes: MAX_SOURCE_INIT_OUTPUT_BYTES,
      },
    )
  } catch (error) {
    if (
      error instanceof WorktreeError &&
      error.cause instanceof Error &&
      (error.cause as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      throw new WorktreeError('el directorio desapareció antes de git init', 'WORKTREE_SOURCE_CHANGED', error)
    }
    throw error
  }
  if (result.stdout.trim() === SOURCE_CHANGED_MARKER) {
    throw new WorktreeError(
      'el directorio cambió justo antes de git init; vuelva a inspeccionarlo',
      'WORKTREE_SOURCE_CHANGED',
    )
  }
  if (result.stdout.trim() === SOURCE_CONFLICT_MARKER) {
    throw new WorktreeError(
      'otro proceso creó .git antes de la inicialización; inspeccione el directorio de nuevo',
      'WORKTREE_INIT_CONFLICT',
    )
  }
}

async function filterOverrides(repositoryRoot: string): Promise<string[]> {
  const configured = await runGit(
    [
      ...GIT_CONFIG_SEGURO,
      '-C',
      repositoryRoot,
      'config',
      '--includes',
      '--null',
      '--name-only',
      '--get-regexp',
      '^filter\\..*\\.(clean|smudge|process|required)$',
    ],
    { allowExitCodes: [1] },
  )
  const prefixes = new Set<string>()
  for (const key of configured.stdout.split('\0').filter(Boolean)) {
    const match = /^(filter\..+)\.(?:clean|smudge|process|required)$/i.exec(key)
    const prefix = match?.[1]
    if (prefix === undefined || !/^[a-z0-9._-]+$/i.test(prefix)) {
      throw new WorktreeError(`configuración de filtro Git no segura: ${key}`, 'UNSAFE_DATA_ROOT')
    }
    prefixes.add(prefix)
  }
  if (prefixes.size > 0) {
    throw new WorktreeError(
      'el modo gestionado no admite filtros Git configurados: el checkout resultante no se puede verificar fielmente',
      'INVALID_WORKTREE_BINDING',
    )
  }
  const paths = await runGitBuffer(
    [...GIT_CONFIG_SEGURO, '-C', repositoryRoot, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { maxStdoutBytes: MAX_TREE_LIST_BYTES },
  )
  if (paths.stdout.byteLength > 0) {
    const attributes = await runGitBuffer(
      [...GIT_CONFIG_SEGURO, '-C', repositoryRoot, 'check-attr', '-z', '--stdin', 'filter'],
      {
        input: paths.stdout,
        maxInputBytes: MAX_TREE_LIST_BYTES,
        maxStdoutBytes: MAX_TREE_LIST_BYTES,
      },
    )
    const fields = attributes.stdout.toString('utf8').split('\0')
    for (let index = 0; index + 2 < fields.length; index += 3) {
      const value = fields[index + 2]
      if (value !== 'unspecified' && value !== 'unset') {
        throw new WorktreeError(
          `el modo gestionado no admite el atributo filter de Git en ${fields[index]}`,
          'INVALID_WORKTREE_BINDING',
        )
      }
    }
  }
  return []
}

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function patchPreview(patch: Buffer): { value: string; truncated: boolean } {
  const truncated = patch.byteLength > MAX_WORKTREE_PATCH_PREVIEW_BYTES
  let value = patch.subarray(0, MAX_WORKTREE_PATCH_PREVIEW_BYTES).toString('utf8')
  // Un byte cortado a mitad de carácter o una secuencia inválida se convierte
  // en U+FFFD (tres bytes). Recortar por code point mantiene también el límite
  // portable del schema, sin alterar el Buffer autoritativo que se consiente.
  while (Buffer.byteLength(value, 'utf8') > MAX_WORKTREE_PATCH_PREVIEW_BYTES) {
    value = value.slice(0, -1)
  }
  return { value, truncated }
}

async function assertNoNestedRepository(root: string): Promise<void> {
  const startedAt = Date.now()
  const pending: Array<{ path: string; relative: string; depth: number }> = [{ path: root, relative: '', depth: 0 }]
  let entriesSeen = 0

  while (pending.length > 0) {
    if (Date.now() - startedAt > SOURCE_INIT_SCAN_TIMEOUT_MS) {
      throw new WorktreeError('la inspección previa a git init excedió el tiempo máximo', 'RESOURCE_LIMIT')
    }
    const current = pending.pop()!
    let entries
    try {
      entries = await readdir(current.path, { withFileTypes: true })
    } catch (error) {
      throw new WorktreeError(
        `no se pudo inspeccionar ${current.relative || 'el directorio solicitado'} antes de git init`,
        'WORKTREE_INIT_CONFLICT',
        error,
      )
    }
    entriesSeen += entries.length
    if (entriesSeen > MAX_SOURCE_INIT_SCAN_ENTRIES) {
      throw new WorktreeError(
        `la inspección previa a git init excedió ${MAX_SOURCE_INIT_SCAN_ENTRIES} entradas`,
        'RESOURCE_LIMIT',
      )
    }

    const names = new Map(entries.map((entry) => [entry.name.toLowerCase(), entry]))
    if (names.has('.git')) {
      const marker = join(current.relative, names.get('.git')!.name)
      throw new WorktreeError(
        `git init fue rechazado porque ${marker} ya identifica otro repositorio`,
        'WORKTREE_INIT_CONFLICT',
      )
    }
    if (current.depth > 0 && names.has('head') && names.has('objects') && names.has('refs')) {
      throw new WorktreeError(
        `git init fue rechazado porque ${current.relative} parece contener un repositorio bare`,
        'WORKTREE_INIT_CONFLICT',
      )
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (current.depth >= MAX_SOURCE_INIT_SCAN_DEPTH) {
        throw new WorktreeError(
          `la inspección previa a git init excedió ${MAX_SOURCE_INIT_SCAN_DEPTH} niveles`,
          'RESOURCE_LIMIT',
        )
      }
      pending.push({
        path: join(current.path, entry.name),
        relative: join(current.relative, entry.name),
        depth: current.depth + 1,
      })
    }
  }
}

async function captureTrackedPatch(repositoryRoot: string, baseCommit: string): Promise<Buffer> {
  const safeFilters = await filterOverrides(repositoryRoot)
  return (
    await runGitBuffer(
      [
        ...GIT_CONFIG_SEGURO,
        ...GIT_DIFF_CONFIG_SEGURO,
        ...safeFilters,
        '-C',
        repositoryRoot,
        'diff',
        '--binary',
        '--full-index',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        baseCommit,
        '--',
      ],
      { maxStdoutBytes: MAX_PATCH_BYTES },
    )
  ).stdout
}

async function hasUntrackedOrIgnored(repositoryRoot: string): Promise<boolean> {
  const safeFilters = await filterOverrides(repositoryRoot)
  const status = await runGitBuffer(
    [
      ...GIT_CONFIG_SEGURO,
      ...safeFilters,
      '-C',
      repositoryRoot,
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--ignored=matching',
      '--ignore-submodules=all',
      '--no-renames',
    ],
    { maxStdoutBytes: MAX_PATCH_BYTES },
  )
  return status.stdout
    .toString('utf8')
    .split('\0')
    .some((entry) => entry.startsWith('?? ') || entry.startsWith('!! '))
}

async function verifyMaterializedCommit(repositoryRoot: string, target: string): Promise<void> {
  const safeFilters = await filterOverrides(repositoryRoot)
  const index = await runGit([...GIT_CONFIG_SEGURO, ...safeFilters, '-C', target, 'ls-files', '--stage', '-z'], {
    maxStdoutBytes: MAX_PATCH_BYTES,
  })
  if (index.stdout.split('\0').some((entry) => entry.startsWith('160000 '))) {
    throw new WorktreeError(
      'el commit contiene submódulos que git archive no puede materializar fielmente',
      'INVALID_WORKTREE_BINDING',
    )
  }

  const status = await runGit(
    [
      ...GIT_CONFIG_SEGURO,
      ...safeFilters,
      '-C',
      target,
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=no',
      '--ignore-submodules=none',
    ],
    { maxStdoutBytes: MAX_PATCH_BYTES },
  )
  if (status.stdout !== '') {
    throw new WorktreeError(
      'git archive no materializó un árbol tracked idéntico a HEAD (revise export-ignore/export-subst)',
      'INVALID_WORKTREE_BINDING',
    )
  }
}

interface MaterializationPlan {
  entries: number
  materializedBytes: number
  archiveBytesLimit: number
}

interface ResolvedResourceLimits {
  maxArchiveEntries: number
  maxMaterializedBytes: number
  maxArchiveBytes: number
  minFreeBytes: number
}

function resourceLimit(value: number | undefined, fallback: number, label: string): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new WorktreeError(`${label} debe ser un entero no negativo`, 'RESOURCE_LIMIT')
  }
  return resolved
}

function resolveResourceLimits(options: WorktreeResourceLimits): ResolvedResourceLimits {
  return {
    maxArchiveEntries: resourceLimit(options.maxArchiveEntries, DEFAULT_MAX_ARCHIVE_ENTRIES, 'maxArchiveEntries'),
    maxMaterializedBytes: resourceLimit(
      options.maxMaterializedBytes,
      DEFAULT_MAX_MATERIALIZED_BYTES,
      'maxMaterializedBytes',
    ),
    maxArchiveBytes: resourceLimit(options.maxArchiveBytes, DEFAULT_MAX_ARCHIVE_BYTES, 'maxArchiveBytes'),
    minFreeBytes: resourceLimit(options.minFreeBytes, DEFAULT_MIN_FREE_BYTES, 'minFreeBytes'),
  }
}

async function preflightMaterialization(
  repositoryRoot: string,
  destinationRoot: string,
  commit: string,
  limits: ResolvedResourceLimits,
): Promise<MaterializationPlan> {
  const tree = await runGit([...GIT_CONFIG_SEGURO, '-C', repositoryRoot, 'ls-tree', '-r', '-l', '-z', commit], {
    maxStdoutBytes: MAX_TREE_LIST_BYTES,
  })
  let entries = 0
  let materializedBytes = 0
  for (const entry of tree.stdout.split('\0')) {
    if (entry === '') continue
    const match = /^(\d{6}) +(blob|commit) +[0-9a-f]+ +(\d+|-)\t/.exec(entry)
    if (!match) throw new WorktreeError('git ls-tree devolvió una entrada ilegible', 'GIT_FAILED')
    if (match[2] === 'commit' || match[1] === '160000') {
      throw new WorktreeError(
        'el commit contiene submódulos que git archive no puede materializar fielmente',
        'INVALID_WORKTREE_BINDING',
      )
    }
    const bytes = Number(match[3])
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new WorktreeError('git ls-tree devolvió un tamaño de blob inválido', 'GIT_FAILED')
    }
    entries++
    materializedBytes += bytes
    if (entries > limits.maxArchiveEntries || materializedBytes > limits.maxMaterializedBytes) {
      throw new WorktreeError(
        `el commit excede ${limits.maxArchiveEntries} entradas o ${limits.maxMaterializedBytes} bytes`,
        'RESOURCE_LIMIT',
      )
    }
    if (!Number.isSafeInteger(materializedBytes)) {
      throw new WorktreeError('el tamaño materializado excede el rango seguro', 'RESOURCE_LIMIT')
    }
  }

  const filesystem = await statfs(destinationRoot)
  const availableBytes = Number(filesystem.bavail) * Number(filesystem.bsize)
  const estimatedArchiveCeiling =
    materializedBytes + entries * TAR_ENTRY_OVERHEAD_BUDGET_BYTES + ARCHIVE_EXPANSION_BUDGET_BYTES
  const archiveBytesLimit = Math.min(limits.maxArchiveBytes, estimatedArchiveCeiling)
  const extractedBytesBudget = materializedBytes + entries * FILESYSTEM_ENTRY_OVERHEAD_BYTES
  const requiredBytes = Math.max(extractedBytesBudget, archiveBytesLimit) + limits.minFreeBytes
  if (!Number.isSafeInteger(availableBytes) || !Number.isSafeInteger(requiredBytes) || availableBytes < requiredBytes) {
    throw new WorktreeError(
      `espacio insuficiente para materializar el commit: ${requiredBytes} requeridos, ${availableBytes} disponibles`,
      'RESOURCE_LIMIT',
    )
  }
  return { entries, materializedBytes, archiveBytesLimit }
}

async function materializeCommit(
  repositoryRoot: string,
  target: string,
  commit: string,
  maxArchiveBytes: number,
): Promise<void> {
  const safeFilters = await filterOverrides(repositoryRoot)
  return new Promise((resolve, reject) => {
    // `git checkout` ejecuta filtros smudge y post-checkout controlados por el
    // repositorio. Un archive del objeto Git no ejecuta ninguno de los dos.
    const archive = spawn(
      GIT_EXECUTABLE,
      [...GIT_CONFIG_SEGURO, ...safeFilters, '-C', repositoryRoot, 'archive', '--format=tar', commit],
      { env: entornoHerramienta(), stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const extract = spawn(TAR_EXECUTABLE, ['-x', '-f', '-', '-C', target], {
      env: entornoHerramienta(),
      stdio: ['pipe', 'ignore', 'pipe'],
    })
    const archiveError: Buffer[] = []
    const extractError: Buffer[] = []
    let archiveErrorBytes = 0
    let extractErrorBytes = 0
    let archiveCode: number | null = null
    let extractCode: number | null = null
    let archiveBytes = 0
    let settled = false
    let failure: unknown

    const fail = (error: unknown): void => {
      if (settled || failure !== undefined) return
      failure = error
      clearTimeout(timeout)
      archive.stdout.pause()
      extract.stdin.destroy()
      archive.kill('SIGKILL')
      extract.kill('SIGKILL')
    }
    const stderrText = (): string => {
      const gitError = Buffer.concat(archiveError, archiveErrorBytes).toString('utf8').trim()
      const tarError = Buffer.concat(extractError, extractErrorBytes).toString('utf8').trim()
      return gitError || tarError
    }
    const captureError = (chunk: Buffer, output: Buffer[], currentBytes: number, label: string): number => {
      const nextBytes = currentBytes + chunk.byteLength
      if (nextBytes > MAX_STDERR_BYTES) {
        fail(new WorktreeError(`${label} excedió el límite de stderr`, 'RESOURCE_LIMIT'))
        return currentBytes
      }
      output.push(chunk)
      return nextBytes
    }
    const finish = (): void => {
      if (settled || archiveCode === null || extractCode === null) return
      settled = true
      clearTimeout(timeout)
      if (failure !== undefined) {
        reject(failure)
        return
      }
      if (archiveCode === 0 && extractCode === 0) {
        resolve()
        return
      }
      reject(
        new WorktreeError(
          `no se pudo materializar el commit (${archiveCode}/${extractCode}): ${stderrText()}`,
          'GIT_FAILED',
        ),
      )
    }
    const timeout = setTimeout(() => {
      fail(new WorktreeError('la materialización del commit excedió el tiempo máximo', 'RESOURCE_LIMIT'))
    }, MATERIALIZE_TIMEOUT_MS)
    timeout.unref()

    archive.stderr.on('data', (chunk: Buffer) => {
      archiveErrorBytes = captureError(chunk, archiveError, archiveErrorBytes, 'git archive')
    })
    extract.stderr.on('data', (chunk: Buffer) => {
      extractErrorBytes = captureError(chunk, extractError, extractErrorBytes, 'tar')
    })
    archive.stdout.on('data', (chunk: Buffer) => {
      if (failure !== undefined) return
      archiveBytes += chunk.byteLength
      if (!Number.isSafeInteger(archiveBytes) || archiveBytes > maxArchiveBytes) {
        fail(new WorktreeError(`git archive excedió ${maxArchiveBytes} bytes de pipe`, 'RESOURCE_LIMIT'))
        return
      }
      if (!extract.stdin.write(chunk)) {
        archive.stdout.pause()
        extract.stdin.once('drain', () => {
          if (failure === undefined && !settled) archive.stdout.resume()
        })
      }
    })
    archive.stdout.on('end', () => {
      if (failure === undefined && !extract.stdin.destroyed) extract.stdin.end()
    })
    archive.on('error', (error) => {
      fail(new WorktreeError('no se pudo ejecutar git archive', 'GIT_FAILED', error))
    })
    extract.on('error', (error) => {
      fail(new WorktreeError('no se pudo ejecutar tar', 'GIT_FAILED', error))
    })
    archive.stdout.on('error', (error) => {
      fail(new WorktreeError('falló el stream de git archive', 'GIT_FAILED', error))
    })
    extract.stdin.on('error', (error) => {
      fail(new WorktreeError('falló el stream de extracción', 'GIT_FAILED', error))
    })
    archive.on('close', (code) => {
      archiveCode = code ?? -1
      finish()
    })
    extract.on('close', (code) => {
      extractCode = code ?? -1
      finish()
    })
  })
}

/**
 * Crea worktrees que pertenecen a Estación sin mutar el checkout fuente.
 * El id se valida antes de formar rutas o refs; ninguna entrada del usuario
 * llega a un shell.
 */
export class WorktreeManager {
  #limits: ResolvedResourceLimits

  constructor(
    private readonly dataRoot: string,
    limits: WorktreeResourceLimits = {},
    private readonly testHooks: WorktreeManagerTestHooks = {},
  ) {
    this.#limits = resolveResourceLimits(limits)
  }

  /**
   * Inicializa Git únicamente tras una petición explícita. No crea commits,
   * no inventa identidad y no toca el contenido preexistente del directorio.
   */
  async initializeSource(cwd: string): Promise<WorktreeSourceInspection> {
    const initial = await this.#sourceDirectoryIdentity(cwd)
    await this.#assertNoContainingRepository(initial.path)
    await assertNoNestedRepository(initial.path)

    await this.testHooks.beforeSourceInitRevalidation?.(initial.path)

    const revalidated = await this.#sourceDirectoryIdentity(cwd)
    if (
      revalidated.path !== initial.path ||
      revalidated.device !== initial.device ||
      revalidated.inode !== initial.inode
    ) {
      throw new WorktreeError(
        'el directorio cambió mientras se preparaba git init; vuelva a inspeccionarlo',
        'WORKTREE_SOURCE_CHANGED',
      )
    }
    await this.#assertNoContainingRepository(revalidated.path)
    await assertNoNestedRepository(revalidated.path)

    await this.testHooks.beforeSourceInitSpawn?.(revalidated.path)
    await initializeGitAtIdentity(revalidated)

    const after = await this.#sourceDirectoryIdentity(cwd)
    if (after.device !== initial.device || after.inode !== initial.inode) {
      throw new WorktreeError(
        'el directorio cambió mientras se ejecutaba git init; revise su estado antes de continuar',
        'WORKTREE_SOURCE_CHANGED',
      )
    }
    const repositoryRoot = await this.#repositoryRoot(after.path)
    if (repositoryRoot !== after.path) {
      throw new WorktreeError('git init resolvió una raíz de repositorio inesperada', 'WORKTREE_INIT_CONFLICT')
    }
    return this.inspectSource(after.path)
  }

  async create(options: CreateWorktreeOptions): Promise<WorktreeInfo> {
    if (!ID_SEGURO.test(options.threadId)) {
      throw new WorktreeError('el id del thread no es seguro para una ruta o ref de Git', 'INVALID_THREAD_ID')
    }

    const root = await this.#prepareRoot()
    const target = join(root, options.threadId)
    try {
      await lstat(target)
      throw new WorktreeError(`el worktree ${options.threadId} ya existe`, 'WORKTREE_EXISTS')
    } catch (error) {
      if (error instanceof WorktreeError) throw error
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }

    const repositoryRoot = await this.#repositoryRoot(options.cwd)
    const baseCommit = await this.#head(repositoryRoot)
    let trackedPatch: Buffer | undefined
    if (options.trackedChangesConsent !== undefined) {
      trackedPatch = await captureTrackedPatch(repositoryRoot, baseCommit)
      const currentHead = await this.#head(repositoryRoot)
      const revision = sha256(trackedPatch)
      if (
        trackedPatch.byteLength === 0 ||
        options.trackedChangesConsent.baseCommit !== baseCommit ||
        options.trackedChangesConsent.revision !== revision ||
        currentHead !== baseCommit
      ) {
        throw new WorktreeError(
          'los cambios tracked o el commit base cambiaron después de la inspección; revíselos de nuevo',
          'WORKTREE_SOURCE_CHANGED',
        )
      }
    }
    const materialization = await preflightMaterialization(repositoryRoot, root, baseCommit, this.#limits)
    const branch = `estacion/${options.threadId}-${slug(options.title)}`
    let worktreeCreated = false

    try {
      await runGit([
        ...GIT_CONFIG_SEGURO,
        '-C',
        repositoryRoot,
        'worktree',
        'add',
        '--no-checkout',
        '-b',
        branch,
        target,
        baseCommit,
      ])
      worktreeCreated = true
      await chmod(target, 0o700)
      await runGit([...GIT_CONFIG_SEGURO, '-C', target, 'reset', '--mixed', '--quiet', baseCommit])
      await materializeCommit(repositoryRoot, target, baseCommit, materialization.archiveBytesLimit)
      await verifyMaterializedCommit(repositoryRoot, target)

      if (trackedPatch !== undefined) {
        // Se aplica exactamente el Buffer cuyo SHA-256 autorizó el usuario. No
        // se recaptura después de crear la rama: eso convertiría el
        // consentimiento en una autorización abierta sujeta a TOCTOU.
        const safeFilters = await filterOverrides(repositoryRoot)
        await runGit(
          [...GIT_CONFIG_SEGURO, ...safeFilters, '-C', target, 'apply', '--binary', '--whitespace=nowarn', '-'],
          {
            input: trackedPatch,
            maxInputBytes: MAX_PATCH_BYTES,
          },
        )
      }

      const info = {
        threadId: options.threadId,
        repositoryRoot,
        path: target,
        branch,
        baseCommit,
        includedTrackedChanges: trackedPatch !== undefined,
      }
      await this.validate(info)
      return info
    } catch (error) {
      // Solo revierte recursos recién creados por esta llamada. Nunca toca el
      // checkout fuente ni una rama que existiera antes (git worktree add -b
      // habría fallado antes de marcar worktreeCreated).
      if (worktreeCreated) {
        await runGit([...GIT_CONFIG_SEGURO, '-C', repositoryRoot, 'worktree', 'remove', '--force', target]).catch(
          () => undefined,
        )
        await runGit([...GIT_CONFIG_SEGURO, '-C', repositoryRoot, 'branch', '-D', branch]).catch(() => undefined)
      }
      throw error
    }
  }

  async inspectSource(cwd: string): Promise<WorktreeSourceInspection> {
    const repositoryRoot = await this.#repositoryRoot(cwd)
    const baseCommit = await this.#head(repositoryRoot)
    const [patch, untrackedChanges] = await Promise.all([
      captureTrackedPatch(repositoryRoot, baseCommit),
      hasUntrackedOrIgnored(repositoryRoot),
    ])
    const preview = patchPreview(patch)
    return {
      type: 'worktree-source-inspection',
      repositoryRoot,
      baseCommit,
      trackedChanges: patch.byteLength > 0,
      trackedRevision: patch.byteLength > 0 ? sha256(patch) : null,
      trackedPatchPreview: preview.value,
      trackedPatchTruncated: preview.truncated,
      untrackedChanges,
    }
  }

  /**
   * Construye una vista de revisión sin tocar el index ni el object store del
   * repositorio. El árbol temporal se vuelve a materializar al final para
   * detectar una edición concurrente en lugar de presentar un patch mezclado.
   */
  async review(options: ValidateWorktreeOptions): Promise<WorktreeDiffReview> {
    const access = await this.validate(options)
    const headCommit = await this.#head(options.path)
    const safeFilters = await filterOverrides(options.repositoryRoot)
    const temporary = await mkdtemp(join(tmpdir(), 'estacion-worktree-review-'))
    await chmod(temporary, 0o700)
    const objectDirectory = join(temporary, 'objects')
    await mkdir(objectDirectory, { mode: 0o700 })
    const indexPath = join(temporary, 'index')
    const env: NodeJS.ProcessEnv = {
      GIT_INDEX_FILE: indexPath,
      GIT_OBJECT_DIRECTORY: objectDirectory,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(access.commonDir, 'objects'),
    }

    try {
      await this.#preflightReview(options.path, safeFilters)
      await runGit([...GIT_CONFIG_SEGURO, ...safeFilters, '-C', options.path, 'read-tree', headCommit], { env })
      await runGit([...GIT_CONFIG_SEGURO, ...safeFilters, '-C', options.path, 'add', '-A', '--'], {
        env,
        timeoutMs: MATERIALIZE_TIMEOUT_MS,
      })
      const startTree = (
        await runGit([...GIT_CONFIG_SEGURO, ...safeFilters, '-C', options.path, 'write-tree'], { env })
      ).stdout.trim()
      const patch = (
        await runGitBuffer(
          [
            ...GIT_CONFIG_SEGURO,
            ...GIT_DIFF_CONFIG_SEGURO,
            ...safeFilters,
            '-C',
            options.path,
            'diff',
            '--cached',
            '--binary',
            '--full-index',
            '--no-ext-diff',
            '--no-textconv',
            '--no-renames',
            '--no-color',
            options.baseCommit,
            '--',
          ],
          { env, maxStdoutBytes: MAX_PATCH_BYTES, timeoutMs: MATERIALIZE_TIMEOUT_MS },
        )
      ).stdout

      await this.#preflightReview(options.path, safeFilters)
      await runGit([...GIT_CONFIG_SEGURO, ...safeFilters, '-C', options.path, 'add', '-A', '--'], {
        env,
        timeoutMs: MATERIALIZE_TIMEOUT_MS,
      })
      const endTree = (
        await runGit([...GIT_CONFIG_SEGURO, ...safeFilters, '-C', options.path, 'write-tree'], { env })
      ).stdout.trim()
      const endHead = await this.#head(options.path)
      if (headCommit !== endHead || startTree !== endTree) {
        throw new WorktreeError(
          'el worktree cambió mientras se preparaba la revisión; vuelva a cargar el diff',
          'WORKTREE_SOURCE_CHANGED',
        )
      }

      const preview = patchPreview(patch)
      return {
        type: 'worktree-diff',
        id: options.threadId,
        branch: options.branch,
        baseCommit: options.baseCommit,
        headCommit,
        patch: preview.value,
        truncated: preview.truncated,
        generatedAt: Date.now(),
      }
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }

  async probe(cwd: string): Promise<{ repositoryRoot: string; baseCommit: string; dirty: boolean }> {
    const repositoryRoot = await this.#repositoryRoot(cwd)
    const baseCommit = await this.#head(repositoryRoot)
    // status puede refrescar entradas y ejecutar clean/process para decidir si
    // un archivo está modificado; probe ocurre antes de crear el aislamiento.
    const safeFilters = await filterOverrides(repositoryRoot)
    const status = await runGit([
      ...GIT_CONFIG_SEGURO,
      ...safeFilters,
      '-C',
      repositoryRoot,
      'status',
      '--porcelain=v1',
      '--untracked-files=all',
    ])
    return { repositoryRoot, baseCommit, dirty: status.stdout !== '' }
  }

  async #preflightReview(path: string, safeFilters: string[]): Promise<void> {
    const listed = await runGitBuffer(
      [
        ...GIT_CONFIG_SEGURO,
        ...safeFilters,
        '-C',
        path,
        'ls-files',
        '--cached',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
      ],
      { maxStdoutBytes: MAX_PATCH_BYTES },
    )
    let decoded: string
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(listed.stdout)
    } catch (error) {
      throw new WorktreeError('la revisión no admite rutas que no sean UTF-8', 'RESOURCE_LIMIT', error)
    }
    const entries = decoded.split('\0').filter(Boolean)
    if (entries.length > MAX_REVIEW_ENTRIES) {
      throw new WorktreeError(`la revisión excede ${MAX_REVIEW_ENTRIES} archivos`, 'RESOURCE_LIMIT')
    }
    const prefix = `${resolve(path)}/`
    let bytes = 0
    for (const entry of entries) {
      const candidate = resolve(path, entry)
      if (!candidate.startsWith(prefix)) {
        throw new WorktreeError('Git devolvió una ruta fuera del worktree', 'INVALID_WORKTREE_BINDING')
      }
      try {
        const metadata = await lstat(candidate)
        if (!metadata.isFile() && !metadata.isSymbolicLink()) continue
        bytes += metadata.size
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (!Number.isSafeInteger(bytes) || bytes > MAX_REVIEW_CONTENT_BYTES) {
        throw new WorktreeError(`la revisión excede ${MAX_REVIEW_CONTENT_BYTES} bytes`, 'RESOURCE_LIMIT')
      }
    }
  }

  /**
   * Revalida el binding durable antes de cada turno. No basta con que la ruta
   * siga existiendo: debe continuar registrada en el mismo repositorio, rama
   * y línea de historia con la que Estación la creó.
   */
  async validate(options: ValidateWorktreeOptions): Promise<ValidatedWorktreeAccess> {
    try {
      if (!ID_SEGURO.test(options.threadId)) {
        throw new WorktreeError('el id durable del worktree no es válido', 'INVALID_WORKTREE_BINDING')
      }
      if (!new RegExp(`^estacion/${options.threadId}-[a-z0-9](?:[a-z0-9-]{0,31})$`).test(options.branch)) {
        throw new WorktreeError('la rama durable del worktree no es válida', 'INVALID_WORKTREE_BINDING')
      }
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(options.baseCommit)) {
        throw new WorktreeError('el commit base durable no es válido', 'INVALID_WORKTREE_BINDING')
      }

      const managedRoot = await this.#prepareRoot()
      if (options.path !== join(managedRoot, options.threadId) || dirname(options.path) !== managedRoot) {
        throw new WorktreeError('el worktree durable escapó de la raíz gestionada', 'INVALID_WORKTREE_BINDING')
      }
      await this.#ownedDirectory(managedRoot, 'raíz gestionada', true)
      await this.#ownedDirectory(options.path, 'worktree', true)
      await this.#ownedDirectory(options.repositoryRoot, 'repositorio fuente')

      const sourceTopLevel = await this.#repositoryRoot(options.repositoryRoot)
      if (sourceTopLevel !== options.repositoryRoot) {
        throw new WorktreeError('Git resolvió una raíz fuente distinta al binding durable', 'INVALID_WORKTREE_BINDING')
      }

      // Se valida el puntero como dato ordinario ANTES de ejecutar Git dentro
      // del worktree. Así un `.git` sustituido no puede hacer que `rev-parse`
      // consulte config o metadata de una ruta elegida por un atacante.
      const dotGit = join(options.path, '.git')
      const dotGitText = await this.#ownedSmallFile(dotGit, 'puntero .git del worktree')
      const dotGitMatch = /^gitdir: ([^\0\r\n]+)\r?\n?$/.exec(dotGitText)
      if (dotGitMatch?.[1] === undefined) {
        throw new WorktreeError('el puntero .git del worktree no es válido', 'INVALID_WORKTREE_BINDING')
      }

      const sourceCommon = await this.#commonGitDirectory(options.repositoryRoot)
      const gitDir = await this.#ownedDirectory(resolve(options.path, dotGitMatch[1]), 'gitdir del worktree')
      if (dirname(gitDir) !== join(sourceCommon, 'worktrees')) {
        throw new WorktreeError('el worktree ya no pertenece al repositorio durable', 'INVALID_WORKTREE_BINDING')
      }

      const reversePointer = await this.#ownedSmallFile(join(gitDir, 'gitdir'), 'registro inverso del worktree')
      if (resolve(gitDir, reversePointer.trim()) !== dotGit) {
        throw new WorktreeError('el registro inverso del worktree no coincide con su ruta', 'INVALID_WORKTREE_BINDING')
      }

      const worktreeTopLevel = await this.#repositoryRoot(options.path)
      const gitDirResult = await runGit([...GIT_CONFIG_SEGURO, '-C', options.path, 'rev-parse', '--git-dir'])
      const worktreeCommon = await this.#commonGitDirectory(options.path)
      if (
        worktreeTopLevel !== options.path ||
        resolve(options.path, gitDirResult.stdout.trim()) !== gitDir ||
        sourceCommon !== worktreeCommon
      ) {
        throw new WorktreeError('Git resolvió metadata distinta al binding durable', 'INVALID_WORKTREE_BINDING')
      }

      const branch = (
        await runGit([...GIT_CONFIG_SEGURO, '-C', options.path, 'symbolic-ref', '--quiet', '--short', 'HEAD'], {
          allowExitCodes: [1],
        })
      ).stdout.trim()
      if (branch !== options.branch) {
        throw new WorktreeError('el worktree cambió de rama o quedó detached', 'INVALID_WORKTREE_BINDING')
      }

      const head = await this.#head(options.path)
      const branchHead = (
        await runGit([
          ...GIT_CONFIG_SEGURO,
          '-C',
          options.repositoryRoot,
          'rev-parse',
          '--verify',
          `refs/heads/${options.branch}`,
        ])
      ).stdout.trim()
      if (head !== branchHead) {
        throw new WorktreeError('HEAD no coincide con la rama durable', 'INVALID_WORKTREE_BINDING')
      }
      await runGit([
        ...GIT_CONFIG_SEGURO,
        '-C',
        options.path,
        'merge-base',
        '--is-ancestor',
        options.baseCommit,
        'HEAD',
      ])
      return { commonDir: sourceCommon, gitDir }
    } catch (error) {
      if (error instanceof WorktreeError && error.code === 'INVALID_WORKTREE_BINDING') throw error
      throw new WorktreeError('no se pudo verificar el binding durable del worktree', 'INVALID_WORKTREE_BINDING', error)
    }
  }

  async #prepareRoot(): Promise<string> {
    let stat
    try {
      stat = await lstat(this.dataRoot)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      await mkdir(this.dataRoot, { recursive: true, mode: 0o700 })
      stat = await lstat(this.dataRoot)
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new WorktreeError('la raíz de worktrees no es un directorio privado real', 'UNSAFE_DATA_ROOT')
    }
    // chmod solo después del lstat: si la ruta final fuese un symlink no se
    // deben cambiar los permisos del objetivo antes de rechazarla.
    await chmod(this.dataRoot, 0o700)
    return realpath(this.dataRoot)
  }

  async #ownedDirectory(path: string, label: string, privateMode = false): Promise<string> {
    const stat = await lstat(path)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new WorktreeError(`${label} no es un directorio real`, 'INVALID_WORKTREE_BINDING')
    }
    const uid = process.getuid?.()
    if (uid !== undefined && stat.uid !== uid) {
      throw new WorktreeError(`${label} pertenece a otro usuario`, 'INVALID_WORKTREE_BINDING')
    }
    if (privateMode && (stat.mode & 0o077) !== 0) {
      throw new WorktreeError(`${label} dejó de ser privado`, 'INVALID_WORKTREE_BINDING')
    }
    const canonical = await realpath(path)
    if (canonical !== path) {
      throw new WorktreeError(`${label} no coincide con su ruta real`, 'INVALID_WORKTREE_BINDING')
    }
    return canonical
  }

  async #sourceDirectoryIdentity(path: string): Promise<DirectoryIdentity> {
    let before
    try {
      before = await lstat(path)
    } catch (error) {
      throw new WorktreeError(
        'el directorio a inicializar no existe o no es accesible',
        'WORKTREE_INIT_CONFLICT',
        error,
      )
    }
    if (!before.isDirectory() || before.isSymbolicLink()) {
      throw new WorktreeError('git init requiere un directorio real, no un archivo o symlink', 'WORKTREE_INIT_CONFLICT')
    }
    const uid = process.getuid?.()
    if (uid !== undefined && before.uid !== uid) {
      throw new WorktreeError(
        'git init solo está permitido en un directorio propiedad del usuario',
        'WORKTREE_INIT_CONFLICT',
      )
    }
    const canonical = await realpath(path)
    if (canonical !== path) {
      throw new WorktreeError('git init requiere la ruta canónica exacta del directorio', 'WORKTREE_INIT_CONFLICT')
    }
    const after = await lstat(path)
    if (
      !after.isDirectory() ||
      after.isSymbolicLink() ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      (uid !== undefined && after.uid !== uid)
    ) {
      throw new WorktreeError(
        'el directorio cambió mientras se validaba; vuelva a inspeccionarlo',
        'WORKTREE_SOURCE_CHANGED',
      )
    }
    return { path: canonical, device: after.dev, inode: after.ino }
  }

  async #assertNoContainingRepository(path: string): Promise<void> {
    const existing = await runGit([...GIT_CONFIG_SEGURO, '-C', path, 'rev-parse', '--git-dir'], {
      allowExitCodes: [128],
      timeoutMs: SOURCE_INIT_TIMEOUT_MS,
      maxStdoutBytes: MAX_SOURCE_INIT_OUTPUT_BYTES,
      maxStderrBytes: MAX_SOURCE_INIT_OUTPUT_BYTES,
    })
    if (existing.stdout.trim() !== '') {
      throw new WorktreeError(
        'git init fue rechazado porque el directorio ya está dentro de otro repositorio',
        'WORKTREE_INIT_CONFLICT',
      )
    }
  }

  async #ownedSmallFile(path: string, label: string): Promise<string> {
    const stat = await lstat(path)
    const uid = process.getuid?.()
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_GIT_POINTER_BYTES) {
      throw new WorktreeError(`${label} no es un archivo regular acotado`, 'INVALID_WORKTREE_BINDING')
    }
    if (uid !== undefined && stat.uid !== uid) {
      throw new WorktreeError(`${label} pertenece a otro usuario`, 'INVALID_WORKTREE_BINDING')
    }
    return readFile(path, 'utf8')
  }

  async #commonGitDirectory(cwd: string): Promise<string> {
    const result = await runGit([...GIT_CONFIG_SEGURO, '-C', cwd, 'rev-parse', '--git-common-dir'])
    return this.#ownedDirectory(resolve(cwd, result.stdout.trim()), 'directorio Git común')
  }

  async #repositoryRoot(cwd: string): Promise<string> {
    try {
      const result = await runGit([...GIT_CONFIG_SEGURO, '-C', cwd, 'rev-parse', '--show-toplevel'])
      return realpath(result.stdout.trim())
    } catch (error) {
      throw new WorktreeError('el modo gestionado requiere un repositorio Git', 'NOT_A_GIT_REPOSITORY', error)
    }
  }

  async #head(repositoryRoot: string): Promise<string> {
    try {
      return (await runGit([...GIT_CONFIG_SEGURO, '-C', repositoryRoot, 'rev-parse', '--verify', 'HEAD'])).stdout.trim()
    } catch (error) {
      throw new WorktreeError(
        'el repositorio Git no tiene HEAD; crea el primer commit y vuelve a inspeccionarlo',
        'WORKTREE_EMPTY_REPOSITORY',
        error,
      )
    }
  }
}
