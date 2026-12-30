import { chmod, link, mkdtemp, mkdir, readFile, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:net'
import { afterEach, expect, test } from 'vitest'
import {
  assertCurrentUserOwns,
  acquireDaemonInstanceLock,
  clearStaleSocket,
  daemonInstanceLockPath,
  DaemonInstanceLockedError,
  ensureSocketDir,
  installationTokenPath,
  isSocketLive,
  loadOrCreateInstallationToken,
  readInstallationToken,
  socketPath,
} from '../src/socket-path.js'

let server: Server | undefined
afterEach(() => {
  server?.close()
  server = undefined
})

test('la ruta por defecto es versionada y admite userData explícito', () => {
  expect(socketPath()).toMatch(/\.termd\/daemon-v3\.sock$/)
  expect(socketPath('/privado/userData')).toBe('/privado/userData/daemon-v3.sock')
})

test('la ruta por defecto respeta únicamente el userData explícito del daemon', () => {
  const previous = process.env.ESTACION_USER_DATA_DIR
  process.env.ESTACION_USER_DATA_DIR = '/private/estacion-configurada'
  try {
    expect(socketPath()).toBe('/private/estacion-configurada/daemon-v3.sock')
  } finally {
    if (previous === undefined) delete process.env.ESTACION_USER_DATA_DIR
    else process.env.ESTACION_USER_DATA_DIR = previous
  }
})

test('un socket sin servidor detrás no está vivo', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-'))
  const path = join(dir, 'daemon.sock')
  await writeFile(path, '')
  expect(await isSocketLive(path)).toBe(false)
})

test('una ruta inexistente no está viva', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-'))
  expect(await isSocketLive(join(dir, 'no-existe.sock'))).toBe(false)
})

test('un socket con servidor escuchando está vivo', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-'))
  const path = join(dir, 'daemon.sock')
  server = createServer()
  await new Promise<void>((resolve) => server!.listen(path, resolve))
  expect(await isSocketLive(path)).toBe(true)
})

test('borra el archivo huérfano', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-'))
  const path = join(dir, 'daemon.sock')
  await writeFile(path, '')
  await clearStaleSocket(path)
  expect(existsSync(path)).toBe(false)
})

test('no borra un socket vivo', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-'))
  const path = join(dir, 'daemon.sock')
  server = createServer()
  await new Promise<void>((resolve) => server!.listen(path, resolve))
  await clearStaleSocket(path)
  expect(existsSync(path)).toBe(true)
})

test('no borra un socket reemplazado durante el probe', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-socket-race-'))
  const path = join(dir, 'daemon.sock')
  await writeFile(path, 'anterior')
  await expect(
    clearStaleSocket(path, async () => {
      await unlink(path)
      await writeFile(path, 'nuevo')
      return false
    }),
  ).rejects.toThrow(/cambió/)
  expect(await readFile(path, 'utf8')).toBe('nuevo')
})

test('solo un daemon adquiere el lock atómico y el siguiente puede tomarlo al liberar', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-daemon-lock-'))
  const path = socketPath(dir)
  const attempts = await Promise.allSettled([acquireDaemonInstanceLock(path), acquireDaemonInstanceLock(path)])
  const fulfilled = attempts.filter((result) => result.status === 'fulfilled')
  const rejected = attempts.filter((result) => result.status === 'rejected')
  expect(fulfilled).toHaveLength(1)
  expect(rejected).toHaveLength(1)
  expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(DaemonInstanceLockedError)

  const first = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof acquireDaemonInstanceLock>>>).value
  await first.release()
  const next = await acquireDaemonInstanceLock(path)
  await next.release()
})

test('reutiliza un archivo sin lock activo y conserva modo 0600', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-daemon-existing-lock-'))
  const path = socketPath(dir)
  const lockPath = daemonInstanceLockPath(path)
  await writeFile(lockPath, '', { mode: 0o600 })

  const lock = await acquireDaemonInstanceLock(path)
  expect(await readFile(lockPath, 'utf8')).toBe('')
  expect((await stat(lockPath)).mode & 0o777).toBe(0o600)
  await lock.release()
})

test('rechaza symlinks y hardlinks como lock de instancia', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-daemon-unsafe-lock-'))
  const path = socketPath(dir)
  const lockPath = daemonInstanceLockPath(path)
  const external = join(dir, 'external-lock')
  await writeFile(external, '', { mode: 0o600 })
  await symlink(external, lockPath)
  await expect(acquireDaemonInstanceLock(path)).rejects.toThrow(/inseguro/)

  await unlink(lockPath)
  await link(external, lockPath)
  await expect(acquireDaemonInstanceLock(path)).rejects.toThrow(/inseguro/)
})

test('release conserva el mismo archivo para evitar unlink/recreate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-daemon-kept-lock-'))
  const path = socketPath(dir)
  const lockPath = daemonInstanceLockPath(path)
  const lock = await acquireDaemonInstanceLock(path)
  const before = await stat(lockPath)
  await lock.release()
  const after = await stat(lockPath)
  expect(after.ino).toBe(before.ino)
  expect(after.dev).toBe(before.dev)
})

