import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { copiarEncargo } from '../src/main/encargos/copiar.js'
import { encargo } from './helpers/encargos.js'

let home: string
let copias: string
const DIA = new Date(2026, 11, 31, 1)
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'fi-copias-'))
  copias = join(home, '.fi/encargos')
  vi.stubEnv('HOME', home)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

it('guarda el texto en un archivo solo del usuario, con un nombre sin espacios ni tildes', async () => {
  const este = encargo({ nombre: 'Revisión del IVA (1).md' })
  const ruta = await copiarEncargo(este, DIA)
  expect(ruta).toBe(join(copias, `2026-12-31-revision-del-iva-1-${este.huella}.md`))
  expect(await readFile(ruta, 'utf8')).toBe(este.texto)
  expect([(await lstat(ruta)).mode & 0o777, (await lstat(copias)).mode & 0o777]).toEqual([0o600, 0o700])
  expect(await copiarEncargo(encargo({ nombre: '日本.md' }), DIA)).toContain('/2026-12-31-encargo-')
})

it('no reescribe una copia igual; una alterada o vuelta enlace la sustituye sin tocar el destino', async () => {
  const este = encargo()
  const ruta = await copiarEncargo(este, DIA)
  const { ino } = await lstat(ruta)
  await copiarEncargo(este, DIA)
  expect((await lstat(ruta)).ino).toBe(ino)

  await writeFile(ruta, 'otra cosa')
  await copiarEncargo(este, DIA)
  expect(await readFile(ruta, 'utf8')).toBe(este.texto)

  const ajeno = join(home, 'ajeno.md')
  await writeFile(ajeno, 'mío')
  await rm(ruta)
  await symlink(ajeno, ruta)
  await copiarEncargo(este, DIA)
  expect((await lstat(ruta)).isFile()).toBe(true)
  expect(await readFile(ajeno, 'utf8')).toBe('mío')
})

it('no escribe si la carpeta es un enlace o la pueden cambiar otros', async () => {
  await mkdir(join(home, '.fi'))
  await mkdir(join(home, 'fuera'))
  await symlink(join(home, 'fuera'), copias)
  await expect(copiarEncargo(encargo(), DIA)).rejects.toThrow('solo tuya')
  expect(await readdir(join(home, 'fuera'))).toEqual([])
})

it('conserva las 50 últimas, contando la nueva, y nada que no sea suyo', async () => {
  await mkdir(copias, { recursive: true, mode: 0o700 })
  await writeFile(join(copias, 'notas.md'), 'mías')
  for (let i = 0; i < 55; i++) {
    const vieja = join(copias, `2026-01-01-x-${String(i).padStart(16, '0')}.md`)
    await writeFile(vieja, 'x')
    await utimes(vieja, i + 1, i + 1)
  }
  const ruta = await copiarEncargo(encargo(), DIA)
  const quedan = await readdir(copias)
  expect(quedan).toHaveLength(51)
  expect(quedan).toContain('notas.md')
  expect(quedan).toContain(ruta.split('/').at(-1))
  expect(quedan).not.toContain(`2026-01-01-x-${'5'.padStart(16, '0')}.md`)
  expect(quedan).toContain(`2026-01-01-x-${'6'.padStart(16, '0')}.md`)
})
