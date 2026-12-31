import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { anadirProyecto, ConfigIntacta, quitarProyecto } from '../src/main/escribir-config.js'
import type { ProyectoConfig } from '../src/shared/config-tipos.js'

const WEB: ProyectoConfig = {
  id: 'web',
  nombre: 'Web',
  carpeta: '~/web',
  procesos: [{ id: 'dev', nombre: 'dev', comando: 'npm run dev', agente: null, soloLectura: false }],
  bucles: [],
}
const ESCRITO = {
  id: 'web',
  nombre: 'Web',
  carpeta: '~/web',
  procesos: [{ id: 'dev', nombre: 'dev', comando: 'npm run dev' }],
}
const A = { id: 'a', nombre: 'A', carpeta: '~/a', loQueSea: 1 }

let casa: string
let ruta: string
beforeEach(async () => {
  casa = await realpath(await mkdtemp(join(tmpdir(), 'fi-escribir-')))
  await mkdir(join(casa, '.fi'), { mode: 0o700 })
  ruta = join(casa, '.fi/config.json')
})
afterEach(() => rm(casa, { recursive: true, force: true }))

const poner = (texto: string, modo = 0o644) => writeFile(ruta, texto, { mode: modo })
const leer = async () => JSON.parse(await readFile(ruta, 'utf8')) as Record<string, unknown>
const anadir = () => anadirProyecto(ruta, async () => WEB)

