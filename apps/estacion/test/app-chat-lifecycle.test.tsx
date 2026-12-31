// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatInfo, RuntimeDescriptor, RuntimeProbe } from '@estacion/protocol'

vi.mock('../src/renderer/TerminalView.js', () => ({
  TerminalView: ({ sessionId }: { sessionId: string }) => <div data-testid="terminal-mock">{sessionId}</div>,
}))

import { App } from '../src/renderer/App.js'
import { conChatPropio } from './helpers/chat-propio.js'

const CHAT_A = 'aaaaaaaaaaaaaaaa'
const CHAT_B = 'bbbbbbbbbbbbbbbb'

function chat(id: string, title: string): ChatInfo {
  return {
    id,
    runtimeId: 'claude-agent-sdk',
    profile: 'native-compat',
    sourceCwd: '/tmp/project',
    cwd: '/tmp/project',
    worktree: null,
    titulo: title,
    name: null,
    ultimoMensaje: '',
    estado: 'waiting',
    createdAt: id === CHAT_A ? 1 : 2,
    ultimaActividad: id === CHAT_A ? 1 : 2,
    sessionId: null,
  }
}

function createStation() {
  const listeners = new Map<string, Set<(...args: never[]) => void>>()
  const subscribe = (name: string) => (callback: (...args: never[]) => void) => {
    const current = listeners.get(name) ?? new Set<(...args: never[]) => void>()
    current.add(callback)
    listeners.set(name, current)
    return () => current.delete(callback)
  }
  const runtime: RuntimeDescriptor = {
    runtimeId: 'claude-agent-sdk',
    displayName: 'Claude',
    version: '1.0.0',
    providerIds: ['anthropic'],
    models: [],
    capabilities: {
      streaming: true,
      structuredTools: true,
      approvals: true,
      approvalScopes: ['once'],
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
  const probe: RuntimeProbe = {
    runtimeId: runtime.runtimeId,
    available: true,
    version: runtime.version,
    error: null,
  }
  const api = {
    home: '/Users/test',
    list: vi.fn(),
    create: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
    attachedAck: vi.fn(),
    outputAck: vi.fn(),
    input: vi.fn(),
    inputBytes: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    rename: vi.fn(),
    clear: vi.fn(),
    chatList: vi.fn(),
    legacyQuarantineSummary: vi.fn(async () => ({ orphanRecords: 0, orphanBytes: 0 })),
    legacyQuarantinePurge: vi.fn(async () => ({ orphanRecords: 0, orphanBytes: 0 })),
    runtimeList: vi.fn(async () => [runtime]),
    runtimeProbe: vi.fn(async () => [probe]),
    chatCreate: vi.fn(),
    chatInput: vi.fn(),
    chatSuscribir: vi.fn(),
    chatHistoryBefore: vi.fn(),
    chatDesuscribir: vi.fn(),
    chatAprobar: vi.fn(),
    chatResponder: vi.fn(),
    chatDetener: vi.fn(),
    chatRenombrar: vi.fn(),
    chatBorrar: vi.fn(async () => undefined),
    actualizacionPendiente: vi.fn(async () => false),
    onSessions: subscribe('sessions'),
    onAtencion: subscribe('atencion'),
    onRutinas: subscribe('rutinas'),
    visibles: vi.fn(),
    origenes: vi.fn(),
    onAttached: subscribe('attached'),
    onOutput: subscribe('output'),
    onPtyResync: subscribe('pty-resync'),
    onStatus: subscribe('status'),
    onError: subscribe('error'),
    onMenu: subscribe('menu'),
    onConfig: subscribe('config'),
    pedirConfig: vi.fn(),
    onChats: subscribe('chats'),
    onChatEvent: subscribe('chat-event'),
    onChatTranscript: subscribe('chat-transcript'),
    onChatTranscriptError: subscribe('chat-transcript-error'),
    notificar: vi.fn(),
    abrirUrl: vi.fn(),
    menuContextual: vi.fn(),
    menuFila: vi.fn(),
    leerPortapapeles: vi.fn(),
    escribirPortapapeles: vi.fn(),
    dictadoDisponible: vi.fn(async () => false),
    onDictado: subscribe('dictado'),
    elegirDirectorio: vi.fn(),
  }
  const emit = (name: string, ...args: unknown[]) => {
    for (const listener of listeners.get(name) ?? []) listener(...(args as never[]))
  }
  return { api, emit, listeners }
}

describe('App: lifecycle de la suscripción activa', () => {
  let station: ReturnType<typeof createStation>
  let raf: FrameRequestCallback[]

  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('estacion.sidebarOculta', '0')
    station = createStation()
    Object.defineProperty(window, 'estacion', { configurable: true, value: station.api })
    window.confirm = vi.fn(() => true)
    Element.prototype.scrollIntoView = vi.fn()
    raf = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      raf.push(callback)
      return raf.length
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('aísla A→B aunque quede un batch de A pendiente y desuscribe al desmontar', async () => {
    const view = render(<App />)
    conChatPropio(station)
    await act(async () => undefined)
    act(() => station.emit('chats', [chat(CHAT_A, 'Chat A'), chat(CHAT_B, 'Chat B')]))

    fireEvent.click(screen.getByText('Chat A').closest('button')!)
    await waitFor(() => expect(station.api.chatSuscribir).toHaveBeenCalledWith(CHAT_A, undefined))
    act(() => station.emit('chat-transcript', CHAT_A, [{ t: 'texto-final', texto: 'base A' }], 0, 1, false))
    expect(screen.getByText('base A')).toBeInTheDocument()

    act(() => station.emit('chat-event', CHAT_A, { t: 'texto-final', texto: 'batch tardío A' }, 2))
    expect(raf).toHaveLength(1)
    fireEvent.click(screen.getByText('Chat B').closest('button')!)
    await waitFor(() => expect(station.api.chatDesuscribir).toHaveBeenCalledWith(CHAT_A))
    await waitFor(() => expect(station.api.chatSuscribir).toHaveBeenCalledWith(CHAT_B, undefined))
    act(() => raf.shift()?.(performance.now()))
    expect(screen.queryByText('batch tardío A')).not.toBeInTheDocument()

    act(() => station.emit('chat-transcript', CHAT_B, [{ t: 'texto-final', texto: 'solo B' }], 0, 1, false))
    expect(screen.getByText('solo B')).toBeInTheDocument()
    expect(screen.queryByText('base A')).not.toBeInTheDocument()

    view.unmount()
    expect(station.api.chatDesuscribir).toHaveBeenCalledWith(CHAT_B)
    expect([...station.listeners.values()].every((listeners) => listeners.size === 0)).toBe(true)
  })

  it('detecta un hueco una sola vez y reanuda desde el high-watermark al reconectar', async () => {
    render(<App />)
    conChatPropio(station)
    await act(async () => undefined)
    act(() => station.emit('chats', [chat(CHAT_A, 'Chat A')]))
    fireEvent.click(screen.getByText('Chat A').closest('button')!)
    await waitFor(() => expect(station.api.chatSuscribir).toHaveBeenCalledWith(CHAT_A, undefined))
    act(() => station.emit('chat-transcript', CHAT_A, [{ t: 'texto-final', texto: 'seq 1' }], 0, 1, false))
    station.api.chatSuscribir.mockClear()

    act(() => {
      station.emit('chat-event', CHAT_A, { t: 'texto-final', texto: 'seq 3' }, 3)
      station.emit('chat-event', CHAT_A, { t: 'texto-final', texto: 'seq 4' }, 4)
    })
    expect(station.api.chatSuscribir).toHaveBeenCalledOnce()
    expect(station.api.chatSuscribir).toHaveBeenCalledWith(CHAT_A, 1)

    act(() => station.emit('chat-transcript', CHAT_A, [{ t: 'texto-final', texto: 'replay 2–4' }], 1, 4, false))
    station.api.chatSuscribir.mockClear()
    act(() => station.emit('status', 'disconnected'))
    act(() => station.emit('status', 'connected'))
    await waitFor(() => expect(station.api.chatSuscribir).toHaveBeenCalledWith(CHAT_A, 4))
  })
})
