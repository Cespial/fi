// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ChatEvent,
  ChatHistoryPage,
  ChatInfo,
  RuntimeDescriptor,
  SessionInfo,
  WorktreeDiffReview,
} from '@estacion/protocol'

vi.mock('../src/renderer/TerminalView.js', () => ({
  TerminalView: ({
    sessionId,
    visible,
    fontSize,
    fontFamily,
    copiarAlSeleccionar,
  }: {
    sessionId: string
    visible: boolean
    fontSize: number
    fontFamily: string
    copiarAlSeleccionar: boolean
  }) => (
    <div
      data-testid={visible ? 'terminal-mock' : 'terminal-oculta'}
      data-session-id={sessionId}
      data-visible={String(visible)}
      data-font-size={String(fontSize)}
      data-font-family={fontFamily}
      data-copy-on-select={String(copiarAlSeleccionar)}
    />
  ),
}))

import { App } from '../src/renderer/App.js'
import { publicarBloques } from '../src/renderer/bloques-store.js'
import { CONFIG_POR_DEFECTO, type AgenteConfig } from '../src/shared/config-tipos.js'
import { conBorradorDeChat, conChatPropio } from './helpers/chat-propio.js'
import { createStation, probe, runtime, session, SESSION_A, SESSION_B, SESSION_C } from './helpers/estacion-falsa.js'

const CHAT_A = 'aaaaaaaaaaaaaaaa'
const CHAT_B = 'bbbbbbbbbbbbbbbb'

function chat(id: string, overrides: Partial<ChatInfo> = {}): ChatInfo {
  return {
    id,
    runtimeId: 'claude-agent-sdk',
    profile: 'managed-safe',
    sourceCwd: '/tmp/project',
    cwd: `/tmp/worktrees/${id}`,
    worktree: null,
    titulo: `Chat ${id.at(0)}`,
    name: null,
    ultimoMensaje: '',
    estado: 'waiting',
    createdAt: id === CHAT_A ? 1 : id === CHAT_B ? 2 : 3,
    ultimaActividad: id === CHAT_A ? 1 : id === CHAT_B ? 2 : 3,
    sessionId: null,
    ...overrides,
  }
}

/** El nombre también sale en el título de la ventana: aquí interesa la fila. */
const lateral = () => screen.getByRole('complementary', { name: 'Chats y terminales' })
const fila = (nombre: string) => within(lateral()).getByText(nombre)

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((accept, deny) => {
    resolve = accept
    reject = deny
  })
  return { promise, resolve, reject }
}

