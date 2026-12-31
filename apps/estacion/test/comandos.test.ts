import { describe, expect, it, vi } from 'vitest'
import { construirComandos, type ContextoComandos } from '../src/renderer/comandos.js'
import { filtrarComandos } from '../src/renderer/paleta-filtro.js'

const sesion = (id: string, cambios: Partial<ContextoComandos['sesiones'][number]> = {}) => ({
  id,
  titulo: id,
  detalle: '~/fi',
  estado: null,
  ...cambios,
})
const contexto = (cambios: Partial<ContextoComandos> = {}): ContextoComandos => ({
  conectado: true,
  enTerminal: true,
  sesiones: [sesion('t1', { titulo: 'zsh', detalle: '~/estacion' }), sesion('t2', { titulo: 'claude' })],
  paneles: 1,
  puedeDividir: true,
  ampliado: false,
  hayAtencion: false,
  mesa: false,
  rutinas: 0,
  reanudables: 0,
  reanudarAgente: null,
  terminarActualizacion: null,
  dictar: null,
  enviarAGrok: null,
  emitir: vi.fn(),
  abrirSelectorAgentes: vi.fn(),
  abrirSelectorProyectos: vi.fn(),
  abrirReanudar: vi.fn(),
  abrirRutinas: vi.fn(),
  abrirConfig: vi.fn(),
  ...cambios,
})
const por = (ctx: ContextoComandos, titulo: string) => {
  const comando = construirComandos(ctx).find((candidato) => candidato.titulo === titulo)
  if (comando === undefined) throw new Error(`no existe «${titulo}»`)
  return comando
}
const MESA = 'Mesa: responder a agentes'
const aLaVista = (ctx: ContextoComandos) =>
  construirComandos(ctx)
    .filter(({ soloAlBuscar }) => !soloAlBuscar)
    .map(({ titulo }) => titulo)

