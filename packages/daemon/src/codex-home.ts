import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, rename, rm, unlink } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { isPrivateRuntimeState } from './private-runtime-state.js'

const MAX_AUTH_BYTES = 2 * 1024 * 1024

export interface ManagedCodexHomeResult {
  path: string
  authCopied: boolean
}

const RUNTIME_STATE = new Set([
  '.app-server-state-reconciled-v1',
  'archived_sessions',
  'installation_id',
  'session_index.jsonl',
  'sessions',
])

function isRuntimeState(name: string): boolean {
  return RUNTIME_STATE.has(name) || /^state_[0-9]+\.sqlite(?:-(?:shm|wal))?$/.test(name)
}

async function removeEntry(path: string): Promise<void> {
  let stat
  try {
    stat = await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (stat.isDirectory() && !stat.isSymbolicLink()) await rm(path, { recursive: true, force: true })
  else await unlink(path)
}

async function secureManagedRoot(root: string, sourceHome: string): Promise<void> {
  if (!isAbsolute(root) || !isAbsolute(sourceHome) || resolve(root) === resolve(sourceHome)) {
    throw new Error('CODEX_HOME gestionado debe ser una ruta absoluta distinta del origen')
  }
  await mkdir(root, { recursive: true, mode: 0o700 })
  const rootStat = await lstat(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error(`CODEX_HOME gestionado inseguro: ${root}`)
  }
  if (process.getuid !== undefined && rootStat.uid !== process.getuid()) {
    throw new Error(`CODEX_HOME gestionado pertenece a otro usuario: ${root}`)
  }
  await chmod(root, 0o700)
}

/**
 * Sincroniza exclusivamente la credencial. Si el origen desapareció por un
 * logout, la copia privada también desaparece: una credencial vieja nunca se
 * convierte en una sesión implícita de Estación.
 */
export async function syncManagedCodexAuth(root: string, sourceHome: string): Promise<boolean> {
  await secureManagedRoot(root, sourceHome)
  const targetPath = join(root, 'auth.json')
  await unlink(targetPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })

  const sourcePath = join(sourceHome, 'auth.json')
  let source
  try {
    source = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }

  const temporaryPath = join(root, `.auth-${process.pid}-${randomBytes(8).toString('hex')}.tmp`)
  try {
    const stat = await source.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_AUTH_BYTES) {
      throw new Error(`auth.json de Codex debe ser un archivo regular único menor a ${MAX_AUTH_BYTES} bytes`)
    }
    if (process.getuid !== undefined && stat.uid !== process.getuid()) {
      throw new Error('auth.json de Codex pertenece a otro usuario')
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new Error('auth.json de Codex debe tener permisos 0600')
    }
    const contents = await source.readFile()
    const target = await open(temporaryPath, 'wx', 0o600)
    try {
      await target.writeFile(contents)
      await target.sync()
    } finally {
      await target.close()
    }
    await rename(temporaryPath, targetPath)
    await chmod(targetPath, 0o600)
    return true
  } finally {
    await source.close()
    await unlink(temporaryPath).catch(() => undefined)
  }
}

/**
 * Crea un CODEX_HOME que no contiene config, rules, hooks, MCPs ni historial
 * del usuario. Solo sincroniza el secreto oficial de autenticación mediante
 * handles O_NOFOLLOW y una sustitución atómica privada.
 */
export async function prepareManagedCodexHome(root: string, sourceHome: string): Promise<ManagedCodexHomeResult> {
  await secureManagedRoot(root, sourceHome)
  for (const entry of await readdir(root)) {
    const path = join(root, entry)
    if (entry !== 'auth.json' && isRuntimeState(entry) && (await isPrivateRuntimeState(path))) continue
    await removeEntry(path)
  }
  const authCopied = await syncManagedCodexAuth(root, sourceHome)
  return { path: root, authCopied }
}
