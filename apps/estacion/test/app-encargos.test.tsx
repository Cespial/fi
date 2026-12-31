// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../src/renderer/TerminalView.js', () => ({
  TerminalView: ({ sessionId }: { sessionId: string }) => <div data-testid={sessionId} className="terminal-host" />,
}))
const entregar = vi.hoisted(() => vi.fn<(id: string, texto: string) => Promise<boolean>>(async () => true))
vi.mock('../src/renderer/entregar-texto.js', () => ({ entregarTexto: entregar }))

import { App } from '../src/renderer/App.js'
import { ofrecerAcceso } from '../src/renderer/acceso-terminal.js'
import type { SalidaPedida } from '../src/renderer/salida-terminal.js'
import { fusionar } from '../src/main/config.js'
import type { Encargo } from '../src/shared/encargos.js'
import { encargo } from './helpers/encargos.js'
import { createStation, session, SESSION_A, SESSION_B } from './helpers/estacion-falsa.js'

let station: ReturnType<typeof createStation>
const emitir = (canal: string, ...args: unknown[]) => act(async () => station.emit(canal, ...args))
const llegan = (...encargos: Encargo[]) => emitir('encargos', { problema: null, encargos })
const barra = () => screen.getByRole('status', { name: 'Barra de estado' })
const tecla = (key: string) =>
  act(async () => void fireEvent.keyDown(document.querySelector('dialog[open] :is(input, textarea)')!, { key }))
const opciones = () => screen.queryAllByRole('option').map((opcion) => opcion.getAttribute('aria-label'))

beforeEach(async () => {
  localStorage.clear()
  entregar.mockClear()
  station = createStation()
  Object.defineProperty(window, 'estacion', { configurable: true, value: station.api })
  Element.prototype.scrollIntoView = vi.fn()
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  })
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute('open')
  })
  render(<App />)
  await emitir('sessions', [session(SESSION_A)])
  await emitir(
    'config',
    fusionar({ encargos: '~/encargos', proyectos: [{ id: 'tribai', nombre: 'Tribai', carpeta: '~/tribai' }] }),
  )
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('abre el agente sin encargo de arranque, le deja la línea y solo entonces lo da por visto', async () => {
  await llegan(encargo())
  expect(barra()).toHaveTextContent('1 pendiente')
  station.api.mirarEncargos.mockClear()
  await emitir('menu', 'abrir-mesa')
  expect(station.api.mirarEncargos).toHaveBeenCalledWith(null)
  expect(opciones()[0]).toMatch(/^Tribai · encargo, dice ser de Duet · Revisa el IVA/)
  // Entero y tal cual: es lo que leerá el agente.
  expect(document.querySelector('.mesa-vistazo[data-entero]')).toHaveTextContent('Revisa el IVA')
  expect(screen.getByRole('textbox', { name: 'Mesa' })).toHaveAttribute('readonly')
  await tecla('Enter')
  await waitFor(() => expect(station.api.create).toHaveBeenCalledOnce())
  const pedida = station.api.create.mock.lastCall![0]
  expect(pedida).toMatchObject({ cwd: '/Users/test/tribai', command: 'claude' })
  expect(pedida).not.toHaveProperty('arranque')
  expect(pedida).not.toHaveProperty('prefill')
  expect(entregar).not.toHaveBeenCalled()

  await emitir('sessions', [
    session(SESSION_A),
    session(SESSION_B, { cwd: '/Users/test/tribai', liveCwd: '/Users/test/tribai', command: 'claude' }),
  ])
  const { huella } = encargo()
  expect(station.api.copiarEncargo).toHaveBeenCalledExactlyOnceWith('Tribai/iva.md', huella)
  expect(entregar).toHaveBeenCalledExactlyOnceWith(
    SESSION_B,
    expect.stringContaining(`Lee '/Users/test/.fi/encargos/${huella}.md'`),
  )
  await waitFor(() => expect(station.api.encargoVisto).toHaveBeenCalledWith('Tribai/iva.md', '20-1000'))
  expect(station.api.input).not.toHaveBeenCalled()
})

