// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionAttention, Vistazo } from '@estacion/protocol'

vi.mock('../src/renderer/TerminalView.js', () => ({
  TerminalView: ({ sessionId }: { sessionId: string }) => <div data-testid={sessionId} className="terminal-host" />,
}))

import { App } from '../src/renderer/App.js'
import { publicarAtencion } from '../src/renderer/atencion-store.js'
import { Mesa, type AperturaMesa, type Borradores } from '../src/renderer/Mesa.js'
import { filasDeMesa, type FilaAjena } from '../src/renderer/filas-mesa.js'
import { atencion } from './helpers/atencion.js'
import { createStation, session, SESSION_A, SESSION_B, SESSION_C } from './helpers/estacion-falsa.js'
import { entradaBandeja, rutinaVista } from './helpers/rutinas.js'

let station: ReturnType<typeof createStation>
let vistazos: Record<string, Vistazo>
const vistazo = (cambios: Partial<Vistazo> = {}): Vistazo => ({
  type: 'peek',
  lineas: ['Listo.'],
  seq: 1,
  responde: true,
  ...cambios,
})
const emitir = (canal: string, ...args: unknown[]) => act(async () => station.emit(canal, ...args))
const pasan = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms))
const mesa = () => screen.queryByRole('dialog', { name: 'Mesa' })
const campo = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Mesa' })
const elegida = () => screen.getByRole('option', { selected: true })
const opciones = () => screen.queryAllByRole('option').map((opcion) => opcion.textContent)
const pie = () => document.querySelector('.mesa .franja-pie')!
const tecla = (key: string, resto: object = {}) => act(async () => void fireEvent.keyDown(campo(), { key, ...resto }))
const escribir = (value: string) => act(async () => void fireEvent.change(campo(), { target: { value } }))

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  publicarAtencion(null)
  station = createStation()
  vistazos = {}
  station.api.vistazo.mockImplementation(async (id) => vistazos[id] ?? vistazo())
  Object.defineProperty(window, 'estacion', { configurable: true, value: station.api })
  Element.prototype.scrollIntoView = vi.fn()
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  })
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute('open')
  })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function abrir(...estados: SessionAttention[]) {
  await act(async () => void render(<App />))
  await emitir('sessions', [session(SESSION_A), session(SESSION_B), session(SESSION_C)])
  await emitir('atencion', estados)
  await emitir('menu', 'mesa')
}

