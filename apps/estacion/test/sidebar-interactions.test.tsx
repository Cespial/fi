// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatInfo, SessionInfo } from '@estacion/protocol'
import type { ComponentProps } from 'react'
import { emitirAccion } from '../src/renderer/acciones.js'
import { publicarAtencion } from '../src/renderer/atencion-store.js'
import { Sidebar } from '../src/renderer/Sidebar.js'
import { atencion } from './helpers/atencion.js'

const CHAT_ID = 'aaaaaaaaaaaaaaaa'
const TERMINAL_ID = 'bbbbbbbbbbbbbbbb'

function chat(overrides: Partial<ChatInfo> = {}): ChatInfo {
  return {
    id: CHAT_ID,
    runtimeId: 'claude-agent-sdk',
    profile: 'native-compat',
    sourceCwd: '/Users/test/proyecto',
    cwd: '/Users/test/proyecto',
    worktree: null,
    titulo: 'Revisar seguridad',
    name: null,
    ultimoMensaje: 'listo',
    estado: 'needs-approval',
    createdAt: Date.now() - 10_000,
    ultimaActividad: Date.now() - 5_000,
    sessionId: null,
    ...overrides,
  }
}

function session(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: TERMINAL_ID,
    name: null,
    cwd: '/Users/test/proyecto',
    title: 'zsh',
    liveCwd: '/Users/test/proyecto',
    command: null,
    createdAt: 1,
    alive: false,
    exitCode: 7,
    ...overrides,
  }
}

function stationMenu() {
  let listener: ((action: string) => void) | undefined
  const unsubscribe = vi.fn()
  const api = {
    onMenu: vi.fn((callback: (action: string) => void) => {
      listener = callback
      return unsubscribe
    }),
    menuFila: vi.fn(),
    create: vi.fn(),
  }
  Object.defineProperty(window, 'estacion', { configurable: true, value: api })
  return { api, emit: (action: string) => listener?.(action), unsubscribe }
}

function props(overrides: Partial<ComponentProps<typeof Sidebar>> = {}): ComponentProps<typeof Sidebar> {
  return {
    oculta: false,
    groups: [{ key: '/Users/test/proyecto', label: 'proyecto', sessions: [session()] }],
    activeId: TERMINAL_ID,
    home: '/Users/test',
    onSelect: vi.fn(),
    onNewChat: vi.fn(),
    mostrarChats: true,
    onRequestKill: vi.fn(),
    onRename: vi.fn(),
    chats: [chat()],
    chatActivo: CHAT_ID,
    ordenChats: 'recencia',
    onOrdenChats: vi.fn(),
    onSelectChat: vi.fn(),
    onBorrarChat: vi.fn(),
    onRenombrarChat: vi.fn(),
    onAlternar: vi.fn(),
    ancho: 288,
    onAjustarAncho: vi.fn(),
    onIniciarArrastreAncho: vi.fn(),
    onRestaurarAncho: vi.fn(),
    legacyQuarantine: null,
    purgingLegacyQuarantine: false,
    onPurgeLegacyQuarantine: vi.fn(),
    ...overrides,
  }
}

