// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionInfo } from '@estacion/protocol'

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
import { createStation, session, SESSION_A, SESSION_B, SESSION_C } from './helpers/estacion-falsa.js'

/** El nombre también sale en el título de la ventana: aquí interesa la fila. */
const lateral = () => screen.getByRole('complementary', { name: 'Barra lateral' })
const fila = (nombre: string) => within(lateral()).getByText(nombre)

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

  function mount() {
    const view = render(<App />)
    act(() => station.emit('config', CONFIG_POR_DEFECTO))
    return view
  }

  it('selecciona, recupera y opera terminales con configuración, menú y fuente', async () => {
    mount()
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
    const view = mount()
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

  it('bloquea efectos al desconectarse y vuelve a pedir el estado al reconectar', async () => {
    mount()
    act(() => station.emit('sessions', [session(SESSION_A)]))
    const listCalls = station.api.list.mock.calls.length
    act(() => station.emit('status', 'disconnected'))
    expect(screen.getByRole('alert')).toHaveTextContent(/sin conexión con el daemon/)
    act(() => station.emit('menu', 'nueva-terminal'))
    act(() => station.emit('menu', 'nueva-terminal'))
    expect(station.api.create).not.toHaveBeenCalled()

    act(() => station.emit('status', 'connected'))
    await waitFor(() => expect(station.api.list).toHaveBeenCalledTimes(listCalls + 1))
  })

  describe('por defecto: una terminal', () => {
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