describe('responder', () => {
  it('manda lo escrito con lo que se veía al empezar, y pasa a la siguiente que te necesita', async () => {
    vistazos[SESSION_B] = vistazo({ seq: 4 })
    await abrir(
      atencion({ id: SESSION_B, state: 'done', reason: 'turn', seq: 4, since: 5 }),
      atencion({ id: SESSION_C, state: 'done', reason: 'turn', since: 9 }),
    )
    expect(document.querySelector('.franja-prefijo')).toHaveTextContent('responder a zsh-2')
    expect(document.querySelector('.mesa-vistazo')).toHaveTextContent('Listo.')
    await escribir('sigue\u001b')
    // Mientras se escribe, la pantalla cambia: vale lo de antes.
    vistazos[SESSION_B] = vistazo({ seq: 5, lineas: ['Otra.'] })
    await pasan(300)
    expect(document.querySelector('.mesa-vistazo')).toHaveTextContent('Otra.')
    await tecla('Enter')
    expect(station.api.responder).toHaveBeenCalledExactlyOnceWith(SESSION_B, { seq: 4, texto: 'sigue␛' })
    expect(elegida()).toHaveTextContent('zsh-3')
    await pasan(600)
    await escribir('y tú')
    await emitir('atencion', [atencion({ id: SESSION_B, state: 'busy' }), atencion({ id: SESSION_C, state: 'done' })])
    await tecla('Enter')
    expect(mesa()).toBeNull()
    expect(station.api.create).not.toHaveBeenCalled()
  })

  it('si cambió lo dice, conserva el texto, y solo se envía tras leerlo', async () => {
    await abrir(atencion({ id: SESSION_B, state: 'done' }))
    await escribir('hazlo')
    station.api.responder.mockResolvedValueOnce('cambio')
    vistazos[SESSION_B] = vistazo({ seq: 2, lineas: ['Nuevo.'] })
    await tecla('Enter')
    expect(pie()).toHaveTextContent('cambió mientras escribías')
    expect(campo()).toHaveValue('hazlo')
    await tecla('Enter')
    await pasan(300)
    await tecla('Enter')
    expect(station.api.responder).toHaveBeenCalledOnce()
    await pasan(600)
    await tecla('Enter')
    expect(station.api.responder).toHaveBeenLastCalledWith(SESSION_B, expect.objectContaining({ seq: 2 }))
  })

  it.each(['permission', 'question', 'auth', 'bell'] as const)(
    'a quien te necesita (%s) no se le escribe: ↵ va a su terminal',
    async (reason) => {
      vistazos[SESSION_B] = vistazo({ responde: false, lineas: ['❯ 1. Sí'] })
      await abrir(atencion({ id: SESSION_B, reason }))
      expect(document.querySelector('.mesa-vistazo')).toHaveTextContent('❯ 1. Sí')
      expect(document.querySelector('.franja-prefijo')).toHaveTextContent(/^zsh-2$/)
      expect(campo()).toHaveAttribute('readonly')
      expect(campo()).not.toHaveAttribute('data-dictado')
      expect(pie()).toHaveTextContent(/^↵ ir/)
      await tecla('Enter')
      expect(station.api.responder).not.toHaveBeenCalled()
      expect(mesa()).toBeNull()
      expect(screen.getByTestId(SESSION_B)).toBeInTheDocument()
    },
  )

  it('si pasa a pedir permiso mientras se le escribe, ni se envía ni se salta a ella: el texto sigue ahí', async () => {
    await abrir(atencion({ id: SESSION_B, state: 'busy' }))
    await escribir('y después sube')
    vistazos[SESSION_B] = vistazo({ seq: 2, responde: false })
    await emitir('atencion', [atencion({ id: SESSION_B, seq: 2, reason: 'permission' })])
    await pasan(300)
    await tecla('Enter')
    expect(pie()).toHaveTextContent('ahora no se le puede escribir')
    expect(campo()).toHaveValue('y después sube')
    expect(station.api.responder).not.toHaveBeenCalled()
    expect(mesa()).toBeInTheDocument()
  })

  it.each([
    ['el daemon dice que no', 'aqui-no', 'ahora no se le puede escribir'],
    ['se cae la conexión', 'sin-conexion', 'no se sabe si llegó'],
  ] as const)('si %s, el texto sigue ahí', async (_caso, resultado, texto) => {
    await abrir(atencion({ id: SESSION_B, state: 'done' }))
    await escribir('hola')
    station.api.responder.mockResolvedValueOnce(resultado)
    await tecla('Enter')
    expect(pie()).toHaveTextContent(texto)
    expect(campo()).toHaveValue('hola')
  })

  it('sin saber qué hay delante no manda nada; un texto enorme, tampoco; ⇧↵ y un Enter mantenido, tampoco', async () => {
    station.api.vistazo.mockResolvedValue(null)
    await abrir(atencion({ id: SESSION_B, state: 'done' }))
    await escribir('hola')
    await tecla('Enter')
    station.api.vistazo.mockResolvedValue(vistazo())
    await pasan(300)
    await tecla('Enter', { shiftKey: true })
    await tecla('Enter', { repeat: true })
    await escribir('a'.repeat(8_001))
    await tecla('Enter')
    expect(pie()).toHaveTextContent('pasa de 8.000 caracteres')
    expect(station.api.responder).not.toHaveBeenCalled()
    expect(mesa()).toBeInTheDocument()
  })
})

