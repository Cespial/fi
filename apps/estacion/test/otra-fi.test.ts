import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { nombreDeApp, otraFiAbierta } from '../src/main/otra-fi.js'

let userData: string
let proceso: ChildProcess

beforeEach(async () => {
  userData = await mkdtemp(join(tmpdir(), 'otra-fi-'))
  proceso = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'])
  await new Promise((resolver) => proceso.stdout!.once('data', resolver))
  await symlink(`Mac-de-Alguien.local-${proceso.pid}`, join(userData, 'SingletonLock'))
})
afterEach(async () => {
  proceso.kill()
  await rm(userData, { recursive: true, force: true })
  vi.restoreAllMocks()
})

it('dice cuál es la que está abierta solo si es otro archivo', async () => {
  expect(basename((await otraFiAbierta(userData, '/bin/ls'))!)).toBe(basename(process.execPath))
  expect(await otraFiAbierta(userData, process.execPath)).toBeNull()
})

it('sin bloqueo que leer no dice nada', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  expect(await otraFiAbierta(join(userData, 'no-existe'), '/bin/ls')).toBeNull()
})

it('nombra la app como la ve el usuario', () => {
  expect(nombreDeApp('/x/dist/anterior/fi-1034.app')).toBe('fi-1034')
})
