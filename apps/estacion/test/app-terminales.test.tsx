// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionInfo } from '@estacion/protocol'

vi.mock('../src/renderer/TerminalView.js', () => ({
  TerminalView: (props: { sessionId: string; visible: boolean; conFoco: boolean; soloLectura: boolean }) => (
    <div
      data-testid={props.sessionId}
      data-visible={props.visible}
      data-foco={props.conFoco}
      data-solo-lectura={props.soloLectura}
      className="terminal-host"
    >
      <textarea className="xterm-helper-textarea" />
    </div>
  ),
}))

import { App } from '../src/renderer/App.js'
import { anotarTecleado } from '../src/renderer/prompt-vacio.js'
import { publicarAtencion } from '../src/renderer/atencion-store.js'
import { publicarBloques } from '../src/renderer/bloques-store.js'
import { CONFIG_POR_DEFECTO, type Config, type ProyectoConfig } from '../src/shared/config-tipos.js'
import { atencion } from './helpers/atencion.js'
import { createStation, session, SESSION_A, SESSION_B, SESSION_C } from './helpers/estacion-falsa.js'

let station: ReturnType<typeof createStation>

const emitir = (canal: string, ...args: unknown[]) => act(() => station.emit(canal, ...args))
const vista = (id: string) => screen.getByTestId(id)
/** Ids a la vista, con el del foco marcado. */
const aLaVista = () =>
  [...document.querySelectorAll<HTMLElement>('[data-visible="true"]')].map(
    ({ dataset }) => `${dataset.testid}${dataset.foco === 'true' ? '*' : ''}`,
  )

beforeEach(() => {
  localStorage.clear()
  publicarAtencion(null)
  station = createStation()
  Object.defineProperty(window, 'estacion', { configurable: true, value: station.api })
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('vistas montadas', () => {
  it('ir a otra terminal y volver conserva la misma vista', () => {
    render(<App />)
    emitir('sessions', [session(SESSION_A), session(SESSION_B)])
    expect(aLaVista()).toEqual([`${SESSION_A}*`])
    const nodo = vista(SESSION_A)

    emitir('menu', 'sesion-2')
    expect(aLaVista()).toEqual([`${SESSION_B}*`])
    expect(vista(SESSION_A)).toBe(nodo)

    emitir('menu', 'sesion-1')
    expect(aLaVista()).toEqual([`${SESSION_A}*`])
    expect(vista(SESSION_A)).toBe(nodo)
  })

  it('al desaparecer la que se ve pasa a otra, y su vista se desmonta', () => {
    render(<App />)
    emitir('sessions', [session(SESSION_A), session(SESSION_B)])
    emitir('sessions', [session(SESSION_B)])
    expect(aLaVista()).toEqual([`${SESSION_B}*`])
    expect(screen.queryByTestId(SESSION_A)).toBeNull()
  })
})

describe('el teclado vuelve a la terminal', () => {
  const teclado = (id: string) => vista(id).querySelector('textarea')!
  const abrir = () => {
    render(<App />)
    emitir('sessions', [session(SESSION_A), session(SESSION_B)])
    emitir('menu', 'alternar-sidebar')
    teclado(SESSION_A).focus()
  }
  /** Como el navegador: pulsar enfoca el botón, salvo que alguien lo impida. */
  const clic = (boton: HTMLElement) => {
    if (fireEvent.mouseDown(boton)) boton.focus()
    fireEvent.click(boton)
  }
  const fila = (id: string) => document.querySelector<HTMLElement>(`[data-terminal-id="${id}"] .sesion-seleccionar`)!

  it('al elegir la fila de la que ya está activa, venga el foco de donde venga', () => {
    abrir()
    clic(fila(SESSION_A))
    expect(teclado(SESSION_A)).toHaveFocus()
    // Con teclado se llega a la fila, y Enter lleva a la terminal.
    fila(SESSION_A).focus()
    fireEvent.click(fila(SESSION_A))
    expect(teclado(SESSION_A)).toHaveFocus()
  })

  it('un error en la barra ni lo toma ni hay que cerrarlo', () => {
    abrir()
    emitir('error', { message: 'x', code: null, retryable: false })
    expect(teclado(SESSION_A)).toHaveFocus()
    fireEvent.keyDown(teclado(SESSION_A), { key: 'Enter' })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(teclado(SESSION_A)).toHaveFocus()
  })

  it('al cancelar el diálogo de terminar', () => {
    abrir()
    emitir('menu', 'matar')
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }))
    expect(teclado(SESSION_A)).toHaveFocus()
  })

  it('⌘W cierra sin preguntar solo la recién abierta en la que no hay nada', async () => {
    abrir()
    emitir('menu', 'nueva-terminal')
    emitir('sessions', [session(SESSION_A), session(SESSION_B), session(SESSION_C)])
    // Una tecla mantenida no va cerrando una tras otra.
    fireEvent.keyDown(window, { key: 'w', code: 'KeyW', metaKey: true, repeat: true })
    emitir('menu', 'matar')
    expect(station.api.kill).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }))
    fireEvent.keyDown(window, { key: 'w', code: 'KeyW', metaKey: true })
    await act(async () => station.emit('menu', 'matar'))
    expect(station.api.kill).toHaveBeenCalledExactlyOnceWith(SESSION_C)
    expect(screen.queryByRole('dialog', { name: 'Terminar proceso' })).toBeNull()
  })

  it('ningún otro clic de la barra lateral ni de la cabecera se lo quita', () => {
    abrir()
    expect(fireEvent.mouseDown(document.querySelector('.sidebar .sesion')!)).toBe(false)
    fireEvent.mouseDown(document.querySelector('.sidebar')!)
    clic(screen.getByRole('button', { name: 'Ocultar barra lateral' }))
    clic(screen.getByRole('button', { name: 'Mostrar barra lateral' }))
    expect(teclado(SESSION_A)).toHaveFocus()
  })

  it('sin la terminal de por medio el foco se mueve como siempre', () => {
    abrir()
    fireEvent.doubleClick(fila(SESSION_A))
    const campo = screen.getByRole('textbox', { name: /^Renombrar/ })
    expect(campo).toHaveFocus()
    // Pulsar fuera del campo lo confirma: necesita perder el foco.
    expect(fireEvent.mouseDown(fila(SESSION_B))).toBe(true)
  })
})

