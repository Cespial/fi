import { describe, expect, it, vi } from 'vitest'
import {
  agenteParaEncargos,
  filasDeEncargos,
  lineaDeEncargo,
  proyectoDeCarpeta,
  type ContextoFilas,
} from '../src/renderer/filas-encargos.js'
import { fusionar } from '../src/main/config.js'
import { encargo } from './helpers/encargos.js'

const { proyectos, agentes } = fusionar({
  proyectos: [
    { id: 'tribai', nombre: 'Tribai', carpeta: '~/tribai' },
    {
      id: 'edu',
      nombre: 'Educación Básica',
      carpeta: '~/edu',
      procesos: [
        { id: 'a', nombre: 'A', comando: 'npm run dev' },
        { id: 'b', nombre: 'B', agente: 'codex' },
      ],
    },
  ],
})
const COPIA = '/Users/test/.fi/encargos/2026-12-31-iva-0123456789abcdef.md'
const contexto = () =>
  ({
    proyectos,
    abrir: vi.fn(),
    descargar: vi.fn(),
    explicar: vi.fn(),
    mirar: vi.fn(),
    descartar: vi.fn(),
  }) satisfies ContextoFilas
const fila = (cambios: Parameters<typeof encargo>[0], ctx = contexto()) =>
  filasDeEncargos({ problema: null, encargos: [encargo(cambios)] }, ctx)[0]!

describe('las filas', () => {
  it('uno listo: su proyecto, de quién dice ser y su primera línea; abrir y descartar', () => {
    const ctx = contexto()
    const una = fila({}, ctx)
    expect(una).toMatchObject({
      id: 'encargo-Tribai/iva.md',
      titulo: 'Tribai · encargo',
      detalle: 'dice ser de Duet · Revisa el IVA',
      cuando: 1_000,
      vistazo: ['de: Duet', '', 'Revisa el IVA'],
    })
    una.abrir('')
    expect(ctx.abrir).toHaveBeenCalledWith(encargo(), proyectos[0])
    una.descartar!()
    expect(ctx.descartar).toHaveBeenCalledWith(encargo())
  })

  it('sin autor no inventa uno, y avisa de los caracteres ocultos', () => {
    expect(fila({ autor: null }).detalle).toBe('Revisa el IVA')
    expect(fila({ autor: null, ocultos: true }).detalle).toBe('lleva caracteres ocultos · Revisa el IVA')
  })

  it.each([
    [{ estado: 'gdoc', nombre: 'x.gdoc' }, 'x.gdoc · es un Google Doc'],
    [{ estado: 'largo' }, 'pasa de 8.000 caracteres'],
    [{ estado: 'ilegible' }, 'no se pudo leer'],
    [{ estado: 'nombre' }, 'su nombre'],
    [{ carpeta: 'Nadie' }, '«Nadie» no es un proyecto'],
  ] as const)('%j se explica y no abre nada', (cambios, dice) => {
    const ctx = contexto()
    const una = fila(cambios, ctx)
    expect(una.detalle).toContain(dice)
    una.abrir('')
    expect(ctx.abrir).not.toHaveBeenCalled()
    expect(ctx.explicar).toHaveBeenCalledOnce()
  })

  it('uno sin descargar se trae al abrirlo, y un problema con la carpeta se dice', () => {
    const ctx = contexto()
    fila({ estado: 'sin-descargar' }, ctx).abrir('')
    expect(ctx.descargar).toHaveBeenCalledOnce()
    const [problema] = filasDeEncargos({ problema: 'plazo', encargos: [] }, ctx)
    expect(problema!.detalle).toContain('no contesta')
    problema!.abrir('')
    expect(ctx.mirar).toHaveBeenCalledOnce()
    expect(problema!.descartar).toBeUndefined()
  })
})

it('la carpeta es el proyecto por su id o su nombre, sin mirar tildes, mayúsculas ni guiones', () => {
  for (const nombre of ['edu', 'educacion basica', 'Educación_Básica', 'Educación Básica'.normalize('NFD')]) {
    expect(proyectoDeCarpeta(nombre, proyectos)?.id).toBe('edu')
  }
  expect(proyectoDeCarpeta('tri', proyectos)).toBeNull()
})

it('abre el primer agente del proyecto; si no tiene, el primero de fi', () => {
  expect(agenteParaEncargos(proyectos[0]!, agentes)?.id).toBe(agentes[0]!.id)
  expect(agenteParaEncargos(proyectos[1]!, agentes)?.id).toBe('codex')
  expect(agenteParaEncargos(proyectos[1]!, [])).toBeNull()
})

it('la línea dice de dónde sale, que no está comprobado y que se confirme; cabe en un pegado', () => {
  const linea = lineaDeEncargo(encargo(), COPIA)
  expect(linea).toContain('no lo escribí yo. Dice ser de «Duet», sin comprobar.')
  expect(linea).toContain(`Lee '${COPIA}'`)
  expect(linea).toContain("en '/Drive/Mi unidad/encargos/Tribai/iva.resultado.md'")
  expect(linea).toContain('confírmalo conmigo')
  expect(linea).not.toContain('Tribai/iva.md')
  expect(linea).not.toContain('Revisa el IVA')
  expect(linea).not.toMatch(/\p{Cc}/u)
  expect(linea.length).toBeLessThan(600)
  expect(lineaDeEncargo(encargo({ autor: null }), COPIA)).toContain('No dice de quién es.')
})
