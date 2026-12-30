// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionInfo } from '@estacion/protocol'

interface PropsVista {
  sessionId: string
  visible: boolean
  conFoco: boolean
  soloLectura: boolean
  retieneTeclas: (sesion: string) => boolean
}
const vista = vi.hoisted(() => ({ props: undefined as PropsVista | undefined }))
vi.mock('../src/renderer/TerminalView.js', () => ({
  TerminalView: (props: PropsVista) => {
    vista.props = props
    return (
      <div
        className="terminal-host"
        data-testid={props.sessionId}
        data-visible={props.visible}
        data-foco={props.conFoco}
        data-solo-lectura={props.soloLectura}
      />
    )
  },
}))

import { App } from '../src/renderer/App.js'
import { publicarAtencion } from '../src/renderer/atencion-store.js'
import { anotarLineaEnviada } from '../src/renderer/bloques-store.js'
import { CLAVE_ESPACIO, type EspacioGuardado, type TerminalGuardada } from '../src/renderer/espacio-guardado.js'
import { CONFIG_POR_DEFECTO, type ProyectoConfig } from '../src/shared/config-tipos.js'
import { atencion } from './helpers/atencion.js'
import { createStation, session } from './helpers/estacion-falsa.js'

const id = (letra: string) => letra.repeat(16)
const REF = '0b9c1c1e-3c1f-4b7e-9d55-1a2b3c4d5e6f'
const RESUME = `claude --resume ${REF}`

let station: ReturnType<typeof createStation>
const emitir = (canal: string, ...args: unknown[]) => act(() => station.emit(canal, ...args))
/** También deja correr la consulta de carpetas, que es asíncrona. */
const listar = (...sesiones: SessionInfo[]) => act(async () => station.emit('sessions', sesiones))
const guardado = () => JSON.parse(localStorage.getItem(CLAVE_ESPACIO)!) as EspacioGuardado
const nueva = (letra: string, cwd: string, cambios: Partial<SessionInfo> = {}) =>
  session(id(letra), { cwd, liveCwd: cwd, title: 'zsh', createdAt: letra.charCodeAt(0), ...cambios })
const aLaVista = () =>
  [...document.querySelectorAll<HTMLElement>('[data-visible="true"]')].map(
    ({ dataset }) => `${dataset.testid![0]}${dataset.foco === 'true' ? '*' : ''}`,
  )
const guardar = (terminales: Array<Partial<TerminalGuardada>>, cambios: Partial<EspacioGuardado> = {}) =>
  localStorage.setItem(
    CLAVE_ESPACIO,
    JSON.stringify({
      v: 1,
      guardado: Date.now(),
      terminales: terminales.map((t, i) => ({ id: `v${i}`, carpeta: '/p', nombre: null, prefill: null, ...t })),
      disposicion: { raiz: null, foco: null },
      ...cambios,
    }),
  )
const abrir = () => {
  render(<App />)
  emitir('atencion', [])
}