test('release es idempotente y perder el helper después del handshake se reporta', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-daemon-lost-lock-'))
  const path = socketPath(dir)
  const helper = join(dir, 'lock-helper.sh')
  await writeFile(helper, '#!/bin/sh\n: > "$4"\nIFS= read -r line\nprintf "%s\\n" "$line"\nsleep 0.1\n', {
    mode: 0o700,
  })
  const lock = await acquireDaemonInstanceLock(path, helper)

  const lost = await lock.lost
  expect(lost).toBeInstanceOf(Error)
  expect(lost.message).toMatch(/se perdió el lock/)
  await lock.release()
  await lock.release()
})

test('falla cerrado si el helper del lock no existe, no adquiere o devuelve otro handshake', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-daemon-bad-lock-'))
  const path = socketPath(dir)
  await expect(acquireDaemonInstanceLock(path, join(dir, 'ausente'))).rejects.toThrow(/no se pudo iniciar/)
  await expect(acquireDaemonInstanceLock(path, '/usr/bin/false')).rejects.toBeInstanceOf(DaemonInstanceLockedError)

  const invalid = join(dir, 'invalid-helper.sh')
  await writeFile(invalid, '#!/bin/sh\n: > "$4"\nIFS= read -r line\nprintf "%s-extra\\n" "$line"\nsleep 0.1\n', {
    mode: 0o700,
  })
  await expect(acquireDaemonInstanceLock(path, invalid)).rejects.toThrow(/handshake inválido/)
})

test('crea un token estable de 256 bits con permisos 0600', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-token-'))
  const path = socketPath(dir)
  const first = await loadOrCreateInstallationToken(path)
  const second = await loadOrCreateInstallationToken(path)
  expect(first).toMatch(/^[0-9a-f]{64}$/)
  expect(second).toBe(first)
  expect((await stat(installationTokenPath(path))).mode & 0o777).toBe(0o600)
  expect((await stat(dir)).mode & 0o777).toBe(0o700)
})

test('rechaza directorios y sockets simbólicos', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-symlink-'))
  const realDir = join(dir, 'real')
  const linkedDir = join(dir, 'linked')
  await mkdir(realDir)
  await symlink(realDir, linkedDir)
  await expect(ensureSocketDir(join(linkedDir, 'daemon.sock'))).rejects.toThrow(/inseguro/)

  const target = join(dir, 'target.sock')
  const link = join(dir, 'link.sock')
  await writeFile(target, '')
  await symlink(target, link)
  await expect(isSocketLive(link)).rejects.toThrow(/simbólico/)
})

test('rechaza token simbólico y propietario distinto', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-token-link-'))
  const path = socketPath(dir)
  const external = join(dir, 'external-token')
  await writeFile(external, `${'ef'.repeat(32)}\n`)
  await symlink(external, installationTokenPath(path))
  await expect(readInstallationToken(path)).rejects.toThrow(/inseguro/)
  expect(() => assertCurrentUserOwns(999_999, path, 501)).toThrow(/otro usuario/)
})

test('rechaza un token enlazado a otro archivo', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-token-hardlink-'))
  const path = socketPath(dir)
  const external = join(dir, 'external-token')
  await writeFile(external, `${'ef'.repeat(32)}\n`)
  await link(external, installationTokenPath(path))
  await expect(readInstallationToken(path)).rejects.toThrow(/inseguro/)
})

test('rechaza tokens con formato inválido y rutas que no son archivos regulares', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-token-invalid-'))
  const path = socketPath(dir)
  await writeFile(installationTokenPath(path), 'no-es-un-token\n')
  await expect(readInstallationToken(path)).rejects.toThrow(/inválido/)

  await unlink(installationTokenPath(path))
  await mkdir(installationTokenPath(path))
  await expect(readInstallationToken(path)).rejects.toThrow(/inseguro/)
})

test('las comprobaciones de propietario admiten runtimes sin getuid y clear stale es idempotente', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-socket-idempotent-'))
  const path = join(dir, 'no-existe.sock')
  const getuid = Object.getOwnPropertyDescriptor(process, 'getuid')
  Object.defineProperty(process, 'getuid', { configurable: true, value: undefined })
  try {
    expect(() => assertCurrentUserOwns(999_999, path)).not.toThrow()
  } finally {
    if (getuid !== undefined) Object.defineProperty(process, 'getuid', getuid)
  }
  await expect(clearStaleSocket(path)).resolves.toBeUndefined()
})

test('corrige un token existente demasiado permisivo antes de leer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-token-mode-'))
  const path = socketPath(dir)
  await writeFile(installationTokenPath(path), `${'aa'.repeat(32)}\n`)
  await chmod(installationTokenPath(path), 0o666)
  expect(await readInstallationToken(path)).toBe('aa'.repeat(32))
  expect((await stat(installationTokenPath(path))).mode & 0o777).toBe(0o600)
})
