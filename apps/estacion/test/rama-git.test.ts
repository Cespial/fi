import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { leerRama } from '../src/main/rama-git.js'

let raiz: string
beforeEach(async () => {
  raiz = await realpath(await mkdtemp(join(tmpdir(), 'fi-rama-')))
})
afterEach(() => rm(raiz, { recursive: true, force: true }))

const git = (...args: string[]) =>
  execFileSync('/usr/bin/git', ['-C', raiz, '-c', 'user.name=x', '-c', 'user.email=x@x', ...args], {
    encoding: 'utf8',
    env: { HOME: raiz, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim()
const conHead = async (contenido: string) => {
  await mkdir(join(raiz, '.git'), { recursive: true })
  await writeFile(join(raiz, '.git/HEAD'), contenido)
  return leerRama(raiz)
}

it('la rama de un repositorio real, desde una subcarpeta, un worktree y sin rama', async () => {
  git('init', '-b', 'fi/uno')
  await mkdir(join(raiz, 'a/b'), { recursive: true })
  expect(await leerRama(join(raiz, 'a/b'))).toBe('fi/uno')
  git('commit', '--allow-empty', '-m', 'x')
  git('worktree', 'add', '-b', 'dos', join(raiz, 'otro'))
  expect(await leerRama(join(raiz, 'otro'))).toBe('dos')
  git('checkout', '--detach')
  expect(await leerRama(raiz)).toBe(git('rev-parse', 'HEAD').slice(0, 7))
})

it('una ruta relativa en el archivo .git parte de su carpeta, como en un submódulo', async () => {
  await conHead('ref: refs/heads/main\n')
  await mkdir(join(raiz, 'sub'))
  await writeFile(join(raiz, 'sub/.git'), 'gitdir: ../.git\n')
  expect(await leerRama(join(raiz, 'sub'))).toBe('main')
  await writeFile(join(raiz, 'sub/.git'), 'otra cosa\n')
  expect(await leerRama(join(raiz, 'sub'))).toBeNull()
})

it('sin repositorio, o en una carpeta que ya no existe, no hay rama', async () => {
  expect(await leerRama(raiz)).toBeNull()
  expect(await leerRama(join(raiz, 'no/existe'))).toBeNull()
})

it.each([
  ['vacío', ''],
  ['que no es de Git', 'clave: secreta\n'],
  ['con un control', 'ref: refs/heads/a\u001b[31m\n'],
  ['con un bidireccional', 'ref: refs/heads/a\u202eb\n'],
  ['con más de una línea', 'ref: refs/heads/a\nb\n'],
  ['enorme', `ref: refs/heads/${'a'.repeat(5_000)}\n`],
  ['de reftable', 'ref: refs/heads/.invalid\n'],
  ['fuera de las ramas', 'ref: refs/remotes/origin/main\n'],
])('un HEAD %s no se muestra', async (_caso, contenido) => {
  expect(await conHead(contenido)).toBeNull()
})

it('un FIFO en el sitio de HEAD no la deja esperando', async () => {
  await mkdir(join(raiz, '.git'))
  execFileSync('/usr/bin/mkfifo', [join(raiz, '.git/HEAD')])
  expect(await leerRama(raiz)).toBeNull()
})