describe('lo que se ve', () => {
  it('mira solo a la elegida, cuatro veces por segundo, y deja de hacerlo al cerrar', async () => {
    await abrir(atencion({ id: SESSION_B, since: 1 }), atencion({ id: SESSION_C, since: 2 }))
    station.api.vistazo.mockClear()
    await pasan(1_000)
    expect(station.api.vistazo.mock.calls).toEqual(Array(4).fill([SESSION_B]))
    await tecla('ArrowDown')
    station.api.vistazo.mockClear()
    await pasan(250)
    expect(station.api.vistazo.mock.calls).toEqual([[SESSION_C]])
    await tecla('Escape')
    station.api.vistazo.mockClear()
    await pasan(1_000)
    expect(station.api.vistazo).not.toHaveBeenCalled()
  })

  it('el vistazo es texto: nada de lo que diga la terminal se interpreta', async () => {
    vistazos[SESSION_B] = vistazo({ lineas: ['<b>hola</b> https://x.co'] })
    await abrir(atencion({ id: SESSION_B }))
    expect(document.querySelector('.mesa-vistazo')).toHaveTextContent('<b>hola</b> https://x.co')
    expect(document.querySelector('.mesa-vistazo :is(a, b)')).toBeNull()
  })

  it('con ella abierta nada se mueve: entra al final quien te necesita', async () => {
    await abrir(atencion({ id: SESSION_B, state: 'busy', since: 1 }))
    await emitir('atencion', [
      atencion({ id: SESSION_A, state: 'busy', since: 0 }),
      atencion({ id: SESSION_B, state: 'done', since: 9 }),
      atencion({ id: SESSION_C, since: 3 }),
    ])
    expect(opciones()).toEqual([expect.stringMatching(/^zsh-2terminó/), expect.stringMatching(/^zsh-3te necesita/)])
    expect(elegida()).toHaveTextContent('zsh-2')
    await emitir('sessions', [session(SESSION_A), session(SESSION_C)])
    // Tampoco se cambia por otra la que se estaba mirando.
    expect(elegida()).toHaveTextContent(/^zsh-2se cerró/)
    await tecla('ArrowDown')
    expect(opciones()).toEqual([expect.stringMatching(/^zsh-3/)])
  })

  it('⌘U otra vez va a la primera que te necesita; ⌘K la cierra y abre lo suyo', async () => {
    await abrir(atencion({ id: SESSION_B }))
    await emitir('menu', 'mesa')
    expect(mesa()).toBeNull()
    expect(screen.getByTestId(SESSION_B)).toBeInTheDocument()
    await emitir('menu', 'mesa')
    await emitir('menu', 'paleta')
    expect(mesa()).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Paleta de comandos' })).toBeInTheDocument()
    // Un aviso de macOS no la empieza de nuevo.
    await emitir('atencion', [atencion({ id: SESSION_B, state: 'done' })])
    await emitir('menu', 'mesa')
    await escribir('a medias')
    await emitir('menu', 'abrir-mesa')
    expect(campo()).toHaveValue('a medias')
  })

  it('lo que dejó una rutina: el pie la cuenta, ↵ abre su informe y ⌫ la da por vista', async () => {
    await abrir()
    await tecla('Escape')
    const [una, otra] = [
      entradaBandeja(),
      entradaBandeja({ id: '00000000000000e2', nombre: 'Otra', registro: null, cuando: 2_000 }),
    ]
    await emitir('rutinas', { rutinas: [rutinaVista()], bandeja: [una, otra] })
    fireEvent.click(screen.getByRole('button', { name: '2 pendientes' }))
    expect(opciones().map((texto) => /^Gobia · (?:Runner|Otra)/.exec(texto!)?.[0])).toEqual([
      'Gobia · Runner',
      'Gobia · Otra',
    ])
    expect(document.querySelector('.mesa-vistazo')).toHaveTextContent('Está frenado.')
    expect(station.api.vistazo).not.toHaveBeenCalled()
    await tecla('Backspace')
    await tecla('Backspace', { repeat: true })
    expect(station.api.bandejaVista).toHaveBeenCalledExactlyOnceWith(una.id)
    await emitir('rutinas', { rutinas: [rutinaVista()], bandeja: [otra] })
    // Sin informe, lo que hay que mirar es su definición.
    await tecla('Enter')
    expect(screen.getByRole('dialog', { name: 'Rutinas' })).toBeInTheDocument()
    await emitir('rutinas', { rutinas: [], bandeja: [entradaBandeja({ registro: "/Users/test/mi 'casa'/x.txt" })] })
    await emitir('menu', 'mesa')
    await tecla('Enter')
    expect(station.api.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ command: "less '/Users/test/mi '\\''casa'\\''/x.txt'" }),
    )
    expect(station.api.bandejaVista).toHaveBeenCalledTimes(2)
  })
})