describe('atención', () => {
  const barra = () => screen.getByRole('status', { name: 'Barra de estado' })
  const abrir = () => {
    render(<App />)
    emitir('atencion', [])
    emitir('sessions', [session(SESSION_A), session(SESSION_B), session(SESSION_C)])
  }

  it('en reposo no añade nada; con un daemon sin mesa, ⌘U recorre las que te necesitan', () => {
    abrir()
    const enReposo = barra().textContent
    emitir('atencion', [atencion({ id: SESSION_B, state: 'idle', source: 'mark' })])
    expect(barra().textContent).toBe(enReposo)

    emitir('atencion', [
      atencion({ id: SESSION_B, since: 20 }),
      atencion({ id: SESSION_C, since: 10 }),
      atencion({ id: SESSION_A, state: 'busy' }),
    ])
    expect(barra()).toHaveTextContent('trabaja')
    expect(barra()).toHaveTextContent('2 te necesitan')
    emitir('menu', 'mesa')
    expect(aLaVista()).toEqual([`${SESSION_C}*`])
    expect(barra()).toHaveTextContent('zsh-2 te necesita')
    fireEvent.click(within(barra()).getByTitle('Verlo en la mesa (⌘U)'))
    expect(aLaVista()).toEqual([`${SESSION_B}*`])
  })

  it('la rama se vuelve a leer al cambiar de carpeta y al terminar un comando', async () => {
    station.api.ramaGit.mockImplementation(async (carpeta) => (carpeta === '/repo' ? 'main' : null))
    render(<App />)
    const en = async (liveCwd: string) => {
      emitir('sessions', [session(SESSION_A, { liveCwd })])
      await act(async () => undefined)
    }
    await en('/repo')
    expect(barra()).toHaveTextContent('/repo·main')
    station.api.ramaGit.mockResolvedValue('dos')
    await act(async () => publicarBloques(SESSION_A, { hayMarcas: true, enPrompt: true, ultimo: null, cerrados: 1 }))
    expect(barra()).toHaveTextContent('/repo·dos')
    // Un fallo o una carpeta sin repositorio: sin rama, y nunca la de la anterior.
    station.api.ramaGit.mockRejectedValue(new Error('x'))
    await en('/otra')
    expect(barra().textContent).toBe('/otra')
  })

  it('la rama también se relee con cada señal, al enfocar la ventana y cada 5 s mientras corre algo', async () => {
    vi.useFakeTimers()
    try {
      let rama = 'uno'
      station.api.ramaGit.mockImplementation(async () => rama)
      render(<App />)
      const asentar = () => act(async () => undefined)
      const correr = (enPrompt: boolean) =>
        act(async () => publicarBloques(SESSION_A, { hayMarcas: true, enPrompt, ultimo: null, cerrados: 0 }))
      emitir('sessions', [session(SESSION_A)])
      await correr(false)
      expect(barra()).toHaveTextContent('uno')

      rama = 'dos'
      emitir('atencion', [atencion({ id: SESSION_A, state: 'done', reason: 'turn', seq: 9 })])
      await asentar()
      expect(barra()).toHaveTextContent('dos')
      rama = 'tres'
      window.dispatchEvent(new Event('focus'))
      await asentar()
      expect(barra()).toHaveTextContent('tres')
      rama = 'cuatro'
      await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)))
      expect(barra()).toHaveTextContent('cuatro')

      // Una carpeta que no contesta no acumula lecturas.
      station.api.ramaGit.mockClear()
      station.api.ramaGit.mockImplementation(() => new Promise(() => undefined))
      await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)))
      expect(station.api.ramaGit).toHaveBeenCalledOnce()
      // En el prompt no se lee cada cierto tiempo.
      await correr(true)
      station.api.ramaGit.mockClear()
      await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)))
      expect(station.api.ramaGit).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('declara a main lo que está a la vista', () => {
    abrir()
    expect(station.api.visibles).toHaveBeenLastCalledWith([SESSION_A])
    emitir('menu', 'sesion-2')
    expect(station.api.visibles).toHaveBeenLastCalledWith([SESSION_B])
  })

  it('el clic en un aviso de una terminal que ya no existe no hace nada', () => {
    abrir()
    emitir('menu', 'ir-terminal:ffffffffffffffff')
    expect(aLaVista()).toEqual([`${SESSION_A}*`])
  })
})

