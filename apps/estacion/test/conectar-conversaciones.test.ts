import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { esTandaConversaciones, type ConversacionHallada } from '../src/shared/conversaciones.js'
import { validarIpcDesdeRenderer } from '../src/shared/ipc-seguro.js'
import { idInventado } from './helpers/conversaciones-inventadas.js'

const electron = vi.hoisted(() => ({
  oyentes: new Map<string, (...args: unknown[]) => void>(),
  hilos: [] as unknown[][],
}))
vi.mock('electron', () => ({
  app: { getPath: () => '/datos' },
  ipcMain: {
    on: (canal: string, oyente: (...args: unknown[]) => void) => electron.oyentes.set(canal, oyente),
    removeListener: (canal: string) => electron.oyentes.delete(canal),
  },
}))
vi.mock('node:worker_threads', () => ({
  Worker: class {
    constructor(...args: unknown[]) {
      electron.hilos.push(args)
    }
    on = vi.fn()
    postMessage = vi.fn()
    terminate = vi.fn()
  },
}))
const { conectarConversaciones } = await import('../src/main/conectar-conversaciones.js')

class Hilo extends EventEmitter {
  postMessage = vi.fn()
  terminate = vi.fn(async () => 0)
}
const pedir = (...args: unknown[]) => electron.oyentes.get('estacion:conversaciones-buscar')!({}, ...args)
const HALLADA: ConversacionHallada = {
  id: idInventado(1),
  agente: 'claude',
  carpeta: '/casa/app',
  fecha: 1,
  titulo: 'hola',
  trozo: null,
  configDir: null,
}

const conProyecto = (id: string, arranque?: string | false) => ({
  id,
  nombre: id,
  carpeta: `/casa/${id}`,
  procesos: [],
  bucles: [],
  ...(arranque !== undefined && { arranque }),
})
const CONFIG = {
  arranque: 'Informe de {proyecto}\nen {carpeta}',
  proyectos: [conProyecto('app'), conProyecto('web', 'Mira {proyecto}.'), conProyecto('sin', false)],
}

describe('conectar la búsqueda en conversaciones', () => {
  let hilos: Hilo[]
  const enviar = vi.fn()
  const lanzar = () => {
    hilos.push(new Hilo())
    return hilos.at(-1)! as unknown as ReturnType<NonNullable<Parameters<typeof conectarConversaciones>[3]>>
  }
  beforeEach(() => {
    vi.useFakeTimers()
    hilos = []
    enviar.mockClear()
    electron.hilos.length = 0
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('no hay hilo hasta que se busca, y se cierra en reposo', () => {
    const soltar = conectarConversaciones(
      () => true,
      enviar,
      () => CONFIG,
      lanzar,
    )
    pedir(1, null, null)
    expect(hilos).toHaveLength(0)
    pedir(2, 'iva', '/casa/app')
    expect(hilos[0]!.postMessage).toHaveBeenCalledWith({
      n: 2,
      consulta: 'iva',
      carpeta: '/casa/app',
      arranques: [
        'Informe de app en /casa/app',
        'Informe de web en /casa/web Mira web.',
        'Informe de web en /casa/web',
        'Informe de sin en /casa/sin',
      ],
    })
    vi.advanceTimersByTime(30_000)
    expect(hilos[0]!.terminate).toHaveBeenCalled()
    pedir(3, 'iva', null)
    expect(hilos).toHaveLength(2)
    soltar()
    expect(hilos[1]!.terminate).toHaveBeenCalled()
    expect(electron.oyentes.size).toBe(0)
  })

  it('solo pasa lo bien formado, y solo atiende a su ventana', () => {
    conectarConversaciones(
      () => true,
      enviar,
      () => CONFIG,
      lanzar,
    )
    pedir(1, 'iva', null)
    const tanda = { n: 1, halladas: [HALLADA], fin: null }
    hilos[0]!.emit('message', tanda)
    hilos[0]!.emit('message', { ...tanda, halladas: [{ ...HALLADA, id: 'x; rm -rf ~' }] })
    expect(enviar.mock.calls).toEqual([[tanda]])
    pedir(1, 'x'.repeat(300), null)
    conectarConversaciones(
      () => false,
      enviar,
      () => CONFIG,
      lanzar,
    )
    pedir(1, 'iva', null)
    expect(hilos).toHaveLength(1)
  })

  it('si el hilo falla, la búsqueda termina y la siguiente estrena otro', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    conectarConversaciones(
      () => true,
      enviar,
      () => CONFIG,
      lanzar,
    )
    pedir(4, 'iva', null)
    hilos[0]!.emit('error', new Error('sin memoria'))
    expect(enviar).toHaveBeenCalledWith({ n: 4, halladas: [], fin: 'parcial' })
    hilos[0]!.emit('error', new Error('otra vez'))
    expect(enviar).toHaveBeenCalledTimes(1)
    pedir(5, 'iva', null)
    expect(hilos).toHaveLength(2)
  })

  it('respeta dónde guardan lo suyo las CLI', () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/otra/claude')
    vi.stubEnv('CODEX_HOME', 'relativa')
    vi.stubEnv('HOME', '/casa')
    conectarConversaciones(
      () => true,
      enviar,
      () => CONFIG,
    )
    pedir(1, 'iva', null)
    expect(electron.hilos[0]![1]).toEqual({
      workerData: {
        indice: '/datos/conversaciones.json',
        claude: { carpeta: '/otra/claude', porDefecto: false },
        codex: { carpeta: '/casa/.codex', porDefecto: true },
        cuentas: '/casa',
      },
    })
  })
})

it('valida lo que cruza en los dos sentidos', () => {
  const canal = 'estacion:conversaciones-buscar'
  expect(validarIpcDesdeRenderer(canal, [1, null, null])).toBe(true)
  expect(validarIpcDesdeRenderer(canal, [1, 'iva', 'relativa'])).toBe(false)
  expect(validarIpcDesdeRenderer(canal, ['1', 'iva', null])).toBe(false)
  const con = (cambios: object) =>
    esTandaConversaciones({ n: 1, halladas: [{ ...HALLADA, ...cambios }], fin: 'completa' })
  expect(con({})).toBe(true)
  for (const malo of [
    { id: `${idInventado(1)}\n` },
    { agente: 'grok' },
    { carpeta: 'relativa' },
    { carpeta: '/a\nb' },
    { fecha: Number.NaN },
    { titulo: 'a\u001bb' },
    { trozo: 'x'.repeat(1_000) },
    { configDir: '/a\rb' },
  ]) {
    expect(con(malo)).toBe(false)
  }
  expect(esTandaConversaciones(null)).toBe(false)
  expect(esTandaConversaciones({ n: 1, halladas: [null], fin: null })).toBe(false)
})