beforeEach(() => {
  vi.useFakeTimers()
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

describe('reabrir tras reiniciar', () => {
  it('vuelve a crear cada terminal en su carpeta, con el comando escrito, su nombre y sus paneles', async () => {
    const hoja = (n: string, sesion: string) => ({ tipo: 'hoja', id: n, sesion }) as const
    guardar(
      [
        { carpeta: '/p', prefill: 'claude --continue' },
        { carpeta: '/q', nombre: 'pruebas' },
        { carpeta: '/p', prefill: 'pnpm dev' },
        { carpeta: '/ya-no', prefill: 'ls -la' },
      ],
      {
        disposicion: {
          raiz: { tipo: 'division', id: 'd', eje: 'fila', proporcion: 0.3, a: hoja('h1', 'v2'), b: hoja('h2', 'v1') },
          foco: 'h2',
        },
      },
    )
    station.api.carpetasQueExisten.mockResolvedValue(['/p', '/q'])
    abrir()
    await listar()
    const base = { command: null, cols: 80, rows: 24 }
    expect(station.api.create.mock.calls.map(([opciones]) => opciones)).toEqual([
      { ...base, cwd: '/p', prefill: 'claude --continue' },
      { ...base, cwd: '/q' },
      { ...base, cwd: '/p', prefill: 'pnpm dev' },
      { ...base, cwd: '/Users/test', prefill: 'ls -la' },
    ])

    // Llegan de una en una; hasta tenerlas todas no se enseña ninguna.
    const [a, b, c, d] = [nueva('a', '/p'), nueva('b', '/q'), nueva('c', '/p'), nueva('d', '/Users/test')]
    await listar(a)
    await listar(a, b, c)
    expect(aLaVista()).toEqual([])
    await listar(a, b, c, d)
    expect(aLaVista()).toEqual(['b*', 'c'])
    expect(screen.getByTestId(id('c')).parentElement).toHaveStyle({ width: '30%' })
    expect(station.api.rename).toHaveBeenCalledExactlyOnceWith(id('b'), 'pruebas')
    expect(screen.getByText(/^4 reabiertas/)).toHaveTextContent(
      '4 reabiertas · ↵ ejecuta lo escrito · 1 carpeta ya no existe',
    )
    expect(station.api.input).not.toHaveBeenCalled()
    // Va en la barra de estado y se retira solo.
    expect(screen.getByText(/^4 reabierta/).closest('.barra-estado')).not.toBeNull()
    act(() => void vi.advanceTimersByTime(8_000))
    expect(screen.queryByText(/^4 reabierta/)).toBeNull()
  })

  it('una carpeta que no responde cuenta como si no existiera: no detiene la reapertura', async () => {
    guardar([{ carpeta: '/red', prefill: 'pnpm dev' }, { carpeta: '/p' }])
    station.api.carpetasQueExisten.mockImplementation((rutas: string[]) =>
      rutas.includes('/red') ? new Promise<string[]>(() => undefined) : Promise.resolve(rutas),
    )
    abrir()
    await listar()
    expect(station.api.create).not.toHaveBeenCalled()
    await act(async () => void (await vi.advanceTimersByTimeAsync(2_000)))
    expect(station.api.create.mock.calls.map(([{ cwd }]) => cwd)).toEqual(['/Users/test', '/p'])
    await listar(nueva('a', '/Users/test'), nueva('b', '/p'))
    expect(screen.getByText(/^2 reabiertas/)).toHaveTextContent('1 carpeta ya no existe')
    act(() => void vi.advanceTimersByTime(1_000))
    expect(guardado().terminales).toHaveLength(2)
  })

  it('un segundo reinicio conserva lo que seguía sin enviar y olvida lo que se envió', async () => {
    guardar([{ prefill: 'claude --continue' }, { prefill: 'pnpm dev' }])
    abrir()
    await listar()
    await listar(nueva('a', '/p'), nueva('b', '/p'))
    act(() => anotarLineaEnviada(id('b')))
    act(() => void vi.advanceTimersByTime(1_000))
    const escritos = () => guardado().terminales.map((t) => [t.id[0], t.prefill])
    expect(escritos()).toEqual([
      ['a', 'claude --continue'],
      ['b', null],
    ])
    // También si entre medias solo se cerró y se abrió la ventana.
    cleanup()
    // La ventana nueva no recuerda nada de la anterior.
    anotarLineaEnviada(id('a'))
    abrir()
    await listar(nueva('a', '/p'), nueva('b', '/p'))
    act(() => void vi.advanceTimersByTime(1_000))
    expect(escritos()).toEqual([
      ['a', 'claude --continue'],
      ['b', null],
    ])
  })

  it('si alguna no llega sigue con las demás, y dice cuántas pasaban del máximo', async () => {
    guardar(Array.from({ length: 18 }, () => ({})))
    abrir()
    await listar()
    expect(station.api.create).toHaveBeenCalledTimes(16)
    await listar(nueva('a', '/p'))
    act(() => void vi.advanceTimersByTime(10_000))
    expect(aLaVista()).toEqual(['a*'])
    expect(screen.getByText(/^1 reabierta/)).toHaveTextContent('1 reabierta · 2 sin reabrir (máx. 16)')
  })

  it('con sesiones vivas, o sin nada válido guardado, arranca como siempre', async () => {
    guardar([{ prefill: 'pnpm dev' }])
    abrir()
    await listar(nueva('a', '/p'))
    expect(station.api.create).not.toHaveBeenCalled()
    cleanup()
    guardar([{}], { guardado: Date.now() - 15 * 86_400_000 })
    abrir()
    await listar()
    expect(station.api.create).toHaveBeenCalledExactlyOnceWith({
      cwd: '/Users/test',
      command: null,
      cols: 80,
      rows: 24,
      encabezado: true,
    })
  })

  it('hasta que el daemon escribe la línea, las teclas no llegan ni cuentan como cambios', async () => {
    vi.setSystemTime(10_000)
    guardar([{ prefill: 'claude --continue', reanuda: true, agente: 'claude' }, {}], { guardado: 10_000 })
    abrir()
    await listar()
    await listar(nueva('a', '/p', { createdAt: 10_000 }), nueva('b', '/p', { createdAt: 10_000 }))
    const retiene = (letra: string) => vista.props!.retieneTeclas(id(letra))
    expect([retiene('a'), retiene('b'), retiene('c')]).toEqual([true, false, false])
    teclear('a', 'x')
    emitir('menu', 'pegar')
    enPrompt('a', 'b')
    expect(retiene('a')).toBe(false)
    emitir('menu', 'paleta')
    expect(screen.getByRole('option', { name: 'Reanudar agentes (1)…' })).toBeInTheDocument()

    // Sin marcas del shell, el daemon la escribe a los 3 s.
    emitir('atencion', [])
    expect(retiene('a')).toBe(true)
    vi.setSystemTime(14_000)
    expect(retiene('a')).toBe(false)
  })

  it('si muere el daemon con la app abierta, recupera la conversación sin escribirla: el usuario puede estar tecleando', async () => {
    abrir()
    const s = nueva('a', '/p', { command: 'claude' })
    await listar(s)
    emitir('atencion', [
      atencion({ id: s.id, state: 'done', reason: 'turn', agentSession: { ref: REF, configDir: null } }),
    ])
    act(() => void vi.advanceTimersByTime(1_000))
    emitir('status', 'disconnected')
    emitir('atencion', null)
    act(() => void vi.advanceTimersByTime(30_000))
    emitir('atencion', [])
    emitir('status', 'connected')
    await listar()
    expect(station.api.create).toHaveBeenCalledExactlyOnceWith({ cwd: '/p', command: null, cols: 80, rows: 24 })
    await listar(nueva('b', '/p'))
    expect(aLaVista()).toEqual(['b*'])
    expect(screen.getByText(/^1 reabierta/)).toHaveTextContent('1 reabierta · ⌘K, reanudar agentes')
    expect(vista.props!.retieneTeclas(id('b'))).toBe(false)
    // Lo que se estaba tecleando cae en el shell nuevo; al confirmar, se borra y se retoma.
    teclear('b', 'x')
    enPrompt('b')
    expect(station.api.input).not.toHaveBeenCalled()
    emitir('menu', 'paleta')
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'reanudar agentes' } })
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
    expect(station.api.input).toHaveBeenCalledExactlyOnceWith(id('b'), `\x15${RESUME}\r`)
    emitir('atencion', [atencion({ id: id('b'), state: 'busy', source: 'mark' })])
    expect(screen.getByRole('status', { name: 'Barra de estado' })).toHaveTextContent(/^claude/)
    act(() => void vi.advanceTimersByTime(1_000))
    expect(guardado().terminales).toMatchObject([{ id: id('b'), reanuda: true, agente: 'claude' }])
  })

  it('la terminal que cierra el usuario no vuelve; las que mueren al apagar, sí', async () => {
    abrir()
    await listar(nueva('a', '/p'), nueva('b', '/q'))
    act(() => void vi.advanceTimersByTime(1_000))
    station.api.kill.mockResolvedValue(undefined)
    emitir('menu', 'matar')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Terminar proceso' })))
    await listar(nueva('b', '/q'))
    emitir('menu', 'congelar-espacio')
    await listar()
    act(() => void vi.advanceTimersByTime(20_000))
    expect(guardado().terminales.map((t) => t.id)).toEqual([id('b')])
    // El apagado se canceló: vuelve a contar lo que hay.
    await listar(nueva('c', '/p'))
    act(() => void vi.advanceTimersByTime(60_000))
    expect(guardado().terminales.map((t) => t.id)).toEqual([id('c')])
  })
})

