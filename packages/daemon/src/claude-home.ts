import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, rename, rm, unlink } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { isPrivateRuntimeState } from './private-runtime-state.js'

const MAX_CREDENTIAL_BYTES = 2 * 1024 * 1024
export interface ManagedClaudeConfigResult {
  path: string
  credentialCopied: boolean
}

async function removeOwnedEntry(path: string): Promise<void> {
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

async function secureRoot(root: string, sourceRoot: string): Promise<void> {
  if (!isAbsolute(root) || !isAbsolute(sourceRoot) || resolve(root) === resolve(sourceRoot)) {
    throw new Error('CLAUDE_CONFIG_DIR gestionado debe ser absoluto y distinto del origen')
  }
  await mkdir(root, { recursive: true, mode: 0o700 })
  const stat = await lstat(root)
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`CLAUDE_CONFIG_DIR gestionado inseguro: ${root}`)
  }
  if (process.getuid !== undefined && stat.uid !== process.getuid()) {
    throw new Error(`CLAUDE_CONFIG_DIR gestionado pertenece a otro usuario: ${root}`)
  }
  await chmod(root, 0o700)
}

/**
 * Prepara el directorio privado que Claude usa para transcripts y estado.
 * Las extensiones/configuraciones del usuario nunca se importan. En sistemas
 * sin Keychain solo se copia el archivo oficial de credenciales, mediante
 * descriptores sin symlinks y reemplazo atómico 0600.
 */
export async function prepareManagedClaudeConfig(root: string, sourceRoot: string): Promise<ManagedClaudeConfigResult> {
  await secureRoot(root, sourceRoot)
  for (const entry of await readdir(root)) {
    const path = join(root, entry)
    if (entry === 'projects' && (await isPrivateRuntimeState(path))) continue
    await removeOwnedEntry(path)
  }

  const targetPath = join(root, '.credentials.json')
  const sourcePath = join(sourceRoot, '.credentials.json')
  let source
  try {
    source = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { path: root, credentialCopied: false }
    throw error
  }

  const temporaryPath = join(root, `.credentials-${process.pid}-${randomBytes(8).toString('hex')}.tmp`)
  try {
    const stat = await source.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_CREDENTIAL_BYTES) {
      throw new Error(`credenciales de Claude deben ser un archivo regular único menor a ${MAX_CREDENTIAL_BYTES} bytes`)
    }
    if (process.getuid !== undefined && stat.uid !== process.getuid()) {
      throw new Error('credenciales de Claude pertenecen a otro usuario')
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new Error('credenciales de Claude deben tener permisos 0600')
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
    return { path: root, credentialCopied: true }
  } finally {
    await source.close()
    await unlink(temporaryPath).catch(() => undefined)
  }
}
