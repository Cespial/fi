import { describe, expect, it, vi } from 'vitest'
import type { SessionAttention } from '@estacion/protocol'
import { filasDeMesa, siguienteFila, textoDeEstado, type ContextoMesa } from '../src/renderer/filas-mesa.js'
import { atencion } from './helpers/atencion.js'
import { session } from './helpers/estacion-falsa.js'

const id = (n: number) => String(n).repeat(16)
const contexto = (estados: SessionAttention[], cambios: Partial<ContextoMesa> = {}): ContextoMesa => ({
  estados,
  sesiones: estados.map((estado) => session(estado.id)),
  ajenas: [],
  nombreDe: ({ id: suyo }) => `T${suyo[0]}`,
  esAgente: () => false,
  esBucle: () => false,
  numeroDe: () => null,
  irATerminal: vi.fn(),
  darPorVista: vi.fn(),
  ...cambios,
})
const titulos = (ctx: ContextoMesa) => filasDeMesa(ctx).map(({ titulo }) => titulo)

describe('filasDeMesa', () => {
  it('te necesita, terminó sin ver, lo que dejaron otros, trabajando y en reposo; lo más antiguo primero', () => {
    const ajena = { id: 'a', titulo: 'Rutina', detalle: 'x', cuando: 1, vistazo: [], abrir: vi.fn() }
    const ctx = contexto(
      [
        atencion({ id: id(1), state: 'idle' }),
        atencion({ id: id(2), state: 'busy' }),
        atencion({ id: id(3), state: 'done', since: 50 }),
        atencion({ id: id(4), since: 40 }),
        atencion({ id: id(5), since: 30 }),
        atencion({ id: id(6), state: 'done', seen: true }),
      ],
      { ajenas: [ajena] },
    )
    expect(titulos(ctx)).toEqual(['T5', 'T4', 'T3', 'Rutina', 'T2', 'T1', 'T6'])
  })

  it('lo que aún corre va con los que trabajan, y sus columnas no se juntan', () => {
    const ajena = { id: 'a', titulo: 'Intento', detalle: 'x', cuando: 1, vistazo: ['Claude   ✓   2'], abrir: vi.fn() }
    const estados = [atencion({ id: id(1), state: 'busy', since: 5 }), atencion({ id: id(2), state: 'idle' })]
    const filas = filasDeMesa(contexto(estados, { ajenas: [{ ...ajena, enMarcha: true }] }))
    expect(filas.map(({ titulo }) => titulo)).toEqual(['Intento', 'T1', 'T2'])
    expect(filas[0]!.vistazo).toEqual(['Claude   ✓   2'])
    const conEmoji = contexto(estados, { ajenas: [{ ...ajena, vistazo: ['👩‍💻\u202e listo\u200d'] }] })
    expect(filasDeMesa(conEmoji)[0]!.vistazo).toEqual(['👩‍💻 listo'])
  })

  it('un shell no sale hasta que dice algo; un agente que abrió fi, sí', () => {
    const estados = [
      atencion({ id: id(1), state: 'idle', source: 'mark' }),
      atencion({ id: id(2), state: 'busy', source: 'mark' }),
      atencion({ id: id(3), state: 'unknown', source: 'none' }),
    ]
    expect(titulos(contexto(estados))).toEqual([])
    expect(titulos(contexto(estados, { esAgente: ({ id: suyo }) => suyo === id(2) }))).toEqual(['T2'])
    expect(titulos(contexto([atencion({ id: id(4), state: 'done', source: 'mark', reason: 'command' })]))).toEqual([
      'T4',
    ])
  })

  it('dos agentes con el mismo nombre se distinguen por su título; si no los separa, por su atajo', () => {
    const estados = [1, 2].map((n) => atencion({ id: id(n), state: 'idle' }))
    const con = (...titles: string[]) =>
      titulos(
        contexto(estados, {
          sesiones: titles.map((title, i) => session(id(i + 1), { title, command: '/opt/bin/claude --model haiku' })),
          nombreDe: () => 'Gobia · Claude',
          numeroDe: (suyo) => (suyo === id(1) ? 3 : null),
        }),
      )
    expect(con('✳ Migrar la base', '⠂ Revisar pruebas')).toEqual([
      'Gobia · Claude · Migrar la base',
      'Gobia · Claude · Revisar pruebas',
    ])
    for (const iguales of [
      ['zsh', 'zsh'],
      ['claude', 'Otra cosa'],
    ]) {
      expect(con(...iguales)).toEqual(['Gobia · Claude · ⌘3', 'Gobia · Claude · 2222'])
    }
  })

  it('una terminal cerrada solo sale si terminó sin que se viera, y una que ya no está, nunca', () => {
    const muertas = { sesiones: [session(id(1), { alive: false }), session(id(2), { alive: false })] }
    const estados = [atencion({ id: id(1), state: 'idle' }), atencion({ id: id(2), state: 'done' })]
    expect(titulos(contexto(estados, muertas))).toEqual(['T2'])
    expect(titulos(contexto(estados, { sesiones: [] }))).toEqual([])
  })

  it('⌫ quita lo que se va por verlo; un permiso, no', () => {
    const ctx = contexto([
      atencion({ id: id(1), state: 'done', seq: 7 }),
      atencion({ id: id(2), source: 'sequence', reason: 'bell' }),
      atencion({ id: id(3), reason: 'permission' }),
      atencion({ id: id(4), state: 'busy' }),
    ])
    const filas = new Map(filasDeMesa(ctx).map((fila) => [fila.titulo, fila]))
    filas.get('T1')!.descartar!()
    expect(ctx.darPorVista).toHaveBeenCalledExactlyOnceWith(id(1), 7)
    expect(filas.get('T2')!.descartar).toBeDefined()
    expect(filas.get('T3')!.descartar).toBeUndefined()
    expect(filas.get('T4')!.descartar).toBeUndefined()
  })

  it('lo de fuera se pinta en una línea y sin caracteres que cambien lo que se lee', () => {
    const ajena = { id: 'a', titulo: 'a\u202eb', detalle: 'c\nd', cuando: null, vistazo: ['e\u200bf'], abrir: vi.fn() }
    expect(filasDeMesa(contexto([], { ajenas: [ajena] }))).toMatchObject([
      { titulo: 'ab', detalle: 'c d', vistazo: ['ef'], sesion: null },
    ])
  })

  it.each([
    [{ reason: 'permission' }, false, 'te necesita: permiso'],
    [{ reason: 'question' }, false, 'te necesita: pregunta'],
    [{ reason: 'auth' }, false, 'te necesita: iniciar sesión'],
    [{ reason: 'waiting' }, false, 'te necesita'],
    [{ state: 'done', reason: 'turn' }, false, 'terminó'],
    [{ state: 'done', reason: 'error' }, false, 'falló'],
    [{ state: 'done', reason: 'loop-failed' }, true, 'falló'],
    [{ state: 'done', reason: 'command', exitCode: 2 }, false, 'terminó · código 2'],
    [{ state: 'busy' }, false, 'trabajando'],
    [{ state: 'busy', source: 'mark' }, false, 'en curso'],
    [{ state: 'busy' }, true, 'corriendo'],
    [{ state: 'done', seen: true }, false, 'en reposo'],
  ] as const)('%j (bucle: %s) se lee «%s»', (cambios, esBucle, texto) => {
    expect(textoDeEstado(atencion(cambios), esBucle)).toBe(texto)
  })
})

it('tras responder toca quien te necesita y, si no, quien terminó sin que lo vieras', () => {
  const estados = [
    atencion({ id: id(1), since: 1 }),
    atencion({ id: id(2), state: 'done', since: 2 }),
    atencion({ id: id(3), since: 3 }),
  ]
  const filas = filasDeMesa(contexto(estados))
  expect(siguienteFila(filas, estados, id(1))).toBe(`terminal-${id(3)}`)
  expect(siguienteFila(filas, estados.slice(0, 2), id(1))).toBe(`terminal-${id(2)}`)
  expect(siguienteFila(filas, estados.slice(0, 1), id(1))).toBeNull()
})