describe('«Reanudar agente»', () => {
  const elegir = () => {
    emitir('menu', 'paleta')
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'reanudar' } })
    const fila = screen.getByRole('option', { name: 'Reanudar agente' })
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
    return fila
  }

  it('vuelve a escribir el comando sin Enter, también con un daemon que no admite prefill', async () => {
    guardar([{ prefill: RESUME }])
    render(<App />)
    emitir('atencion', null)
    await listar()
    expect(station.api.create.mock.calls[0]![0]).not.toHaveProperty('prefill')
    await listar(nueva('a', '/p'))
    expect(screen.getByText(/^1 reabierta/)).toHaveTextContent('⌘K, reanudar agente')
    elegir()
    expect(station.api.input).toHaveBeenCalledExactlyOnceWith(id('a'), `\x15${RESUME}`)
  })

  it('no ofrece nada en una terminal que no se reabrió', async () => {
    abrir()
    await listar(nueva('a', '/p'))
    emitir('menu', 'paleta')
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'reanudar' } })
    expect(screen.queryByRole('option')).toBeNull()
  })
})

/** Lo que publica el daemon cuando la terminal llega a su prompt. */
const enPrompt = (...letras: string[]) =>
  emitir(
    'atencion',
    letras.map((letra) => atencion({ id: id(letra), state: 'idle', source: 'mark' })),
  )
