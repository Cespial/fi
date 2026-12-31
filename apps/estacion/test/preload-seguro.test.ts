import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EstacionApi } from '../src/preload/index.js'
import { leerErrorEstacion } from '../src/shared/ipc-seguro.js'
import { encargoVista, intentoVista, planDeIntentos } from './helpers/intentos.js'

type RendererListener = (event: unknown, ...args: unknown[]) => void

const electron = vi.hoisted(() => {
  const listeners = new Map<string, Set<RendererListener>>()
  let exposed: unknown
  return {
    listeners,
    contextBridge: {
      exposeInMainWorld: vi.fn((_name: string, api: unknown) => {
        exposed = api
      }),
    },
    ipcRenderer: {
      send: vi.fn(),
      invoke: vi.fn(),
      on: vi.fn((channel: string, listener: RendererListener) => {
        const current = listeners.get(channel) ?? new Set<RendererListener>()
        current.add(listener)
        listeners.set(channel, current)
      }),
      removeListener: vi.fn((channel: string, listener: RendererListener) => listeners.get(channel)?.delete(listener)),
    },
    webUtils: { getPathForFile: vi.fn() },
    api: () => exposed as EstacionApi,
  }
})

vi.mock('electron', () => ({
  contextBridge: electron.contextBridge,
  ipcRenderer: electron.ipcRenderer,
  webUtils: electron.webUtils,
}))

await import('../src/preload/index.js')

const ID = 'a1b2c3d4e5f60718'

function emit(channel: string, ...args: unknown[]): void {
  for (const listener of electron.listeners.get(channel) ?? []) listener({}, ...args)
}