describe('App: estados integrados de producto', () => {
  let station: ReturnType<typeof createStation>

  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('estacion.sidebarOculta', '0')
    station = createStation()
    Object.defineProperty(window, 'estacion', { configurable: true, value: station.api })
    window.confirm = vi.fn(() => true)
    Element.prototype.scrollIntoView = vi.fn()
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(performance.now())
      return 1
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  async function mount() {
    const view = render(<App />)
    conBorradorDeChat(station)
    await waitFor(() => expect(station.api.runtimeList).toHaveBeenCalled())
    return view
  }

  it('crea un chat managed-safe en el proyecto elegido y activa el resultado sin duplicarlo', async () => {
    const created = chat(CHAT_A)
    station.api.elegirDirectorio.mockResolvedValue('/tmp/nuevo-proyecto')
    station.api.chatCreate.mockResolvedValue(created)
    await mount()

    // `mount` solo espera a que se pregunte por los runtimes, no a que se pinte la respuesta.
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Runtime del agente' })).toHaveValue('claude-agent-sdk'),
    )
    expect(screen.getByRole('option', { name: 'managed-safe' })).toBeEnabled()
    expect(screen.getByText(/worktree aislado/)).toBeInTheDocument()
    expect(screen.getByRole('textbox')).toHaveFocus()

    fireEvent.click(screen.getByRole('button', { name: 'Elegir proyecto…' }))
    await waitFor(() => expect(screen.getByTitle('/tmp/nuevo-proyecto')).toBeInTheDocument())
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '  Revisa el proyecto  ' } })
    // Hasta que se inspecciona el proyecto recién elegido no se puede enviar.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Enviar' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Enviar' }))

    await waitFor(() =>
      expect(station.api.chatCreate).toHaveBeenCalledWith(
        '/tmp/nuevo-proyecto',
        'Revisa el proyecto',
        'claude-agent-sdk',
        'managed-safe',
        undefined,
      ),
    )
    await waitFor(() => expect(station.api.chatSuscribir).toHaveBeenCalledWith(CHAT_A, undefined))
    expect(screen.getByLabelText('Chat de agente')).toBeInTheDocument()
    expect(screen.queryByText(/no garantiza aprobación/)).not.toBeInTheDocument()

    act(() => station.emit('chats', [created]))
    act(() => station.emit('menu', 'nueva'))
    await waitFor(() => expect(station.api.worktreeSourceInspect).toHaveBeenCalledWith('/tmp/project'))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'mismo chat' } })
    station.api.chatCreate.mockResolvedValue(created)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Enviar' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Enviar' }))
    await waitFor(() => expect(station.api.chatCreate).toHaveBeenCalledTimes(2))
    expect(within(lateral()).getAllByText('Chat a')).toHaveLength(1)
  })

  it('liga el consentimiento tracked a la inspección y revisa el diff del worktree bajo demanda', async () => {
    const baseCommit = 'b'.repeat(40)
    const revision = 'c'.repeat(64)
    const created = chat(CHAT_A, {
      cwd: `/tmp/worktrees/${CHAT_A}`,
      worktree: {
        repositoryRoot: '/Users/test',
        path: `/tmp/worktrees/${CHAT_A}`,
        branch: 'estacion/chat-a',
        baseCommit,
        includedTrackedChanges: true,
      },
    })
    station.api.worktreeSourceInspect.mockResolvedValue({
      type: 'worktree-source-inspection',
      repositoryRoot: '/Users/test',
      baseCommit,
      trackedChanges: true,
      trackedRevision: revision,
      trackedPatchPreview: 'diff --git a/a.ts b/a.ts\n+const listo = true\u202e\n',
      trackedPatchTruncated: false,
      untrackedChanges: true,
    })
    station.api.chatCreate.mockResolvedValue(created)
    station.api.worktreeDiff.mockResolvedValue({
      type: 'worktree-diff',
      id: CHAT_A,
      branch: 'estacion/chat-a',
      baseCommit,
      headCommit: 'd'.repeat(40),
      patch: 'diff --git a/a.ts b/a.ts\n+const terminado = true\u2066\n',
      truncated: false,
      generatedAt: 1,
    })

    await mount()
    expect(await screen.findByText(/Hay archivos untracked o ignored/)).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: /Incluir este patch/ })).not.toBeChecked()
    fireEvent.click(screen.getByText('Previsualizar patch tracked'))
    expect(screen.getByText(/const listo = true\[U\+202E\]/)).toBeInTheDocument()
    expect(screen.getByText(/controles bidireccionales invisibles/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: /Incluir este patch/ }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'aplica lo local' } })
    fireEvent.click(screen.getByRole('button', { name: 'Enviar' }))

    await waitFor(() =>
      expect(station.api.chatCreate).toHaveBeenCalledWith(
        '/Users/test',
        'aplica lo local',
        'claude-agent-sdk',
        'managed-safe',
        { baseCommit, revision },
      ),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Revisar cambios del worktree' }))
    expect(await screen.findByRole('dialog', { name: 'Cambios del worktree' })).toBeInTheDocument()
    expect(within(screen.getByRole('dialog')).getByText('estacion/chat-a')).toBeInTheDocument()
    const patch = screen.getByRole('region', { name: 'Patch del worktree' })
    expect(patch).toHaveTextContent('const terminado = true[U+2066]')
    expect(patch).toHaveAttribute('tabindex', '0')
    await waitFor(() => expect(patch).toHaveFocus())
    expect(station.api.worktreeDiff).toHaveBeenCalledWith(CHAT_A)
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar revisión de cambios' }))
    expect(screen.queryByRole('dialog', { name: 'Cambios del worktree' })).not.toBeInTheDocument()
  })

  it('inicializa Git explícitamente sin inventar el primer commit', async () => {
    station.api.worktreeSourceInspect.mockRejectedValueOnce(
      Object.assign(new Error('el directorio no contiene un repositorio Git'), { code: 'NOT_A_GIT_REPOSITORY' }),
    )
    await mount()

    expect(await screen.findByText(/no contiene un repositorio Git/)).toBeInTheDocument()
    expect(screen.getByText(/crea únicamente/)).toHaveTextContent('.git')
    const initialize = screen.getByRole('button', { name: 'Inicializar Git en este directorio' })
    fireEvent.click(initialize)
    fireEvent.click(initialize)

    await waitFor(() => expect(station.api.worktreeSourceInit).toHaveBeenCalledOnce())
    expect(station.api.worktreeSourceInit).toHaveBeenCalledWith('/Users/test')
    expect(await screen.findByText(/Git quedó inicializado/)).toBeInTheDocument()
    expect(screen.getByText(/fi no inventará uno/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Enviar' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Volver a inspeccionar' }))
    await waitFor(() => expect(station.api.worktreeSourceInspect).toHaveBeenCalledTimes(2))
    expect(await screen.findByText(/No hay cambios tracked locales/)).toBeInTheDocument()
  })

  it('mantiene el foco dentro del diálogo al reintentar un diff lento', async () => {
    const pending = deferred<WorktreeDiffReview>()
    const baseCommit = 'b'.repeat(40)
    const managed = chat(CHAT_A, {
      worktree: {
        repositoryRoot: '/Users/test',
        path: `/tmp/worktrees/${CHAT_A}`,
        branch: 'estacion/chat-a',
        baseCommit,
        includedTrackedChanges: false,
      },
    })
    station.api.worktreeDiff
      .mockRejectedValueOnce(new Error('diff temporalmente no disponible'))
      .mockImplementationOnce(() => pending.promise)

    await mount()
    act(() => station.emit('chats', [managed]))
    fireEvent.click(fila('Chat a').closest('button')!)
    fireEvent.click(screen.getByRole('button', { name: 'Revisar cambios del worktree' }))

    const retry = await screen.findByRole('button', { name: 'Reintentar' })
    await waitFor(() => expect(retry).toHaveFocus())
    fireEvent.click(retry)
    const loading = screen.getByText('Generando diff aislado…')
    expect(loading).toHaveTextContent('Generando diff aislado')
    await waitFor(() => expect(loading).toHaveFocus())

    act(() =>
      pending.resolve({
        type: 'worktree-diff',
        id: CHAT_A,
        branch: 'estacion/chat-a',
        baseCommit,
        headCommit: 'd'.repeat(40),
        patch: 'diff --git a/a.ts b/a.ts\n+listo\n',
        truncated: false,
        generatedAt: 1,
      }),
    )
    await waitFor(() => expect(screen.getByRole('region', { name: 'Patch del worktree' })).toHaveFocus())
  })

  it('no ofrece reinicializar un repo unborn ni un directorio rechazado por seguridad', async () => {
    station.api.worktreeSourceInspect.mockRejectedValueOnce(
      Object.assign(new Error('crea el primer commit y vuelve a inspeccionarlo'), {
        code: 'WORKTREE_EMPTY_REPOSITORY',
      }),
    )
    await mount()

    expect(await screen.findByText('El repositorio Git todavía no tiene un commit.')).toBeInTheDocument()
    expect(screen.getByText(/crea el primer commit/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Inicializar Git en este directorio' })).not.toBeInTheDocument()

    cleanup()
    station.api.worktreeSourceInspect.mockRejectedValueOnce(
      Object.assign(new Error('la ruta no supera la validación de seguridad'), {
        code: 'MANAGED_WORKTREE_REQUIRED',
      }),
    )
    await mount()

    expect(await screen.findByText(/no supera la validación de seguridad/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Inicializar Git en este directorio' })).not.toBeInTheDocument()
  })

  it('explica runtimes inseguros/no disponibles y preserva el prompt si crear falla', async () => {
    const unsafe = runtime('claude-agent-sdk', false)
    const unavailable = runtime('opencode', true)
    station = createStation({
      runtimes: [unsafe, unavailable],
      probes: [probe(unsafe), probe(unavailable, false)],
    })
    Object.defineProperty(window, 'estacion', { configurable: true, value: station.api })
    station.api.chatCreate.mockRejectedValue('fallo textual')
    await mount()

    expect(screen.getByRole('option', { name: 'OpenCode (no disponible)' })).toBeEnabled()
    expect(screen.getByText(/no puede certificar las garantías de managed-safe para Claude/)).toBeInTheDocument()
    const textbox = screen.getByRole('textbox')
    fireEvent.change(textbox, { target: { value: 'prompt que no debe perderse' } })
    expect(screen.getByRole('button', { name: 'Enviar' })).toBeDisabled()

    fireEvent.change(screen.getByRole('combobox', { name: 'Perfil de seguridad' }), {
      target: { value: 'native-compat' },
    })
    await waitFor(() => expect(station.api.runtimeProbe).toHaveBeenLastCalledWith('claude-agent-sdk', 'native-compat'))
    expect(screen.getByText(/native-compat carga configuración y políticas nativas/)).toHaveTextContent(
      /puede heredar entorno y credenciales/i,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Enviar' }))
    await waitFor(() => expect(screen.getByText(/fallo textual/)).toBeInTheDocument())
    expect(screen.getByRole('textbox')).toHaveValue('prompt que no debe perderse')
    fireEvent.mouseDown(document.body)
    expect(screen.queryByText(/fallo textual/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Elegir proyecto…' }))
    await act(async () => undefined)
    expect(screen.getByTitle('/Users/test')).toBeInTheDocument()
  })

  it('hace visible y purga con confirmación la cuarentena legacy sin exponer su contenido', async () => {
    station.api.legacyQuarantineSummary.mockResolvedValueOnce({ orphanRecords: 2, orphanBytes: 1536 })
    station.api.legacyQuarantinePurge
      .mockRejectedValueOnce(
        Object.assign(new Error('la purga física quedó pendiente'), {
          code: 'LEGACY_QUARANTINE_PURGE_INCOMPLETE',
          retryable: false,
        }),
      )
      .mockResolvedValueOnce({ orphanRecords: 0, orphanBytes: 0 })
    ;(window.confirm as ReturnType<typeof vi.fn>).mockReturnValueOnce(false).mockReturnValue(true)
    await mount()

    const purge = await screen.findByRole('button', { name: 'Purgar datos recuperables' })
    expect(screen.getByText(/2 fragmentos sin chat visible/)).toHaveTextContent('1,5 KiB')
    fireEvent.click(purge)
    expect(station.api.legacyQuarantinePurge).not.toHaveBeenCalled()

    fireEvent.click(purge)
    expect(await screen.findByRole('alert')).toHaveTextContent('Purgar datos legacy recuperables: ')
    expect(screen.getByText(/2 fragmentos sin chat visible/)).toBeInTheDocument()
    fireEvent.mouseDown(document.body)

    fireEvent.click(screen.getByRole('button', { name: 'Purgar datos recuperables' }))
    expect(await screen.findByText(/se purgaron físicamente/)).toBeInTheDocument()
    expect(screen.queryByText(/fragmentos sin chat visible/)).not.toBeInTheDocument()
  })

  it('selecciona, recupera y opera terminales con configuración, menú y fuente', async () => {
    await mount()
    const a = session(SESSION_A)
    const b = session(SESSION_B)
    act(() => station.emit('sessions', [a, b]))

    fireEvent.click(fila('zsh-1').closest('button')!)
    expect(screen.getByTestId('terminal-mock')).toHaveAttribute('data-session-id', SESSION_A)
    act(() =>
      station.emit('config', {
        ...CONFIG_POR_DEFECTO,
        fontSize: 18,
        fontFamily: 'Prueba Mono',
        copiarAlSeleccionar: false,
      }),
    )
    expect(screen.getByTestId('terminal-mock')).toHaveAttribute('data-font-size', '18')
    expect(screen.getByTestId('terminal-mock')).toHaveAttribute('data-font-family', 'Prueba Mono')
    expect(screen.getByTestId('terminal-mock')).toHaveAttribute('data-copy-on-select', 'false')

    act(() => station.emit('menu', 'nueva-terminal'))
    act(() => station.emit('menu', 'nueva-terminal'))
    expect(station.api.create).toHaveBeenCalledTimes(2)
    expect(station.api.create).toHaveBeenLastCalledWith({
      cwd: '/tmp/project-1',
      command: null,
      cols: 80,
      rows: 24,
    })

    act(() => station.emit('menu', 'fuente-mas'))
    expect(screen.getByTestId('terminal-mock')).toHaveAttribute('data-font-size', '19')
    act(() => station.emit('menu', 'fuente-menos'))
    act(() => station.emit('menu', 'fuente-normal'))
    expect(screen.getByTestId('terminal-mock')).toHaveAttribute('data-font-size', '18')
    act(() => station.emit('menu', 'matar'))
    expect(station.api.kill).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Terminar proceso' }))
    expect(station.api.kill).toHaveBeenCalledWith(SESSION_A)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Terminar proceso' })).not.toBeInTheDocument())

    fireEvent.doubleClick(fila('zsh-1').closest('button')!)
    const rename = screen.getByDisplayValue('')
    fireEvent.change(rename, { target: { value: ' Terminal principal ' } })
    fireEvent.keyDown(rename, { key: 'Enter' })
    expect(station.api.rename).toHaveBeenCalledWith(SESSION_A, 'Terminal principal')
    station.api.kill.mockRejectedValueOnce(
      Object.assign(new Error('resultado desconocido'), { code: 'REQUEST_OUTCOME_UNKNOWN', retryable: false }),
    )
    act(() => station.emit('menu', `terminal-matar:${SESSION_A}`))
    fireEvent.click(screen.getByRole('button', { name: 'Terminar proceso' }))
    expect(station.api.kill).toHaveBeenLastCalledWith(SESSION_A)
    expect(await screen.findByRole('alert')).toHaveTextContent('resultado desconocido')
    station.api.kill.mockResolvedValueOnce(undefined)
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Terminar proceso' })).not.toBeInTheDocument())

    act(() => station.emit('menu', 'sesion-2'))
    expect(screen.getByTestId('terminal-mock')).toHaveAttribute('data-session-id', SESSION_B)
    act(() => station.emit('menu', 'sesion-99'))
    expect(screen.getByTestId('terminal-mock')).toHaveAttribute('data-session-id', SESSION_B)

    act(() => station.emit('sessions', [a]))
    expect(screen.getByTestId('terminal-mock')).toHaveAttribute('data-session-id', SESSION_A)
    act(() => station.emit('sessions', []))
    expect(screen.queryByTestId('terminal-mock')).not.toBeInTheDocument()
    expect(document.querySelector('.vacio-fi')).toHaveTextContent('⌘T terminal')

    const c = session(SESSION_C)
    act(() => station.emit('sessions', [a]))
    act(() => station.emit('sessions', [a, c]))
    expect(screen.getByTestId('terminal-mock')).toHaveAttribute('data-session-id', SESSION_C)
  })

  it('persiste sidebar/ancho y solo recalcula el terminal al terminar la transición correcta', async () => {
    localStorage.setItem('estacion.sidebarOculta', '1')
    localStorage.setItem('estacion.sidebarAncho', '999')
    const onResize = vi.fn()
    window.addEventListener('resize', onResize)
    const view = await mount()
    const layout = view.container.querySelector('.layout')
    if (!(layout instanceof HTMLElement)) throw new Error('layout ausente')
    expect(layout).toHaveClass('sidebar-oculta')
    expect(layout.style.getPropertyValue('--ancho-sidebar')).toBe('320px')

    const mostrarSidebar = screen.getByTitle('Mostrar barra lateral (⌘B)')
    fireEvent.click(mostrarSidebar)
    expect(layout).not.toHaveClass('sidebar-oculta')
    expect(screen.getByRole('button', { name: 'Ocultar barra lateral' })).toHaveFocus()
    await waitFor(() => expect(localStorage.getItem('estacion.sidebarOculta')).toBe('0'))

    fireEvent.click(screen.getByRole('button', { name: 'Ocultar barra lateral' }))
    expect(layout).toHaveClass('sidebar-oculta')
    expect(screen.getByRole('button', { name: 'Mostrar barra lateral' })).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Mostrar barra lateral' }))

    const slider = screen.getByRole('slider')
    fireEvent.keyDown(slider, { key: 'ArrowLeft' })
    expect(layout.style.getPropertyValue('--ancho-sidebar')).toBe('312px')
    fireEvent.doubleClick(slider)
    expect(layout.style.getPropertyValue('--ancho-sidebar')).toBe('264px')
    fireEvent.mouseDown(slider, { clientX: 100 })
    expect(layout).toHaveClass('arrastrando-ancho')
    fireEvent.mouseMove(window, { clientX: 50 })
    expect(layout.style.getPropertyValue('--ancho-sidebar')).toBe('214px')
    fireEvent.mouseUp(window)
    expect(layout).not.toHaveClass('arrastrando-ancho')

    const irrelevant = new Event('transitionend', { bubbles: true })
    Object.defineProperty(irrelevant, 'propertyName', { value: 'opacity' })
    fireEvent(layout, irrelevant)
    const relevant = new Event('transitionend', { bubbles: true })
    Object.defineProperty(relevant, 'propertyName', { value: 'grid-template-columns' })
    fireEvent(layout, relevant)
    expect(onResize).toHaveBeenCalledTimes(2)

    act(() => station.emit('menu', 'alternar-sidebar'))
    expect(layout).toHaveClass('sidebar-oculta')
    window.removeEventListener('resize', onResize)
  })

  it('notifica transiciones importantes, renombra y trata borrados fallidos como recuperables', async () => {
    await mount()
    const a = chat(CHAT_A, { estado: 'working', name: 'Chat crítico' })
    const b = chat(CHAT_B)
    act(() => station.emit('chats', [a, b]))
    fireEvent.click(fila('Chat crítico').closest('button')!)

    act(() => station.emit('chats', [{ ...a, estado: 'needs-approval' }, b]))
    expect(station.api.notificar).toHaveBeenLastCalledWith('fi', 'Un agente necesita tu aprobación', true)
    act(() => station.emit('chats', [{ ...a, estado: 'working' }, b]))
    act(() => station.emit('chats', [{ ...a, estado: 'waiting' }, b]))
    expect(station.api.notificar).toHaveBeenLastCalledWith('fi', 'Un agente terminó su turno', true)
    act(() =>
      station.emit('chats', [
        { ...a, estado: 'waiting' },
        { ...b, estado: 'needs-approval' },
      ]),
    )
    expect(station.api.notificar).toHaveBeenLastCalledWith('fi', 'Un agente necesita tu aprobación', false)

    fireEvent.doubleClick(fila('Chat crítico').closest('button')!)
    const rename = screen.getByDisplayValue('Chat crítico')
    fireEvent.change(rename, { target: { value: 'Nuevo nombre' } })
    fireEvent.keyDown(rename, { key: 'Enter' })
    expect(station.api.chatRenombrar).toHaveBeenCalledWith(CHAT_A, 'Nuevo nombre')

    ;(window.confirm as ReturnType<typeof vi.fn>).mockReturnValueOnce(false)
    fireEvent.click(screen.getAllByTitle('Borrar el chat')[0]!)
    expect(station.api.chatBorrar).not.toHaveBeenCalled()
    ;(window.confirm as ReturnType<typeof vi.fn>).mockReturnValue(true)
    station.api.chatBorrar.mockRejectedValueOnce(new Error('DB ocupada'))
    fireEvent.click(screen.getAllByTitle('Borrar el chat')[0]!)
    await waitFor(() => expect(screen.getByText(/DB ocupada/)).toBeInTheDocument())
    fireEvent.mouseDown(document.body)

    station.api.chatBorrar.mockRejectedValueOnce('fallo sin Error')
    fireEvent.click(screen.getAllByTitle('Borrar el chat')[0]!)
    await waitFor(() => expect(screen.getByText(/fallo sin Error/)).toBeInTheDocument())
    act(() => station.emit('menu', 'chat-borrar:ffffffffffffffff'))
    expect(window.confirm).toHaveBeenCalledTimes(3)

    fireEvent.mouseDown(document.body)
    act(() => station.emit('error', { code: 'DAEMON', message: 'daemon caído' }))
    expect(screen.getByRole('alert')).toHaveTextContent('daemon caído')
    fireEvent.mouseDown(document.body)
    act(() => station.emit('chat-transcript-error', CHAT_B, 'error inactivo'))
    expect(screen.queryByText('error inactivo')).not.toBeInTheDocument()
    act(() => station.emit('chat-transcript-error', CHAT_A, 'replay roto'))
    expect(screen.getByRole('alert')).toHaveTextContent('replay roto')

    const borrarA = screen.getByRole('button', { name: 'Borrar el chat Chat crítico' })
    borrarA.focus()
    fireEvent.click(borrarA)
    act(() => station.emit('chats', [b]))
    const filaB = fila('Chat b').closest('button')
    expect(filaB).toHaveAttribute('aria-current', 'page')
    expect(filaB).toHaveFocus()
    expect(screen.getByLabelText('Chat de agente')).toBeInTheDocument()

    const borrarB = screen.getByRole('button', { name: 'Borrar el chat Chat b' })
    borrarB.focus()
    fireEvent.click(borrarB)
    act(() => station.emit('chats', []))
    expect(screen.getByLabelText('Nuevo chat de agente')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Nuevo chat' })).toHaveFocus()
  })

  it('pagina historial durable, recupera fallos y descarta una respuesta que llega tras cambiar de chat', async () => {
    await mount()
    const a = chat(CHAT_A)
    const b = chat(CHAT_B)
    act(() => station.emit('chats', [a, b]))
    fireEvent.click(fila('Chat a').closest('button')!)
    act(() =>
      station.emit(
        'chat-transcript',
        CHAT_A,
        [{ t: 'texto-final', texto: 'cola reciente' } satisfies ChatEvent],
        10,
        11,
        true,
      ),
    )
    expect(screen.getByText('cola reciente')).toBeInTheDocument()

    const firstPage: ChatHistoryPage = {
      type: 'chat-history-page',
      id: CHAT_A,
      beforeSeq: 5,
      eventos: [{ t: 'texto-final', texto: 'mensaje anterior' }],
      secuencias: [5],
      hasOlder: true,
    }
    station.api.chatHistoryBefore.mockResolvedValueOnce(firstPage)
    fireEvent.click(screen.getByRole('button', { name: 'Cargar mensajes anteriores' }))
    await waitFor(() => expect(station.api.chatHistoryBefore).toHaveBeenCalledWith(CHAT_A, 11))
    expect(await screen.findByText('mensaje anterior')).toBeInTheDocument()

    station.api.chatHistoryBefore.mockRejectedValueOnce('historial temporalmente no disponible')
    fireEvent.click(screen.getByRole('button', { name: 'Cargar mensajes anteriores' }))
    await waitFor(() => expect(screen.getByText(/historial temporalmente no disponible/)).toBeInTheDocument())
    fireEvent.mouseDown(document.body)

    const pending = deferred<ChatHistoryPage>()
    station.api.chatHistoryBefore.mockReturnValueOnce(pending.promise)
    fireEvent.click(screen.getByRole('button', { name: 'Cargar mensajes anteriores' }))
    fireEvent.click(fila('Chat b').closest('button')!)
    await act(async () => {
      pending.resolve({ ...firstPage, beforeSeq: 1, hasOlder: false })
      await pending.promise
    })
    expect(screen.queryByText('mensaje anterior')).not.toBeInTheDocument()
  })

  it('ignora eventos ajenos/duplicados, acepta eventos sin secuencia y resincroniza huecos', async () => {
    await mount()
    const a = chat(CHAT_A)
    act(() => station.emit('chats', [a]))
    fireEvent.click(fila('Chat a').closest('button')!)
    act(() => station.emit('chat-transcript', CHAT_B, [{ t: 'texto-final', texto: 'ajeno' }], 0, 1, false))
    act(() => station.emit('chat-event', CHAT_B, { t: 'texto-final', texto: 'ajeno live' }, 1))
    expect(screen.queryByText(/ajeno/)).not.toBeInTheDocument()

    act(() => station.emit('chat-event', CHAT_A, { t: 'texto-final', texto: 'efímero' }, null))
    expect(screen.getByText('efímero')).toBeInTheDocument()
    act(() => station.emit('chat-event', CHAT_A, { t: 'texto-final', texto: 'seq uno' }, 1))
    expect(screen.getByText('seq uno')).toBeInTheDocument()
    act(() => station.emit('chat-event', CHAT_A, { t: 'texto-final', texto: 'duplicado' }, 1))
    expect(screen.queryByText('duplicado')).not.toBeInTheDocument()

    station.api.chatSuscribir.mockClear()
    act(() => station.emit('chat-event', CHAT_A, { t: 'texto-final', texto: 'hueco' }, 3))
    act(() => station.emit('chat-event', CHAT_A, { t: 'texto-final', texto: 'ignorado durante replay' }, 4))
    expect(station.api.chatSuscribir).toHaveBeenCalledOnce()
    expect(station.api.chatSuscribir).toHaveBeenCalledWith(CHAT_A, 1)
    expect(screen.queryByText('hueco')).not.toBeInTheDocument()

    act(() => station.emit('chat-transcript-error', CHAT_A, 'replay rechazado'))
    expect(screen.getByRole('alert')).toHaveTextContent('replay rechazado')
    act(() => station.emit('chat-event', CHAT_A, { t: 'texto-final', texto: 'después del error' }, 2))
    expect(screen.getByText('después del error')).toBeInTheDocument()
  })

  it('bloquea efectos al desconectarse y vuelve a pedir estado/probes al reconectar', async () => {
    await mount()
    act(() => station.emit('sessions', [session(SESSION_A)]))
    const listCalls = station.api.list.mock.calls.length
    const chatListCalls = station.api.chatList.mock.calls.length
    const probeCalls = station.api.runtimeProbe.mock.calls.length
    act(() => station.emit('status', 'disconnected'))
    expect(screen.getByRole('alert')).toHaveTextContent(/sin conexión con el daemon/)
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'Puedes escribir mientras el daemon reconecta…')
    act(() => station.emit('menu', 'nueva-terminal'))
    act(() => station.emit('menu', 'nueva-terminal'))
    act(() => station.emit('menu', 'nueva'))
    expect(station.api.create).not.toHaveBeenCalled()

    act(() => station.emit('status', 'connected'))
    await waitFor(() => expect(station.api.list).toHaveBeenCalledTimes(listCalls + 1))
    expect(station.api.chatList).toHaveBeenCalledTimes(chatListCalls + 1)
    await waitFor(() => expect(station.api.runtimeProbe.mock.calls.length).toBeGreaterThan(probeCalls))
  })

  it('muestra fallos de discovery y no actualiza estado después del desmontaje', async () => {
    station.api.runtimeList.mockRejectedValueOnce(new Error('discovery roto'))
    render(<App />)
    conChatPropio(station)
    expect(await screen.findByText(/discovery roto/)).toBeInTheDocument()
    cleanup()

    station = createStation()
    const pendingDescriptors = deferred<RuntimeDescriptor[]>()
    station.api.runtimeList.mockReturnValue(pendingDescriptors.promise)
    Object.defineProperty(window, 'estacion', { configurable: true, value: station.api })
    const view = render(<App />)
    conChatPropio(station)
    view.unmount()
    await act(async () => {
      pendingDescriptors.resolve([runtime()])
      await pendingDescriptors.promise
    })
    expect(view.container).toBeEmptyDOMElement()
  })

  describe('por defecto: una terminal, sin chat propio', () => {
    const CLAUDE: AgenteConfig = {
      id: 'claude',
      nombre: 'Claude',
      comando: 'claude',
      argumentos: [],
      flagModelo: '--model',
      modelos: ['sonnet'],
      integracion: 'claude',
      bucle: null,
    }
    const enPrompt = (cerrados: number, exit: number | null = 0) => ({
      hayMarcas: true,
      enPrompt: true,
      ultimo: cerrados === 0 ? null : { exit },
      cerrados,
    })
    const barra = () => screen.getByRole('status', { name: 'Barra de estado' })
    const campo = () => screen.getByRole('combobox')

    function montar(sesiones: SessionInfo[] = []) {
      const view = render(<App />)
      act(() => {
        station.emit('config', { ...CONFIG_POR_DEFECTO, agentes: [CLAUDE] })
        station.emit('sessions', sesiones)
      })
      return view
    }

    afterEach(() => {
      for (const id of [SESSION_A, SESSION_B, SESSION_C]) publicarBloques(id, null)
      delete document.documentElement.dataset.tema
    })

    it('arranca creando una sola terminal si no hay ninguna viva', () => {
      const view = montar([session(SESSION_A, { alive: false, exitCode: 0 })])
      expect(station.api.create).toHaveBeenCalledExactlyOnceWith({
        cwd: '/Users/test',
        command: null,
        cols: 80,
        rows: 24,
        encabezado: true,
      })
      // Mientras llega no asoma el estado vacío.
      expect(view.container.querySelector('.vacio-fi')).toBeNull()
      act(() => station.emit('sessions', [session(SESSION_B)]))
      expect(screen.getByTestId('terminal-mock')).toHaveAttribute('data-session-id', SESSION_B)

      act(() => station.emit('sessions', []))
      expect(view.container.querySelector('.vacio-fi')).toBeInTheDocument()
      expect(station.api.create).toHaveBeenCalledOnce()
    })

    it('si la terminal de arranque falla, enseña cómo seguir', () => {
      const view = montar()
      act(() => station.emit('error', { code: null, message: 'sin PTY', retryable: false }))
      expect(screen.getByRole('alert')).toHaveTextContent('sin PTY')
      expect(view.container.querySelector('.vacio-fi')).toBeInTheDocument()
    })

    it('retoma la terminal viva y abre con la barra lateral oculta', () => {
      localStorage.clear()
      const view = montar([session(SESSION_A, { alive: false }), session(SESSION_B)])
      expect(station.api.create).not.toHaveBeenCalled()
      expect(screen.getByTestId('terminal-mock')).toHaveAttribute('data-session-id', SESSION_B)
      expect(view.container.querySelector('.layout')).toHaveClass('sidebar-oculta')
      expect(view.container.querySelector('.cabecera-titulo')).toHaveTextContent(/^zsh-2$/)
    })

    it('no deja ninguna entrada al chat ni consulta runtimes, y encenderlo en vivo lo recupera', async () => {
      montar([session(SESSION_A)])
      const trabajando = chat(CHAT_A, { estado: 'working' })
      act(() => station.emit('chats', [trabajando]))
      act(() => station.emit('chats', [{ ...trabajando, estado: 'needs-approval' }, chat(CHAT_B)]))
      act(() => station.emit('menu', 'nueva'))
      act(() => station.emit('menu', 'sesion-2'))
      expect(screen.getByTestId('terminal-mock')).toHaveAttribute('data-session-id', SESSION_A)
      expect(screen.queryByLabelText('Nuevo chat de agente')).not.toBeInTheDocument()
      expect(screen.queryByText('Chat a')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Nuevo chat' })).not.toBeInTheDocument()
      expect(station.api.notificar).not.toHaveBeenCalled()
      expect(station.api.runtimeProbe).not.toHaveBeenCalled()
      expect(station.api.worktreeSourceInspect).not.toHaveBeenCalled()

      act(() => station.emit('menu', 'paleta'))
      fireEvent.change(campo(), { target: { value: 'chat' } })
      expect(screen.getByText('Sin resultados para «chat»')).toBeInTheDocument()

      conChatPropio(station)
      expect(fila('Chat a')).toBeInTheDocument()
      act(() => station.emit('menu', 'sesion-2'))
      expect(screen.getByLabelText('Chat de agente')).toBeInTheDocument()
      act(() => station.emit('config', CONFIG_POR_DEFECTO))
      expect(screen.queryByLabelText('Chat de agente')).not.toBeInTheDocument()
      expect(screen.getByTestId('terminal-mock')).toHaveAttribute('data-session-id', SESSION_A)
      await act(async () => undefined)
    })

    it('aplica el tema de la configuración', () => {
      montar([session(SESSION_A)])
      expect(document.documentElement.dataset.tema).toBe('oscuro')
      act(() => station.emit('config', { ...CONFIG_POR_DEFECTO, tema: 'claro' }))
      expect(document.documentElement.dataset.tema).toBe('claro')
    })

    it('⌘K alterna la paleta, cualquier otra acción la cierra y renombrar enseña la barra lateral', () => {
      localStorage.clear()
      const view = montar([session(SESSION_A), session(SESSION_B)])
      const abierta = () => view.container.querySelector('dialog.paleta')?.hasAttribute('open') ?? false
      act(() => station.emit('menu', 'paleta'))
      expect(abierta()).toBe(true)
      act(() => station.emit('menu', 'paleta'))
      expect(abierta()).toBe(false)
      act(() => station.emit('menu', 'agentes'))
      act(() => station.emit('menu', 'fuente-mas'))
      expect(abierta()).toBe(false)

      // Las terminales abiertas salen al escribir.
      act(() => station.emit('menu', 'paleta'))
      expect(screen.queryByRole('option', { name: /^zsh-2/ })).toBeNull()
      fireEvent.change(campo(), { target: { value: 'zsh-2' } })
      fireEvent.keyDown(campo(), { key: 'Enter' })
      expect(screen.getByTestId('terminal-mock')).toHaveAttribute('data-session-id', SESSION_B)

      act(() => station.emit('menu', 'sesion-1'))
      act(() => station.emit('menu', 'terminal-renombrar'))
      expect(view.container.querySelector('.layout')).not.toHaveClass('sidebar-oculta')
      expect(screen.getByRole('textbox', { name: 'Renombrar terminal zsh-1' })).toHaveFocus()
    })

    it('la desconexión se anuncia, y a la vista solo la dice la barra', () => {
      montar([session(SESSION_A)])
      act(() => station.emit('status', 'disconnected'))
      const anuncio = screen.getByRole('alert')
      expect(anuncio).toHaveTextContent('sin conexión con el daemon; reintentando')
      expect(anuncio).toHaveClass('solo-lector', { exact: true })
      expect(barra()).toHaveTextContent('sin conexión · reintentando')
      act(() => station.emit('status', 'connected'))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(barra()).not.toHaveTextContent('sin conexión')
    })

    it('sin conexión no abre el selector de agentes; sobre un diálogo no abre la paleta', () => {
      const view = montar([session(SESSION_A)])
      act(() => station.emit('status', 'disconnected'))
      act(() => station.emit('menu', 'agentes'))
      expect(view.container.querySelector('.paleta')).toBeNull()
      act(() => station.emit('status', 'connected'))
      act(() => station.emit('menu', 'matar'))
      act(() => station.emit('menu', 'paleta'))
      expect(view.container.querySelector('.paleta')).toBeNull()
    })

    it('↵ abre el agente en una terminal nueva y la barra lo nombra hasta que sale', () => {
      montar([session(SESSION_A)])
      act(() => station.emit('menu', 'agentes'))
      fireEvent.keyDown(campo(), { key: 'ArrowRight' })
      fireEvent.keyDown(campo(), { key: 'ArrowDown' })
      fireEvent.keyDown(campo(), { key: 'Enter' })
      expect(station.api.create).toHaveBeenLastCalledWith({
        cwd: '/tmp/project-1',
        command: 'claude --model sonnet',
        cols: 80,
        rows: 24,
      })
      act(() =>
        station.emit('sessions', [session(SESSION_A), session(SESSION_B, { command: 'claude --model sonnet' })]),
      )
      expect(barra()).toHaveTextContent(/^claude·sonnet·/)
      act(() => publicarBloques(SESSION_B, enPrompt(0)))
      expect(barra()).toHaveTextContent(/^claude·sonnet·/)
      act(() => publicarBloques(SESSION_B, enPrompt(1)))
      expect(barra()).not.toHaveTextContent('claude')
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('una CLI que no existe se dice en la barra; un 127 del usuario no es cosa de fi', () => {
      montar([session(SESSION_A, { command: 'claude' })])
      act(() => publicarBloques(SESSION_A, enPrompt(1, 127)))
      expect(screen.getByRole('alert')).toHaveTextContent('claude: no instalado')
      fireEvent.mouseDown(document.body)
      expect(barra()).not.toHaveTextContent('claude')
      act(() => publicarBloques(SESSION_A, enPrompt(2, 127)))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('copia la ruta desde la barra de estado y dice si no pudo', async () => {
      station.api.escribirPortapapeles.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('ocupado'))
      montar([session(SESSION_A)])
      const ruta = within(barra()).getByText('/tmp/project-1')
      fireEvent.click(ruta)
      expect(station.api.escribirPortapapeles).toHaveBeenCalledWith('/tmp/project-1')
      fireEvent.click(ruta)
      expect(await screen.findByRole('alert')).toHaveTextContent('ocupado')
    })
  })
})