const teclear = (letra: string, key: string, resto: object = {}) =>
  fireEvent.keyDown(screen.getByTestId(id(letra)), { key, ...resto })
/** Enter en la terminal: lo que hace `TerminalView` al enviarlo. */
const enter = (letra: string) => {
  teclear(letra, 'Enter')
  act(() => anotarLineaEnviada(id(letra)))
}

describe('identidad tras reabrir', () => {
  const GOBIA: ProyectoConfig = {
    id: 'gobia',
    nombre: 'Gobia',
    carpeta: '/p',
    procesos: [
      { id: 'dev', nombre: 'dev', comando: 'pnpm dev', agente: null, soloLectura: false },
      { id: 'log', nombre: 'runner', comando: 'tail -F x.log', agente: null, soloLectura: true },
    ],
    bucles: [
      {
        id: 'verde',
        nombre: 'Pruebas',
        agente: 'claude',
        encargo: 'x',
        verificar: 'pnpm test',
        vueltas: 5,
        minutosAgente: 45,
        minutosVerificar: 15,
      },
    ],
  }
  const origen = (command: string) => ({ cwd: '/p', command })
  const reabrir = async (...terminales: Array<Partial<TerminalGuardada>>) => {
    guardar(terminales)
    abrir()
    emitir('config', { ...CONFIG_POR_DEFECTO, proyectos: [GOBIA] })
    await listar()
    const nuevas = terminales.map((_, i) => nueva('abc'[i]!, '/p'))
    await listar(...nuevas)
    enPrompt(...terminales.map((_, i) => 'abc'[i]!))
    station.api.create.mockClear()
    return nuevas
  }
  const titulo = () => document.querySelector('.cabecera-titulo')!.textContent
  /** Las filas de Gobia en ⌘P. */
  const enProyecto = () => {
    emitir('menu', 'proyectos')
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
    return screen.getAllByRole('option').map((fila) => fila.getAttribute('aria-label'))
  }
  const elegir = async (nombre: RegExp) => {
    fireEvent.mouseMove(screen.getByRole('option', { name: nombre }))
    await act(async () => fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' }))
  }
  const DEV = { prefill: 'pnpm dev', origen: origen('pnpm dev') }

  it('conserva el nombre; ⌘P la enfoca sin decir que corre, y tras el Enter sigue siendo la misma', async () => {
    const nuevas = await reabrir(DEV, {})
    expect(titulo()).toBe('Gobia · dev')
    emitir('menu', 'sesion-2')
    expect(enProyecto()[0]).toBe('dev, sin enviar')
    await elegir(/^dev/)
    expect(aLaVista()).toEqual(['a*'])

    enter('a')
    emitir('atencion', [atencion({ id: id('a'), state: 'busy', source: 'mark' })])
    expect(titulo()).toBe('Gobia · dev')
    expect(enProyecto()[0]).toBe('dev, abierto')
    // Ni un segundo `dev`, ni un segundo reinicio que lo olvide.
    await elegir(/^dev/)
    expect(station.api.create).not.toHaveBeenCalled()
    act(() => void vi.advanceTimersByTime(1_000))
    expect(guardado().terminales[0]).toMatchObject(DEV)

    // Tampoco lo olvida cerrar y abrir la ventana.
    cleanup()
    abrir()
    emitir('config', { ...CONFIG_POR_DEFECTO, proyectos: [GOBIA] })
    await listar(...nuevas)
    expect(titulo()).toBe('Gobia · dev')
    expect(station.api.input).not.toHaveBeenCalled()
  })

  it.each([
    ['cambió la línea antes de enviarla', () => (teclear('a', 'x'), enter('a'))],
    ['la pegó', () => (fireEvent.paste(screen.getByTestId(id('a'))), enter('a'))],
    ['la pegó con el menú', () => (emitir('menu', 'pegar'), enter('a'))],
    // El daemon solo escribe la línea al ver el prompt: ese Enter fue a otra parte.
    ['pulsó Enter antes del prompt', () => (vi.setSystemTime(1_000), emitir('atencion', []), enter('a'))],
  ])('deja de ser ese proceso si el usuario %s', async (_caso, hacer) => {
    await reabrir(DEV)
    hacer()
    expect(titulo()).not.toBe('Gobia · dev')
    expect(enProyecto()[0]).toBe('dev, pnpm dev')
  })

  it('sin marcas del shell, la línea está escrita pasados unos segundos', async () => {
    await reabrir(DEV)
    emitir('atencion', [atencion({ id: id('a'), state: 'unknown', source: 'none' })])
    // `createdAt` es de hace mucho.
    enter('a')
    expect(titulo()).toBe('Gobia · dev')
  })

  it('la de solo lectura admite el Enter que la arranca y después ya no recibe teclas', async () => {
    await reabrir({ prefill: 'tail -F x.log', origen: origen('tail -F x.log') })
    expect(screen.getByTestId(id('a'))).toHaveAttribute('data-solo-lectura', 'false')
    enter('a')
    expect(screen.getByTestId(id('a'))).toHaveAttribute('data-solo-lectura', 'true')
  })

  it('un bucle o un proceso ya terminado conservan el nombre, pero ⌘P no los da por abiertos', async () => {
    const bucle = '"$FI_BUCLE" gobia/verde'
    await reabrir({ origen: origen(bucle) }, { origen: origen('pnpm dev') })
    expect(titulo()).toBe('Gobia · bucle Pruebas')
    expect(enProyecto()).toEqual([
      'dev, pnpm dev',
      'runner, tail -F x.log',
      'Terminal en la carpeta',
      'Bucle: Pruebas, pnpm test',
      'Abrir todo, abre 2 terminales',
    ])
    await elegir(/^dev/)
    expect(station.api.create).toHaveBeenCalledExactlyOnceWith({ ...origen('pnpm dev'), cols: 80, rows: 24 })
    // Con otra cosa enviada en ella ya no es aquel bucle.
    enter('a')
    expect(titulo()).not.toContain('bucle')
  })

  it('tras el Enter la barra nombra al agente, y otro reinicio lo vuelve a reanudar', async () => {
    await reabrir({ prefill: 'codex resume --last', reanuda: true, agente: 'codex' })
    const barra = () => screen.getByRole('status', { name: 'Barra de estado' })
    expect(barra()).not.toHaveTextContent('codex')
    enter('a')
    emitir('atencion', [atencion({ id: id('a'), state: 'busy', source: 'mark' })])
    expect(barra()).toHaveTextContent(/^codex/)
    act(() => void vi.advanceTimersByTime(1_000))
    expect(guardado().terminales[0]).toMatchObject({
      prefill: expect.stringMatching(/^codex resume --last/),
      reanuda: true,
      agente: 'codex',
    })
  })
})

it('dos Codex en una carpeta se guardan con el selector de conversaciones', async () => {
  abrir()
  await listar(...['a', 'b'].map((letra) => nueva(letra, '/p', { command: 'codex' })))
  act(() => void vi.advanceTimersByTime(1_000))
  expect(guardado().terminales).toMatchObject([
    { prefill: 'codex resume', reanuda: false },
    { prefill: 'codex resume', reanuda: false },
  ])
})

describe('«Reanudar agentes»', () => {
  const agente = (n: number) => ({ prefill: `claude --resume ${n}`, reanuda: true, agente: 'claude' })
  const enPaleta = () => {
    emitir('menu', 'paleta')
    const fila = screen.queryByRole('option', { name: /^Reanudar agentes/ })
    return fila?.getAttribute('aria-label') ?? null
  }
  const confirmar = () => {
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'reanudar agentes' } })
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
    const datos = [...document.querySelectorAll('.paleta-datos dd')].map((dato) => dato.textContent)
    return { datos, si: () => fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' }) }
  }

  it('solo envía Enter donde sigue intacta la línea de un agente y el shell está en el prompt', async () => {
    guardar([
      agente(1),
      agente(2),
      { prefill: 'claude --continue', origen: { cwd: '/p', command: 'claude --continue' } }, // un proceso
      agente(4), // tecleada
      agente(5), // sin prompt a la vista
      agente(6), // ya enviada
      {},
    ])
    abrir()
    await listar()
    const letras = [...'abcdefg']
    await listar(...letras.map((letra) => nueva(letra, '/p')))
    enPrompt(...letras.filter((letra) => letra !== 'e'))
    emitir('menu', `ir-terminal:${id('d')}`)
    teclear('d', 'Backspace')
    act(() => anotarLineaEnviada(id('f')))
    station.api.attach.mockClear()

    expect(enPaleta()).toBe('Reanudar agentes (2)…')
    const { datos, si } = confirmar()
    expect(datos).toEqual(['claude --resume 1', 'claude --resume 2'])
    expect(station.api.input).not.toHaveBeenCalled()
    // Entre la lista y el Enter, una dejó de valer.
    act(() => anotarLineaEnviada(id('b')))
    si()
    expect(station.api.input).toHaveBeenCalledExactlyOnceWith(id('a'), '\r')
    expect(enPaleta()).toBeNull()
  })

  it('a la que nunca se ha visto la engancha para que le llegue, y la suelta', async () => {
    guardar([agente(1), agente(2)])
    abrir()
    await listar()
    await listar(nueva('a', '/p'), nueva('b', '/p'))
    enPrompt('a', 'b')
    enPaleta()
    confirmar().si()
    expect(station.api.input.mock.calls).toEqual([[id('a'), '\r']])
    expect(station.api.attach).toHaveBeenLastCalledWith(id('b'), 80, 24)
    emitir('attached', id('b'), '', 7)
    expect(station.api.attachedAck).toHaveBeenLastCalledWith(id('b'), 7)
    expect(station.api.input.mock.calls).toEqual([
      [id('a'), '\r'],
      [id('b'), '\r'],
    ])
    expect(station.api.detach).toHaveBeenLastCalledWith(id('b'))
    // Engancharse otra vez (una reconexión) no repite el Enter.
    emitir('attached', id('b'), '', 8)
    expect(station.api.input).toHaveBeenCalledTimes(2)
  })

  it('no la ofrece si no se sabe qué línea quedó en cada terminal', async () => {
    // Una de las dos de /p no llegó a abrirse.
    guardar([agente(1), { ...agente(2), carpeta: '/q' }, agente(3)])
    abrir()
    await listar()
    await listar(nueva('a', '/p'), nueva('b', '/q'))
    act(() => void vi.advanceTimersByTime(10_000))
    enPrompt('a', 'b')
    enPaleta()
    expect(confirmar().datos).toEqual(['claude --resume 2'])
    cleanup()

    // El usuario abrió otra en la misma carpeta mientras se reabrían.
    station.api.create.mockClear()
    guardar([{ ...agente(1), carpeta: '/Users/test' }])
    abrir()
    await listar()
    emitir('menu', 'nueva-terminal')
    await listar(nueva('c', '/Users/test'))
    enPrompt('c')
    expect(enPaleta()).toBeNull()
  })

  it('con un daemon que no escribe la línea no se ofrece', async () => {
    guardar([agente(1)])
    render(<App />)
    emitir('atencion', null)
    await listar()
    await listar(nueva('a', '/p'))
    expect(enPaleta()).toBeNull()
  })
})