describe('preload sandboxed', () => {
  beforeEach(() => {
    electron.listeners.clear()
    vi.clearAllMocks()
  })

  it('rutinas: órdenes con respuesta, y un estado inválido no llega al renderer', async () => {
    const api = electron.api()
    const huella = 'a'.repeat(64)
    electron.ipcRenderer.invoke.mockResolvedValue({ ok: true })
    await api.activarRutina('p', 'r', null)
    await api.correrRutina('p', 'r', huella)
    api.bandejaVista(ID)
    expect(electron.ipcRenderer.invoke.mock.calls).toEqual([
      ['estacion:rutina-activar', 'p', 'r', null],
      ['estacion:rutina-correr', 'p', 'r', huella],
    ])
    expect(electron.ipcRenderer.send).toHaveBeenCalledWith('estacion:bandeja-vista', ID)
    electron.ipcRenderer.invoke.mockResolvedValue({
      ok: false,
      error: { message: 'tope de hoy', code: 'UNKNOWN_RESOURCE', retryable: false },
    })
    await expect(api.correrRutina('p', 'r', huella)).rejects.toThrow('tope de hoy')

    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const cb = vi.fn()
    api.onRutinas(cb)
    emit('estacion:rutinas', { rutinas: [{}], bandeja: [] })
    emit('estacion:rutinas', { rutinas: [], bandeja: [] })
    expect(cb.mock.calls).toEqual([[{ rutinas: [], bandeja: [] }]])
  })

  it('intentos: lo que devuelve main se comprueba antes de usarlo', async () => {
    const api = electron.api()
    const huella = 'a'.repeat(64)
    const { invoke } = electron.ipcRenderer
    invoke.mockResolvedValueOnce({ ok: true, valor: planDeIntentos() })
    await expect(api.planDeIntentos('web')).resolves.toEqual(planDeIntentos())
    invoke.mockResolvedValueOnce({ ok: true, valor: intentoVista() })
    await expect(api.revisarIntento(ID)).resolves.toEqual(intentoVista())
    for (const mala of [{ ok: true, valor: { ...planDeIntentos(), huella: 'x' } }, { ok: true }, null]) {
      invoke.mockResolvedValueOnce(mala)
      await expect(api.planDeIntentos('web')).rejects.toThrow(/respuesta IPC inválida/)
    }
    const error = { message: 'sin ningún commit', code: 'UNKNOWN_RESOURCE', retryable: false }
    invoke.mockResolvedValueOnce({ ok: false, error })
    await expect(api.planDeIntentos('web')).rejects.toThrow('sin ningún commit')
    invoke.mockResolvedValue({ ok: true })
    await api.empezarIntentos('web', huella, ['claude'], 'Arregla')
    await api.descartarIntento(ID, null)
    api.intentosVistos(ID)
    expect(electron.ipcRenderer.send).toHaveBeenCalledWith('estacion:intentos-vistos', ID)

    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const cb = vi.fn()
    api.onIntentos(cb)
    emit('estacion:intentos', [{ ...encargoVista(), titulo: 'a\nb' }])
    emit('estacion:intentos', [encargoVista()])
    emit('estacion:intentos', null)
    expect(cb.mock.calls).toEqual([[[encargoVista()]], [null]])
  })

  it('proyectos: solo cruza lo que tiene la forma de una propuesta', async () => {
    const api = electron.api()
    const { invoke } = electron.ipcRenderer
    const proyecto = { id: 'web', nombre: 'Web', carpeta: '~/web', procesos: [], bucles: [] }
    const propuesta = { proyecto, huella: 'a'.repeat(64), impedimento: null }
    for (const valor of [propuesta, { nombre: 'x', motivo: 'no cabe' }, null]) {
      invoke.mockResolvedValueOnce({ ok: true, valor })
      await expect(api.mirarCarpeta('/web')).resolves.toEqual(valor)
    }
    const malas = [
      { ...propuesta, huella: 'x' },
      { ...propuesta, impedimento: 'a\nb' },
      { ...propuesta, proyecto: { ...proyecto, carpeta: '../x' } },
      { nombre: 'x' },
      'x',
    ]
    for (const valor of malas) {
      invoke.mockResolvedValueOnce({ ok: true, valor })
      await expect(api.mirarCarpeta('/web')).rejects.toThrow(/respuesta IPC inválida/)
    }
    invoke.mockResolvedValueOnce({ ok: true, valor: 'web' })
    await expect(api.anadirProyecto('/web', propuesta.huella)).resolves.toBe('web')
    invoke.mockResolvedValue({ ok: true })
    await api.quitarProyecto('web', '~/web')
    await api.abrirConfig()
    expect(invoke).toHaveBeenLastCalledWith('estacion:config-abrir')
  })

  it('expone una sola API y valida cada comando antes de enviarlo', async () => {
    const api = electron.api()
    expect(api).toBeDefined()
    electron.ipcRenderer.invoke.mockImplementation(async (channel: string) =>
      channel === 'estacion:kill' ? { ok: true } : undefined,
    )

    api.list()
    api.create({ cwd: '/tmp', command: null, cols: 80, rows: 24 })
    api.attach(ID, 80, 24)
    api.detach(ID)
    api.attachedAck(ID, 1)
    api.outputAck(ID, 1, 2)
    api.input(ID, 'echo ok')
    api.inputBytes(ID, new Uint8Array([0, 255]))
    api.resize(ID, 100, 30)
    await api.kill(ID)
    api.rename(ID, null)
    api.clear(ID)
    api.pedirConfig()
    api.abrirUrl('https://example.com')
    api.menuContextual(true)
    api.menuFila(ID)
    api.dictadoEmpezar(1, false, 'main')
    api.dictadoTerminar(1)
    api.dictadoCancelar(1)
    expect(electron.ipcRenderer.send).toHaveBeenCalledWith('estacion:dictado-empezar', 1, false, 'main')
    expect(() => api.dictadoEmpezar(1, false, 'con espacio')).toThrow(/argumentos IPC inválidos/)

    expect(electron.ipcRenderer.send).toHaveBeenCalledWith('estacion:output-ack', ID, 1, 2)
    expect(electron.ipcRenderer.invoke).toHaveBeenCalledWith('estacion:kill', ID)
    expect(electron.ipcRenderer.send).not.toHaveBeenCalledWith('estacion:kill', expect.anything())
    await expect(api.kill('../socket')).rejects.toThrow(/argumentos IPC inválidos/)
    expect(() => api.outputAck(ID, 0, 1)).toThrow(/argumentos IPC inválidos/)
    expect(() => api.create({ cwd: 'relative', command: null, cols: 80, rows: 24 })).toThrow(/argumentos IPC/)
  })

  it('preserva el error tipado de comandos autoritativos sin sugerir un retry inseguro', async () => {
    const api = electron.api()
    electron.ipcRenderer.invoke.mockResolvedValueOnce({
      ok: false,
      error: {
        message: 'el resultado del comando ya no puede conocerse',
        code: 'REQUEST_OUTCOME_UNKNOWN',
        retryable: false,
      },
    })

    const failure = await api.kill(ID).then(
      () => null,
      (error: unknown) => error,
    )
    expect(leerErrorEstacion(failure)).toEqual({
      message: 'el resultado del comando ya no puede conocerse',
      code: 'REQUEST_OUTCOME_UNKNOWN',
      retryable: false,
    })
  })

  it('expone lectura y suscripción de accesibilidad sin filtrar objetos Electron', async () => {
    const api = electron.api()
    const callback = vi.fn()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    electron.ipcRenderer.invoke.mockResolvedValueOnce(false)
    await expect(api.accessibilitySupportEnabled()).resolves.toBe(false)
    expect(electron.ipcRenderer.invoke).toHaveBeenCalledWith('estacion:accessibility-support-enabled')

    electron.ipcRenderer.invoke.mockResolvedValueOnce('true')
    await expect(api.accessibilitySupportEnabled()).rejects.toThrow(/respuesta inválida/)

    const off = api.onAccessibilitySupportChanged(callback)
    emit('estacion:accessibility-support-changed', true)
    emit('estacion:accessibility-support-changed', false)
    emit('estacion:accessibility-support-changed', 'true')
    expect(callback.mock.calls).toEqual([[true], [false]])
    expect(warn).toHaveBeenCalledOnce()

    off()
    emit('estacion:accessibility-support-changed', true)
    expect(callback).toHaveBeenCalledTimes(2)
    expect(electron.ipcRenderer.removeListener).toHaveBeenCalledWith(
      'estacion:accessibility-support-changed',
      expect.any(Function),
    )
  })

  it('filtra notificaciones main→renderer y elimina exactamente su listener', () => {
    const api = electron.api()
    const callback = vi.fn()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const off = api.onOutput(callback)

    emit('estacion:output', ID, 1, 2, new Uint8Array([1, 2]))
    emit('estacion:output', '../escape', 1, 2, new Uint8Array([3]))
    expect(callback).toHaveBeenCalledOnce()
    expect(callback).toHaveBeenCalledWith(ID, 1, 2, new Uint8Array([1, 2]))
    expect(warn).toHaveBeenCalledOnce()

    off()
    emit('estacion:output', ID, 1, 3, new Uint8Array([4]))
    expect(callback).toHaveBeenCalledOnce()
    expect(electron.ipcRenderer.removeListener).toHaveBeenCalledWith('estacion:output', expect.any(Function))
  })

  it('manda el encargo de arranque y solo da por bueno un `true`', async () => {
    const api = electron.api()
    const crear = { cwd: '/tmp', command: 'cca auto', cols: 80, rows: 24, arranque: 'Lee.\nInforma.' }
    api.create(crear)
    expect(electron.ipcRenderer.send).toHaveBeenCalledWith('estacion:create', crear)
    expect(() => api.create({ ...crear, arranque: 'a\r' })).toThrow(/argumentos IPC/)
    for (const [respuesta, admite] of [
      [true, true],
      [false, false],
      [undefined, false],
    ]) {
      electron.ipcRenderer.invoke.mockResolvedValueOnce(respuesta)
      await expect(api.admiteArranque()).resolves.toBe(admite)
    }
  })

  it('la mesa: un vistazo o una respuesta inválidos no llegan al renderer', async () => {
    const api = electron.api()
    const vistazo = {
      type: 'peek',
      lineas: ['hola'],
      seq: 1,
      responde: true,
    } as const
    electron.ipcRenderer.invoke.mockResolvedValueOnce(vistazo)
    await expect(api.vistazo(ID)).resolves.toEqual(vistazo)
    electron.ipcRenderer.invoke.mockResolvedValueOnce({ ...vistazo, lineas: ['a\u202eb'] })
    await expect(api.vistazo(ID)).rejects.toThrow()
    const respuesta = { seq: 1, texto: 'sigue' }
    for (const resultado of [null, 'cambio', 'sin-conexion'] as const) {
      electron.ipcRenderer.invoke.mockResolvedValueOnce(resultado)
      await expect(api.responder(ID, respuesta)).resolves.toBe(resultado)
    }
    electron.ipcRenderer.invoke.mockResolvedValueOnce('otra cosa')
    await expect(api.responder(ID, respuesta)).rejects.toThrow()
    electron.ipcRenderer.invoke.mockClear()
    await expect(api.responder(ID, { ...respuesta, texto: 'a\u001bb' })).rejects.toThrow(/inválidos/)
    expect(electron.ipcRenderer.invoke).not.toHaveBeenCalled()
    electron.ipcRenderer.invoke.mockResolvedValueOnce(true)
    await expect(api.admiteMesa()).resolves.toBe(true)
    api.atencionVista(ID, 3)
    expect(electron.ipcRenderer.send).toHaveBeenLastCalledWith('estacion:atencion-vista', ID, 3)
  })

  it('del último comando solo acepta una línea que se pueda dejar escrita', async () => {
    const api = electron.api()
    for (const comando of ['npm test', null]) {
      electron.ipcRenderer.invoke.mockResolvedValueOnce(comando)
      await expect(api.ultimoComando(ID)).resolves.toBe(comando)
    }
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('estacion:ultimo-comando', ID)
    for (const comando of ['rm -rf x\r', undefined]) {
      electron.ipcRenderer.invoke.mockResolvedValueOnce(comando)
      await expect(api.ultimoComando(ID)).rejects.toThrow(/último comando/)
    }
  })

  it('declara las visibles, manda el prefill y entrega la atención validada', () => {
    const api = electron.api()
    const crear = { cwd: '/tmp', command: null, cols: 80, rows: 24, prefill: 'claude --continue' }
    api.create(crear)
    api.visibles([ID])
    expect(electron.ipcRenderer.send).toHaveBeenCalledWith('estacion:create', crear)
    expect(electron.ipcRenderer.send).toHaveBeenCalledWith('estacion:visibles', [ID])
    expect(() => api.create({ ...crear, prefill: 'ls\r' })).toThrow(/argumentos IPC/)

    const callback = vi.fn()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const off = api.onAtencion(callback)
    emit('estacion:atencion', null)
    emit('estacion:atencion', [])
    emit('estacion:atencion', [{ id: ID, state: 'done' }])
    expect(callback.mock.calls).toEqual([[null], [[]]])
    expect(warn).toHaveBeenCalledOnce()
    off()
    emit('estacion:atencion', null)
    expect(callback).toHaveBeenCalledTimes(2)
  })

  it('solo acepta como existentes las carpetas que se preguntaron', async () => {
    const api = electron.api()
    electron.ipcRenderer.invoke.mockResolvedValueOnce(['/tmp'])
    await expect(api.carpetasQueExisten(['/tmp', '/no'])).resolves.toEqual(['/tmp'])
    for (const respuesta of [undefined, '/tmp', ['/otra'], [1]]) {
      electron.ipcRenderer.invoke.mockResolvedValueOnce(respuesta)
      await expect(api.carpetasQueExisten(['/tmp'])).rejects.toThrow(/respuesta inválida/)
    }
    await expect(api.carpetasQueExisten(['relativa'])).rejects.toThrow(/argumentos IPC/)
  })

  it('la rama llega validada', async () => {
    const api = electron.api()
    for (const rama of ['main', 'fi/tildé#2', null]) {
      electron.ipcRenderer.invoke.mockResolvedValueOnce(rama)
      await expect(api.ramaGit('/tmp')).resolves.toBe(rama)
    }
    for (const respuesta of [undefined, '', 'a b', 'a\u202eb', 'a\nb', 'x'.repeat(256), ['main']]) {
      electron.ipcRenderer.invoke.mockResolvedValueOnce(respuesta)
      await expect(api.ramaGit('/tmp')).rejects.toThrow(/respuesta inválida/)
    }
    await expect(api.ramaGit('relativa')).rejects.toThrow(/argumentos IPC/)
  })

  it('la ruta de un archivo soltado solo pasa si se puede escribir en una línea', () => {
    const ruta = (valor: string) => {
      electron.webUtils.getPathForFile.mockReturnValueOnce(valor)
      return electron.api().rutaDeArchivo(new File([], 'x'))
    }
    expect(ruta('/Users/yo/mi foto ñ.png')).toBe('/Users/yo/mi foto ñ.png')
    for (const mala of ['', 'relativa.png', '/a\nrm -rf b', '/a\x1b[201~', `/${'a'.repeat(4_096)}`]) {
      expect(ruta(mala), JSON.stringify(mala)).toBeNull()
    }
  })

  it('rechaza respuestas de portapapeles por bytes UTF-8 y booleanos que no lo son', async () => {
    const api = electron.api()
    electron.ipcRenderer.invoke.mockResolvedValueOnce('😀'.repeat(262_144))
    await expect(api.leerPortapapeles()).resolves.toHaveLength(524_288)

    electron.ipcRenderer.invoke.mockResolvedValueOnce('😀'.repeat(262_145))
    await expect(api.leerPortapapeles()).rejects.toThrow(/respuesta inválida/)
    electron.ipcRenderer.invoke.mockResolvedValueOnce(true)
    await expect(api.actualizacionPendiente()).resolves.toBe(true)
    electron.ipcRenderer.invoke.mockResolvedValueOnce('sí')
    await expect(api.dictadoDisponible()).resolves.toBe(false)
    electron.ipcRenderer.invoke.mockResolvedValueOnce('sí')
    await expect(api.actualizacionPendiente()).rejects.toThrow(/respuesta inválida/)
  })
})
