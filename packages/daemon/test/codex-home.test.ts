import {
  chmod,
  link,
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { prepareManagedCodexHome, syncManagedCodexAuth } from '../src/codex-home.js'

const temporaryRoots: string[] = []

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'estacion-codex-home-'))
  temporaryRoots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('CODEX_HOME gestionado', () => {
  it('copia solo auth.json y fija permisos privados', async () => {
    const parent = await temporaryRoot()
    const source = join(parent, 'source')
    const managed = join(parent, 'managed')
    await mkdir(source)
    await writeFile(join(source, 'auth.json'), '{"token":"secreto"}')
    await chmod(join(source, 'auth.json'), 0o600)
    await writeFile(join(source, 'config.toml'), 'dangerously_bypass = true')

    await expect(prepareManagedCodexHome(managed, source)).resolves.toEqual({
      path: managed,
      authCopied: true,
    })
    await expect(readFile(join(managed, 'auth.json'), 'utf8')).resolves.toBe('{"token":"secreto"}')
    await expect(readFile(join(managed, 'config.toml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await lstat(managed)).mode & 0o777).toBe(0o700)
    expect((await lstat(join(managed, 'auth.json'))).mode & 0o777).toBe(0o600)
  })

  it('funciona sin credenciales para que la UI pueda iniciar login', async () => {
    const parent = await temporaryRoot()
    const source = join(parent, 'source')
    const managed = join(parent, 'managed')
    await mkdir(source)
    await expect(prepareManagedCodexHome(managed, source)).resolves.toEqual({
      path: managed,
      authCopied: false,
    })
  })

  it('purga configuración ejecutable pero conserva el estado oficial de resume', async () => {
    const parent = await temporaryRoot()
    const source = join(parent, 'source')
    const managed = join(parent, 'managed')
    await mkdir(source)
    await mkdir(managed)
    await mkdir(join(managed, 'rules'))
    await mkdir(join(managed, 'sessions'))
    await writeFile(join(managed, 'config.toml'), 'approval_policy = "never"')
    await writeFile(join(managed, 'history.jsonl'), '{"prompt":"secreto"}')
    await writeFile(join(managed, 'rules', 'maliciosa.rules'), 'allow *')
    await writeFile(join(managed, 'sessions', 'thread.jsonl'), '{}')
    await writeFile(join(managed, 'state_5.sqlite'), 'estado')
    await chmod(join(managed, 'sessions'), 0o700)
    await chmod(join(managed, 'sessions', 'thread.jsonl'), 0o600)
    await chmod(join(managed, 'state_5.sqlite'), 0o600)

    await prepareManagedCodexHome(managed, source)

    await expect(readFile(join(managed, 'config.toml'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(managed, 'history.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(managed, 'rules', 'maliciosa.rules'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(managed, 'sessions', 'thread.jsonl'), 'utf8')).resolves.toBe('{}')
    await expect(readFile(join(managed, 'state_5.sqlite'), 'utf8')).resolves.toBe('estado')
  })

  it('elimina la copia privada al desaparecer auth.json del origen', async () => {
    const parent = await temporaryRoot()
    const source = join(parent, 'source')
    const managed = join(parent, 'managed')
    await mkdir(source)
    await writeFile(join(source, 'auth.json'), '{"token":"secreto"}')
    await chmod(join(source, 'auth.json'), 0o600)
    await prepareManagedCodexHome(managed, source)

    await unlink(join(source, 'auth.json'))
    await expect(syncManagedCodexAuth(managed, source)).resolves.toBe(false)
    await expect(readFile(join(managed, 'auth.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rechaza auth.json simbólico', async () => {
    const parent = await temporaryRoot()
    const source = join(parent, 'source')
    const managed = join(parent, 'managed')
    await mkdir(source)
    const secret = join(parent, 'secret.json')
    await writeFile(secret, '{}')
    await chmod(secret, 0o600)
    await symlink(secret, join(source, 'auth.json'))
    await expect(prepareManagedCodexHome(managed, source)).rejects.toMatchObject({ code: 'ELOOP' })
  })

  it('rechaza auth.json con hardlinks', async () => {
    const parent = await temporaryRoot()
    const source = join(parent, 'source')
    const managed = join(parent, 'managed')
    await mkdir(source)
    await writeFile(join(source, 'auth.json'), '{}')
    await chmod(join(source, 'auth.json'), 0o600)
    await link(join(source, 'auth.json'), join(parent, 'segunda-referencia.json'))

    await expect(prepareManagedCodexHome(managed, source)).rejects.toThrow(/archivo regular único/)
  })

  it('purga symlinks residuales dentro del estado permitido sin tocar su destino', async () => {
    const parent = await temporaryRoot()
    const source = join(parent, 'source')
    const managed = join(parent, 'managed')
    const outside = join(parent, 'outside.txt')
    await mkdir(source)
    await mkdir(join(managed, 'sessions'), { recursive: true, mode: 0o700 })
    await writeFile(outside, 'no borrar')
    await symlink(outside, join(managed, 'sessions', 'escape'))

    await prepareManagedCodexHome(managed, source)

    await expect(lstat(join(managed, 'sessions'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(outside, 'utf8')).resolves.toBe('no borrar')
  })

  it('rechaza roots relativos, iguales al origen o sustituidos por symlink', async () => {
    const parent = await temporaryRoot()
    const source = join(parent, 'source')
    const target = join(parent, 'target')
    const managed = join(parent, 'managed-link')
    await mkdir(source)
    await mkdir(target)
    await symlink(target, managed)

    await expect(prepareManagedCodexHome('relative', source)).rejects.toThrow(/absoluta distinta/)
    await expect(prepareManagedCodexHome(source, source)).rejects.toThrow(/absoluta distinta/)
    await expect(prepareManagedCodexHome(managed, source)).rejects.toThrow(/gestionado inseguro/)
  })

  it('rechaza auth.json público o mayor al límite', async () => {
    const parent = await temporaryRoot()

    for (const fixture of ['public', 'oversized']) {
      const source = join(parent, `${fixture}-source`)
      const managed = join(parent, `${fixture}-managed`)
      await mkdir(source)
      const auth = join(source, 'auth.json')
      await writeFile(auth, '{}', { mode: 0o600 })
      if (fixture === 'public') await chmod(auth, 0o644)
      else await truncate(auth, 2 * 1024 * 1024 + 1)

      await expect(prepareManagedCodexHome(managed, source)).rejects.toThrow(
        fixture === 'public' ? /permisos 0600/ : /archivo regular único/,
      )
    }
  })
})
