// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SessionAttention } from '@estacion/protocol'

vi.mock('../src/renderer/TerminalView.js', () => ({
  TerminalView: ({ sessionId }: { sessionId: string }) => (
    <div className="terminal-host">
      <textarea className="xterm-helper-textarea" data-testid={sessionId} />
    </div>
  ),
}))

import { App } from '../src/renderer/App.js'
import { publicarAtencion } from '../src/renderer/atencion-store.js'
import { recibirDictado, trasElDictado } from '../src/renderer/insertar-dictado.js'
import { CONFIG_POR_DEFECTO } from '../src/shared/config-tipos.js'
import { atencion } from './helpers/atencion.js'
import { createStation, session, SESSION_A, SESSION_B, SESSION_C } from './helpers/estacion-falsa.js'

const proyecto = (id: string, nombre: string) => ({
  id,
  nombre,
  carpeta: `~/${id}`,
  procesos: [{ id: 'claude', nombre: 'Claude', agente: 'claude', comando: null, soloLectura: false }],
  bucles: [],
})
const de = (id: string, carpeta: string) => session(id, { cwd: `/Users/test/${carpeta}`, command: 'claude' })
const HOOK = { source: 'hook' as const }

let station: ReturnType<typeof createStation>
let escrito: string[]
const sueltas: Array<() => void> = []
const emitir = (canal: string, ...args: unknown[]) => act(async () => station.emit(canal, ...args))
const pasan = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms))
const campo = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Mesa' })
const mesa = () => screen.queryByRole('dialog', { name: 'Mesa' })
const tecla = (key: string) => act(async () => void fireEvent.keyDown(campo(), { key }))
let veces = 0

/** Dicta en la terminal A, que es un shell. */
async function dictar(texto: string) {
  await act(async () => {
    for (let i = 0; i < 2; i++) {
      fireEvent.keyDown(document.activeElement!, { key: 'Meta', code: 'MetaRight', metaKey: true })
      fireEvent.keyUp(document.activeElement!, { key: 'Meta', code: 'MetaRight' })
    }
  })
  await emitir('dictado', { id: ++veces, t: 'final', texto })
}
async function abrir(estados: SessionAttention[] = [atencion({ id: SESSION_B, state: 'idle', ...HOOK })]) {
  await act(async () => void render(<App />))
  await emitir('sessions', [session(SESSION_A), de(SESSION_B, 'gobia'), de(SESSION_C, 'gobia')])
  await emitir('config', {
    ...CONFIG_POR_DEFECTO,
    proyectos: [proyecto('gobia', 'Gobia'), proyecto('kelsen', 'Kelsen')],
  })
  await emitir('atencion', estados)
  screen.getByTestId(SESSION_A).focus()
}

beforeEach(() => {
  vi.useFakeTimers()
  veces = 0
  localStorage.clear()
  publicarAtencion(null)
  station = createStation()
  station.api.dictadoDisponible.mockResolvedValue(true)
  station.api.vistazo.mockResolvedValue({ type: 'peek', lineas: ['Listo.'], seq: 1, responde: true })
  Object.defineProperty(window, 'estacion', { configurable: true, value: station.api })
  Element.prototype.scrollIntoView = vi.fn()
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  })
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute('open')
    document.querySelector<HTMLElement>(`[data-testid="${SESSION_A}"]`)?.focus()
  })
  escrito = []
  sueltas.push(recibirDictado(SESSION_A, (texto) => escrito.push(texto) > 0))
})
afterEach(() => {
  for (const soltar of sueltas.splice(0)) soltar()
  cleanup()
  vi.useRealTimers()
})

it('«dile a Gobia que…» abre la mesa en su agente con el encargo puesto, y ↵ lo envía', async () => {
  await abrir()
  await dictar('Dile a Gobia que corra las pruebas')
  expect(escrito).toEqual([])
  expect(document.querySelector('.franja-prefijo')).toHaveTextContent('responder a Gobia · Claude')
  expect(campo()).toHaveValue('Corra las pruebas')
  expect(station.api.responder).not.toHaveBeenCalled()
  await pasan(700)
  await tecla('Enter')
  expect(station.api.responder).toHaveBeenCalledExactlyOnceWith(SESSION_B, { seq: 1, texto: 'Corra las pruebas' })
  expect(mesa()).toBeNull()
  // Entregado: no vuelve a donde se dictaba.
  expect(escrito).toEqual([])
})

it.each([
  ['esc', 'Corra las pruebas', 'Dile a Gobia que corra las pruebas '],
  ['esc', 'Corra las pruebas y sube la rama', 'Dile a Gobia que corra las pruebas y sube la rama '],
  ['⌘K', 'Pruebas y rama', 'Dile a Gobia que Pruebas y rama '],
  ['⌘K', '', 'Dile a Gobia que corra las pruebas '],
])('%s lo devuelve a donde se dictaba con lo añadido, sin enviarlo («%s»)', async (como, value, vuelve) => {
  await abrir()
  await dictar('Dile a Gobia que corra las pruebas')
  await act(async () => void fireEvent.change(campo(), { target: { value } }))
  await (como === 'esc' ? tecla('Escape') : emitir('menu', 'paleta'))
  expect(mesa()).toBeNull()
  expect(escrito).toEqual([vuelve])
  expect(station.api.responder).not.toHaveBeenCalled()
  // Volvió: no queda además a medias en la mesa.
  await emitir('menu', 'abrir-mesa')
  expect(campo()).toHaveValue('')
})

