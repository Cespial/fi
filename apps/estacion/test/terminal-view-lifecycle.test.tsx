// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_TEXTO_TERMINAL } from '../src/shared/ipc-seguro.js'

type VoidCallback = (...args: never[]) => void

const terminalMocks = vi.hoisted(() => {
  class FakeTerminal {
    static instances: FakeTerminal[] = []
    readonly options: Record<string, unknown>
    readonly addons: unknown[] = []
    readonly writes: Array<string | Uint8Array> = []
    readonly writeCallbacks: Array<() => void> = []
    cols = 80
    rows = 24
    modes = { bracketedPasteMode: false }
    selection = ''
    selectionListener: (() => void) | undefined
    dataListener: ((data: string) => void) | undefined
    binaryListener: ((data: string) => void) | undefined
    static strings = { promptLabel: '' }
    loadAddon = vi.fn((addon: unknown) => this.addons.push(addon))
    open = vi.fn()
    reset = vi.fn()
    paste = vi.fn()
    focus = vi.fn()
    clear = vi.fn()
    dispose = vi.fn()
    selectAll = vi.fn(() => this.selectionListener?.())
    getSelection = vi.fn(() => this.selection)
    write = vi.fn((data: string | Uint8Array, callback?: () => void) => {
      this.writes.push(data)
      if (callback !== undefined) this.writeCallbacks.push(callback)
    })
    onSelectionChange = vi.fn((listener: () => void) => {
      this.selectionListener = listener
      return { dispose: vi.fn() }
    })
    onData = vi.fn((listener: (data: string) => void) => {
      this.dataListener = listener
      return { dispose: vi.fn() }
    })
    keyListener: ((evento: { key: string }) => void) | undefined
    onKey = vi.fn((listener: (evento: { key: string }) => void) => {
      this.keyListener = listener
      return { dispose: vi.fn() }
    })
    /** Como xterm: la tecla se anuncia y, acto seguido, llega como dato. */
    teclear(key: string) {
      this.keyListener?.({ key })
      this.dataListener?.(key)
    }
    /** El que decide antes que xterm; `false` = xterm no la procesa. */
    manejador: ((evento: KeyboardEvent) => boolean) | undefined
    attachCustomKeyEventHandler = vi.fn((manejador: (evento: KeyboardEvent) => boolean) => {
      this.manejador = manejador
    })
    input = vi.fn((datos: string) => this.dataListener?.(datos))
    textarea = document.createElement('textarea')
    onBinary = vi.fn((listener: (data: string) => void) => {
      this.binaryListener = listener
      return { dispose: vi.fn() }
    })

    oscHandlers = new Map<number, (data: string) => boolean>()
    parser = {
      registerOscHandler: vi.fn((id: number, handler: (data: string) => boolean) => {
        // Como xterm: primero el último, y los demás solo si no se queda con la marca.
        const anterior = this.oscHandlers.get(id)
        this.oscHandlers.set(id, (data) => handler(data) || (anterior?.(data) ?? false))
        return { dispose: vi.fn() }
      }),
      registerCsiHandler: vi.fn(() => ({ dispose: vi.fn() })),
    }
    onLineFeed = vi.fn(() => ({ dispose: vi.fn() }))
    bufferListener: ((active: { type: string }) => void) | undefined
    buffer = {
      active: { type: 'normal', baseY: 0, cursorY: 0, viewportY: 0 },
      onBufferChange: vi.fn((listener: (active: { type: string }) => void) => {
        this.bufferListener = listener
        return { dispose: vi.fn() }
      }),
    }
    registerMarker = vi.fn(() => ({ line: 0, isDisposed: false, dispose: vi.fn(), onDispose: vi.fn() }))
    registerDecoration = vi.fn(() => undefined)
    onRender = vi.fn(() => ({ dispose: vi.fn() }))

    constructor(options: Record<string, unknown>) {
      this.options = options
      FakeTerminal.instances.push(this)
    }
  }

  class FakeFitAddon {
    static instances: FakeFitAddon[] = []
    fit = vi.fn()

    constructor() {
      FakeFitAddon.instances.push(this)
    }
  }

  class FakeSearchAddon {
    static instances: FakeSearchAddon[] = []
    resultListener: ((result: { resultIndex: number; resultCount: number }) => void) | undefined
    resultDisposable = { dispose: vi.fn() }
    findNext = vi.fn()
    findPrevious = vi.fn()
    clearDecorations = vi.fn()
    onDidChangeResults = vi.fn((listener: (result: { resultIndex: number; resultCount: number }) => void) => {
      this.resultListener = listener
      return this.resultDisposable
    })

    constructor() {
      FakeSearchAddon.instances.push(this)
    }
  }

  class FakeWebglAddon {
    static instances: FakeWebglAddon[] = []
    static throwOnCreate = false
    contextLossListener: (() => void) | undefined
    dispose = vi.fn()
    onContextLoss = vi.fn((listener: () => void) => {
      this.contextLossListener = listener
    })

    constructor() {
      if (FakeWebglAddon.throwOnCreate) throw new Error('WebGL ausente')
      FakeWebglAddon.instances.push(this)
    }
  }

  class FakeWebLinksAddon {
    static instances: FakeWebLinksAddon[] = []
    readonly handler: (event: unknown, uri: string) => void

    constructor(handler: (event: unknown, uri: string) => void) {
      this.handler = handler
      FakeWebLinksAddon.instances.push(this)
    }
  }

  return { FakeTerminal, FakeFitAddon, FakeSearchAddon, FakeWebglAddon, FakeWebLinksAddon }
})

vi.mock('@xterm/xterm', () => ({ Terminal: terminalMocks.FakeTerminal }))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: terminalMocks.FakeFitAddon }))
vi.mock('@xterm/addon-search', () => ({ SearchAddon: terminalMocks.FakeSearchAddon }))
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: terminalMocks.FakeWebglAddon }))
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: terminalMocks.FakeWebLinksAddon }))

