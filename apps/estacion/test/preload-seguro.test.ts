import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EstacionApi } from '../src/preload/index.js'
import { leerErrorEstacion } from '../src/shared/ipc-seguro.js'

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
const runtime = {
  runtimeId: 'claude-agent-sdk',
  displayName: 'Claude',
  version: '1.0.0',
  providerIds: ['anthropic'],
  models: [],
  capabilities: {
    streaming: true,
    structuredTools: true,
    approvals: true,
    approvalScopes: ['once'] as const,
    perToolApprovalGuaranteed: false,
    resume: true,
    fork: false,
    checkpoints: false,
    usage: true,
    cost: true,
    modelSwitch: false,
    subagents: false,
    nativeSandbox: false,
  },
}
const chat = {
  id: ID,
  runtimeId: runtime.runtimeId,
  profile: 'native-compat' as const,
  sourceCwd: '/tmp/project',
  cwd: '/tmp/project',
  worktree: null,
  titulo: 'chat',
  name: null,
  ultimoMensaje: '',
  estado: 'waiting' as const,
  createdAt: 1,
  ultimaActividad: 1,
  sessionId: null,
}
const sourceInspection = {
  type: 'worktree-source-inspection' as const,
  repositoryRoot: '/tmp/project',
  baseCommit: 'a'.repeat(40),
  trackedChanges: true,
  trackedRevision: 'b'.repeat(64),
  trackedPatchPreview: 'diff --git a/a b/a\n',
  trackedPatchTruncated: false,
  untrackedChanges: false,
}
const diffReview = {
  type: 'worktree-diff' as const,
  id: ID,
  branch: 'estacion/chat',
  baseCommit: 'a'.repeat(40),
  headCommit: 'c'.repeat(40),
  patch: 'diff --git a/a b/a\n',
  truncated: false,
  generatedAt: 1,
}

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

  it('expone una sola API y valida cada comando antes de enviarlo', async () => {
    const api = electron.api()
    expect(api).toBeDefined()
    electron.ipcRenderer.invoke.mockImplementation(async (channel: string) =>
      channel === 'estacion:kill' || channel === 'estacion:chat-input'
        ? { ok: true }
        : channel === 'estacion:legacy-quarantine-summary' || channel === 'estacion:legacy-quarantine-purge'
          ? { ok: true, value: { orphanRecords: 0, orphanBytes: 0 } }
          : undefined,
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
    api.chatList()
    await api.legacyQuarantineSummary()
    await api.legacyQuarantinePurge()
    await api.chatInput(ID, 'hola')
    api.chatSuscribir(ID)
    api.chatSuscribir(ID, 9)
    api.chatDesuscribir(ID)
    await api.chatAprobar(ID, 'approval-1', false, 'no')
    await api.chatResponder(ID, 'question-1', 'respuesta')
    api.chatDetener(ID)
    api.chatRenombrar(ID, 'nuevo')
    api.pedirConfig()
    api.notificar('ignorado por main', 'también ignorado', false)
    api.abrirUrl('https://example.com')
    api.menuContextual(true)
    api.menuFila('chat', ID)
    api.dictadoEmpezar(1, false, 'main')
    api.dictadoTerminar(1)
    api.dictadoCancelar(1)
    expect(electron.ipcRenderer.send).toHaveBeenCalledWith('estacion:dictado-empezar', 1, false, 'main')
    expect(() => api.dictadoEmpezar(1, false, 'con espacio')).toThrow(/argumentos IPC inválidos/)

    expect(electron.ipcRenderer.send).toHaveBeenCalledWith('estacion:chat-suscribir', ID, null)
    expect(electron.ipcRenderer.send).toHaveBeenCalledWith('estacion:chat-suscribir', ID, 9)
    expect(electron.ipcRenderer.send).toHaveBeenCalledWith('estacion:output-ack', ID, 1, 2)
    expect(electron.ipcRenderer.invoke).toHaveBeenCalledWith('estacion:chat-aprobar', ID, 'approval-1', false, 'no')
    expect(electron.ipcRenderer.invoke).toHaveBeenCalledWith('estacion:chat-responder', ID, 'question-1', 'respuesta')
    expect(electron.ipcRenderer.invoke).toHaveBeenCalledWith('estacion:kill', ID)
    expect(electron.ipcRenderer.invoke).toHaveBeenCalledWith('estacion:chat-input', ID, 'hola')
    expect(electron.ipcRenderer.invoke).toHaveBeenCalledWith('estacion:legacy-quarantine-summary')
    expect(electron.ipcRenderer.invoke).toHaveBeenCalledWith('estacion:legacy-quarantine-purge')
    expect(electron.ipcRenderer.send).not.toHaveBeenCalledWith('estacion:kill', expect.anything())
    expect(electron.ipcRenderer.send).not.toHaveBeenCalledWith('estacion:chat-input', expect.anything())
    expect(electron.ipcRenderer.send).not.toHaveBeenCalledWith('estacion:chat-aprobar', expect.anything())
    expect(electron.ipcRenderer.send).not.toHaveBeenCalledWith('estacion:chat-responder', expect.anything())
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

    const failure = await api.chatInput(ID, 'hola').then(
      () => null,
      (error: unknown) => error,
    )
    expect(leerErrorEstacion(failure)).toEqual({
      message: 'el resultado del comando ya no puede conocerse',
      code: 'REQUEST_OUTCOME_UNKNOWN',
      retryable: false,
    })
  })

  it('rechaza raw/extras y conserva el código de una purga legacy incompleta', async () => {
    const api = electron.api()
    electron.ipcRenderer.invoke
      .mockResolvedValueOnce({ ok: true, value: { orphanRecords: 1, orphanBytes: 8, raw: 'secreto' } })
      .mockResolvedValueOnce({
        ok: false,
        error: {
          message: 'la purga física quedó pendiente',
          code: 'LEGACY_QUARANTINE_PURGE_INCOMPLETE',
          retryable: false,
        },
      })

    await expect(api.legacyQuarantineSummary()).rejects.toThrow()
    const failure = await api.legacyQuarantinePurge().then(
      () => null,
      (error: unknown) => error,
    )
    expect(leerErrorEstacion(failure)).toMatchObject({
      message: 'la purga física quedó pendiente',
      code: 'LEGACY_QUARANTINE_PURGE_INCOMPLETE',
      retryable: false,
    })
  })

  it('propaga el rechazo correlacionado de una aprobación sin convertirlo en fire-and-forget', async () => {
    const api = electron.api()
    const failure = Object.assign(new Error('la aprobación ya no existe'), { code: 'UNKNOWN_RESOURCE' })
    electron.ipcRenderer.invoke.mockRejectedValueOnce(failure)

    await expect(api.chatAprobar(ID, 'approval-expired', true, null)).rejects.toMatchObject({
      code: 'UNKNOWN_RESOURCE',
      message: 'la aprobación ya no existe',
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

  it('valida runtime, chat e historial devueltos por invokes privilegiados', async () => {
    const api = electron.api()
    electron.ipcRenderer.invoke.mockImplementation(async (channel: string) => {
      if (channel === 'estacion:runtime-list') return [runtime]
      if (channel === 'estacion:runtime-probe') {
        return [{ runtimeId: runtime.runtimeId, available: true, version: '1.0.0', error: null }]
      }
      if (channel === 'estacion:chat-create') return chat
      if (channel === 'estacion:worktree-source-inspect') return { ok: true, inspection: sourceInspection }
      if (channel === 'estacion:worktree-source-init') {
        return {
          ok: false,
          error: {
            message: 'Git fue inicializado; crea el primer commit',
            code: 'WORKTREE_EMPTY_REPOSITORY',
            retryable: false,
          },
        }
      }
      if (channel === 'estacion:worktree-diff') return diffReview
      if (channel === 'estacion:chat-history-before') {
        return {
          type: 'chat-history-page',
          id: ID,
          beforeSeq: 7,
          eventos: [{ t: 'texto-final', texto: 'anterior' }],
          secuencias: [6],
          hasOlder: false,
        }
      }
      return undefined
    })

    await expect(api.runtimeList()).resolves.toEqual([runtime])
    await expect(api.runtimeProbe(runtime.runtimeId, 'native-compat')).resolves.toHaveLength(1)
    await expect(api.chatCreate('/tmp/project', 'hola', runtime.runtimeId, 'native-compat')).resolves.toEqual(chat)
    await expect(api.worktreeSourceInspect('/tmp/project')).resolves.toEqual(sourceInspection)
    electron.ipcRenderer.invoke.mockResolvedValueOnce({
      ok: false,
      error: {
        message: 'el directorio no contiene un repositorio Git',
        code: 'NOT_A_GIT_REPOSITORY',
        retryable: false,
      },
    })
    await expect(api.worktreeSourceInspect('/tmp/project')).rejects.toMatchObject({
      message: 'el directorio no contiene un repositorio Git',
      code: 'NOT_A_GIT_REPOSITORY',
      retryable: false,
    })
    await expect(api.worktreeSourceInit('/tmp/project')).resolves.toEqual({
      ok: false,
      error: {
        message: 'Git fue inicializado; crea el primer commit',
        code: 'WORKTREE_EMPTY_REPOSITORY',
        retryable: false,
      },
    })
    electron.ipcRenderer.invoke.mockResolvedValueOnce({ ok: true, inspection: sourceInspection })
    await expect(api.worktreeSourceInit('/tmp/project')).resolves.toEqual({ ok: true, inspection: sourceInspection })
    electron.ipcRenderer.invoke.mockResolvedValueOnce({
      ok: false,
      error: { message: 'inventado', code: 'BYPASS', retryable: false },
    })
    await expect(api.worktreeSourceInit('/tmp/project')).rejects.toThrow(/inválida/)
    await expect(api.worktreeDiff(ID)).resolves.toEqual(diffReview)
    await expect(api.chatHistoryBefore(ID, 7)).resolves.toMatchObject({ beforeSeq: 7, secuencias: [6] })
    await expect(api.chatBorrar(ID)).resolves.toBeUndefined()
    await expect(api.escribirPortapapeles('texto')).resolves.toBeUndefined()
    expect(electron.ipcRenderer.invoke).toHaveBeenCalledWith(
      'estacion:runtime-probe',
      runtime.runtimeId,
      'native-compat',
    )
    expect(electron.ipcRenderer.invoke).toHaveBeenCalledWith(
      'estacion:chat-create',
      '/tmp/project',
      'hola',
      runtime.runtimeId,
      'native-compat',
      null,
    )

    electron.ipcRenderer.invoke.mockResolvedValueOnce([{ ...runtime, runtimeId: '../escape' }])
    await expect(api.runtimeList()).rejects.toThrow()
    electron.ipcRenderer.invoke.mockResolvedValueOnce({
      type: 'chat-history-page',
      id: ID,
      beforeSeq: 7,
      eventos: [{ t: 'texto-final', texto: 'x' }],
      secuencias: [],
      hasOlder: false,
    })
    await expect(api.chatHistoryBefore(ID, 7)).rejects.toThrow(/eventos y secuencias/)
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

  it('rechaza respuestas de portapapeles por bytes UTF-8 y rutas manipuladas', async () => {
    const api = electron.api()
    electron.ipcRenderer.invoke.mockResolvedValueOnce('😀'.repeat(262_144))
    await expect(api.leerPortapapeles()).resolves.toHaveLength(524_288)

    electron.ipcRenderer.invoke.mockResolvedValueOnce('😀'.repeat(262_145))
    await expect(api.leerPortapapeles()).rejects.toThrow(/respuesta inválida/)
    electron.ipcRenderer.invoke.mockResolvedValueOnce('/tmp/project')
    await expect(api.elegirDirectorio()).resolves.toBe('/tmp/project')
    electron.ipcRenderer.invoke.mockResolvedValueOnce(null)
    await expect(api.elegirDirectorio()).resolves.toBeNull()
    electron.ipcRenderer.invoke.mockResolvedValueOnce('../escape')
    await expect(api.elegirDirectorio()).rejects.toThrow(/respuesta inválida/)
    electron.ipcRenderer.invoke.mockResolvedValueOnce(true)
    await expect(api.actualizacionPendiente()).resolves.toBe(true)
    electron.ipcRenderer.invoke.mockResolvedValueOnce('sí')
    await expect(api.dictadoDisponible()).resolves.toBe(false)
    electron.ipcRenderer.invoke.mockResolvedValueOnce('sí')
    await expect(api.actualizacionPendiente()).rejects.toThrow(/respuesta inválida/)
  })
})