describe('añadir y quitar en config.json', () => {
  it('sin archivo lo crea, solo para el usuario y sin copia; también sin carpeta', async () => {
    await rm(join(casa, '.fi'), { recursive: true })
    await anadir()
    expect(await leer()).toEqual({ proyectos: [ESCRITO] })
    expect((await stat(ruta)).mode & 0o777).toBe(0o600)
    expect(await readdir(join(casa, '.fi'))).toEqual(['config.json'])
  })

  it('conserva lo demás y sus permisos, y guarda lo de antes', async () => {
    const antes = '{ "raro": 1.0, "proyectos": [] }\n'
    await poner(antes, 0o640)
    await anadir()
    expect(await leer()).toEqual({ raro: 1, proyectos: [ESCRITO] })
    expect(await readFile(ruta, 'utf8')).toContain('"raro": 1.0')
    expect((await stat(ruta)).mode & 0o777).toBe(0o640)
    expect(await readFile(`${ruta}.anterior`, 'utf8')).toBe(antes)
    await quitarProyecto(ruta, 'web', '~/web')
    expect(await readFile(ruta, 'utf8')).toBe(antes)
    expect((await readdir(join(casa, '.fi'))).sort()).toEqual(['config.json', 'config.json.anterior'])
  })

  it('un enlace sigue siendo un enlace: cambia el destino', async () => {
    await mkdir(join(casa, 'dotfiles'))
    const destino = join(casa, 'dotfiles/fi.json')
    await writeFile(destino, '{}')
    await symlink('../dotfiles/fi.json', ruta)
    await anadir()
    expect((await lstat(ruta)).isSymbolicLink()).toBe(true)
    expect(JSON.parse(await readFile(destino, 'utf8'))).toEqual({ proyectos: [ESCRITO] })
    expect(await readdir(join(casa, 'dotfiles'))).toEqual(['fi.json'])
    expect(await readFile(`${ruta}.anterior`, 'utf8')).toBe('{}')
  })

  it('si cambia mientras se decide, empieza otra vez con lo nuevo', async () => {
    await poner('{"tema":"claro"}')
    const proponer = vi.fn(async () => {
      if (proponer.mock.calls.length === 1) await poner('{"tema":"oscuro"}')
      return WEB
    })
    await anadirProyecto(ruta, proponer)
    expect(proponer).toHaveBeenCalledTimes(2)
    expect(await leer()).toEqual({ tema: 'oscuro', proyectos: [ESCRITO] })
  })

  it('si alguien lo crea mientras se decide, no lo pisa', async () => {
    let primera = true
    await anadirProyecto(ruta, async () => {
      if (primera) await poner('{"tema":"claro"}')
      primera = false
      return WEB
    })
    expect(await leer()).toEqual({ tema: 'claro', proyectos: [ESCRITO] })
  })

  it('si no deja de cambiar, desiste', async () => {
    let n = 0
    const siempre = anadirProyecto(ruta, async () => {
      await poner(`{"n":${n++}}`)
      return WEB
    })
    await expect(siempre).rejects.toThrow('no deja de cambiar')
    expect(await leer()).toEqual({ n: 4 })
  })

  it.each([
    ['comentarios', '{\n  // tema\n  "tema": "claro"\n}', 'comentarios'],
    ['coma final', '{"tema":"claro",}', 'coma de más'],
    ['vacío', '', 'error de sintaxis'],
    ['BOM', '\ufeff{}', 'error de sintaxis'],
    ['una lista', '[]', 'no es un objeto'],
    ['proyectos que no son lista', '{"proyectos":{}}', 'no es una lista'],
    ['lleno', JSON.stringify({ proyectos: Array(32).fill(1) }), 'ya tiene 32'],
  ])('no toca uno con %s', async (_caso, texto, motivo) => {
    await poner(texto)
    await expect(anadir()).rejects.toThrow(motivo)
    expect(await readFile(ruta, 'utf8')).toBe(texto)
    expect(await readdir(join(casa, '.fi'))).toEqual(['config.json'])
  })

  it('no toca uno con bytes que no son UTF-8', async () => {
    const bytes = Buffer.from([0x7b, 0x22, 0xe9, 0x22, 0x3a, 0x31, 0x7d])
    await writeFile(ruta, bytes)
    await expect(anadir()).rejects.toThrow(ConfigIntacta)
    expect(await readFile(ruta)).toEqual(bytes)
  })

  it('no toca uno que otros pueden escribir, ni en una carpeta ajena, ni de solo lectura, ni con dos nombres', async () => {
    await poner('{}')
    await chmod(ruta, 0o666)
    await expect(anadir()).rejects.toThrow('otros usuarios pueden escribirlo')
    await chmod(ruta, 0o444)
    await expect(anadir()).rejects.toThrow('solo lectura')
    await chmod(ruta, 0o644)
    await chmod(join(casa, '.fi'), 0o777)
    await expect(anadir()).rejects.toThrow('pueden cambiar su carpeta')
    await rm(ruta)
    await expect(anadir()).rejects.toThrow('pueden cambiar su carpeta')
    await chmod(join(casa, '.fi'), 0o700)
    await poner('{}')
    await link(ruta, join(casa, 'otro'))
    await expect(anadir()).rejects.toThrow('enlace duro')
    expect(await readFile(ruta, 'utf8')).toBe('{}')
  })

  it('no toca un enlace roto ni una carpeta', async () => {
    await symlink('no-existe.json', ruta)
    await expect(anadir()).rejects.toThrow('enlace a un archivo que no existe')
    await rm(ruta)
    await mkdir(ruta)
    await expect(anadir()).rejects.toThrow('no es un archivo normal')
  })

  it('si no puede guardar la copia, no escribe', async () => {
    await poner('{}')
    await mkdir(join(`${ruta}.anterior`, 'algo'), { recursive: true })
    await expect(anadir()).rejects.toThrow()
    expect(await readFile(ruta, 'utf8')).toBe('{}')
    expect((await readdir(join(casa, '.fi'))).sort()).toEqual(['config.json', 'config.json.anterior'])
  })

  it('quita solo el que se enseñó', async () => {
    await poner(JSON.stringify({ proyectos: [null, A, ESCRITO, { ...A, id: 'r' }, { ...A, id: 'r' }] }))
    await expect(quitarProyecto(ruta, 'a', '~/otra')).rejects.toThrow('cambió')
    await expect(quitarProyecto(ruta, 'nadie', '~/a')).rejects.toThrow('cambió')
    await expect(quitarProyecto(ruta, 'r', '~/a')).rejects.toThrow('hay 2 proyectos con el id «r»')
    await quitarProyecto(ruta, 'web', '~/web')
    expect((await leer()).proyectos).toEqual([null, A, { ...A, id: 'r' }, { ...A, id: 'r' }])
  })
})