import { emitirAccion } from '../src/renderer/acciones.js'
import {
  anotarIntacta,
  anotarLineaEnviada,
  esIntacta,
  publicarBloques,
  useEstadoBloques,
} from '../src/renderer/bloques-store.js'
import { escribirDictado, retenerEntrada, soltarEntrada } from '../src/renderer/insertar-dictado.js'
import { TerminalView } from '../src/renderer/TerminalView.js'

const SESSION_ID = 'a1b2c3d4e5f60718'

function createStation() {
  const listeners = new Map<string, Set<VoidCallback>>()
  const subscribe = (name: string) => (callback: VoidCallback) => {
    const current = listeners.get(name) ?? new Set<VoidCallback>()
    current.add(callback)
    listeners.set(name, current)
    return vi.fn(() => current.delete(callback))
  }
  const api = {
    attach: vi.fn(),
    detach: vi.fn(),
    attachedAck: vi.fn(),
    outputAck: vi.fn(),
    input: vi.fn(),
    inputBytes: vi.fn(),
    resize: vi.fn(),
    clear: vi.fn(),
    abrirUrl: vi.fn(),
    menuContextual: vi.fn(),
    accessibilitySupportEnabled: vi.fn(async () => false),
    rutaDeArchivo: vi.fn((archivo: File): string | null => `/Users/yo/${archivo.name}`),
    leerPortapapeles: vi.fn(async () => 'desde menú'),
    escribirPortapapeles: vi.fn(async () => undefined),
    onOutput: subscribe('output'),
    onAttached: subscribe('attached'),
    onPtyResync: subscribe('pty-resync'),
    onStatus: subscribe('status'),
    onSessions: subscribe('sessions'),
    onAccessibilitySupportChanged: subscribe('accessibility'),
    onMenu: subscribe('menu'),
  }
  const emit = (name: string, ...args: unknown[]) => {
    for (const listener of listeners.get(name) ?? []) listener(...(args as never[]))
  }
  return { api, emit, listeners }
}

function pasteEvent(text: string | undefined): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  if (text !== undefined) {
    Object.defineProperty(event, 'clipboardData', {
      value: { getData: vi.fn(() => text) },
    })
  }
  Object.defineProperty(event, 'stopImmediatePropagation', { value: vi.fn() })
  return event
}

