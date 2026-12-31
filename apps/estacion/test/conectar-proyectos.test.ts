import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Config } from '../src/shared/config-tipos.js'
import { esMiradaCarpeta, type PropuestaProyecto } from '../src/shared/proyecto-nuevo.js'

const electron = vi.hoisted(() => ({ oyentes: new Map<string, (...args: unknown[]) => Promise<unknown>>() }))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (canal: string, manejador: () => Promise<unknown>) => electron.oyentes.set(canal, manejador),
    removeHandler: (canal: string) => electron.oyentes.delete(canal),
  },
}))
/** `open` abriría un editor en la pantalla de quien corre las pruebas. */
const abrir = vi.hoisted(() => vi.fn<(args: string[]) => Error | null>(() => null))
vi.mock('node:child_process', () => ({
  execFile: (_archivo: string, args: string[], hecho: (error: Error | null) => void) => hecho(abrir(args)),
}))
const { conectarProyectos } = await import('../src/main/conectar-proyectos.js')

let casa: string
let soltar: () => void
let deLaVentana = true
const aplicar = vi.fn<(config: Config) => void>()
const pedir = (canal: string, ...args: unknown[]) => electron.oyentes.get(`estacion:${canal}`)!({}, ...args)
const mirar = async () => {
  const { valor } = (await pedir('proyecto-mirar', join(casa, 'web'))) as { valor: PropuestaProyecto }
  expect(esMiradaCarpeta(valor)).toBe(true)
  return valor
}
const enDisco = () => readFile(join(casa, '.fi/config.json'), 'utf8')

beforeEach(async () => {
  casa = await realpath(await mkdtemp(join(tmpdir(), 'fi-conectar-')))
  vi.stubEnv('HOME', casa)
  await mkdir(join(casa, 'web/.git'), { recursive: true })
  await mkdir(join(casa, '.fi'))
  aplicar.mockClear()
  deLaVentana = true
  soltar = conectarProyectos(() => deLaVentana, aplicar)
})
afterEach(async () => {
  soltar()
  vi.unstubAllEnvs()
  await rm(casa, { recursive: true, force: true })
})

it('mirar no escribe; añadir escribe lo que se enseñó y la ventana lo sabe antes de la respuesta', async () => {
  const { proyecto, huella, impedimento } = await mirar()
  expect(impedimento).toBeNull()
  await expect(enDisco()).rejects.toThrow('ENOENT')
  // Dos ↵ a la vez: el segundo ya no encuentra nada que añadir.
  const [una, otra] = await Promise.all([1, 2].map(() => pedir('proyecto-anadir', join(casa, 'web'), huella)))
  expect(una).toEqual({ ok: true, valor: 'web' })
  expect(otra).toMatchObject({ ok: false, error: { message: expect.stringContaining('cambiaron') as string } })
  expect(aplicar).toHaveBeenCalledOnce()
  expect(aplicar.mock.lastCall![0].proyectos).toEqual([proyecto])
  expect(await pedir('proyecto-mirar', join(casa, 'web'))).toEqual({ ok: true, valor: null })

  expect(await pedir('proyecto-quitar', 'web', '~/web')).toEqual({ ok: true })
  expect(aplicar.mock.lastCall![0].proyectos).toEqual([])
  expect(JSON.parse(await enDisco())).toEqual({ proyectos: [] })
})

it('si lo que se proponía cambió, no escribe lo que nadie leyó', async () => {
  const { huella } = await mirar()
  await writeFile(join(casa, 'web/go.mod'), '')
  expect(await pedir('proyecto-anadir', join(casa, 'web'), huella)).toMatchObject({ ok: false })
  await expect(enDisco()).rejects.toThrow('ENOENT')
  expect((await mirar()).huella).not.toBe(huella)
})

it('con un archivo que no se puede tocar propone igual y dice por qué', async () => {
  const conComentario = '{ // mío\n "tema": "claro" }'
  await writeFile(join(casa, '.fi/config.json'), conComentario)
  const { huella, impedimento } = await mirar()
  expect(impedimento).toContain('comentarios')
  expect(await pedir('proyecto-anadir', join(casa, 'web'), huella)).toMatchObject({ ok: false })
  expect(await enDisco()).toBe(conComentario)
})

it('el id cuenta también los proyectos que fi descarta', async () => {
  await writeFile(join(casa, '.fi/config.json'), '{"proyectos":[{"id":"web"},7]}')
  expect((await mirar()).proyecto.id).toBe('web-2')
})

it('solo atiende a su ventana, y nunca un proyecto entero', async () => {
  const { proyecto, huella } = await mirar()
  for (const args of [[proyecto], [join(casa, 'web'), huella, proyecto], ['web', huella], [join(casa, 'web'), 'x']]) {
    await expect(pedir('proyecto-anadir', ...args)).rejects.toThrow('mensaje IPC inválido')
  }
  await expect(pedir('proyecto-quitar', '../x', '~/web')).rejects.toThrow('mensaje IPC inválido')
  deLaVentana = false
  await expect(pedir('proyecto-anadir', join(casa, 'web'), huella)).rejects.toThrow('mensaje IPC inválido')
  await expect(enDisco()).rejects.toThrow('ENOENT')
})

it('abre el archivo como texto, o dice que aún no está', async () => {
  expect(await pedir('config-abrir')).toEqual({ ok: true })
  expect(abrir).toHaveBeenCalledExactlyOnceWith(['-t', join(casa, '.fi/config.json')])
  abrir.mockReturnValueOnce(new Error('no existe'))
  expect(await pedir('config-abrir')).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining('aún no existe') as string },
  })
})
