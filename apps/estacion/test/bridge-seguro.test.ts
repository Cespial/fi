import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DaemonRequestError, type DaemonClient } from '@estacion/client'
import type { SessionAttention } from '@estacion/protocol'
import type { BrowserWindow } from 'electron'
import { MAX_TEXTO_TERMINAL } from '../src/shared/ipc-seguro.js'

type Listener = (event: unknown, ...args: unknown[]) => unknown

const electronMock = vi.hoisted(() => {
  const listeners = new Map<string, Set<Listener>>()
  const appListeners = new Map<string, Set<Listener>>()
  const handlers = new Map<string, Listener>()
  const app = {
    accessibilitySupportEnabled: false,
    on: vi.fn((event: string, listener: Listener) => {
      const actuales = appListeners.get(event) ?? new Set<Listener>()
      actuales.add(listener)
      appListeners.set(event, actuales)
    }),
    removeListener: vi.fn((event: string, listener: Listener) => {
      appListeners.get(event)?.delete(listener)
    }),
  }
  return {
    listeners,
    appListeners,
    handlers,
    app,
    ipcMain: {
      on: vi.fn((channel: string, listener: Listener) => {
        const actuales = listeners.get(channel) ?? new Set<Listener>()
        actuales.add(listener)
        listeners.set(channel, actuales)
      }),
      removeListener: vi.fn((channel: string, listener: Listener) => {
        listeners.get(channel)?.delete(listener)
      }),
      handle: vi.fn((channel: string, listener: Listener) => {
        handlers.set(channel, listener)
      }),
    },
  }
})

vi.mock('electron', () => ({ app: electronMock.app, ipcMain: electronMock.ipcMain }))

import { connectBridge, PtyRendererFlow } from '../src/main/bridge.js'

const ID = 'a1b2c3d4e5f60718'

function crearEntorno() {
  const callbacks: Record<string, (...args: never[]) => void> = {}
  const escuchar = (nombre: string) => (callback: (...args: never[]) => void) => {
    callbacks[nombre] = callback
    return vi.fn()
  }
  const client = {
    onSessions: escuchar('sessions'),
    onAttention: escuchar('attention'),
    onRoutines: escuchar('routines'),
    routineSet: vi.fn(async (_p: string, _r: string, _huella: string | null) => undefined),
    routineRun: vi.fn(async (_p: string, _r: string, _huella: string) => undefined),
    inboxSeen: vi.fn(),
    hasCapability: vi.fn(() => true),
    admiteArranque: vi.fn(() => true),
    lastCommand: vi.fn(async (_id: string) => 'npm test'),
    onAttached: escuchar('attached'),
    onOutput: escuchar('output'),
    onStatus: escuchar('status'),
    onChats: escuchar('chats'),
    onChatEvent: escuchar('chat-event'),
    onChatTranscript: escuchar('chat-transcript'),
    onChatTranscriptError: escuchar('chat-transcript-error'),
    onError: escuchar('error'),
    list: vi.fn(),
    create: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
    input: vi.fn(),
    inputBytes: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    rename: vi.fn(),
    clear: vi.fn(),
    chatList: vi.fn(),
    legacyQuarantineSummary: vi.fn(),
    legacyQuarantinePurge: vi.fn(),
    chatCreate: vi.fn(),
    worktreeSourceInspect: vi.fn(),
    worktreeSourceInit: vi.fn(),
    worktreeDiff: vi.fn(),
    chatInput: vi.fn(),
    chatSuscribir: vi.fn(),
    chatHistoryBefore: vi.fn(),
    chatDesuscribir: vi.fn(),
    chatAprobar: vi.fn(),
    chatResponder: vi.fn(),
    chatDetener: vi.fn(),
    chatRenombrar: vi.fn(),
    chatBorrar: vi.fn(),
    runtimeList: vi.fn(),
    runtimeProbe: vi.fn(),
  }
  const mainFrame = {}
  const webContents = { id: 42, send: vi.fn(), isDestroyed: vi.fn(() => false), mainFrame }
  const window = { isDestroyed: vi.fn(() => false), webContents }
  const alCambiarVisibles = vi.fn()
  const baja = connectBridge(window as unknown as BrowserWindow, client as unknown as DaemonClient, alCambiarVisibles)
  const emitir = (channel: string, event: unknown, ...args: unknown[]) => {
    for (const listener of electronMock.listeners.get(channel) ?? []) listener(event, ...args)
  }
  const invocar = (channel: string, event: unknown, ...args: unknown[]) => {
    const handler = electronMock.handlers.get(channel)
    if (!handler) throw new Error(`handler invoke ausente: ${channel}`)
    return handler(event, ...args)
  }
  return { callbacks, client, webContents, window, mainFrame, alCambiarVisibles, baja, emitir, invocar }
}

