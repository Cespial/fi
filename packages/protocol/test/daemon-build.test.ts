import { spawnSync } from 'node:child_process'
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { daemonBuildPath, readDaemonBuild, writeDaemonBuild } from '../src/daemon-build.js'

let carpeta: string
let socket: string
beforeEach(async () => {
  carpeta = await mkdtemp(join(tmpdir(), 'fi-build-'))
  socket = join(carpeta, 'daemon-v3.sock')
})
afterEach(() => rm(carpeta, { recursive: true, force: true }))

test('el registro es privado, reemplaza al anterior y no deja temporales', async () => {
  await writeDaemonBuild(socket, 'uno')
  await writeDaemonBuild(socket, 'dos')
  expect(await readDaemonBuild(socket)).toBe('dos')
  expect((await stat(daemonBuildPath(socket))).mode & 0o777).toBe(0o600)
  expect(await readdir(carpeta)).toEqual(['daemon-v3.build'])
})

test('sin registro, o con uno ilegible, no se sabe el build', async () => {
  expect(await readDaemonBuild(socket)).toBeNull()
  for (const contenido of ['', '{', '{"build":"uno"}', '{"pid":1,"build":"uno"}', '{"pid":-5,"build":"uno"}']) {
    await writeFile(daemonBuildPath(socket), contenido)
    expect(await readDaemonBuild(socket)).toBeNull()
  }
})

test('el registro de un proceso que ya murió no habla del daemon de ahora', async () => {
  const { pid } = spawnSync('/usr/bin/true')
  await writeDaemonBuild(socket, 'uno', pid)
  expect(await readDaemonBuild(socket)).toBeNull()
})