describe('nada se pierde ni va a quien no es', () => {
  const dos = () =>
    abrir(atencion({ id: SESSION_B, state: 'done', since: 1 }), atencion({ id: SESSION_C, state: 'done', since: 2 }))
  const conservado = () => screen.queryByRole('dialog', { name: 'Dictado sin escribir' })

  it('la que se cierra a mitad de escribir sigue ahí con su texto, sin enviarlo a otra', async () => {
    await dos()
    await tecla('ArrowDown')
    await escribir('borra la rama vieja')
    await emitir('sessions', [session(SESSION_A), session(SESSION_B)])
    expect(elegida()).toHaveTextContent(/^zsh-3se cerró · sin enviar/)
    expect(campo()).toHaveValue('borra la rama vieja')
    expect(campo()).toHaveAttribute('readonly')
    for (const meta of [false, true]) await tecla('Enter', { metaKey: meta })
    expect(station.api.responder).not.toHaveBeenCalled()
    expect(mesa()).toBeInTheDocument()
    await tecla('ArrowUp')
    expect(opciones()).toHaveLength(1)
    expect(campo()).toHaveValue('')
    expect(conservado()).toBeNull()
    await tecla('Escape')
    expect(conservado()).toHaveTextContent('borra la rama vieja')
  })

  it.each(['a medias para la otra', ''])('un doble ↵ no llega a la fila siguiente (con «%s»)', async (otro) => {
    await dos()
    await tecla('ArrowDown')
    await escribir(otro)
    await tecla('ArrowUp')
    await pasan(50)
    await escribir('para esta')
    await tecla('Enter')
    await pasan(120)
    await tecla('Enter')
    expect(station.api.responder).toHaveBeenCalledOnce()
    expect(mesa()).toBeInTheDocument()
    expect(elegida()).toHaveTextContent('zsh-3')
    await pasan(600)
    await tecla('Enter')
    expect(station.api.responder).toHaveBeenCalledTimes(otro === '' ? 1 : 2)
    expect(mesa() === null).toBe(otro === '')
  })

  it.each([
    ['esc', () => tecla('Escape')],
    ['un aviso de macOS', () => emitir('menu', `ir-terminal:${SESSION_C}`)],
    ['⌘↵', () => tecla('Enter', { metaKey: true })],
  ])('cerrada con %s, lo escrito está al volver y responde a lo que se ve entonces', async (_como, cerrar) => {
    await dos()
    await escribir('un dictado largo')
    await cerrar()
    expect(mesa()).toBeNull()
    vistazos[SESSION_B] = vistazo({ seq: 7 })
    await emitir('menu', 'abrir-mesa')
    expect(campo()).toHaveValue('un dictado largo')
    expect(elegida()).toHaveTextContent('sin enviar')
    await tecla('Enter')
    expect(station.api.responder).toHaveBeenCalledExactlyOnceWith(SESSION_B, { seq: 7, texto: 'un dictado largo' })
  })

  it('un vistazo que dice no a mitad de escribir no se come las teclas; se decide al enviar', async () => {
    await abrir(atencion({ id: SESSION_B, state: 'busy' }))
    await escribir('hola')
    vistazos[SESSION_B] = vistazo({ responde: false })
    await pasan(300)
    expect(campo()).not.toHaveAttribute('readonly')
    await tecla('Enter')
    expect(station.api.responder).not.toHaveBeenCalled()
    expect(pie()).toHaveTextContent('ahora no se le puede escribir')
  })

  it.each([
    ['trabaja', 'está trabajando'],
    ['escrito', 'tiene algo escrito'],
    [undefined, null],
  ] as const)('sin campo dice por qué donde iría (%s)', async (porque, dice) => {
    vistazos[SESSION_B] = vistazo({ responde: false, porque })
    await abrir(atencion({ id: SESSION_B, state: 'busy' }))
    expect(campo()).toHaveAttribute('readonly')
    expect(campo().getAttribute('placeholder')).toBe(dice)
    vistazos[SESSION_B] = vistazo()
    await pasan(300)
    expect(campo()).not.toHaveAttribute('placeholder')
  })

  it('si no se sabe si llegó, no se manda otra vez sin haber ido a mirar', async () => {
    await abrir(atencion({ id: SESSION_B, state: 'done' }))
    await escribir('hazlo')
    station.api.responder.mockResolvedValueOnce('sin-conexion')
    await tecla('Enter')
    await pasan(700)
    await tecla('Enter')
    expect(pie()).toHaveTextContent('quizá ya llegó')
    expect(station.api.responder).toHaveBeenCalledOnce()
    await tecla('Enter', { metaKey: true })
    await emitir('menu', 'abrir-mesa')
    await pasan(300)
    await tecla('Enter')
    expect(station.api.responder).toHaveBeenCalledTimes(2)
  })

  it('al llegar lo dice el pie, aunque la mesa se cierre; si no llegó, no', async () => {
    await abrir(atencion({ id: SESSION_B, state: 'done' }))
    const barra = screen.getByRole('status', { name: 'Barra de estado' })
    await escribir('sigue')
    station.api.responder.mockResolvedValueOnce('cambio')
    await tecla('Enter')
    expect(barra).not.toHaveTextContent('enviado')
    await pasan(700)
    await tecla('Enter')
    expect(mesa()).toBeNull()
    expect(barra).toHaveTextContent('enviado a zsh-2')
    await pasan(9_000)
    expect(barra).not.toHaveTextContent('enviado')
  })

  it('lo invisible no se manda, y un emoji entero sí', async () => {
    await abrir(atencion({ id: SESSION_B, state: 'done' }))
    await escribir('sube\u{e0062}\u{e0063} la rama\u202e 👩‍💻')
    await tecla('Enter')
    expect(station.api.responder.mock.calls[0]![1].texto).toBe('sube la rama 👩‍💻')
  })

  it('una orden para el shell con «!» no se manda', async () => {
    await abrir(atencion({ id: SESSION_B, state: 'done' }))
    await escribir(' !rm -rf x')
    await tecla('Enter')
    expect(pie()).toHaveTextContent('es una orden para el shell')
    expect(station.api.responder).not.toHaveBeenCalled()
  })

  it('⌫ pasa a la de al lado, no a la primera', async () => {
    await abrir(atencion({ id: SESSION_B, state: 'busy' }))
    await tecla('Escape')
    const bandeja = ['e1', 'e2', 'e3'].map((n, i) =>
      entradaBandeja({ id: `00000000000000${n}`, nombre: n, cuando: 1_000 + i }),
    )
    await emitir('rutinas', { rutinas: [rutinaVista()], bandeja })
    await emitir('menu', 'mesa')
    await tecla('ArrowDown')
    await tecla('Backspace')
    await emitir('rutinas', { rutinas: [rutinaVista()], bandeja: [bandeja[0], bandeja[2]] })
    expect(elegida()).toHaveTextContent('e3')
    await tecla('Backspace')
    await emitir('rutinas', { rutinas: [rutinaVista()], bandeja: [bandeja[0]] })
    expect(elegida()).toHaveTextContent('zsh-2')
  })

  it('si nadie te necesita ni terminó, empieza por la última que usaste', async () => {
    const trabajan = [SESSION_A, SESSION_B, SESSION_C].map((id, i) => atencion({ id, state: 'busy', since: i }))
    await abrir(...trabajan)
    await tecla('Escape')
    await emitir('menu', `ir-terminal:${SESSION_C}`)
    await emitir('menu', 'mesa')
    expect(elegida()).toHaveTextContent('zsh-3')
    await tecla('Escape')
    await emitir('atencion', [...trabajan.slice(1), atencion({ id: SESSION_A, state: 'done' })])
    await emitir('menu', 'abrir-mesa')
    expect(elegida()).toHaveTextContent('zsh-1')
  })
})