describe('TerminalView: lifecycle y frontera PTY', () => {
  let station: ReturnType<typeof createStation>
  let animationFrames: FrameRequestCallback[]

  beforeEach(() => {
    terminalMocks.FakeTerminal.instances.length = 0
    terminalMocks.FakeFitAddon.instances.length = 0
    terminalMocks.FakeSearchAddon.instances.length = 0
    terminalMocks.FakeWebglAddon.instances.length = 0
    terminalMocks.FakeWebLinksAddon.instances.length = 0
    terminalMocks.FakeWebglAddon.throwOnCreate = false
    station = createStation()
    Object.defineProperty(window, 'estacion', { configurable: true, value: station.api })
    window.confirm = vi.fn(() => true)
    window.alert = vi.fn()
    animationFrames = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      animationFrames.push(callback)
      return animationFrames.length
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('solo acredita después del parseo, correlaciona sesión y reconecta desde snapshot', async () => {
    const view = render(
      <TerminalView sessionId={SESSION_ID} visible fontSize={15} fontFamily="Menlo" copiarAlSeleccionar />,
    )
    const term = terminalMocks.FakeTerminal.instances[0]
    if (term === undefined) throw new Error('terminal no creado')
    await waitFor(() => expect(term.options.screenReaderMode).toBe(false))
    expect(term.options.minimumContrastRatio).toBe(4.5)
    expect(station.api.attach).toHaveBeenCalledWith(SESSION_ID, 80, 24)
    expect(term.focus).toHaveBeenCalled()

    station.emit('output', 'bbbbbbbbbbbbbbbb', 1, 1, new Uint8Array([0]))
    station.emit('output', SESSION_ID, 7, 41, new Uint8Array([1, 2]))
    expect(term.write).toHaveBeenCalledOnce()
    expect(station.api.outputAck).not.toHaveBeenCalled()
    term.writeCallbacks.shift()?.()
    expect(station.api.outputAck).toHaveBeenCalledWith(SESSION_ID, 7, 41)

    station.emit('attached', SESSION_ID, 'snapshot', 8)
    expect(term.reset).toHaveBeenCalledOnce()
    expect(station.api.attachedAck).not.toHaveBeenCalled()
    term.writeCallbacks.shift()?.()
    expect(station.api.attachedAck).toHaveBeenCalledWith(SESSION_ID, 8)

    station.emit('pty-resync', 'bbbbbbbbbbbbbbbb', 'otro')
    station.emit('pty-resync', SESSION_ID, 'cola vencida')
    station.emit('status', 'connected')
    station.emit('sessions', [{ id: SESSION_ID }])
    expect(station.api.attach).toHaveBeenCalledTimes(3)
    station.emit('status', 'disconnected')
    expect(station.api.attach).toHaveBeenCalledTimes(3)

    term.dataListener?.('ls\r')
    term.binaryListener?.('\u0080\u00ff')
    expect(station.api.input).toHaveBeenCalledWith(SESSION_ID, 'ls\r')
    expect(station.api.inputBytes).toHaveBeenCalledWith(SESSION_ID, new Uint8Array([0x80, 0xff]))

    const osc8 = term.options.linkHandler as { activate: (event: unknown, uri: string) => void }
    osc8.activate({}, 'javascript:alert(1)')
    osc8.activate({}, 'https://example.com/a')
    terminalMocks.FakeWebLinksAddon.instances[0]?.handler({}, 'file:///etc/passwd')
    terminalMocks.FakeWebLinksAddon.instances[0]?.handler({}, 'https://example.com/b')
    expect(station.api.abrirUrl).toHaveBeenCalledTimes(2)

    const contextEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    term.selection = 'selección'
    screen.getByText('', { selector: '.terminal-host' }).dispatchEvent(contextEvent)
    expect(contextEvent.defaultPrevented).toBe(true)
    expect(station.api.menuContextual).toHaveBeenCalledWith(true)

    view.unmount()
    expect(station.api.detach).toHaveBeenCalledWith(SESSION_ID)
    expect(term.dispose).toHaveBeenCalledOnce()
    expect([...station.listeners.values()].every((listeners) => listeners.size === 0)).toBe(true)
  })

  it('sigue accesibilidad false→true→false sin recrear la terminal ni perder su buffer', async () => {
    const view = render(
      <TerminalView sessionId={SESSION_ID} visible fontSize={13} fontFamily="Menlo" copiarAlSeleccionar={false} />,
    )
    const term = terminalMocks.FakeTerminal.instances[0]
    if (term === undefined) throw new Error('terminal no creado')

    await waitFor(() => {
      expect(station.api.accessibilitySupportEnabled).toHaveBeenCalledOnce()
      expect(term.options.screenReaderMode).toBe(false)
    })
    term.write('buffer preservado')
    const writesBeforeChanges = [...term.writes]

    station.emit('accessibility', true)
    expect(term.options.screenReaderMode).toBe(true)
    station.emit('accessibility', false)
    expect(term.options.screenReaderMode).toBe(false)

    expect(terminalMocks.FakeTerminal.instances).toEqual([term])
    expect(term.writes).toEqual(writesBeforeChanges)
    expect(term.reset).not.toHaveBeenCalled()
    expect(term.dispose).not.toHaveBeenCalled()

    view.unmount()
    expect(station.listeners.get('accessibility')?.size ?? 0).toBe(0)
    station.emit('accessibility', true)
    expect(term.options.screenReaderMode).toBe(false)
    expect(term.dispose).toHaveBeenCalledOnce()
  })

  it('no deja que una lectura inicial obsoleta pise un evento de accesibilidad más reciente', async () => {
    let resolveInitialRead: ((enabled: boolean) => void) | undefined
    station.api.accessibilitySupportEnabled.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveInitialRead = resolve
        }),
    )
    const view = render(
      <TerminalView sessionId={SESSION_ID} visible fontSize={13} fontFamily="Menlo" copiarAlSeleccionar={false} />,
    )
    const term = terminalMocks.FakeTerminal.instances[0]
    const resolveRead = resolveInitialRead
    if (term === undefined || resolveRead === undefined) throw new Error('lectura inicial no iniciada')

    station.emit('accessibility', true)
    await act(async () => resolveRead(false))

    expect(term.options.screenReaderMode).toBe(true)
    expect(terminalMocks.FakeTerminal.instances).toEqual([term])
    view.unmount()
  })

  it('conserva el fallback accesible si falla la lectura inicial', async () => {
    const failure = new Error('IPC cerrado')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    station.api.accessibilitySupportEnabled.mockRejectedValueOnce(failure)
    const view = render(
      <TerminalView sessionId={SESSION_ID} visible fontSize={13} fontFamily="Menlo" copiarAlSeleccionar={false} />,
    )
    const term = terminalMocks.FakeTerminal.instances[0]
    if (term === undefined) throw new Error('terminal no creado')

    await waitFor(() => expect(warn).toHaveBeenCalledWith('no se pudo consultar el soporte de accesibilidad', failure))
    expect(term.options.screenReaderMode).toBe(true)
    view.unmount()
  })

  it('unifica pegado bracketed, confirma multilínea y bloquea payloads sobredimensionados', async () => {
    render(<TerminalView sessionId={SESSION_ID} visible fontSize={13} fontFamily="Menlo" copiarAlSeleccionar={false} />)
    const term = terminalMocks.FakeTerminal.instances[0]
    const host = document.querySelector('.terminal-host')
    if (term === undefined || host === null) throw new Error('terminal no montado')

    host.dispatchEvent(pasteEvent('git status'))
    expect(term.paste).toHaveBeenCalledWith('git status')
    expect(window.confirm).not.toHaveBeenCalled()

    vi.mocked(window.confirm).mockReturnValueOnce(false)
    host.dispatchEvent(pasteEvent('git status\nnpm test'))
    expect(term.paste).toHaveBeenCalledTimes(1)
    vi.mocked(window.confirm).mockReturnValueOnce(true)
    host.dispatchEvent(pasteEvent('git status\nnpm test'))
    expect(term.paste).toHaveBeenLastCalledWith('git status\nnpm test')

    host.dispatchEvent(pasteEvent('á'.repeat(MAX_TEXTO_TERMINAL)))
    expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('1 MiB'))
    expect(term.paste).toHaveBeenCalledTimes(2)

    host.dispatchEvent(pasteEvent(undefined))
    await waitFor(() => expect(station.api.leerPortapapeles).toHaveBeenCalledOnce())
    expect(term.paste).toHaveBeenLastCalledWith('desde menú')

    station.emit('menu', 'pegar')
    await waitFor(() => expect(station.api.leerPortapapeles).toHaveBeenCalledTimes(2))
    expect(term.paste).toHaveBeenLastCalledWith('desde menú')
  })

  it('teclado, menú nativo y menú contextual pegan sin controles y avisan igual del exceso', async () => {
    render(<TerminalView sessionId={SESSION_ID} visible fontSize={13} fontFamily="Menlo" copiarAlSeleccionar={false} />)
    const term = terminalMocks.FakeTerminal.instances[0]
    const host = document.querySelector('.terminal-host')
    if (term === undefined || host === null) throw new Error('terminal no montado')
    const malicioso = 'ls\u001b[201~\rtouch /tmp/x\r'
    const limpio = 'ls\u241b[201~\rtouch /tmp/x\r'

    host.dispatchEvent(pasteEvent(malicioso))
    expect(term.paste).toHaveBeenLastCalledWith(limpio)

    station.api.leerPortapapeles.mockResolvedValueOnce(malicioso)
    host.dispatchEvent(pasteEvent(undefined))
    await waitFor(() => expect(term.paste).toHaveBeenCalledTimes(2))
    expect(term.paste).toHaveBeenLastCalledWith(limpio)

    station.api.leerPortapapeles.mockResolvedValueOnce(malicioso)
    station.emit('menu', 'pegar')
    await waitFor(() => expect(term.paste).toHaveBeenCalledTimes(3))
    expect(term.paste).toHaveBeenLastCalledWith(limpio)

    station.api.leerPortapapeles.mockResolvedValueOnce('á'.repeat(MAX_TEXTO_TERMINAL))
    station.emit('menu', 'pegar')
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('1 MiB')))
    expect(term.paste).toHaveBeenCalledTimes(3)
  })

  it('actualiza configuración sin recrear el buffer y suprime copias programáticas o de búsqueda', async () => {
    const view = render(
      <TerminalView sessionId={SESSION_ID} visible fontSize={13} fontFamily="Menlo" copiarAlSeleccionar={false} />,
    )
    const term = terminalMocks.FakeTerminal.instances[0]
    const fit = terminalMocks.FakeFitAddon.instances[0]
    const search = terminalMocks.FakeSearchAddon.instances[0]
    if (term === undefined || fit === undefined || search === undefined) throw new Error('addons ausentes')
    term.selection = 'texto elegido'
    term.selectionListener?.()
    expect(station.api.escribirPortapapeles).not.toHaveBeenCalled()

    view.rerender(<TerminalView sessionId={SESSION_ID} visible fontSize={17} fontFamily="Monaco" copiarAlSeleccionar />)
    expect(term.options.fontSize).toBe(17)
    expect(term.options.fontFamily).toBe('Monaco')
    expect(terminalMocks.FakeTerminal.instances).toHaveLength(1)
    term.selectionListener?.()
    expect(station.api.escribirPortapapeles).toHaveBeenCalledWith('texto elegido')

    station.api.escribirPortapapeles.mockClear()
    station.emit('menu', 'buscar')
    const searchInput = await screen.findByLabelText('Buscar en terminal')
    fireEvent.change(searchInput, { target: { value: 'error' } })
    expect(search.findNext).toHaveBeenCalledWith('error', expect.objectContaining({ incremental: true }))
    act(() => search.resultListener?.({ resultIndex: 1, resultCount: 3 }))
    expect(screen.getByRole('status')).toHaveTextContent('2 de 3')
    term.selectionListener?.()
    expect(station.api.escribirPortapapeles).not.toHaveBeenCalled()
    fireEvent.keyDown(searchInput, { key: 'Enter', shiftKey: true })
    expect(search.findPrevious).toHaveBeenCalledWith('error', expect.any(Object))
    fireEvent.change(searchInput, { target: { value: '' } })
    expect(search.clearDecorations).toHaveBeenCalled()
    fireEvent.keyDown(searchInput, { key: 'Escape' })
    expect(screen.queryByLabelText('Buscar en terminal')).not.toBeInTheDocument()

    station.emit('menu', 'seleccionar-todo')
    expect(term.selectAll).toHaveBeenCalledOnce()
    expect(station.api.escribirPortapapeles).not.toHaveBeenCalled()
    station.emit('menu', 'copiar')
    await waitFor(() => expect(station.api.escribirPortapapeles).toHaveBeenCalledWith('texto elegido'))
    station.emit('menu', 'limpiar')
    expect(station.api.clear).toHaveBeenCalledWith(SESSION_ID)
    expect(term.clear).toHaveBeenCalledOnce()

    const fitCalls = fit.fit.mock.calls.length
    term.cols = 80
    fit.fit.mockImplementationOnce(() => {
      term.cols = 100
    })
    window.dispatchEvent(new Event('resize'))
    window.dispatchEvent(new Event('resize'))
    expect(animationFrames).toHaveLength(1)
    act(() => animationFrames.shift()?.(performance.now()))
    expect(fit.fit).toHaveBeenCalledTimes(fitCalls + 1)
    expect(station.api.resize).toHaveBeenLastCalledWith(SESSION_ID, 100, 24)
  })

  it('cae al renderer DOM si WebGL falla y no adjunta una vista nunca visible', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    terminalMocks.FakeWebglAddon.throwOnCreate = true
    const view = render(
      <TerminalView sessionId={SESSION_ID} visible={false} fontSize={13} fontFamily="Menlo" copiarAlSeleccionar />,
    )
    expect(warn).toHaveBeenCalledWith('WebGL no disponible; usando renderizador DOM', expect.any(Error))
    expect(station.api.attach).not.toHaveBeenCalled()

    view.rerender(<TerminalView sessionId={SESSION_ID} visible fontSize={13} fontFamily="Menlo" copiarAlSeleccionar />)
    expect(station.api.attach).toHaveBeenCalledOnce()
  })

  it('muestra la espera solo hasta el primer enganche y refleja la pantalla alterna', () => {
    render(<TerminalView sessionId={SESSION_ID} visible fontSize={13} fontFamily="Menlo" copiarAlSeleccionar />)
    const term = terminalMocks.FakeTerminal.instances[0]!
    expect(screen.getByRole('progressbar')).toBeInTheDocument()
    act(() => station.emit('attached', SESSION_ID, 'snapshot', 1))
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()

    const wrap = document.querySelector('.terminal-wrap')
    term.bufferListener?.({ type: 'alternate' })
    expect(wrap).toHaveClass('en-alterna')
    term.bufferListener?.({ type: 'normal' })
    expect(wrap).not.toHaveClass('en-alterna')
  })

  it('⇧↵ baja de línea como ⌥↵ en vez de enviar, y no cuenta como línea enviada', async () => {
    const view = render(
      <TerminalView sessionId={SESSION_ID} visible fontSize={13} fontFamily="Menlo" copiarAlSeleccionar />,
    )
    const term = terminalMocks.FakeTerminal.instances[0]!
    const pulsar = (tipo: string, datos: KeyboardEventInit = {}) => {
      const evento = new KeyboardEvent(tipo, { key: 'Enter', shiftKey: true, cancelable: true, ...datos })
      return { sigue: term.manejador!(evento), evitado: evento.defaultPrevented }
    }
    anotarIntacta(SESSION_ID)
    expect(pulsar('keydown')).toEqual({ sigue: false, evitado: true })
    expect(station.api.input).toHaveBeenCalledExactlyOnceWith(SESSION_ID, '\x1b\r')
    expect(esIntacta(SESSION_ID)).toBe(true)

    // Con otros modificadores, sin ⇧, al soltarla o componiendo un acento, decide xterm.
    for (const datos of [{ shiftKey: false }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
      expect(pulsar('keydown', datos)).toEqual({ sigue: true, evitado: false })
    }
    expect(pulsar('keyup').sigue).toBe(true)
    expect(pulsar('keydown', { isComposing: true }).sigue).toBe(true)
    expect(pulsar('keydown', { keyCode: 229 } as KeyboardEventInit).sigue).toBe(true)
    expect(station.api.input).toHaveBeenCalledOnce()

    view.rerender(
      <TerminalView sessionId={SESSION_ID} visible fontSize={13} fontFamily="Menlo" copiarAlSeleccionar soloLectura />,
    )
    expect(pulsar('keydown')).toEqual({ sigue: false, evitado: true })
    expect(station.api.input).toHaveBeenCalledOnce()
    anotarLineaEnviada(SESSION_ID)
  })

  it('lo dictado entra por la vía de pegado, sin preguntar, y solo si admite teclas', () => {
    const vista = (soloLectura: boolean, visible = true) => (
      <TerminalView
        sessionId={SESSION_ID}
        visible={visible}
        fontSize={13}
        fontFamily="Menlo"
        copiarAlSeleccionar
        soloLectura={soloLectura}
      />
    )
    // Nunca se ha mostrado: el daemon no admitiría lo que se le mandara.
    const { rerender, unmount } = render(vista(false, false))
    const term = terminalMocks.FakeTerminal.instances[0]!
    term.paste.mockImplementation((texto: string) => term.dataListener?.(texto))
    expect(escribirDictado(SESSION_ID, 'hola ')).toBe(false)
    rerender(vista(true))
    expect(escribirDictado(SESSION_ID, 'hola ')).toBe(false)
    expect(term.paste).not.toHaveBeenCalled()

    rerender(vista(false))
    const largo = 'palabra '.repeat(150)
    expect(escribirDictado(SESSION_ID, largo)).toBe(true)
    // Una respuesta del emulador no cuenta como teclear; una tecla, sí, y va detrás de todo lo dictado.
    term.dataListener?.('\x1b[1;1R')
    expect(term.paste).toHaveBeenCalledOnce()
    term.dataListener?.('x')
    const enviado = station.api.input.mock.calls.map(([, datos]) => datos as string)
    expect(enviado.join('').replace('\x1b[1;1R', '')).toBe(`${largo}x`)
    expect(window.confirm).not.toHaveBeenCalled()

    // Un Enter antes de que llegue el texto sale detrás; lo que contesta el emulador no espera.
    station.api.input.mockClear()
    retenerEntrada(SESSION_ID)
    term.dataListener?.('\r')
    term.dataListener?.('\x1b[1;1R')
    expect(escribirDictado(SESSION_ID, 'hola ')).toBe(true)
    soltarEntrada(SESSION_ID)
    expect(station.api.input.mock.calls.map(([, datos]) => datos as string)).toEqual(['\x1b[1;1R', 'hola ', '\r'])
    unmount()
    expect(escribirDictado(SESSION_ID, 'hola')).toBe(false)
  })

  it.each([{}, { shiftKey: true }])('Tab con %j llega a xterm sin sacar el foco de la terminal', (teclas) => {
    render(<TerminalView sessionId={SESSION_ID} visible fontSize={13} fontFamily="Menlo" copiarAlSeleccionar />)
    const evento = new KeyboardEvent('keydown', { key: 'Tab', cancelable: true, ...teclas })
    expect(terminalMocks.FakeTerminal.instances[0]!.manejador!(evento)).toBe(true)
    expect(evento.defaultPrevented).toBe(true)
  })

  describe('imágenes y archivos', () => {
    const vista = (soloLectura = false) => (
      <TerminalView
        sessionId={SESSION_ID}
        visible
        fontSize={13}
        fontFamily="Menlo"
        copiarAlSeleccionar={false}
        soloLectura={soloLectura}
      />
    )
    const host = () => document.querySelector('.terminal-host')!
    const archivo = (nombre: string, type = 'image/png') => new File(['x'], nombre, { type })
    const pegarImagen = (texto = '', type = 'image/png') => {
      const evento = pasteEvent(texto) as ClipboardEvent
      Object.assign(evento.clipboardData!, { items: [{ kind: 'file', type }] })
      host().dispatchEvent(evento)
    }
    const arrastrar = (tipo: string, files: File[]) => {
      const evento = new Event(tipo, { bubbles: true, cancelable: true })
      const dataTransfer = { types: files.length > 0 ? ['Files'] : ['text/plain'], files, dropEffect: 'none' }
      Object.assign(evento, { dataTransfer })
      host().dispatchEvent(evento)
      return { evitado: evento.defaultPrevented, efecto: dataTransfer.dropEffect }
    }
    afterEach(() => publicarBloques(SESSION_ID, null))

    it('⌘V con una imagen y sin texto avisa a la CLI con ⌃V; en el prompt del shell, no', () => {
      const view = render(vista())
      pegarImagen()
      expect(station.api.input).toHaveBeenCalledExactlyOnceWith(SESSION_ID, '\x16')
      const term = terminalMocks.FakeTerminal.instances[0]!
      pegarImagen('nombre.png')
      expect(term.paste).toHaveBeenCalledExactlyOnceWith('nombre.png')
      pegarImagen('', 'application/pdf')
      // Ahí ⌃V haría literal la siguiente tecla.
      publicarBloques(SESSION_ID, { hayMarcas: true, enPrompt: true, ultimo: null, cerrados: 0 })
      pegarImagen()
      publicarBloques(SESSION_ID, { hayMarcas: true, enPrompt: false, ultimo: null, cerrados: 0 })
      view.rerender(vista(true))
      pegarImagen()
      expect(station.api.input).toHaveBeenCalledOnce()
    })

    it('soltar archivos escribe sus rutas citadas, sin enviar, y da el foco', () => {
      const view = render(vista())
      const term = terminalMocks.FakeTerminal.instances[0]!
      term.focus.mockClear()
      expect(arrastrar('dragover', [archivo('a')])).toEqual({ evitado: true, efecto: 'copy' })
      expect(arrastrar('drop', [archivo('a.png'), archivo("mi foto d'ayer.png")]).evitado).toBe(true)
      expect(term.paste).toHaveBeenCalledExactlyOnceWith("/Users/yo/a.png '/Users/yo/mi foto d'\\''ayer.png' ")
      expect(term.focus).toHaveBeenCalledOnce()

      // Un archivo que no está en el disco no tiene ruta.
      station.api.rutaDeArchivo.mockReturnValueOnce(null)
      arrastrar('drop', [archivo('x')])
      // Texto arrastrado: sigue siendo del navegador.
      expect(arrastrar('dragover', []).evitado).toBe(false)
      expect(arrastrar('drop', []).evitado).toBe(false)

      view.rerender(vista(true))
      // Se evita igual: si no, la ventana abriría el archivo.
      expect(arrastrar('dragover', [archivo('a')])).toEqual({ evitado: true, efecto: 'none' })
      expect(arrastrar('drop', [archivo('a')]).evitado).toBe(true)
      expect(term.paste).toHaveBeenCalledOnce()
    })
  })

  it('una terminal que deja de verse suelta su lienzo pasado un rato, y lo recupera al volver', () => {
    vi.useFakeTimers()
    try {
      const vista = (visible: boolean) => (
        <TerminalView sessionId={SESSION_ID} visible={visible} fontSize={13} fontFamily="Menlo" copiarAlSeleccionar />
      )
      const { rerender } = render(vista(true))
      const lienzos = terminalMocks.FakeWebglAddon.instances
      const antes = lienzos.length
      const primero = lienzos.at(-1)!
      // Ir y volver no lo rehace.
      rerender(vista(false))
      act(() => void vi.advanceTimersByTime(10_000))
      rerender(vista(true))
      act(() => void vi.advanceTimersByTime(60_000))
      expect(primero.dispose).not.toHaveBeenCalled()
      expect(lienzos).toHaveLength(antes)

      // Quitar el canvas no libera su memoria gráfica: hay que perder el contexto.
      const canvas = document.createElement('canvas')
      const loseContext = vi.fn()
      Object.assign(canvas, { getContext: () => ({ getExtension: () => ({ loseContext }) }) })
      const element = document.body.appendChild(document.createElement('div'))
      element.append(canvas)
      Object.assign(terminalMocks.FakeTerminal.instances.at(-1)!, { element })
      primero.dispose.mockImplementation(() => canvas.remove())
      rerender(vista(false))
      act(() => void vi.advanceTimersByTime(31_000))
      expect(primero.dispose).toHaveBeenCalledOnce()
      expect(loseContext).toHaveBeenCalledOnce()
      element.remove()
      rerender(vista(true))
      expect(lienzos).toHaveLength(antes + 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('al reconectar solo se reengancha si el daemon que contesta tiene esa terminal', () => {
    render(<TerminalView sessionId={SESSION_ID} visible fontSize={13} fontFamily="Menlo" copiarAlSeleccionar />)
    expect(station.api.attach).toHaveBeenCalledOnce()
    // Uno nuevo (se actualizó fi): su lista llega vacía y pedírsela sería un error en la barra.
    station.emit('status', 'disconnected')
    station.emit('status', 'connected')
    expect(station.api.attach).toHaveBeenCalledOnce()
    station.emit('sessions', [])
    station.emit('sessions', [{ id: SESSION_ID }])
    expect(station.api.attach).toHaveBeenCalledOnce()
    // El mismo de antes: se reengancha una sola vez, no con cada lista.
    station.emit('status', 'connected')
    station.emit('sessions', [{ id: SESSION_ID }])
    station.emit('sessions', [{ id: SESSION_ID }])
    expect(station.api.attach).toHaveBeenCalledTimes(2)
  })

  it('el cursor pierde el bloque mientras no hay daemon', () => {
    render(<TerminalView sessionId={SESSION_ID} visible fontSize={13} fontFamily="Menlo" copiarAlSeleccionar />)
    const term = terminalMocks.FakeTerminal.instances[0]!
    expect(term.options.cursorStyle).toBe('block')
    station.emit('status', 'disconnected')
    expect(term.options.cursorStyle).toBe('underline')
    station.emit('status', 'connected')
    expect(term.options.cursorStyle).toBe('block')
  })

  it('sigue el tema y la preferencia de movimiento sin recrear la terminal', async () => {
    let alCambiar: (() => void) | undefined
    const consulta = {
      matches: true,
      addEventListener: vi.fn((_: string, cb: () => void) => (alCambiar = cb)),
      removeEventListener: vi.fn(),
    }
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => consulta),
    )
    try {
      document.documentElement.style.setProperty('--term-fondo', '#0f0f11')
      const view = render(
        <TerminalView sessionId={SESSION_ID} visible fontSize={13} fontFamily="Menlo" copiarAlSeleccionar />,
      )
      const term = terminalMocks.FakeTerminal.instances[0]!
      expect(term.options.smoothScrollDuration).toBe(0)
      expect(term.options.theme).toMatchObject({ background: '#0f0f11' })
      consulta.matches = false
      alCambiar?.()
      expect(term.options.smoothScrollDuration).toBe(120)

      document.documentElement.style.setProperty('--term-fondo', '#fafaf9')
      document.documentElement.dataset.tema = 'claro'
      await waitFor(() => expect(term.options.theme).toMatchObject({ background: '#fafaf9' }))
      expect(terminalMocks.FakeTerminal.instances).toHaveLength(1)
      view.unmount()
      expect(consulta.removeEventListener).toHaveBeenCalledWith('change', alCambiar)
    } finally {
      vi.unstubAllGlobals()
      document.documentElement.style.removeProperty('--term-fondo')
      delete document.documentElement.dataset.tema
    }
  })

  it('⇧⌘C con texto seleccionado copia la selección; sin ella, pide la salida del comando', () => {
    const onCopiarSalida = vi.fn()
    render(
      <TerminalView
        sessionId={SESSION_ID}
        visible
        fontSize={13}
        fontFamily="Menlo"
        copiarAlSeleccionar={false}
        onCopiarSalida={onCopiarSalida}
      />,
    )
    const term = terminalMocks.FakeTerminal.instances[0]!
    term.selection = 'dos\nlíneas'
    act(() => station.emit('menu', 'copiar-salida'))
    expect(onCopiarSalida).toHaveBeenLastCalledWith({ texto: 'dos\nlíneas', lineas: 2, recortada: false })
    term.selection = ''
    act(() => station.emit('menu', 'copiar-salida'))
    expect(onCopiarSalida).toHaveBeenLastCalledWith(null)
  })

  it('publica los bloques de su sesión, los recuerda al desmontar y atiende la paleta', async () => {
    function Lector() {
      return <output>{JSON.stringify(useEstadoBloques(SESSION_ID))}</output>
    }
    const terminal = (
      <TerminalView sessionId={SESSION_ID} visible fontSize={13} fontFamily="Menlo" copiarAlSeleccionar />
    )
    const view = render(
      <>
        <Lector />
        {terminal}
      </>,
    )
    const term = terminalMocks.FakeTerminal.instances[0]!
    const lector = document.querySelector('output')!
    expect(lector).toHaveTextContent('null')
    await act(async () => void term.oscHandlers.get(133)?.('A'))
    expect(JSON.parse(lector.textContent)).toMatchObject({ hayMarcas: true, enPrompt: true, cerrados: 0 })

    emitirAccion('limpiar')
    expect(term.clear).toHaveBeenCalledOnce()

    // La terminal sigue viva en el daemon: al volver a ella nadie repetirá la marca.
    view.rerender(<Lector />)
    expect(JSON.parse(document.querySelector('output')!.textContent)).toMatchObject({ enPrompt: true })
  })

  describe('en paneles', () => {
    const FIJAS = { sessionId: SESSION_ID, fontSize: 13, fontFamily: 'Menlo', copiarAlSeleccionar: false }

    it('sin foco no roba el teclado ni atiende el menú; al recibirlo, sí', () => {
      const view = render(<TerminalView {...FIJAS} visible conFoco={false} />)
      const term = terminalMocks.FakeTerminal.instances[0]!
      expect(station.api.attach).toHaveBeenCalledOnce()
      expect(term.focus).not.toHaveBeenCalled()
      for (const accion of ['limpiar', 'buscar', 'copiar', 'pegar', 'seleccionar-todo']) {
        act(() => station.emit('menu', accion))
      }
      expect(station.api.clear).not.toHaveBeenCalled()
      expect(screen.queryByLabelText('Buscar en terminal')).not.toBeInTheDocument()
      expect(station.api.leerPortapapeles).not.toHaveBeenCalled()
      expect(term.selectAll).not.toHaveBeenCalled()

      const ajustes = station.api.resize.mock.calls.length
      view.rerender(<TerminalView {...FIJAS} visible conFoco />)
      expect(term.focus).toHaveBeenCalledOnce()
      expect(station.api.resize).toHaveBeenCalledTimes(ajustes)
      station.emit('menu', 'limpiar')
      expect(station.api.clear).toHaveBeenCalledOnce()
    })

    it('oculta no se ajusta, y al volver toma su tamaño sin engancharse otra vez', () => {
      const view = render(<TerminalView {...FIJAS} visible />)
      const term = terminalMocks.FakeTerminal.instances[0]!
      const fit = terminalMocks.FakeFitAddon.instances[0]!
      // El aviso llega visible y el fotograma, ya oculta.
      window.dispatchEvent(new Event('resize'))
      view.rerender(<TerminalView {...FIJAS} visible={false} />)
      fit.fit.mockClear()
      station.api.resize.mockClear()
      act(() => animationFrames.shift()?.(performance.now()))
      window.dispatchEvent(new Event('resize'))
      view.rerender(<TerminalView {...FIJAS} visible={false} fontSize={18} fontFamily="Monaco" />)
      expect(animationFrames).toHaveLength(0)
      expect(fit.fit).not.toHaveBeenCalled()
      expect(station.api.resize).not.toHaveBeenCalled()

      fit.fit.mockImplementationOnce(() => (term.cols = 40))
      view.rerender(<TerminalView {...FIJAS} visible fontSize={18} fontFamily="Monaco" />)
      expect(station.api.resize).toHaveBeenCalledExactlyOnceWith(SESSION_ID, 40, 24)
      expect(station.api.attach).toHaveBeenCalledOnce()
      expect(term.reset).not.toHaveBeenCalled()
    })

    it('al volver con otro tamaño no enseña la rejilla vieja: espera al primer pintado', () => {
      const view = render(<TerminalView {...FIJAS} visible />)
      const term = terminalMocks.FakeTerminal.instances[0]!
      const fit = terminalMocks.FakeFitAddon.instances[0]!
      const wrap = document.querySelector('.terminal-wrap')!
      const volver = () => {
        view.rerender(<TerminalView {...FIJAS} visible={false} />)
        view.rerender(<TerminalView {...FIJAS} visible />)
      }
      volver()
      expect(wrap).not.toHaveClass('ajustando')

      fit.fit.mockImplementationOnce(() => (term.cols = 40))
      volver()
      expect(wrap).toHaveClass('ajustando')
      const pintado = term.onRender.mock.lastCall as unknown as [() => void]
      pintado[0]()
      expect(wrap).not.toHaveClass('ajustando')
    })

    it('si cambia su caja se ajusta sin esperar un fotograma, y solo avisa si cambió la rejilla', () => {
      const view = render(<TerminalView {...FIJAS} visible medida="1×1" />)
      const term = terminalMocks.FakeTerminal.instances[0]!
      const fit = terminalMocks.FakeFitAddon.instances[0]!
      station.api.resize.mockClear()
      view.rerender(<TerminalView {...FIJAS} visible medida="0.99×1" />)
      expect(station.api.resize).not.toHaveBeenCalled()
      fit.fit.mockImplementationOnce(() => (term.cols = 40))
      view.rerender(<TerminalView {...FIJAS} visible medida="0.5×1" />)
      expect(station.api.resize).toHaveBeenCalledExactlyOnceWith(SESSION_ID, 40, 24)
      expect(animationFrames).toHaveLength(0)

      fit.fit.mockClear()
      view.rerender(<TerminalView {...FIJAS} visible={false} medida="0.3×1" />)
      expect(fit.fit).not.toHaveBeenCalled()
    })

    it('tampoco se ajusta si lo oculto es el contenedor', () => {
      render(
        <div data-testid="contenedor">
          <TerminalView {...FIJAS} visible />
        </div>,
      )
      const fit = terminalMocks.FakeFitAddon.instances[0]!
      screen.getByTestId('contenedor').hidden = true
      fit.fit.mockClear()
      window.dispatchEvent(new Event('resize'))
      act(() => animationFrames.shift()?.(performance.now()))
      expect(fit.fit).not.toHaveBeenCalled()
    })

    it('en solo lectura no envía nada, pero copia y busca', async () => {
      const view = render(<TerminalView {...FIJAS} visible soloLectura />)
      const term = terminalMocks.FakeTerminal.instances[0]!
      // `disableStdin` callaría también las respuestas del emulador, y sin ellas una TUI se cuelga.
      expect(term.options.disableStdin).toBeFalsy()
      expect(term.textarea.readOnly).toBe(true)
      expect(term.options.scrollOnUserInput).toBe(false)
      term.teclear('ls\r')
      term.binaryListener?.('\u0080')
      document.querySelector('.terminal-host')!.dispatchEvent(pasteEvent('uno\ndos'))
      await act(async () => station.emit('menu', 'pegar'))
      expect(station.api.input).not.toHaveBeenCalled()
      expect(station.api.inputBytes).not.toHaveBeenCalled()
      expect(term.paste).not.toHaveBeenCalled()
      expect(window.confirm).not.toHaveBeenCalled()

      term.selection = 'lote 131 ok'
      station.emit('menu', 'copiar')
      expect(station.api.escribirPortapapeles).toHaveBeenCalledWith('lote 131 ok')
      act(() => station.emit('menu', 'buscar'))
      expect(screen.getByLabelText('Buscar en terminal')).toBeInTheDocument()

      view.rerender(<TerminalView {...FIJAS} visible />)
      term.dataListener?.('ls')
      expect(station.api.input).toHaveBeenCalledWith(SESSION_ID, 'ls')
      expect(term.textarea.readOnly).toBe(false)
    })

    it('mientras espera su línea descarta teclas, ratón y pegado, y el emulador contesta', () => {
      let espera = true
      render(<TerminalView {...FIJAS} visible retieneTeclas={(id) => espera && id === SESSION_ID} />)
      const term = terminalMocks.FakeTerminal.instances[0]!
      expect(term.textarea.readOnly).toBe(false)
      term.teclear('l')
      term.teclear('\r')
      term.binaryListener?.('\u0080')
      document.querySelector('.terminal-host')!.dispatchEvent(pasteEvent('uno'))
      expect(station.api.input).not.toHaveBeenCalled()
      expect(station.api.inputBytes).not.toHaveBeenCalled()
      expect(term.paste).not.toHaveBeenCalled()
      espera = false
      term.teclear('l')
      expect(station.api.input).toHaveBeenCalledExactlyOnceWith(SESSION_ID, 'l')
    })

    it('en solo lectura el emulador sigue contestando, y una tecla que se le parece no pasa', async () => {
      render(<TerminalView {...FIJAS} visible soloLectura />)
      const term = terminalMocks.FakeTerminal.instances[0]!
      // ⇧F3 produce lo mismo que «el cursor está en la fila 1, columna 2».
      term.teclear('\x1b[1;2R')
      expect(station.api.input).not.toHaveBeenCalled()
      await act(async () => undefined)
      term.dataListener?.('\x1b[1;2R')
      expect(station.api.input).toHaveBeenCalledExactlyOnceWith(SESSION_ID, '\x1b[1;2R')
    })
  })
})