describe('connectBridge seguro', () => {
  beforeEach(() => {
    electronMock.listeners.clear()
    electronMock.appListeners.clear()
    electronMock.app.accessibilitySupportEnabled = false
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('solo ejecuta comandos autoritativos del frame principal de su propia ventana', async () => {
    const entorno = crearEntorno()
    const valido = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    entorno.client.kill.mockResolvedValue(undefined)
    await expect(entorno.invocar('estacion:kill', valido, ID)).resolves.toEqual({ ok: true })
    expect(entorno.client.kill).toHaveBeenCalledWith(ID)

    expect(() => entorno.invocar('estacion:kill', { sender: {}, senderFrame: entorno.mainFrame }, ID)).toThrow(
      /autorizado/,
    )
    expect(() => entorno.invocar('estacion:kill', { sender: entorno.webContents, senderFrame: {} }, ID)).toThrow(
      /autorizado/,
    )
    expect(entorno.client.kill).toHaveBeenCalledTimes(1)
  })

  it('preserva código y retryability cuando un comando autoritativo falla', async () => {
    const entorno = crearEntorno()
    const evento = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    entorno.client.chatInput.mockRejectedValue(
      new DaemonRequestError('resultado desconocido', 'REQUEST_OUTCOME_UNKNOWN', false),
    )

    await expect(entorno.invocar('estacion:chat-input', evento, ID, 'hola')).resolves.toEqual({
      ok: false,
      error: {
        message: 'resultado desconocido',
        code: 'REQUEST_OUTCOME_UNKNOWN',
        retryable: false,
      },
    })
  })

  it('consulta y purga solo el resumen público de la cuarentena legacy', async () => {
    const entorno = crearEntorno()
    const evento = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    entorno.client.legacyQuarantineSummary.mockResolvedValue({ orphanRecords: 3, orphanBytes: 2048 })
    entorno.client.legacyQuarantinePurge.mockResolvedValue({ orphanRecords: 0, orphanBytes: 0 })

    await expect(entorno.invocar('estacion:legacy-quarantine-summary', evento)).resolves.toEqual({
      ok: true,
      value: { orphanRecords: 3, orphanBytes: 2048 },
    })
    await expect(entorno.invocar('estacion:legacy-quarantine-purge', evento)).resolves.toEqual({
      ok: true,
      value: { orphanRecords: 0, orphanBytes: 0 },
    })
    expect(() => entorno.invocar('estacion:legacy-quarantine-summary', evento, 'raw')).toThrow(/argumentos IPC/)
  })

  it('lee y reenvía solo el estado de accesibilidad autoritativo de Electron', () => {
    const entorno = crearEntorno()
    const evento = { sender: entorno.webContents, senderFrame: entorno.mainFrame }

    expect(entorno.invocar('estacion:accessibility-support-enabled', evento)).toBe(false)
    electronMock.app.accessibilitySupportEnabled = true
    expect(entorno.invocar('estacion:accessibility-support-enabled', evento)).toBe(true)
    expect(() => entorno.invocar('estacion:accessibility-support-enabled', evento, true)).toThrow(/argumentos IPC/)

    for (const listener of electronMock.appListeners.get('accessibility-support-changed') ?? []) {
      listener({}, true)
      listener({}, false)
    }
    expect(entorno.webContents.send).toHaveBeenCalledWith('estacion:accessibility-support-changed', true)
    expect(entorno.webContents.send).toHaveBeenLastCalledWith('estacion:accessibility-support-changed', false)

    entorno.baja()
    expect(electronMock.appListeners.get('accessibility-support-changed')).toEqual(new Set())
  })

  it('falla cerrado si el renderer fue destruido antes de drenar IPC encolado', () => {
    const entorno = crearEntorno()
    const mainFrame = entorno.mainFrame
    entorno.webContents.isDestroyed.mockReturnValue(true)
    Object.defineProperty(entorno.webContents, 'mainFrame', {
      configurable: true,
      get() {
        throw new TypeError('Object has been destroyed')
      },
    })

    expect(() => entorno.invocar('estacion:kill', { sender: entorno.webContents, senderFrame: mainFrame }, ID)).toThrow(
      /autorizado/,
    )
    expect(entorno.client.kill).not.toHaveBeenCalled()
    expect(() =>
      entorno.invocar('estacion:runtime-list', { sender: entorno.webContents, senderFrame: mainFrame }),
    ).toThrow(/autorizado/)
  })

  it('descarta tipos, ids y payloads inválidos', () => {
    const entorno = crearEntorno()
    const evento = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(() => entorno.invocar('estacion:kill', evento, '../../socket')).toThrow(/argumentos IPC/)
    entorno.emitir('estacion:resize', evento, ID, -1, 24)
    entorno.emitir('estacion:input', evento, ID, 'x'.repeat(MAX_TEXTO_TERMINAL + 1))
    expect(entorno.client.kill).not.toHaveBeenCalled()
    expect(entorno.client.resize).not.toHaveBeenCalled()
    expect(entorno.client.input).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('cablea alta y baja explícitas del chat activo', () => {
    const entorno = crearEntorno()
    const evento = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    entorno.emitir('estacion:chat-suscribir', evento, ID, 17)
    entorno.emitir('estacion:chat-desuscribir', evento, ID)
    expect(entorno.client.chatSuscribir).toHaveBeenCalledWith(ID, 17)
    expect(entorno.client.chatDesuscribir).toHaveBeenCalledWith(ID)
  })

  it('valida y correlaciona páginas históricas mediante invoke', async () => {
    const entorno = crearEntorno()
    const evento = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    entorno.client.chatHistoryBefore.mockResolvedValue({
      eventos: [],
      secuencias: [],
      beforeSeq: 1,
      hasOlder: false,
    })
    await expect(entorno.invocar('estacion:chat-history-before', evento, ID, 7)).resolves.toMatchObject({
      beforeSeq: 1,
    })
    expect(entorno.client.chatHistoryBefore).toHaveBeenCalledWith(ID, 7)
    expect(() => entorno.invocar('estacion:chat-history-before', evento, ID, 0)).toThrow(/argumentos IPC/)
  })

  it('valida también lo que el demonio intenta enviar al renderer', () => {
    const entorno = crearEntorno()
    const evento = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    ;(entorno.callbacks.output as (id: string, data: Uint8Array) => void)('../../id', new Uint8Array([1]))
    expect(entorno.webContents.send).toHaveBeenCalledWith('estacion:error', {
      message: 'el demonio envió un payload inválido para estacion:output',
      code: 'INVALID_MESSAGE',
      retryable: false,
    })

    entorno.webContents.send.mockClear()
    entorno.emitir('estacion:attach', evento, ID, 80, 24)
    ;(entorno.callbacks.attached as (id: string, snapshot: string) => void)(ID, 'snapshot')
    expect(entorno.webContents.send).toHaveBeenCalledWith('estacion:attached', ID, 'snapshot', 1)
    entorno.emitir('estacion:attached-ack', evento, ID, 1)
    entorno.webContents.send.mockClear()
    ;(entorno.callbacks.output as (id: string, data: Uint8Array) => void)(ID, new Uint8Array([1]))
    expect(entorno.webContents.send).toHaveBeenCalledWith('estacion:output', ID, 1, 1, new Uint8Array([1]))
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('mantiene un solo write en vuelo hasta el ACK de xterm', () => {
    const entorno = crearEntorno()
    const evento = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    entorno.emitir('estacion:attach', evento, ID, 80, 24)
    ;(entorno.callbacks.attached as (id: string, snapshot: string) => void)(ID, '')
    entorno.emitir('estacion:attached-ack', evento, ID, 1)
    entorno.webContents.send.mockClear()

    ;(entorno.callbacks.output as (id: string, data: Uint8Array) => void)(ID, new Uint8Array([1]))
    ;(entorno.callbacks.output as (id: string, data: Uint8Array) => void)(ID, new Uint8Array([2]))
    expect(entorno.webContents.send).toHaveBeenCalledTimes(1)
    expect(entorno.webContents.send).toHaveBeenLastCalledWith('estacion:output', ID, 1, 1, new Uint8Array([1]))

    entorno.emitir('estacion:output-ack', evento, ID, 1, 1)
    expect(entorno.webContents.send).toHaveBeenCalledTimes(2)
    expect(entorno.webContents.send).toHaveBeenLastCalledWith('estacion:output', ID, 1, 2, new Uint8Array([2]))
  })

  it('preserva código y retryability de los errores del daemon', () => {
    const entorno = crearEntorno()
    ;(entorno.callbacks.error as (error: Error) => void)(
      new DaemonRequestError('runtime no disponible', 'RUNTIME_UNAVAILABLE', true),
    )
    expect(entorno.webContents.send).toHaveBeenCalledWith('estacion:error', {
      message: 'runtime no disponible',
      code: 'RUNTIME_UNAVAILABLE',
      retryable: true,
    })
  })

  it('descarta estado PTY al desconectarse y no acepta ACKs tardíos', () => {
    const entorno = crearEntorno()
    const evento = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    entorno.emitir('estacion:attach', evento, ID, 80, 24)
    ;(entorno.callbacks.attached as (id: string, snapshot: string) => void)(ID, '')
    entorno.emitir('estacion:attached-ack', evento, ID, 1)
    ;(entorno.callbacks.output as (id: string, data: Uint8Array) => void)(ID, new Uint8Array([7]))
    entorno.webContents.send.mockClear()

    ;(entorno.callbacks.status as (status: 'connected' | 'disconnected') => void)('disconnected')
    entorno.emitir('estacion:output-ack', evento, ID, 1, 1)
    ;(entorno.callbacks.output as (id: string, data: Uint8Array) => void)(ID, new Uint8Array([8]))

    expect(entorno.webContents.send.mock.calls).toEqual([
      ['estacion:status', 'disconnected'],
      ['estacion:atencion', null],
      ['estacion:rutinas', null],
    ])
  })

  it('las rutinas: pasa lo que diga el daemon y lleva las órdenes de su ventana, con su rechazo', async () => {
    const entorno = crearEntorno()
    const evento = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    const huella = 'a'.repeat(64)
    ;(entorno.callbacks.routines as (estado: unknown) => void)({ rutinas: [], bandeja: [] })
    expect(entorno.webContents.send.mock.calls).toEqual([['estacion:rutinas', { rutinas: [], bandeja: [] }]])

    await expect(entorno.invocar('estacion:rutina-activar', evento, 'p', 'r', huella)).resolves.toEqual({ ok: true })
    await entorno.invocar('estacion:rutina-activar', evento, 'p', 'r', null)
    expect(entorno.client.routineSet.mock.calls).toEqual([
      ['p', 'r', huella],
      ['p', 'r', null],
    ])
    entorno.client.routineRun.mockRejectedValueOnce(new DaemonRequestError('tope de hoy', 'UNKNOWN_RESOURCE', false))
    await expect(entorno.invocar('estacion:rutina-correr', evento, 'p', 'r', huella)).resolves.toEqual({
      ok: false,
      error: { message: 'tope de hoy', code: 'UNKNOWN_RESOURCE', retryable: false },
    })
    expect(() => entorno.invocar('estacion:rutina-correr', evento, 'p', '../r', huella)).toThrow(/inválidos/)
    expect(() => entorno.invocar('estacion:rutina-activar', evento, 'p', 'r', 'corta')).toThrow(/inválidos/)
    const ajeno = { sender: { id: 7 }, senderFrame: {} }
    expect(() => entorno.invocar('estacion:rutina-activar', ajeno, 'p', 'r', huella)).toThrow(/no autorizado/)

    entorno.emitir('estacion:bandeja-vista', evento, ID)
    entorno.emitir('estacion:bandeja-vista', ajeno, ID)
    expect(entorno.client.inboxSeen.mock.calls).toEqual([[ID]])
  })

  it('responde a cada list con la atención actual, aunque llegara antes', () => {
    const entorno = crearEntorno()
    const evento = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    const estados: SessionAttention[] = [
      {
        id: ID,
        state: 'needs-you',
        source: 'hook',
        reason: 'permission',
        exitCode: null,
        since: 1,
        seq: 1,
        seen: false,
        agentSession: null,
      },
    ]
    ;(entorno.callbacks.attention as (estados: SessionAttention[]) => void)(estados)
    expect(entorno.webContents.send.mock.calls).toEqual([['estacion:atencion', estados]])

    entorno.webContents.send.mockClear()
    entorno.emitir('estacion:list', evento)
    expect(entorno.client.list).toHaveBeenCalledOnce()
    expect(entorno.webContents.send.mock.calls).toEqual([['estacion:atencion', estados]])

    // Lo de una conexión no vale para la siguiente.
    const estado = entorno.callbacks.status as (status: 'connected' | 'disconnected') => void
    estado('disconnected')
    entorno.webContents.send.mockClear()
    estado('connected')
    expect(entorno.webContents.send.mock.calls).toEqual([
      ['estacion:atencion', []],
      ['estacion:status', 'connected'],
    ])
  })

  it('con un daemon que no informa del estado responde null', () => {
    const entorno = crearEntorno()
    entorno.client.hasCapability.mockReturnValue(false)
    entorno.emitir('estacion:list', { sender: entorno.webContents, senderFrame: entorno.mainFrame })
    expect(entorno.client.hasCapability).toHaveBeenCalledWith('session-attention')
    expect(entorno.webContents.send.mock.calls).toEqual([['estacion:atencion', null]])
  })

  it('entrega las terminales visibles solo si vienen de su ventana y son válidas', () => {
    const entorno = crearEntorno()
    const evento = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    entorno.emitir('estacion:visibles', evento, [ID])
    entorno.emitir('estacion:visibles', evento, ['../x'])
    entorno.emitir('estacion:visibles', { ...evento, senderFrame: {} }, [])
    expect(entorno.alCambiarVisibles.mock.calls).toEqual([[[ID]]])
  })

  it('convierte errores genéricos y fallos de transcript sin filtrar objetos internos', () => {
    const entorno = crearEntorno()
    ;(entorno.callbacks.error as (error: Error) => void)(new Error('falló'))
    ;(entorno.callbacks['chat-transcript-error'] as (id: string, error: Error) => void)(ID, new Error('corrupto'))

    expect(entorno.webContents.send).toHaveBeenCalledWith('estacion:error', {
      message: 'falló',
      code: null,
      retryable: false,
    })
    expect(entorno.webContents.send).toHaveBeenCalledWith('estacion:chat-transcript-error', ID, 'corrupto')
  })

  it('asocia invokes de agente a la ventana y valida sus argumentos', async () => {
    const entorno = crearEntorno()
    const evento = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    entorno.client.runtimeList.mockResolvedValue([])
    entorno.client.runtimeProbe.mockResolvedValue([])
    entorno.client.chatCreate.mockResolvedValue({ id: ID })
    entorno.client.worktreeSourceInspect.mockResolvedValue({ type: 'worktree-source-inspection' })
    entorno.client.worktreeSourceInit.mockRejectedValue(
      new DaemonRequestError('Git inicializado; crea el primer commit', 'WORKTREE_EMPTY_REPOSITORY', false),
    )
    entorno.client.worktreeDiff.mockResolvedValue({ type: 'worktree-diff', id: ID })
    entorno.client.chatBorrar.mockResolvedValue(undefined)

    await expect(entorno.invocar('estacion:runtime-list', evento)).resolves.toEqual([])
    expect(entorno.client.runtimeList).toHaveBeenCalledOnce()
    await expect(entorno.invocar('estacion:runtime-probe', evento, null, 'native-compat')).resolves.toEqual([])
    expect(entorno.client.runtimeProbe).toHaveBeenCalledWith(undefined, 'native-compat')
    expect(() => entorno.invocar('estacion:runtime-probe', evento, null, 'bypass')).toThrow(/inválidos/)
    await expect(
      entorno.invocar('estacion:chat-create', evento, '/tmp', 'hola', 'claude-agent-sdk', 'managed-safe'),
    ).resolves.toEqual({ id: ID })
    const consentimiento = { baseCommit: 'a'.repeat(40), revision: 'b'.repeat(64) }
    await expect(
      entorno.invocar(
        'estacion:chat-create',
        evento,
        '/tmp',
        'hola',
        'claude-agent-sdk',
        'managed-safe',
        consentimiento,
      ),
    ).resolves.toEqual({ id: ID })
    expect(entorno.client.chatCreate).toHaveBeenLastCalledWith(
      '/tmp',
      'hola',
      'claude-agent-sdk',
      'managed-safe',
      consentimiento,
    )
    await expect(entorno.invocar('estacion:worktree-source-inspect', evento, '/tmp')).resolves.toMatchObject({
      ok: true,
      inspection: { type: 'worktree-source-inspection' },
    })
    entorno.client.worktreeSourceInspect.mockRejectedValueOnce(
      new DaemonRequestError('el directorio no contiene un repo Git', 'NOT_A_GIT_REPOSITORY', false),
    )
    await expect(entorno.invocar('estacion:worktree-source-inspect', evento, '/tmp')).resolves.toEqual({
      ok: false,
      error: {
        message: 'el directorio no contiene un repo Git',
        code: 'NOT_A_GIT_REPOSITORY',
        retryable: false,
      },
    })
    await expect(entorno.invocar('estacion:worktree-source-init', evento, '/tmp')).resolves.toEqual({
      ok: false,
      error: {
        message: 'Git inicializado; crea el primer commit',
        code: 'WORKTREE_EMPTY_REPOSITORY',
        retryable: false,
      },
    })
    entorno.client.worktreeSourceInit.mockResolvedValueOnce({ type: 'worktree-source-inspection' })
    await expect(entorno.invocar('estacion:worktree-source-init', evento, '/tmp')).resolves.toEqual({
      ok: true,
      inspection: { type: 'worktree-source-inspection' },
    })
    await expect(entorno.invocar('estacion:worktree-diff', evento, ID)).resolves.toMatchObject({
      type: 'worktree-diff',
    })
    await expect(entorno.invocar('estacion:worktree-source-inspect', evento, '../escape')).rejects.toThrow(/inválidos/)
    await expect(entorno.invocar('estacion:worktree-source-init', evento, '../escape')).rejects.toThrow(/inválidos/)
    expect(() => entorno.invocar('estacion:worktree-diff', evento, '../escape')).toThrow(/inválidos/)
    expect(() =>
      entorno.invocar('estacion:chat-create', evento, '../escape', 'hola', 'claude-agent-sdk', 'managed-safe'),
    ).toThrow(/inválidos/)
    await expect(entorno.invocar('estacion:chat-borrar', evento, ID)).resolves.toBeUndefined()
    expect(entorno.client.chatBorrar).toHaveBeenCalledWith(ID)
    expect(() => entorno.invocar('estacion:runtime-list', { sender: {}, senderFrame: entorno.mainFrame })).toThrow(
      /autorizado/,
    )
  })

  it('espera decisiones del chat, conserva errores tipados y falla cerrado tras desmontar', async () => {
    const entorno = crearEntorno()
    const evento = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    entorno.client.chatAprobar.mockResolvedValue(undefined)
    entorno.client.chatResponder.mockRejectedValue(
      new DaemonRequestError('la pregunta ya fue resuelta', 'UNKNOWN_RESOURCE', false),
    )

    await expect(
      entorno.invocar('estacion:chat-aprobar', evento, ID, 'approval-1', false, 'denegado'),
    ).resolves.toBeUndefined()
    expect(entorno.client.chatAprobar).toHaveBeenCalledWith(ID, 'approval-1', false, 'denegado')
    await expect(entorno.invocar('estacion:chat-responder', evento, ID, 'question-1', 'sí')).rejects.toMatchObject({
      code: 'UNKNOWN_RESOURCE',
      retryable: false,
    })
    expect(() => entorno.invocar('estacion:chat-aprobar', evento, '../chat', 'approval-1', true, null)).toThrow(
      /argumentos IPC inválidos/,
    )

    entorno.baja()
    expect(() => entorno.invocar('estacion:chat-aprobar', evento, ID, 'approval-1', true, null)).toThrow(
      /remitente IPC no autorizado/,
    )
  })

  it('dice cuáles de las rutas pedidas son una carpeta', async () => {
    const entorno = crearEntorno()
    const valido = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    const carpeta = import.meta.dirname
    const rutas = [carpeta, import.meta.filename, `${carpeta}/no-existe`]
    await expect(entorno.invocar('estacion:carpetas-que-existen', valido, rutas)).resolves.toEqual([carpeta])
    await expect(entorno.invocar('estacion:carpetas-que-existen', valido, ['relativa'])).rejects.toThrow(/inválidos/)
    await expect(
      entorno.invocar('estacion:carpetas-que-existen', { sender: {}, senderFrame: entorno.mainFrame }, [carpeta]),
    ).rejects.toThrow(/autorizado/)
  })

  it('lee la rama solo para la ventana y con una ruta absoluta', async () => {
    const entorno = crearEntorno()
    const valido = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    await expect(entorno.invocar('estacion:rama-git', valido, '/no-existe')).resolves.toBeNull()
    await expect(entorno.invocar('estacion:rama-git', valido, 'relativa')).rejects.toThrow(/inválidos/)
    await expect(
      entorno.invocar('estacion:rama-git', { sender: {}, senderFrame: entorno.mainFrame }, '/tmp'),
    ).rejects.toThrow(/autorizado/)
  })

  it('dice solo a su ventana si el daemon admite el encargo de arranque', () => {
    const entorno = crearEntorno()
    const valido = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    expect(entorno.invocar('estacion:admite-arranque', valido)).toBe(true)
    entorno.client.admiteArranque.mockReturnValue(false)
    expect(entorno.invocar('estacion:admite-arranque', valido)).toBe(false)
    expect(() => entorno.invocar('estacion:admite-arranque', { ...valido, sender: {} })).toThrow(/autorizado/)
  })

  it('da el último comando de una terminal solo a su ventana', async () => {
    const entorno = crearEntorno()
    const valido = { sender: entorno.webContents, senderFrame: entorno.mainFrame }
    const id = '0123456789abcdef'
    await expect(entorno.invocar('estacion:ultimo-comando', valido, id)).resolves.toBe('npm test')
    expect(entorno.client.lastCommand).toHaveBeenCalledExactlyOnceWith(id)
    expect(() => entorno.invocar('estacion:ultimo-comando', { ...valido, sender: {} }, id)).toThrow(/autorizado/)
  })

  it('desregistra todos los listeners al desmontar', () => {
    const entorno = crearEntorno()
    entorno.baja()
    expect([...electronMock.listeners.values()].every((listeners) => listeners.size === 0)).toBe(true)
    expect([...electronMock.appListeners.values()].every((listeners) => listeners.size === 0)).toBe(true)
  })

  it('se desmonta después de closed sin volver a leer BrowserWindow.webContents', () => {
    const entorno = crearEntorno()
    Object.defineProperty(entorno.window, 'webContents', {
      get() {
        throw new TypeError('Object has been destroyed')
      },
    })

    expect(() => entorno.baja()).not.toThrow()
    expect([...electronMock.listeners.values()].every((listeners) => listeners.size === 0)).toBe(true)
  })
})

describe('PtyRendererFlow', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['maxQueueBytes', { maxQueueBytes: 0 }],
    ['maxQueueChunks', { maxQueueChunks: 1.5 }],
    ['writeTimeoutMs', { writeTimeoutMs: Number.NaN }],
    ['maxChunkBytes', { maxChunkBytes: -1 }],
  ] as const)('rechaza un presupuesto inválido para %s', (label, options) => {
    expect(() => new PtyRendererFlow(vi.fn(), vi.fn(), options)).toThrow(label)
  })

  it('retiene output hasta confirmar snapshot e ignora generaciones y secuencias obsoletas', () => {
    const send = vi.fn()
    const flow = new PtyRendererFlow(send, vi.fn(), { maxChunkBytes: 1, writeTimeoutMs: 1_000 })
    expect(flow.beginAttach(ID)).toBe(1)
    flow.output(ID, new Uint8Array([1, 2]))
    flow.attached(ID, 'snapshot')
    expect(send).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith('estacion:attached', ID, 'snapshot', 1)

    flow.acknowledgeSnapshot(ID, 2)
    expect(send).toHaveBeenCalledOnce()
    flow.acknowledgeSnapshot(ID, 1)
    expect(send).toHaveBeenLastCalledWith('estacion:output', ID, 1, 1, new Uint8Array([1]))

    flow.acknowledgeOutput(ID, 1, 99)
    expect(send).toHaveBeenCalledTimes(2)
    flow.acknowledgeOutput(ID, 1, 1)
    expect(send).toHaveBeenLastCalledWith('estacion:output', ID, 1, 2, new Uint8Array([2]))

    expect(flow.beginAttach(ID)).toBe(2)
    flow.acknowledgeOutput(ID, 1, 2)
    flow.acknowledgeSnapshot(ID, 1)
    expect(send).toHaveBeenCalledTimes(3)
    flow.dispose()
  })

  it('expira por separado si falta el snapshot o su ACK y limpia tras detach', () => {
    vi.useFakeTimers()
    const send = vi.fn()
    const detach = vi.fn()
    const flow = new PtyRendererFlow(send, detach, { writeTimeoutMs: 50 })

    flow.beginAttach(ID)
    vi.advanceTimersByTime(51)
    expect(send).toHaveBeenLastCalledWith('estacion:pty-resync', ID, 'el daemon no entregó el snapshot PTY')

    flow.beginAttach(ID)
    flow.attached(ID, '')
    vi.advanceTimersByTime(51)
    expect(send).toHaveBeenLastCalledWith('estacion:pty-resync', ID, 'el renderer no confirmó el snapshot PTY')

    flow.beginAttach(ID)
    flow.detach(ID)
    const calls = send.mock.calls.length
    vi.advanceTimersByTime(100)
    expect(send).toHaveBeenCalledTimes(calls)
    expect(detach).toHaveBeenCalledTimes(3)
  })

  it('ignora salida vacía, desconocida y toda actividad posterior a dispose', () => {
    const send = vi.fn()
    const detach = vi.fn()
    const flow = new PtyRendererFlow(send, detach)
    flow.output(ID, new Uint8Array())
    flow.attached(ID, 'huérfano')
    flow.acknowledgeSnapshot(ID, 1)
    flow.acknowledgeOutput(ID, 1, 1)
    expect(send).not.toHaveBeenCalled()

    flow.beginAttach(ID)
    flow.dispose()
    expect(detach).toHaveBeenCalledOnce()
    flow.output(ID, new Uint8Array([1]))
    expect(send).not.toHaveBeenCalled()
  })

  it('desengancha y exige resnapshot ante overflow sin enviar el exceso', () => {
    const send = vi.fn()
    const detach = vi.fn()
    const flow = new PtyRendererFlow(send, detach, {
      maxQueueBytes: 4,
      maxQueueChunks: 2,
      maxChunkBytes: 2,
      writeTimeoutMs: 1_000,
    })
    flow.beginAttach(ID)
    flow.attached(ID, '')
    flow.acknowledgeSnapshot(ID, 1)
    flow.output(ID, new Uint8Array([1, 2, 3, 4]))
    expect(send).toHaveBeenCalledWith('estacion:output', ID, 1, 1, new Uint8Array([1, 2]))

    flow.output(ID, new Uint8Array([5]))
    expect(detach).toHaveBeenCalledWith(ID)
    expect(send).toHaveBeenLastCalledWith('estacion:pty-resync', ID, 'la cola de render PTY excedió su presupuesto')
  })

  it('timeout de write invalida ACKs tardíos y solicita resnapshot', () => {
    vi.useFakeTimers()
    try {
      const send = vi.fn()
      const detach = vi.fn()
      const flow = new PtyRendererFlow(send, detach, { writeTimeoutMs: 50 })
      flow.beginAttach(ID)
      flow.attached(ID, '')
      flow.acknowledgeSnapshot(ID, 1)
      flow.output(ID, new Uint8Array([9]))
      vi.advanceTimersByTime(51)
      expect(detach).toHaveBeenCalledWith(ID)
      expect(send).toHaveBeenLastCalledWith('estacion:pty-resync', ID, 'el renderer no drenó la salida PTY')

      const calls = send.mock.calls.length
      flow.acknowledgeOutput(ID, 1, 1)
      expect(send).toHaveBeenCalledTimes(calls)
    } finally {
      vi.useRealTimers()
    }
  })
})