afterEach(() => {
  cleanup()
  publicarAtencion(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

beforeEach(() => {
  stationMenu()
})

describe('Sidebar: navegación, acciones y accesibilidad', () => {
  it('sale del árbol accesible al colapsarse y nombra sus controles de icono', () => {
    const view = render(<Sidebar {...props()} />)
    expect(screen.getByRole('complementary', { name: 'Chats y terminales' })).not.toHaveAttribute('inert')
    expect(screen.getByRole('button', { name: 'Ocultar barra lateral' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Borrar el chat Revisar seguridad' })).toBeInTheDocument()

    view.rerender(<Sidebar {...props({ oculta: true })} />)
    const aside = view.container.querySelector('aside')
    expect(aside).toHaveAttribute('aria-hidden', 'true')
    expect(aside).toHaveAttribute('inert')
  })

  it('expone selección por ratón/teclado y mantiene acciones destructivas separadas', () => {
    const values = props()
    render(<Sidebar {...values} />)

    const chatRow = screen.getByText('Revisar seguridad').closest('button')
    const terminalRow = screen.getByText('zsh').closest('button')
    if (chatRow === null || terminalRow === null) throw new Error('filas no renderizadas')
    expect(chatRow).toHaveAttribute('aria-current', 'page')
    expect(chatRow).toHaveTextContent('Estado: necesita aprobación.')
    expect(terminalRow.closest('.sesion')).toHaveClass('activa', 'muerta')
    expect(terminalRow).toHaveTextContent('Estado: finalizada.')
    expect(screen.getByText('cerró · código 7')).toBeInTheDocument()
    expect(chatRow.tagName).toBe('BUTTON')
    expect(terminalRow.tagName).toBe('BUTTON')

    fireEvent.click(chatRow)
    expect(values.onSelectChat).toHaveBeenCalledOnce()
    expect(values.onSelectChat).toHaveBeenLastCalledWith(CHAT_ID)

    fireEvent.click(terminalRow)
    expect(values.onSelect).toHaveBeenCalledOnce()
    expect(values.onSelect).toHaveBeenLastCalledWith(TERMINAL_ID)

    fireEvent.click(screen.getByTitle('Borrar el chat'))
    expect(values.onBorrarChat).toHaveBeenCalledWith(CHAT_ID)
    expect(values.onSelectChat).toHaveBeenCalledOnce()
    expect(values.onSelect).toHaveBeenCalledOnce()

    fireEvent.keyDown(screen.getByTitle('Borrar el chat'), { key: 'Enter' })
    expect(values.onSelectChat).toHaveBeenCalledOnce()
  })

  it('conecta cabeceras, context menus y slider con callbacks accesibles', () => {
    const menu = stationMenu()
    const values = props()
    render(<Sidebar {...values} />)

    fireEvent.click(screen.getByTitle('Ocultar barra lateral (⌘B)'))
    fireEvent.click(screen.getByRole('button', { name: /Nuevo chat/ }))
    fireEvent.click(screen.getByTitle('Cambiar el orden de los chats'))
    expect(values.onAlternar).toHaveBeenCalledOnce()
    expect(values.onNewChat).toHaveBeenCalledOnce()
    expect(values.onOrdenChats).toHaveBeenCalledWith('proyecto')

    const chatRow = screen.getByText('Revisar seguridad').closest('button')!
    const terminalRow = screen.getByText('zsh').closest('button')!
    const chatContext = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    const terminalContext = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    chatRow.dispatchEvent(chatContext)
    terminalRow.dispatchEvent(terminalContext)
    expect(chatContext.defaultPrevented).toBe(true)
    expect(terminalContext.defaultPrevented).toBe(true)
    expect(menu.api.menuFila).toHaveBeenCalledWith('chat', CHAT_ID)
    expect(menu.api.menuFila).toHaveBeenCalledWith('terminal', TERMINAL_ID)

    const slider = screen.getByRole('slider', { name: 'Cambiar ancho de la barra lateral' })
    expect(slider).toHaveAttribute('aria-valuenow', '288')
    fireEvent.keyDown(slider, { key: 'ArrowLeft' })
    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    fireEvent.keyDown(slider, { key: 'Enter' })
    fireEvent.keyDown(slider, { key: ' ' })
    fireEvent.mouseDown(slider, { clientX: 300 })
    fireEvent.doubleClick(slider)
    expect(values.onAjustarAncho).toHaveBeenNthCalledWith(1, -8)
    expect(values.onAjustarAncho).toHaveBeenNthCalledWith(2, 8)
    expect(values.onRestaurarAncho).toHaveBeenCalledTimes(3)
    expect(values.onIniciarArrastreAncho).toHaveBeenCalledOnce()
  })

  it('renombra por doble clic, confirma trim/null al blur y cancela con Escape', () => {
    const values = props({
      chats: [chat({ name: 'Nombre actual' })],
      groups: [{ key: 'p', label: 'p', sessions: [session()] }],
    })
    render(<Sidebar {...values} />)

    fireEvent.doubleClick(screen.getByText('Nombre actual').closest('button')!)
    const chatInput = screen.getByRole('textbox', { name: 'Renombrar chat Nombre actual' })
    expect(chatInput).toHaveFocus()
    fireEvent.change(chatInput, { target: { value: '  Nombre nuevo  ' } })
    fireEvent.keyDown(chatInput, { key: 'Enter' })
    fireEvent.blur(chatInput)
    expect(values.onRenombrarChat).toHaveBeenCalledOnce()
    expect(values.onRenombrarChat).toHaveBeenCalledWith(CHAT_ID, 'Nombre nuevo')
    expect(screen.getByText('Nombre actual').closest('button')).toHaveFocus()

    fireEvent.doubleClick(screen.getByText('zsh').closest('button')!)
    const cancelled = screen.getByRole('textbox', { name: 'Renombrar terminal zsh' })
    fireEvent.change(cancelled, { target: { value: 'no guardar' } })
    fireEvent.keyDown(cancelled, { key: 'Escape' })
    fireEvent.blur(cancelled)
    expect(values.onRename).not.toHaveBeenCalled()
    expect(screen.getByText('zsh').closest('button')).toHaveFocus()

    fireEvent.doubleClick(screen.getByText('zsh').closest('button')!)
    const blank = screen.getByDisplayValue('')
    fireEvent.change(blank, { target: { value: '   ' } })
    fireEvent.blur(blank)
    expect(values.onRename).toHaveBeenCalledWith(TERMINAL_ID, null)
  })

  it('procesa el menú nativo, ignora destinos ausentes y limpia su suscripción', () => {
    const menu = stationMenu()
    const values = props({
      chats: [chat({ name: 'Chat fijado' })],
      groups: [{ key: 'p', label: 'p', sessions: [session({ name: 'Terminal fijada' })] }],
    })
    const view = render(<Sidebar {...values} />)

    act(() => {
      menu.emit('sin-id')
      menu.emit('chat-renombrar:inexistente')
      menu.emit(`chat-renombrar:${CHAT_ID}`)
    })
    expect(screen.getByDisplayValue('Chat fijado')).toHaveFocus()
    fireEvent.keyDown(screen.getByDisplayValue('Chat fijado'), { key: 'Escape' })
    act(() => menu.emit(`chat-borrar:${CHAT_ID}`))
    expect(values.onBorrarChat).toHaveBeenCalledWith(CHAT_ID)

    act(() => {
      menu.emit('terminal-renombrar:inexistente')
      menu.emit(`terminal-renombrar:${TERMINAL_ID}`)
    })
    expect(screen.getByDisplayValue('Terminal fijada')).toHaveFocus()
    fireEvent.keyDown(screen.getByDisplayValue('Terminal fijada'), { key: 'Escape' })
    act(() => {
      menu.emit('terminal-duplicar:inexistente')
      menu.emit(`terminal-duplicar:${TERMINAL_ID}`)
    })
    expect(menu.api.create).toHaveBeenCalledWith({
      cwd: '/Users/test/proyecto',
      command: null,
      cols: 80,
      rows: 24,
    })
    act(() => menu.emit(`terminal-matar:${TERMINAL_ID}`))
    expect(values.onRequestKill).toHaveBeenCalledWith(TERMINAL_ID)

    view.unmount()
    expect(menu.unsubscribe).toHaveBeenCalledOnce()
  })

  it('muestra y alterna el orden por proyecto', () => {
    const values = props({ ordenChats: 'proyecto', activeId: null, chatActivo: null })
    render(<Sidebar {...values} />)
    const order = screen.getByTitle('Cambiar el orden de los chats')
    expect(order).toHaveTextContent('proyecto')
    fireEvent.click(order)
    expect(values.onOrdenChats).toHaveBeenCalledWith('recencia')
    expect(screen.getByText('Revisar seguridad').closest('button')).not.toHaveAttribute('aria-current')
  })

  it('expone CTA, contadores, colapsado, vacíos y salto a la primera aprobación', () => {
    const values = props({
      chats: [
        chat({ id: '1111111111111111', titulo: 'Primera aprobación', ultimaActividad: 20 }),
        chat({ id: '2222222222222222', titulo: 'Segunda aprobación', ultimaActividad: 10 }),
      ],
      groups: [],
    })
    render(<Sidebar {...values} />)

    expect(screen.getByRole('button', { name: /Nuevo chat/ })).toHaveClass('nuevo-chat-primario')
    expect(screen.getByLabelText('2 chats')).toBeInTheDocument()
    expect(screen.getByLabelText('2 pendientes')).toBeInTheDocument()
    expect(screen.getByText('No hay terminales abiertas.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Revisar/ }))
    expect(values.onSelectChat).toHaveBeenCalledWith('1111111111111111')

    const chatsToggle = screen.getByRole('button', { name: /Chats/ })
    fireEvent.click(chatsToggle)
    expect(chatsToggle).toHaveAttribute('aria-expanded', 'false')
    expect(document.getElementById('contenido-chats')).toHaveAttribute('hidden')
  })

  it('autocierra el overlay compacto después de seleccionar o crear', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: true })),
    )
    const values = props()
    render(<Sidebar {...values} />)

    fireEvent.click(screen.getByText('Revisar seguridad').closest('button')!)
    fireEvent.click(screen.getByRole('button', { name: /Nuevo chat/ }))
    fireEvent.click(screen.getByText('zsh').closest('button')!)
    expect(values.onAlternar).toHaveBeenCalledTimes(3)
  })

  it('expone solo el resumen de cuarentena huérfana y una purga explícita', () => {
    const values = props({
      legacyQuarantine: { orphanRecords: 3, orphanBytes: 2048 },
    })
    const view = render(<Sidebar {...values} />)

    expect(screen.getByText(/3 fragmentos sin chat visible/)).toHaveTextContent('2 KiB')
    fireEvent.click(screen.getByRole('button', { name: 'Purgar datos recuperables' }))
    expect(values.onPurgeLegacyQuarantine).toHaveBeenCalledOnce()
    expect(view.container).not.toHaveTextContent('raw')

    view.rerender(<Sidebar {...values} purgingLegacyQuarantine />)
    expect(screen.getByRole('button', { name: 'Purgando…' })).toBeDisabled()
  })

  it('las terminales van antes que los chats, sin cabecera, botones ni aspas: solo sus filas', () => {
    const { container } = render(<Sidebar {...props()} />)
    expect(container.querySelector('section')).toHaveAttribute('aria-label', 'Terminales')
    const terminales = screen.getByRole('region', { name: 'Terminales' })
    expect(within(terminales).getAllByRole('button')).toHaveLength(1)
    expect(within(terminales).queryByRole('heading')).not.toBeInTheDocument()
    expect(terminales.querySelector('svg, .punto')).toBeNull()
  })

  it('sin mostrarChats no deja ninguna entrada al chat, pero sí los datos legacy', () => {
    const menu = stationMenu()
    const values = props({ mostrarChats: false, legacyQuarantine: { orphanRecords: 1, orphanBytes: 10 } })
    const { container } = render(<Sidebar {...values} />)

    expect(screen.queryByRole('button', { name: 'Nuevo chat' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Chats|Revisar/ })).not.toBeInTheDocument()
    expect(container.querySelector('[data-chat-id]')).toBeNull()
    expect(screen.getByText('zsh')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Purgar datos recuperables' })).toBeInTheDocument()

    act(() => {
      menu.emit(`chat-borrar:${CHAT_ID}`)
      menu.emit(`chat-renombrar:${CHAT_ID}`)
    })
    expect(values.onBorrarChat).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('atiende las acciones del menú', () => {
    render(<Sidebar {...props()} />)
    act(() => emitirAccion(`terminal-renombrar:${TERMINAL_ID}`))
    expect(screen.getByRole('textbox', { name: 'Renombrar terminal zsh' })).toHaveFocus()
  })

  it.each([
    ['trabaja', true, { state: 'busy', source: 'hook' }],
    ['en curso', false, { state: 'busy', source: 'mark' }],
    ['te necesita', true, { state: 'needs-you' }],
    ['terminó', true, { state: 'done', reason: 'command', exitCode: 1 }],
    ['activa', false, { state: 'done', seen: true, exitCode: 1 }],
    ['activa', false, { state: 'idle' }],
  ] as const)('el estado «%s» se dice con texto; a la vista: %s', (texto, aLaVista, cambios) => {
    const viva = session({ alive: true, exitCode: null })
    const { container } = render(<Sidebar {...props({ groups: [{ key: 'p', label: 'p', sessions: [viva] }] })} />)
    act(() => publicarAtencion([atencion({ id: TERMINAL_ID, ...cambios })]))
    const fila = container.querySelector(`[data-terminal-id="${TERMINAL_ID}"]`)!
    expect(fila).toHaveTextContent(`Estado: ${texto}.`)
    expect(fila.querySelector('.tiempo')?.textContent).toBe(aLaVista ? texto : undefined)
  })

  it('distingue la visible sin foco y usa el nombre del proceso, también al renombrar', () => {
    const otra = session({ id: 'cccccccccccccccc', title: 'vim' })
    const { container } = render(
      <Sidebar
        {...props({
          groups: [{ key: 'p', label: 'p', sessions: [session(), otra] }],
          visibles: new Set([TERMINAL_ID, otra.id]),
          nombreDeProceso: ({ id }) => (id === otra.id ? 'Gobia · dev' : null),
        })}
      />,
    )
    expect(container.querySelectorAll('.sesion.visible')).toHaveLength(1)
    expect(container.querySelector(`[data-terminal-id="${otra.id}"]`)).toHaveClass('visible')
    expect(container.querySelectorAll('[data-terminal-id] [aria-current]')).toHaveLength(1)
    expect(screen.queryByText('vim')).not.toBeInTheDocument()
    fireEvent.doubleClick(screen.getByText('Gobia · dev'))
    expect(screen.getByRole('textbox', { name: 'Renombrar terminal Gobia · dev' })).toHaveValue('')
  })

  it('la carpeta acompaña al nombre solo si dice algo más', () => {
    const en = (id: string, title: string, liveCwd: string) => session({ id: id.repeat(16), title, liveCwd })
    const sessions = [
      en('1', 'vim', '/Users/test/dev/gobia'),
      en('2', 'gobia', '/Users/test/dev/gobia'),
      en('3', 'vim', '/Users/test'),
      en('4', 'x', '/Users/test/web'),
    ]
    const { container } = render(
      <Sidebar
        {...props({
          groups: [{ key: 'p', label: 'p', sessions }],
          nombreDeProceso: ({ id }) => (id === '4'.repeat(16) ? 'Web · dev' : null),
        })}
      />,
    )
    expect([...container.querySelectorAll('.lineas')].slice(0, 4).map((linea) => linea.textContent)).toEqual([
      'vimgobia',
      'gobia',
      'vim~',
      'Web · dev',
    ])
    // La ruta entera queda en el `title`.
    expect(container.querySelector('.lineas')).toHaveAttribute('title', 'vim\n~/dev/gobia')
  })
})
