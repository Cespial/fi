import { execFile } from 'node:child_process'
import { chmod, link, mkdtemp, mkdir, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { isPrivateRuntimeState } from '../src/private-runtime-state.js'

const execFileAsync = promisify(execFile)
const temporaryRoots: string[] = []

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'estacion-private-runtime-state-'))
  temporaryRoots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('estado privado de runtimes', () => {
  it('acepta únicamente un árbol privado de directorios y archivos regulares', async () => {
    const root = await temporaryRoot()
    const state = join(root, 'state')
    await mkdir(join(state, 'nested'), { recursive: true, mode: 0o700 })
    await writeFile(join(state, 'nested', 'turn.jsonl'), '{}', { mode: 0o600 })

    await expect(isPrivateRuntimeState(state)).resolves.toBe(true)
  })

  it('rechaza symlinks, hardlinks y permisos visibles por otras cuentas', async () => {
    const root = await temporaryRoot()
    const outside = join(root, 'outside')
    await writeFile(outside, 'secret', { mode: 0o600 })

    const linked = join(root, 'linked')
    await mkdir(linked, { mode: 0o700 })
    await symlink(outside, join(linked, 'escape'))
    await expect(isPrivateRuntimeState(linked)).resolves.toBe(false)

    const hardlinked = join(root, 'hardlinked')
    await mkdir(hardlinked, { mode: 0o700 })
    await link(outside, join(hardlinked, 'state.db'))
    await expect(isPrivateRuntimeState(hardlinked)).resolves.toBe(false)

    const publicState = join(root, 'public')
    await mkdir(publicState, { mode: 0o700 })
    await writeFile(join(publicState, 'state.db'), 'x', { mode: 0o644 })
    await expect(isPrivateRuntimeState(publicState)).resolves.toBe(false)
  })

  it('rechaza archivos especiales, árboles demasiado profundos y estado mayor a 4 GiB', async () => {
    const root = await temporaryRoot()

    const special = join(root, 'special')
    await mkdir(special, { mode: 0o700 })
    await execFileAsync('/usr/bin/mkfifo', [join(special, 'pipe')])
    await chmod(join(special, 'pipe'), 0o600)
    await expect(isPrivateRuntimeState(special)).resolves.toBe(false)

    const deep = join(root, 'deep')
    await mkdir(deep, { mode: 0o700 })
    let cursor = deep
    for (let depth = 0; depth < 65; depth++) {
      cursor = join(cursor, 'd')
      await mkdir(cursor, { mode: 0o700 })
    }
    await expect(isPrivateRuntimeState(deep)).resolves.toBe(false)

    const huge = join(root, 'huge')
    await mkdir(huge, { mode: 0o700 })
    const sparse = join(huge, 'state.db')
    await writeFile(sparse, '', { mode: 0o600 })
    await truncate(sparse, 4 * 1024 * 1024 * 1024 + 1)
    await expect(isPrivateRuntimeState(huge)).resolves.toBe(false)
  })

  it('falla cerrado si el estado desaparece durante o antes de inspeccionarlo', async () => {
    const root = await temporaryRoot()
    await expect(isPrivateRuntimeState(join(root, 'missing'))).resolves.toBe(false)
  })
})