describe('paneles', () => {
  const abrir = (ancho = 1200) => {
    render(<App />)
    const lienzo = document.querySelector('.lienzo')!
    Object.defineProperties(lienzo, { clientWidth: { value: ancho }, clientHeight: { value: 800 } })
    emitir('sessions', [session(SESSION_A)])
  }
  /** La que pide ⌘D o ⌘T desde A: el daemon la crea en la carpeta pedida. */
  const nueva = (id: string, cambios: Partial<SessionInfo> = {}) =>
    session(id, { cwd: '/tmp/project-1', liveCwd: '/tmp/project-1', ...cambios })
  const NUEVA = { cwd: '/tmp/project-1', command: null, cols: 80, rows: 24 }

  it('⌘D divide y la terminal nueva ocupa el panel de la derecha sin remontar la otra', () => {
    abrir()
    const nodo = vista(SESSION_A)
    emitir('menu', 'dividir-derecha')
    expect(station.api.create).toHaveBeenCalledExactlyOnceWith(NUEVA)
    expect(aLaVista()).toEqual([`${SESSION_A}*`])
    emitir('sessions', [session(SESSION_A), nueva(SESSION_B)])
    expect(aLaVista()).toEqual([SESSION_A, `${SESSION_B}*`])
    expect(vista(SESSION_A)).toBe(nodo)
    expect(station.api.visibles).toHaveBeenLastCalledWith([SESSION_A, SESSION_B])

    emitir('menu', 'foco-izquierda')
    expect(aLaVista()).toEqual([`${SESSION_A}*`, SESSION_B])
    // Ir a una que ya se ve la enfoca; no la duplica.
    emitir('menu', 'sesion-2')
    expect(aLaVista()).toEqual([SESSION_A, `${SESSION_B}*`])

    const caja = vista(SESSION_A).parentElement!
    emitir('menu', 'panel-crecer-izquierda')
    expect(caja).toHaveStyle({ width: '45%' })
    // Cerrar el panel no cierra la terminal.
    emitir('menu', 'cerrar-panel')
    expect(aLaVista()).toEqual([`${SESSION_A}*`])
    expect(vista(SESSION_B)).toBeInTheDocument()
    expect(station.api.kill).not.toHaveBeenCalled()
    emitir('menu', 'cerrar-panel')
    expect(aLaVista()).toEqual([`${SESSION_A}*`])
  })

  describe('repetir al lado', () => {
    const repetir = async () => {
      await act(async () => station.emit('menu', 'repetir-al-lado'))
    }
    const ESCRITO = { ...NUEVA, prefill: 'npm test' }

    it('deja el último comando escrito en un panel a la derecha, en la misma carpeta', async () => {
      abrir()
      station.api.ultimoComando.mockResolvedValue('npm test')
      await repetir()
      expect(station.api.ultimoComando).toHaveBeenCalledExactlyOnceWith(SESSION_A)
      expect(station.api.create).toHaveBeenCalledExactlyOnceWith(ESCRITO)
      emitir('sessions', [session(SESSION_A), nueva(SESSION_B)])
      expect(aLaVista()).toEqual([SESSION_A, `${SESSION_B}*`])
      // Nada se envía por el usuario.
      expect(station.api.input).not.toHaveBeenCalled()
    })

    it('sin sitio al lado, en una terminal nueva', async () => {
      abrir(400)
      station.api.ultimoComando.mockResolvedValue('npm test')
      await repetir()
      expect(station.api.create).toHaveBeenCalledExactlyOnceWith(ESCRITO)
      emitir('sessions', [session(SESSION_A), nueva(SESSION_B)])
      expect(aLaVista()).toEqual([`${SESSION_B}*`])
    })

    it('si no se sabe cuál fue, o no se pudo preguntar, lo dice y no abre nada', async () => {
      abrir()
      const barra = screen.getByRole('status', { name: 'Barra de estado' }).parentElement!
      await repetir()
      expect(barra).toHaveTextContent('no hay ningún comando que repetir')
      station.api.ultimoComando.mockRejectedValueOnce(new Error('sin respuesta'))
      await repetir()
      expect(screen.getByRole('alert')).toHaveTextContent('Repetir al lado: sin respuesta')
      emitir('status', 'disconnected')
      await repetir()
      expect(station.api.ultimoComando).toHaveBeenCalledTimes(2)
      expect(station.api.create).not.toHaveBeenCalled()
    })
  })

  it.each([
    ['un error del daemon', () => emitir('error', { message: 'sin cupo', code: 'X', retryable: false })],
    ['cinco segundos', () => vi.setSystemTime(Date.now() + 5_001)],
  ])('%s olvida la división pedida', (_caso, pasar) => {
    vi.useFakeTimers()
    abrir()
    emitir('menu', 'dividir-abajo')
    pasar()
    emitir('sessions', [session(SESSION_A), nueva(SESSION_B)])
    expect(aLaVista()).toEqual([`${SESSION_B}*`])
  })

  it('no divide si no cabe ni con un diálogo delante', () => {
    abrir(400)
    emitir('menu', 'dividir-derecha')
    expect(station.api.create).not.toHaveBeenCalled()
    emitir('menu', 'matar')
    emitir('menu', 'dividir-abajo')
    expect(station.api.create).not.toHaveBeenCalled()
  })

  it('la terminal que termina cierra su panel; la que muere lo conserva', () => {
    abrir()
    emitir('menu', 'dividir-derecha')
    emitir('sessions', [session(SESSION_A), nueva(SESSION_B)])
    emitir('sessions', [session(SESSION_A), nueva(SESSION_B, { alive: false, exitCode: 1 })])
    expect(aLaVista()).toEqual([SESSION_A, `${SESSION_B}*`])
    emitir('sessions', [session(SESSION_A)])
    expect(aLaVista()).toEqual([`${SESSION_A}*`])
  })

  it('al volver a abrir la ventana los paneles siguen como estaban', () => {
    abrir()
    emitir('menu', 'dividir-derecha')
    emitir('sessions', [session(SESSION_A), nueva(SESSION_B)])
    emitir('menu', 'foco-izquierda')
    cleanup()
    render(<App />)
    emitir('sessions', [session(SESSION_A), nueva(SESSION_B), session(SESSION_C)])
    expect(aLaVista()).toEqual([`${SESSION_A}*`, SESSION_B])
  })

  it('⇧⌘↵ amplía el panel con foco y lo devuelve sin remontar nada', () => {
    abrir()
    emitir('menu', 'ampliar-panel')
    expect(aLaVista()).toEqual([`${SESSION_A}*`])
    emitir('menu', 'dividir-derecha')
    emitir('sessions', [session(SESSION_A), nueva(SESSION_B)])
    const nodos = [vista(SESSION_A), vista(SESSION_B)]

    emitir('menu', 'ampliar-panel')
    expect(aLaVista()).toEqual([`${SESSION_B}*`])
    expect(vista(SESSION_B).parentElement).toHaveStyle({ width: '100%' })
    expect(screen.queryByRole('separator', { name: /tamaño de los paneles/ })).toBeNull()
    // La tapada no está a la vista: sus avisos suenan.
    expect(station.api.visibles).toHaveBeenLastCalledWith([SESSION_B])

    emitir('menu', 'ampliar-panel')
    expect(aLaVista()).toEqual([SESSION_A, `${SESSION_B}*`])
    emitir('menu', 'ampliar-panel')
    emitir('menu', 'foco-izquierda')
    expect(aLaVista()).toEqual([`${SESSION_A}*`, SESSION_B])
    expect([vista(SESSION_A), vista(SESSION_B)]).toEqual(nodos)
    expect(vista(SESSION_A)).toBe(nodos[0])
    expect(vista(SESSION_B)).toBe(nodos[1])
  })

  describe('⌃Tab', () => {
    const volver = () => fireEvent.keyDown(document.body, { key: 'Tab', ctrlKey: true })

    it('alterna con la última que tuvo el foco, se llegara a ella como se llegara', () => {
      abrir()
      volver()
      expect(aLaVista()).toEqual([`${SESSION_A}*`])
      emitir('sessions', [session(SESSION_A), nueva(SESSION_B), nueva(SESSION_C)])
      emitir('menu', 'sesion-1')
      emitir('menu', `ir-terminal:${SESSION_C}`)
      volver()
      expect(aLaVista()).toEqual([`${SESSION_A}*`])
      volver()
      expect(aLaVista()).toEqual([`${SESSION_C}*`])
      emitir('atencion', [atencion({ id: SESSION_B })])
      emitir('menu', 'mesa')
      volver()
      expect(aLaVista()).toEqual([`${SESSION_C}*`])
      // La anterior ya no existe: cuenta la que hubo antes.
      emitir('sessions', [session(SESSION_A), nueva(SESSION_C)])
      volver()
      expect(aLaVista()).toEqual([`${SESSION_A}*`])
    })

    it('si está en otro panel mueve el foco, y dos pulsaciones seguidas vuelven', () => {
      abrir()
      emitir('menu', 'dividir-derecha')
      emitir('sessions', [session(SESSION_A), nueva(SESSION_B)])
      volver()
      expect(aLaVista()).toEqual([`${SESSION_A}*`, SESSION_B])
      act(() => {
        for (let i = 0; i < 2; i++) station.emit('menu', 'terminal-anterior')
      })
      expect(aLaVista()).toEqual([`${SESSION_A}*`, SESSION_B])
    })

    it('sobre un diálogo no hace nada', () => {
      abrir()
      emitir('sessions', [session(SESSION_A), nueva(SESSION_B)])
      expect(aLaVista()).toEqual([`${SESSION_B}*`])
      anotarTecleado(SESSION_B, 'x')
      emitir('menu', 'matar')
      volver()
      expect(aLaVista()).toEqual([`${SESSION_B}*`])
    })
  })

  describe('pulsaciones más rápidas que el daemon', () => {
    const SESSION_D = '4444444444444444'
    const anchos = (...ids: string[]) => ids.map((id) => vista(id).parentElement!.style.width)

    it('⌘D ⌘D deja tres paneles, como si se hubiera esperado entre las dos', () => {
      abrir()
      emitir('menu', 'dividir-derecha')
      emitir('menu', 'dividir-derecha')
      emitir('sessions', [session(SESSION_A), nueva(SESSION_B)])
      emitir('sessions', [session(SESSION_A), nueva(SESSION_B), nueva(SESSION_C)])
      expect(aLaVista()).toEqual([SESSION_A, SESSION_B, `${SESSION_C}*`])
      expect(anchos(SESSION_A, SESSION_B, SESSION_C)).toEqual(['50%', '25%', '25%'])
    })

    it('no pide más paneles de los que caben, contando los que vienen de camino', () => {
      abrir(1000)
      // 1000 → 500 → 250; el siguiente quedaría en 125.
      for (let i = 0; i < 4; i++) emitir('menu', 'dividir-derecha')
      expect(station.api.create).toHaveBeenCalledTimes(2)
      emitir('sessions', [session(SESSION_A), nueva(SESSION_B), nueva(SESSION_C)])
      expect(aLaVista()).toHaveLength(3)
      for (let i = 0; i < 3; i++) emitir('menu', 'dividir-abajo')
      expect(station.api.create).toHaveBeenCalledTimes(3)
    })

    it.each([
      // ⌘T ocupa el panel que acaba de abrir ⌘D.
      [
        ['dividir-derecha', 'nueva-terminal'],
        [SESSION_A, `${SESSION_C}*`],
      ],
      // ⌘D divide el panel que acaba de ocupar ⌘T.
      [
        ['nueva-terminal', 'dividir-derecha'],
        [SESSION_B, `${SESSION_C}*`],
      ],
    ])('%j acaba igual que haciéndolo despacio', (acciones, esperado) => {
      abrir()
      for (const accion of acciones) emitir('menu', accion)
      emitir('sessions', [session(SESSION_A), nueva(SESSION_B), nueva(SESSION_C)])
      expect(aLaVista()).toEqual(esperado)
    })

    it('si el foco cambió mientras tanto, la nueva divide el panel donde se pidió', () => {
      abrir()
      emitir('menu', 'dividir-derecha')
      emitir('sessions', [session(SESSION_A), nueva(SESSION_B)])
      emitir('menu', 'dividir-derecha')
      emitir('menu', 'foco-izquierda')
      emitir('sessions', [session(SESSION_A), nueva(SESSION_B), nueva(SESSION_C)])
      expect(anchos(SESSION_A, SESSION_B, SESSION_C)).toEqual(['50%', '25%', '25%'])
    })

    it('si muere la que se dividía, la nueva no echa a la de al lado', () => {
      abrir()
      emitir('menu', 'dividir-derecha')
      emitir('sessions', [session(SESSION_A), nueva(SESSION_B)])
      emitir('menu', 'dividir-derecha')
      emitir('sessions', [session(SESSION_A)])
      emitir('sessions', [session(SESSION_A), nueva(SESSION_C)])
      expect(aLaVista()).toEqual([SESSION_A, `${SESSION_C}*`])
      // También si la baja y la nueva llegan en la misma lista.
      emitir('menu', 'dividir-derecha')
      emitir('sessions', [session(SESSION_A), nueva(SESSION_D)])
      expect(aLaVista()).toEqual([SESSION_A, `${SESSION_D}*`])
    })
  })
})