it.each(['una tras otra', 'a la vez'])('dos del mismo proyecto van cada uno a su terminal (%s)', async (como) => {
  await llegan(encargo(), encargo({ id: 'Tribai/b.md', nombre: 'b.md', firma: '20-2000', cuando: 2_000 }))
  station.api.copiarEncargo.mockImplementation(async (id) => `/Users/test/.fi/encargos/${id.slice(-4)}`)
  for (const veces of [1, 2]) {
    await emitir('menu', 'abrir-mesa')
    if (veces === 2) await tecla('ArrowDown')
    await tecla('Enter')
    await waitFor(() => expect(station.api.create).toHaveBeenCalledTimes(veces))
  }
  const suya = (id: string) => session(id, { cwd: '/Users/test/tribai', command: 'claude' })
  const [una, otra] = [suya(SESSION_B), suya('3333333333333333')]
  if (como === 'una tras otra') await emitir('sessions', [session(SESSION_A), una])
  await emitir('sessions', [session(SESSION_A), una, otra])
  await emitir('sessions', [session(SESSION_A), una, otra])
  expect(entregar.mock.calls.map(([id]) => id)).toEqual([una.id, otra.id])
  expect(new Set(entregar.mock.calls.map(([, texto]) => texto)).size).toBe(2)
})

it('si el agente no lo recibe, sigue en la mesa y se dice', async () => {
  entregar.mockResolvedValueOnce(false)
  await llegan(encargo())
  await emitir('menu', 'abrir-mesa')
  await tecla('Enter')
  await waitFor(() => expect(station.api.create).toHaveBeenCalled())
  await emitir('sessions', [session(SESSION_A), session(SESSION_B, { cwd: '/Users/test/tribai', command: 'claude' })])
  expect(await screen.findByRole('alert')).toHaveTextContent('el agente no lo recibió')
  expect(station.api.encargoVisto).not.toHaveBeenCalled()
})

it('si ya no es lo que se enseñó, o no se puede copiar, no abre nada', async () => {
  await llegan(encargo())
  for (const [falla, dice] of [
    [async () => null, 'cambió mientras lo abrías'],
    [async () => Promise.reject(new Error('disco lleno')), 'no se pudo guardar su copia'],
  ] as const) {
    station.api.copiarEncargo.mockImplementationOnce(falla)
    await emitir('menu', 'abrir-mesa')
    await tecla('Enter')
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(dice))
  }
  expect(station.api.create).not.toHaveBeenCalled()
  expect(station.api.encargoVisto).not.toHaveBeenCalled()
})

it('sin su carpeta no abre nada, y se puede volver a intentar', async () => {
  station.api.carpetasQueExisten.mockResolvedValueOnce([])
  await llegan(encargo())
  await emitir('menu', 'abrir-mesa')
  await tecla('Enter')
  expect(await screen.findByRole('alert')).toHaveTextContent('la carpeta ~/tribai no existe')
  expect(station.api.create).not.toHaveBeenCalled()
  await emitir('menu', 'abrir-mesa')
  await tecla('Enter')
  await waitFor(() => expect(station.api.create).toHaveBeenCalledOnce())
})

it('⌫ lo da por visto; uno en la nube se trae y se avisa al llegar', async () => {
  await llegan(encargo({ estado: 'sin-descargar', ruta: null }))
  await emitir('menu', 'abrir-mesa')
  await tecla('Backspace')
  expect(station.api.encargoVisto).toHaveBeenCalledWith('Tribai/iva.md', '20-1000')
  await tecla('Enter')
  expect(station.api.mirarEncargos).toHaveBeenLastCalledWith('Tribai/iva.md')
  await llegan(encargo())
  expect(barra()).toHaveTextContent('encargo descargado')
  expect(station.api.create).not.toHaveBeenCalled()
})

it('«Enviar a Grok» solo sale con Grok instalado y algo que enviar', async () => {
  let elegido: SalidaPedida = null
  const soltar = ofrecerAcceso(SESSION_A, {
    admitePegado: () => true,
    quietaHace: () => 0,
    pantalla: () => '',
    elegido: () => elegido,
  })
  const abrir = async () => {
    await emitir('menu', 'paleta')
    const hay = opciones().includes('Enviar a Grok')
    return hay
  }
  elegido = { texto: 'a'.repeat(1_200), lineas: 1, recortada: false }
  expect(await abrir()).toBe(false)
  await tecla('Escape')
  station.api.grokDisponible.mockResolvedValue(true)
  elegido = null
  expect(await abrir()).toBe(false)
  await tecla('Escape')
  elegido = { texto: 'a'.repeat(1_200), lineas: 1, recortada: false }
  expect(await abrir()).toBe(true)
  await act(async () => void fireEvent.click(screen.getByRole('option', { name: 'Enviar a Grok' })))
  expect(station.api.enviarAGrok).toHaveBeenCalledWith('a'.repeat(1_000))
  expect(barra()).toHaveTextContent('primeros 1.000')
  soltar()
})