it('lo que ya había escrito para ese agente no se pisa ni se va con la frase', async () => {
  await abrir()
  await emitir('menu', 'abrir-mesa')
  await act(async () => void fireEvent.change(campo(), { target: { value: 'de antes' } }))
  await tecla('Escape')
  await dictar('Dile a Gobia que pare')
  expect(campo()).toHaveValue('de antes\nPare')
  await tecla('Escape')
  expect(escrito).toEqual(['Dile a Gobia que pare '])
  await emitir('menu', 'abrir-mesa')
  expect(campo()).toHaveValue('de antes')
})

it('si su terminal se cierra con el encargo puesto, no pasa a otra y la frase vuelve', async () => {
  await abrir([
    atencion({ id: SESSION_B, state: 'idle', ...HOOK }),
    atencion({ id: SESSION_C, state: 'busy', ...HOOK }),
  ])
  await dictar('Dile a Gobia que corra las pruebas')
  const destino = screen.getByRole('option', { selected: true }).id
  const queda = destino.includes(SESSION_B) ? SESSION_C : SESSION_B
  await emitir('sessions', [session(SESSION_A), de(queda, 'gobia')])
  expect(screen.getByRole('option', { selected: true }).id).toBe(destino)
  expect(campo()).toHaveValue('Corra las pruebas')
  await pasan(700)
  await tecla('Enter')
  expect(station.api.responder).not.toHaveBeenCalled()
  await tecla('Escape')
  expect(escrito).toEqual(['Dile a Gobia que corra las pruebas '])
})

it('si no se envió, sigue pudiendo volver', async () => {
  await abrir()
  station.api.responder.mockResolvedValueOnce('cambio')
  await dictar('Dile a Gobia que pare')
  await pasan(700)
  await tecla('Enter')
  expect(mesa()).toBeInTheDocument()
  await tecla('Escape')
  expect(escrito).toEqual(['Dile a Gobia que pare '])
})

it('un Enter que se adelantó al texto no cae en la terminal de la que se fue', async () => {
  await abrir()
  await act(async () => {
    for (let i = 0; i < 3; i++) {
      fireEvent.keyDown(document.activeElement!, { key: 'Meta', code: 'MetaRight', metaKey: true })
      fireEvent.keyUp(document.activeElement!, { key: 'Meta', code: 'MetaRight' })
    }
  })
  trasElDictado(SESSION_A, () => escrito.push('Enter'))
  await emitir('dictado', { id: 1, t: 'final', texto: 'Dile a Gobia que pare' })
  expect(mesa()).toBeInTheDocument()
  expect(escrito).toEqual([])
})

it('sin agente abierto en ese proyecto ofrece abrirlo, y ↵ lo abre con el encargo', async () => {
  await abrir()
  await dictar('Pídele a Kelsen que revise la cita')
  expect(document.querySelector('.franja-prefijo')).toHaveTextContent('abrir Claude en Kelsen')
  expect(document.querySelector('.mesa-vistazo')).toHaveTextContent('~/kelsen · claude')
  await tecla('Enter')
  expect(station.api.create).not.toHaveBeenCalled()
  await pasan(700)
  await tecla('Enter')
  await pasan(0)
  expect(station.api.create).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ cwd: '/Users/test/kelsen', command: 'claude', arranque: 'Revise la cita' }),
  )
  expect(escrito).toEqual([])
})

it('si no se puede abrir, el encargo no se pierde', async () => {
  await abrir()
  station.api.carpetasQueExisten.mockResolvedValue([])
  await dictar('Pídele a Kelsen que revise la cita')
  await pasan(700)
  await tecla('Enter')
  await pasan(0)
  expect(screen.getByRole('dialog', { name: 'Dictado sin escribir' })).toHaveTextContent('Revise la cita')
})

it('si está en un permiso no se envía, y el texto se queda a la vista', async () => {
  station.api.vistazo.mockResolvedValue({ type: 'peek', lineas: ['❯ 1. Sí'], seq: 1, responde: false })
  await abrir([atencion({ id: SESSION_B, reason: 'permission' })])
  await dictar('Dile a Gobia que pare')
  await pasan(700)
  await tecla('Enter')
  expect(campo()).toHaveValue('Pare')
  expect(document.querySelector('.mesa .franja-pie')).toHaveTextContent('ahora no se le puede escribir')
  expect(station.api.responder).not.toHaveBeenCalled()
})

it.each(['El informe de Gobia quedó bien', 'Dile a Juan que pare'])(
  '«%s» se escribe donde se dictaba',
  async (texto) => {
    await abrir()
    await dictar(texto)
    expect(mesa()).toBeNull()
    expect(escrito).toEqual([`${texto} `])
  },
)

it('con un daemon sin mesa todo es dictado normal', async () => {
  station.api.admiteMesa.mockResolvedValue(false)
  await abrir()
  await dictar('Dile a Gobia que pare')
  expect(escrito).toEqual(['Dile a Gobia que pare '])
})