describe('proyectos', () => {
  const GOBIA: ProyectoConfig = {
    id: 'gobia',
    nombre: 'Gobia',
    carpeta: '~/gobia',
    procesos: [
      { id: 'agente', nombre: 'Claude', comando: null, agente: 'claude', soloLectura: false },
      { id: 'dev', nombre: 'dev', comando: 'pnpm dev', agente: null, soloLectura: false },
      { id: 'log', nombre: 'runner', comando: 'tail -F x.log', agente: null, soloLectura: true },
    ],
    bucles: [
      {
        id: 'verde',
        nombre: 'Pruebas en verde',
        agente: 'claude',
        encargo: 'Arregla.',
        verificar: 'pnpm test',
        vueltas: 5,
        minutosAgente: 45,
        minutosVerificar: 15,
      },
    ],
  }
  const cwd = '/Users/test/gobia'
  const enCurso = { cols: 80, rows: 24, cwd }
  const deGobia = (id: string, command: string) => session(id, { cwd, liveCwd: cwd, command })
  const configurar = (cambios: Partial<Config> = {}) =>
    emitir('config', { ...CONFIG_POR_DEFECTO, proyectos: [GOBIA], ...cambios })
  const abrir = (...otras: SessionInfo[]) => {
    render(<App />)
    const lienzo = document.querySelector('.lienzo')!
    Object.defineProperties(lienzo, { clientWidth: { value: 1200, configurable: true }, clientHeight: { value: 800 } })
    configurar()
    emitir('atencion', [])
    emitir('sessions', [session(SESSION_A), ...otras])
  }
  /** ⌘P, entra en Gobia y ejecuta la fila. */
  const elegir = async (nombre: RegExp, tecla: Partial<KeyboardEvent> = {}) => {
    emitir('menu', 'proyectos')
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
    fireEvent.mouseMove(screen.getByRole('option', { name: nombre }))
    await act(async () => fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter', ...tecla }))
  }

  it('abre un proceso en su carpeta con la línea corta, informe o no el daemon', async () => {
    abrir()
    await elegir(/^Claude/)
    const linea = 'claude'
    expect(station.api.create).toHaveBeenLastCalledWith({ ...enCurso, command: linea })
    emitir('sessions', [session(SESSION_A), deGobia(SESSION_B, linea)])
    expect(aLaVista()).toEqual([`${SESSION_B}*`])
    expect(document.querySelector('.cabecera-panel')).toHaveTextContent('Gobia · Claude')

    emitir('atencion', null)
    emitir('sessions', [session(SESSION_A)])
    await elegir(/^Claude/)
    expect(station.api.create).toHaveBeenLastCalledWith({ ...enCurso, command: 'claude' })
  })

  const terminado = (id: string) => atencion({ id, state: 'done', source: 'mark', reason: 'command', exitCode: 1 })

  it('si sigue corriendo lo enfoca', async () => {
    abrir(deGobia(SESSION_B, 'pnpm dev'))
    emitir('atencion', [atencion({ id: SESSION_B, state: 'busy', source: 'mark' })])
    await elegir(/^dev/)
    expect(aLaVista()).toEqual([`${SESSION_B}*`])
    expect(station.api.create).not.toHaveBeenCalled()
  })

  it.each([
    // El usuario siguió usando esa terminal: ahí el comando correría en otra carpeta.
    ['tras un cd', { liveCwd: '/tmp/otra' }],
    // El fin se dice con OSC 133, que puede escribir un host remoto: ahí puede haber un programa vivo.
    ['según una marca de fin que pudo falsificar su salida', { title: 'ssh sigue vivo' }],
  ])('si terminó, %s, abre otra terminal y no escribe en la suya', async (_caso, cambios) => {
    const vieja = { ...deGobia(SESSION_B, 'pnpm dev'), ...cambios }
    abrir(vieja)
    emitir('atencion', [terminado(SESSION_B)])
    await elegir(/^dev.*terminó/)
    expect(station.api.create).toHaveBeenCalledExactlyOnceWith({ ...enCurso, command: 'pnpm dev' })
    expect(station.api.input).not.toHaveBeenCalled()
    expect(station.api.kill).not.toHaveBeenCalled()

    // La vieja se queda, y desde ahora el proceso es la nueva.
    emitir('sessions', [session(SESSION_A), vieja, deGobia(SESSION_C, 'pnpm dev')])
    expect(aLaVista()).toEqual([`${SESSION_C}*`])
    emitir('menu', 'sesion-1')
    await elegir(/^dev.*abierto/)
    expect(aLaVista()).toEqual([`${SESSION_C}*`])
    expect(station.api.create).toHaveBeenCalledOnce()
  })

  it('⌘↵ lo abre en un panel a la derecha; «Abrir todo», solo los que faltan', async () => {
    abrir()
    await elegir(/^dev/, { metaKey: true })
    const dev = deGobia(SESSION_B, 'pnpm dev')
    emitir('sessions', [session(SESSION_A), dev])
    expect(aLaVista()).toEqual([SESSION_A, `${SESSION_B}*`])
    station.api.create.mockClear()
    await elegir(/^Abrir todo/)
    expect(station.api.create.mock.calls.map(([opciones]) => opciones.command)).toEqual(['claude', 'tail -F x.log'])
  })

  describe('informe de arranque', () => {
    const encargos = () => station.api.create.mock.calls.map(([{ command, arranque }]) => [command, arranque])
    const barra = () => screen.getByRole('status', { name: 'Barra de estado' })

    it('desde ⌘P el agente nace con su encargo; con ⌥↵, sin él; lo demás, nunca', async () => {
      abrir()
      configurar({ arranque: 'Lee {proyecto}.md en {carpeta}.' })
      await elegir(/^Claude, claude · con informe/)
      const encargo = 'Lee gobia.md en /Users/test/gobia.'
      expect(station.api.create).toHaveBeenLastCalledWith({ ...enCurso, command: 'claude', arranque: encargo })
      await elegir(/^Claude/, { altKey: true })
      expect(station.api.create).toHaveBeenLastCalledWith({ ...enCurso, command: 'claude' })
      await elegir(/^Terminal en la carpeta/)
      expect(station.api.create).toHaveBeenLastCalledWith({ ...enCurso, command: null })
      station.api.create.mockClear()
      await elegir(/^Abrir todo/)
      expect(encargos()).toEqual([
        ['claude', encargo],
        ['pnpm dev', undefined],
        ['tail -F x.log', undefined],
      ])
      emitir('menu', 'agentes')
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
      expect(encargos().at(-1)).toEqual(['claude', undefined])
      expect(barra()).not.toHaveTextContent('informe')
    })

    it('uno ya abierto se enfoca sin otro encargo; si terminó, el nuevo sí lo lleva', async () => {
      abrir(deGobia(SESSION_B, 'claude'))
      configurar({ arranque: 'Lee.' })
      await elegir(/^Claude/)
      expect(aLaVista()).toEqual([`${SESSION_B}*`])
      expect(station.api.create).not.toHaveBeenCalled()
      emitir('atencion', [terminado(SESSION_B)])
      await elegir(/^Claude.*terminó/)
      expect(encargos()).toEqual([['claude', 'Lee.']])
    })

    it.each([
      ['no cabe', 'é'.repeat(2_049), true, 'su texto de arranque pasa de 4.096 bytes'],
      ['el daemon es anterior', 'Lee.', false, 'falta terminar la actualización de fi'],
    ])('si %s, abre sin informe y lo dice en la barra', async (_caso, arranque, admite, motivo) => {
      station.api.admiteArranque.mockResolvedValue(admite)
      abrir()
      configurar({ arranque })
      await elegir(admite ? /^Claude, claude$/ : /^Claude/)
      expect(encargos()).toEqual([['claude', undefined]])
      expect(barra()).toHaveTextContent(`Gobia se abrió sin informe: ${motivo}.`)
    })
  })

  it('dice que la carpeta no existe y no crea nada', async () => {
    abrir()
    station.api.carpetasQueExisten.mockResolvedValue([])
    await elegir(/^dev/)
    expect(screen.getByRole('alert')).toHaveTextContent('Proyectos: La carpeta ~/gobia no existe.')
    expect(station.api.create).not.toHaveBeenCalled()
  })

  it('el proceso de solo lectura no recibe teclas, y la barra lo dice', () => {
    abrir(deGobia(SESSION_B, 'tail -F x.log'))
    emitir('menu', 'sesion-1')
    emitir('menu', `ir-terminal:${SESSION_B}`)
    expect(vista(SESSION_B)).toHaveAttribute('data-solo-lectura', 'true')
    expect(vista(SESSION_A)).toHaveAttribute('data-solo-lectura', 'false')
    expect(screen.getByRole('status', { name: 'Barra de estado' })).toHaveTextContent('solo lectura')
  })

  it('⌘J con ⌘↵ abre el agente en un panel al lado y, si no cabe otro, en el del foco', () => {
    abrir()
    const enA = { cwd: '/tmp/project-1', liveCwd: '/tmp/project-1', command: 'claude' }
    const alLado = () => {
      emitir('menu', 'agentes')
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter', metaKey: true })
    }
    alLado()
    emitir('sessions', [session(SESSION_A), session(SESSION_B, enA)])
    expect(aLaVista()).toEqual([SESSION_A, `${SESSION_B}*`])
    Object.defineProperty(document.querySelector('.lienzo'), 'clientWidth', { value: 100 })
    alLado()
    emitir('sessions', [session(SESSION_A), session(SESSION_B, enA), session(SESSION_C, enA)])
    expect(aLaVista()).toEqual([SESSION_A, `${SESSION_C}*`])
    expect(station.api.input).not.toHaveBeenCalled()
  })

  it('muestra lo que se descartó de la configuración hasta que se corrige', () => {
    abrir()
    configurar({ avisos: ['Proyecto 1: falta «id».', 'Proyecto 2: el id ya existe.'] })
    const barra = screen.getByRole('status', { name: 'Barra de estado' })
    expect(barra).toHaveTextContent('config.json: Proyecto 1: falta «id» · 1 más')
    expect(screen.queryByRole('alert')).toBeNull()
    // Lo quita la siguiente acción; la lista completa sigue a mano.
    emitir('menu', 'fuente-mas')
    expect(barra).not.toHaveTextContent('Proyecto 1')
    fireEvent.click(within(barra).getByRole('button', { name: '2 avisos' }))
    expect(screen.getByRole('alert')).toHaveTextContent('config.json: Proyecto 1: falta «id» · Proyecto 2: el id')
    configurar()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(within(barra).queryByRole('button', { name: '2 avisos' })).toBeNull()
  })

  it('un bucle se confirma antes de arrancar; si sigue corriendo se enfoca, y si acabó va otro', async () => {
    const linea = 'fi-bucle gobia/verde'
    abrir(deGobia(SESSION_B, 'pnpm dev'))
    emitir('menu', `ir-terminal:${SESSION_B}`)
    /** ⌘P, el proyecto y su bucle. */
    const enElBucle = () => {
      emitir('menu', 'proyectos')
      fireEvent.click(screen.getByRole('option', { name: /^Gobia/ }))
      fireEvent.click(screen.getByRole('option', { name: /^Bucle: / }))
    }
    const iniciar = async () => {
      enElBucle()
      expect(screen.getByRole('option', { name: 'Iniciar bucle' })).toBeInTheDocument()
      await act(async () => fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' }))
    }
    await iniciar()
    expect(station.api.create).toHaveBeenCalledExactlyOnceWith({ ...enCurso, command: linea })

    emitir('sessions', [session(SESSION_A), deGobia(SESSION_B, 'pnpm dev'), deGobia(SESSION_C, linea)])
    expect(document.querySelector('.cabecera-panel')).toHaveTextContent('Gobia · bucle Pruebas en verde')
    emitir('atencion', [atencion({ id: SESSION_C, state: 'busy' })])
    const barra = screen.getByRole('status', { name: 'Barra de estado' })
    expect(barra).toHaveTextContent(/^bucle·.*·trabaja$/)
    emitir('menu', `ir-terminal:${SESSION_B}`)
    await iniciar()
    expect(aLaVista()).toEqual([`${SESSION_C}*`])
    expect(station.api.create).toHaveBeenCalledOnce()

    emitir('atencion', [atencion({ id: SESSION_C, state: 'done', reason: 'loop-ok' })])
    expect(barra).not.toHaveTextContent('bucle')
    await iniciar()
    expect(station.api.create).toHaveBeenCalledTimes(2)
    expect(station.api.input).not.toHaveBeenCalled()

    // Sin señales del daemon no hay `fi-bucle` que lanzar.
    emitir('atencion', null)
    enElBucle()
    expect(screen.getByRole('option', { name: /Requiere reiniciar el daemon/ })).toHaveAttribute('aria-disabled')
  })
})
