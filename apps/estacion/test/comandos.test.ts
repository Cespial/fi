import { describe, expect, it, vi } from 'vitest'
import { construirComandos, type ContextoComandos } from '../src/renderer/comandos.js'
import { filtrarComandos } from '../src/renderer/paleta-filtro.js'

const sesion = (id: string, cambios: Partial<ContextoComandos['sesiones'][number]> = {}) => ({
  tipo: 'terminal' as const,
  id,
  titulo: id,
  detalle: '~/fi',
  estado: null,
  ...cambios,
})
const contexto = (cambios: Partial<ContextoComandos> = {}): ContextoComandos => ({
  conectado: true,
  chatPropio: false,
  seleccion: { tipo: 'terminal', id: 't1' },
  sesiones: [sesion('t1', { titulo: 'zsh', detalle: '~/estacion' }), sesion('t2', { titulo: 'claude' })],
  paneles: 1,
  puedeDividir: true,
  ampliado: false,
  hayAtencion: false,
  pendientes: 0,
  rutinas: 0,
  reanudables: 0,
  reanudarAgente: null,
  terminarActualizacion: null,
  dictar: null,
  ordenChats: 'recencia',
  hayChats: false,
  puedeRevisarDiff: false,
  emitir: vi.fn(),
  abrirSelectorAgentes: vi.fn(),
  abrirSelectorProyectos: vi.fn(),
  abrirReanudar: vi.fn(),
  abrirBandeja: vi.fn(),
  abrirRutinas: vi.fn(),
  revisarDiff: vi.fn(),
  cambiarOrdenChats: vi.fn(),
  ...cambios,
})
const por = (ctx: ContextoComandos, titulo: string) => {
  const comando = construirComandos(ctx).find((candidato) => candidato.titulo === titulo)
  if (comando === undefined) throw new Error(`no existe «${titulo}»`)
  return comando
}
const aLaVista = (ctx: ContextoComandos) =>
  construirComandos(ctx)
    .filter(({ soloAlBuscar }) => !soloAlBuscar)
    .map(({ titulo }) => titulo)

describe('construirComandos', () => {
  it('la bandeja y las rutinas, solo si hay', () => {
    const ctx = contexto({ pendientes: 2, rutinas: 1 })
    expect(aLaVista(ctx).slice(0, 5)).toEqual([
      'Abrir agente…',
      'Proyectos…',
      'Bandeja (2)…',
      'Rutinas…',
      'Nueva terminal',
    ])
    por(ctx, 'Bandeja (2)…').ejecutar()
    por(ctx, 'Rutinas…').ejecutar()
    expect(ctx.abrirBandeja).toHaveBeenCalledOnce()
    expect(ctx.abrirRutinas).toHaveBeenCalledOnce()
  })

  it('en reposo, la lista corta y en su orden', () => {
    expect(aLaVista(contexto())).toEqual([
      'Abrir agente…',
      'Proyectos…',
      'Nueva terminal',
      'Dividir a la derecha',
      'Dividir abajo',
      'Buscar…',
      'Limpiar pantalla',
      'Barra lateral',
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
      'Proyectos…',
      'Nueva terminal',
      'Dividir a la derecha',
      'Dividir abajo',
      'Ampliar panel',
      'Cerrar panel',
      'Siguiente que te necesita',
      'Buscar…',
      'Limpiar pantalla',
      'Barra lateral',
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
    expect(aLaVista(contexto({ dictar, seleccion: null }))).not.toContain('Dictar')
  })

  it('no ofrece lo que no se puede: sin conexión o sin terminal', () => {
    const terminarActualizacion = vi.fn()
    expect(aLaVista(contexto({ conectado: false, reanudables: 1, terminarActualizacion }))).toEqual([
      'Buscar…',
      'Limpiar pantalla',
      'Barra lateral',
      'Terminar proceso',
    ])
    expect(aLaVista(contexto({ seleccion: null, paneles: 2 }))).toEqual([
      'Abrir agente…',
      'Proyectos…',
      'Nueva terminal',
      'Barra lateral',
    ])
  })

  it.each([
    ['Nueva terminal', '⌘T', 'nueva-terminal'],
    ['Dividir a la derecha', '⌘D', 'dividir-derecha'],
    ['Dividir abajo', '⇧⌘D', 'dividir-abajo'],
    ['Ampliar panel', '⇧⌘↵', 'ampliar-panel'],
    ['Cerrar panel', '⌥⌘W', 'cerrar-panel'],
    ['Siguiente que te necesita', '⌘U', 'siguiente-atencion'],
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
      ['Proyectos…', ctx.abrirSelectorProyectos],
      ['Reanudar agentes (3)…', ctx.abrirReanudar],
      ['Terminar la actualización…', terminarActualizacion],
      ['Reanudar agente', reanudarAgente],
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

  it('solo las nueve primeras llevan atajo, y un chat oculto no corre los números', () => {
    const sesiones = [
      sesion('c1', { tipo: 'chat' }),
      ...Array.from({ length: 10 }, (_, indice) => sesion(`t${indice}`)),
    ]
    const suyas = construirComandos(contexto({ sesiones })).filter(({ id }) => id.startsWith('sesion-'))
    expect(suyas.map(({ atajo }) => atajo)).toEqual([
      ...['⌘2', '⌘3', '⌘4', '⌘5', '⌘6', '⌘7', '⌘8', '⌘9'],
      undefined,
      undefined,
    ])
  })

  it('con chatPropio añade las acciones del chat que se pueden hacer', () => {
    const ctx = contexto({
      chatPropio: true,
      hayChats: true,
      puedeRevisarDiff: true,
      seleccion: { tipo: 'chat', id: 'c1' },
      sesiones: [sesion('c1', { tipo: 'chat', titulo: 'Plan' })],
    })
    for (const titulo of ['Renombrar chat', 'Borrar chat', 'Plan']) por(ctx, titulo).ejecutar()
    expect(vi.mocked(ctx.emitir).mock.calls.flat()).toEqual(['chat-renombrar:c1', 'chat-borrar:c1', 'sesion-1'])
    por(ctx, 'Revisar cambios del worktree').ejecutar()
    expect(ctx.revisarDiff).toHaveBeenCalledOnce()
    por({ ...ctx, ordenChats: 'proyecto' }, 'Ordenar chats por recientes').ejecutar()
    expect(ctx.cambiarOrdenChats).toHaveBeenCalledOnce()
    expect(aLaVista(contexto({ chatPropio: true })).filter((titulo) => /chat|worktree/.test(titulo))).toEqual([])
  })

  it('no repite identificadores', () => {
    const ids = construirComandos(
      contexto({ chatPropio: true, seleccion: { tipo: 'chat', id: 'c' }, hayChats: true, puedeRevisarDiff: true }),
    ).map(({ id }) => id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})