describe('las dos puertas', () => {
  const montar = (apertura: AperturaMesa & { texto?: string }, ajenas: FilaAjena[], responde = true) => {
    const estados = [atencion({ id: SESSION_A, state: 'busy', since: 1 }), atencion({ id: SESSION_B, state: 'idle' })]
    const irATerminal = vi.fn()
    const filas = filasDeMesa({
      sesiones: [session(SESSION_A), session(SESSION_B)],
      estados,
      ajenas,
      nombreDe: ({ title }) => title,
      esAgente: () => true,
      esBucle: () => false,
      numeroDe: () => null,
      irATerminal,
      darPorVista: vi.fn(),
    })
    const props = { filas, estados, ahora: 0, responde, soloLectura: new Set<string>(), dictando: null }
    const { fila, texto } = apertura
    function Puerta() {
      const [borradores, setBorradores] = useState<Borradores>(fila && texto ? { [fila]: { texto, seq: null } } : {})
      return (
        <Mesa
          apertura={apertura}
          {...props}
          abiertas={new Set([SESSION_A, SESSION_B])}
          borradores={borradores}
          onBorradores={setBorradores}
          preferida={null}
          onCerrar={vi.fn()}
        />
      )
    }
    render(<Puerta />)
    return { irATerminal }
  }

  it('se abre con una fila elegida y un texto puesto, que se envía con ↵', async () => {
    await act(
      async () => void montar({ fila: `terminal-${SESSION_B}`, texto: 'corre las pruebas', conTexto: true }, []),
    )
    expect(elegida()).toHaveTextContent('zsh-2')
    expect(campo()).toHaveValue('corre las pruebas')
    // Un Enter que venía de camino no lo manda sin leer.
    await tecla('Enter')
    expect(station.api.responder).not.toHaveBeenCalled()
    await pasan(700)
    await tecla('Enter')
    expect(station.api.responder).toHaveBeenCalledExactlyOnceWith(
      SESSION_B,
      expect.objectContaining({ texto: 'corre las pruebas', seq: 1 }),
    )
  })

  it('una fila de otra fuente recibe al abrirse lo que hubiera escrito', async () => {
    const abrirla = vi.fn()
    const ajena = {
      id: 'encargo',
      titulo: 'Encargo',
      detalle: 'x',
      cuando: 1,
      vistazo: ['todo'],
      admiteTexto: true,
      abrir: abrirla,
    }
    await act(async () => void montar({ fila: 'encargo', texto: 'con cuidado', conTexto: true }, [ajena]))
    expect(pie()).toHaveTextContent('↵ abrir')
    await pasan(700)
    await tecla('Enter')
    expect(abrirla).toHaveBeenCalledExactlyOnceWith('con cuidado')
  })

  it('con un daemon anterior no mira ni responde: solo va', async () => {
    let ir = vi.fn()
    await act(async () => void (ir = montar({}, [], false).irATerminal))
    expect(pie()).toHaveTextContent('↵ ir')
    expect(campo()).toHaveAttribute('readonly')
    await tecla('Enter')
    expect(ir).toHaveBeenCalledOnce()
    expect(station.api.vistazo).not.toHaveBeenCalled()
    expect(station.api.responder).not.toHaveBeenCalled()
  })
})