describe('construirComandos', () => {
  it('la mesa, si el daemon la tiene; las rutinas, solo si hay', () => {
    const ctx = contexto({ mesa: true, hayAtencion: true, rutinas: 1 })
    expect(aLaVista(ctx).slice(0, 5)).toEqual([
      'Abrir agente…',
      'Proyectos y conversaciones…',
      MESA,
      'Rutinas…',
      'Nueva terminal',
    ])
    expect(aLaVista(ctx)).not.toContain('Siguiente que te necesita')
    por(ctx, MESA).ejecutar()
    por(ctx, 'Rutinas…').ejecutar()
    expect(ctx.emitir).toHaveBeenCalledExactlyOnceWith('abrir-mesa')
    expect(ctx.abrirRutinas).toHaveBeenCalledOnce()
    expect(aLaVista(contexto({ mesa: true, conectado: false }))).not.toContain(MESA)
  })

  it('en reposo, la lista corta y en su orden', () => {
    expect(aLaVista(contexto())).toEqual([
      'Abrir agente…',
      'Proyectos y conversaciones…',
      'Nueva terminal',
      'Dividir a la derecha',
      'Dividir abajo',
      'Buscar…',
      'Limpiar pantalla',
      'Barra lateral',
      'Abrir configuración',
      'Terminar proceso',
    ])
  })

  it('lo demás aparece solo cuando se puede hacer', () => {
    const todo = contexto({
      paneles: 2,
      hayAtencion: true,
      reanudables: 3,
      terminarActualizacion: vi.fn(),
    })
    expect(aLaVista(todo)).toEqual([
      'Abrir agente…',
      'Proyectos y conversaciones…',
      'Nueva terminal',
      'Dividir a la derecha',
      'Dividir abajo',
      'Ampliar panel',
      'Cerrar panel',
      'Siguiente que te necesita',
      'Buscar…',
      'Limpiar pantalla',
      'Barra lateral',
      'Abrir configuración',
      'Terminar proceso',
      'Reanudar agentes (3)…',
      'Terminar la actualización…',
    ])
    expect(aLaVista(contexto({ paneles: 2, ampliado: true, puedeDividir: false }))).toContain('Restaurar paneles')
    expect(aLaVista(contexto({ puedeDividir: false }))).not.toContain('Dividir abajo')
  })

  it('«Dictar», solo donde se puede dictar', () => {
    const dictar = vi.fn()
    por(contexto({ dictar }), 'Dictar').ejecutar()
    expect(dictar).toHaveBeenCalledOnce()
    expect(aLaVista(contexto({ dictar, conectado: false }))).not.toContain('Dictar')
    expect(aLaVista(contexto({ dictar, enTerminal: false }))).not.toContain('Dictar')
  })

  it.each([
    ['encargar', 'Proyectos y conversaciones…'],
    ['intentos', 'Proyectos y conversaciones…'],
    ['retomar', 'Proyectos y conversaciones…'],
    ['conversaciones', 'Proyectos y conversaciones…'],
    ['añadir proyecto', 'Proyectos y conversaciones…'],
    ['encargos', MESA],
    ['duet', MESA],
    ['encargos de grok', MESA],
    ['dile', 'Dictar'],
    ['grok', 'Enviar a Grok'],
  ])('«%s» lleva a donde se hace', (consulta, titulo) => {
    const comandos = construirComandos(contexto({ mesa: true, dictar: vi.fn(), enviarAGrok: vi.fn() }))
    expect(filtrarComandos(comandos, consulta)[0]?.titulo).toBe(titulo)
  })

  it('no ofrece lo que no se puede: sin conexión o sin terminal', () => {
    const terminarActualizacion = vi.fn()
    expect(aLaVista(contexto({ conectado: false, reanudables: 1, terminarActualizacion }))).toEqual([
      'Buscar…',
      'Limpiar pantalla',
      'Barra lateral',
      'Abrir configuración',
      'Terminar proceso',
    ])
    expect(aLaVista(contexto({ enTerminal: false, paneles: 2 }))).toEqual([
      'Abrir agente…',
      'Proyectos y conversaciones…',
      'Nueva terminal',
      'Barra lateral',
      'Abrir configuración',
    ])
  })

  it.each([
    ['Nueva terminal', '⌘T', 'nueva-terminal'],
    ['Dividir a la derecha', '⌘D', 'dividir-derecha'],
    ['Dividir abajo', '⇧⌘D', 'dividir-abajo'],
    ['Ampliar panel', '⇧⌘↵', 'ampliar-panel'],
    ['Cerrar panel', '⌥⌘W', 'cerrar-panel'],
    ['Siguiente que te necesita', '⌘U', 'mesa'],
    ['Buscar…', '⌘F', 'buscar'],
    ['Limpiar pantalla', '⌘L', 'limpiar'],
    ['Ir al comando anterior', '⌘↑', 'comando-anterior'],
    ['Ir al comando siguiente', '⌘↓', 'comando-siguiente'],
    ['Copiar la salida del último comando', '⇧⌘C', 'copiar-salida'],
    ['Repetir al lado', '⌥⌘R', 'repetir-al-lado'],
    ['Barra lateral', '⌘B', 'alternar-sidebar'],
    ['Terminar proceso', '⌘W', 'matar'],
    ['zsh', '⌘1', 'sesion-1'],
    ['claude', '⌘2', 'sesion-2'],
  ])('«%s» (%s) emite %s', (titulo, atajo, accion) => {
    const ctx = contexto({ paneles: 2, hayAtencion: true })
    expect(por(ctx, titulo).atajo).toBe(atajo)
    por(ctx, titulo).ejecutar()
    expect(ctx.emitir).toHaveBeenCalledExactlyOnceWith(accion)
  })

  it('los que llevan a otro paso no hacen nada más', () => {
    const terminarActualizacion = vi.fn()
    const reanudarAgente = vi.fn()
    const ctx = contexto({ reanudables: 3, terminarActualizacion, reanudarAgente })
    for (const [titulo, paso] of [
      ['Abrir agente…', ctx.abrirSelectorAgentes],
      ['Proyectos y conversaciones…', ctx.abrirSelectorProyectos],
      ['Reanudar agentes (3)…', ctx.abrirReanudar],
      ['Terminar la actualización…', terminarActualizacion],
      ['Reanudar agente', reanudarAgente],
      ['Abrir configuración', ctx.abrirConfig],
    ] as const) {
      por(ctx, titulo).ejecutar()
      expect(paso).toHaveBeenCalledOnce()
    }
    expect(ctx.emitir).not.toHaveBeenCalled()
    expect(aLaVista(ctx)).not.toContain('Reanudar agente')
  })

  it('las sesiones salen al escribir su nombre, su carpeta o su estado', () => {
    const comandos = construirComandos(contexto({ sesiones: [sesion('Gobia', { estado: 'te necesita' })] }))
    for (const consulta of ['gob', '~/fi', 'te neces']) {
      expect(filtrarComandos(comandos, consulta)).toContainEqual(
        expect.objectContaining({ titulo: 'Gobia', detalle: '~/fi', estado: 'te necesita', soloAlBuscar: true }),
      )
    }
  })

  it('solo las nueve primeras llevan atajo', () => {
    const sesiones = Array.from({ length: 11 }, (_, indice) => sesion(`t${indice}`))
    const suyas = construirComandos(contexto({ sesiones })).filter(({ id }) => id.startsWith('sesion-'))
    expect(suyas.map(({ atajo }) => atajo)).toEqual([
      ...['⌘1', '⌘2', '⌘3', '⌘4', '⌘5', '⌘6', '⌘7', '⌘8', '⌘9'],
      undefined,
      undefined,
    ])
  })

  it('no repite identificadores', () => {
    const ids = construirComandos(contexto()).map(({ id }) => id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})
