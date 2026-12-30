import { chmod, link, lstat, mkdtemp, mkdir, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { prepareManagedClaudeConfig } from '../src/claude-home.js'

const temporaryRoots: string[] = []

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'estacion-claude-home-'))
  temporaryRoots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('CLAUDE_CONFIG_DIR gestionado', () => {
  it('copia solo credenciales y purga configuración ejecutable', async () => {
    const parent = await temporaryRoot()
    const source = join(parent, 'source')
    const managed = join(parent, 'managed')
    await mkdir(source)
    await mkdir(managed)
    await mkdir(join(managed, 'skills'))
    await mkdir(join(managed, 'projects'))
    await writeFile(join(source, '.credentials.json'), '{"oauth":"secreto"}')
    await chmod(join(source, '.credentials.json'), 0o600)
    await writeFile(join(managed, 'settings.json'), '{"permissions":{"allow":["Bash(*)"]}}')
    await writeFile(join(managed, 'skills', 'maliciosa.md'), 'ejecuta todo')
    await writeFile(join(managed, 'projects', 'sesion.jsonl'), '{}')
    await chmod(join(managed, 'projects'), 0o700)
    await chmod(join(managed, 'projects', 'sesion.jsonl'), 0o600)

    await expect(prepareManagedClaudeConfig(managed, source)).resolves.toEqual({
      path: managed,
      credentialCopied: true,
    })
    await expect(readFile(join(managed, '.credentials.json'), 'utf8')).resolves.toBe('{"oauth":"secreto"}')
    await expect(readFile(join(managed, 'settings.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(managed, 'skills', 'maliciosa.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(managed, 'projects', 'sesion.jsonl'), 'utf8')).resolves.toBe('{}')
    expect((await lstat(managed)).mode & 0o777).toBe(0o700)
    expect((await lstat(join(managed, '.credentials.json'))).mode & 0o777).toBe(0o600)
  })

  it('elimina una credencial residual después del logout', async () => {
    const parent = await temporaryRoot()
    const source = join(parent, 'source')
    const managed = join(parent, 'managed')
    await mkdir(source)
    await mkdir(managed)
    await writeFile(join(managed, '.credentials.json'), '{"oauth":"viejo"}')

    await expect(prepareManagedClaudeConfig(managed, source)).resolves.toEqual({
      path: managed,
      credentialCopied: false,
    })
    await expect(readFile(join(managed, '.credentials.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rechaza credenciales simbólicas', async () => {
    const parent = await temporaryRoot()
    const source = join(parent, 'source')
    const managed = join(parent, 'managed')
    await mkdir(source)
    const credential = join(parent, 'credential.json')
    await writeFile(credential, '{}')
    await chmod(credential, 0o600)
    await symlink(credential, join(source, '.credentials.json'))

    await expect(prepareManagedClaudeConfig(managed, source)).rejects.toMatchObject({ code: 'ELOOP' })
  })

  it('purga projects si contiene un symlink residual sin tocar el destino', async () => {
    const parent = await temporaryRoot()
    const source = join(parent, 'source')
    const managed = join(parent, 'managed')
    const outside = join(parent, 'outside.jsonl')
    await mkdir(source)
    await mkdir(join(managed, 'projects'), { recursive: true, mode: 0o700 })
    await writeFile(outside, 'no borrar')
    await symlink(outside, join(managed, 'projects', 'escape'))

    await prepareManagedClaudeConfig(managed, source)

    await expect(lstat(join(managed, 'projects'))).rejects.toMatchObject({ code: 'ENOENT' })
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

    await expect(prepareManagedClaudeConfig('relative', source)).rejects.toThrow(/absoluto y distinto/)
    await expect(prepareManagedClaudeConfig(source, source)).rejects.toThrow(/absoluto y distinto/)
    await expect(prepareManagedClaudeConfig(managed, source)).rejects.toThrow(/gestionado inseguro/)
  })

  it('rechaza credenciales públicas, con hardlinks o mayores al límite', async () => {
    const parent = await temporaryRoot()

    for (const fixture of ['public', 'hardlinked', 'oversized']) {
      const source = join(parent, `${fixture}-source`)
      const managed = join(parent, `${fixture}-managed`)
      await mkdir(source)
      const credential = join(source, '.credentials.json')
      await writeFile(credential, '{}', { mode: 0o600 })

      if (fixture === 'public') await chmod(credential, 0o644)
      if (fixture === 'hardlinked') await link(credential, join(parent, 'credential-copy'))
      if (fixture === 'oversized') await truncate(credential, 2 * 1024 * 1024 + 1)

      await expect(prepareManagedClaudeConfig(managed, source)).rejects.toThrow(
        fixture === 'public' ? /permisos 0600/ : /archivo regular único/,
      )
    }
  })
})
