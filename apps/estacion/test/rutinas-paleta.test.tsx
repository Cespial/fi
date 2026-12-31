// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/renderer/TerminalView.js', () => ({
  TerminalView: ({ sessionId }: { sessionId: string }) => <div data-testid={sessionId} className="terminal-host" />,
}))

import type { RutinaVista } from '@estacion/protocol'
import { App } from '../src/renderer/App.js'
import { publicarAtencion } from '../src/renderer/atencion-store.js'
import { hace, textoDeRutina } from '../src/renderer/filas-rutinas.js'
import { createStation, session, SESSION_A, SESSION_B } from './helpers/estacion-falsa.js'
import { rutinaVista } from './helpers/rutinas.js'

const MIN = 60_000
const AHORA = Date.now()
let station: ReturnType<typeof createStation>

const emitir = (canal: string, ...args: unknown[]) => act(() => station.emit(canal, ...args))
const llegan = (rutinas: RutinaVista[]) => emitir('rutinas', { rutinas, bandeja: [] })
const campo = () => screen.getByRole('combobox')
const tecla = (key: string, resto: object = {}) => fireEvent.keyDown(campo(), { key, ...resto })
const opciones = () => screen.queryAllByRole('option').map((opcion) => opcion.getAttribute('aria-label'))
const elegir = (nombre: RegExp) => fireEvent.click(screen.getByRole('option', { name: nombre }))
const barra = () => screen.getByRole('status', { name: 'Barra de estado' })
const abrir = (nombre: RegExp) => {
  emitir('menu', 'paleta')
  elegir(nombre)
}

beforeEach(() => {
  localStorage.clear()
  publicarAtencion(null)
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
  emitir('sessions', [session(SESSION_A), session(SESSION_B)])
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('en reposo no hay nada', () => {
  it('ni en la barra ni en ⌘K, también con un daemon que no tiene rutinas', () => {
    emitir('menu', 'paleta')
    expect(opciones().join()).not.toMatch(/Rutinas/)
    expect(barra()).not.toHaveTextContent('pendiente')
  })

  it('definidas y calladas, solo su entrada en ⌘K', () => {
    llegan([rutinaVista({ activa: true })])
    emitir('menu', 'paleta')
    expect(opciones()).toContain('Rutinas…')
    expect(barra()).not.toHaveTextContent('pendiente')
  })
})

describe('Rutinas…', () => {
  it('activar enseña antes lo que se activa y manda esa definición', () => {
    const vista = rutinaVista({ horario: '07:00-22:00' })
    llegan([vista])
    abrir(/^Rutinas…/)
    expect(opciones()).toEqual(['Gobia · Runner, cada 30m, apagada'])
    tecla('Enter')
    expect(opciones()).toEqual(['Activar', 'Correr ahora'])
    const datos = [...document.querySelectorAll('.paleta-datos > div')].map((fila) => fila.textContent)
    expect(datos).toEqual([
      'AgenteClaude',
      'Comandoclaude -p --restricted',
      'Puedeleer y buscar en la carpeta',
      'Carpeta~/gobia',
      'Cada30m · 07:00-22:00',
      'Límitemáx. 24 al día · 5 min',
      'Encargo¿Está frenado?',
    ])
    expect(screen.getByRole('button', { name: '↵ activar' })).toBeInTheDocument()
    expect(station.api.activarRutina).not.toHaveBeenCalled()

    // Cambia mientras se lee: se manda la que se leyó, y el daemon la rechazará.
    llegan([{ ...vista, huella: 'b'.repeat(64) }])
    tecla('Enter', { repeat: true })
    expect(station.api.activarRutina).not.toHaveBeenCalled()
    tecla('Enter')
    expect(station.api.activarRutina).toHaveBeenCalledExactlyOnceWith('gobia', 'runner', vista.huella)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('el encargo y el comando se leen enteros ahí mismo, con las páginas del teclado si no caben', async () => {
    const encargo = `${'Mira esto. '.repeat(300)}\nY al final\u202e, esto otro.`
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(500)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100)
    llegan([rutinaVista({ encargo, comando: `claude ${'--x '.repeat(200)}fin` })])
    abrir(/^Rutinas…/)
    tecla('Enter')
    const datos = document.querySelector('.paleta-datos')!
    const [, comando, , , , , suEncargo] = [...datos.querySelectorAll('dd')]
    expect(suEncargo!.textContent).toBe(encargo.replace('\u202e', ' '))
    expect(suEncargo).toHaveClass('suyo', 'entero')
    expect(comando!.textContent).toMatch(/fin$/)
    tecla('PageDown')
    expect(datos.scrollTop).toBe(80)
    fireEvent.click(await screen.findByRole('button', { name: 'fn↓ leer más' }))
    expect(datos.scrollTop).toBe(160)
    tecla('PageUp')
    expect(datos.scrollTop).toBe(80)
    expect(station.api.activarRutina).not.toHaveBeenCalled()
  })

  it('una activa se corre o se pausa, y ← vuelve a la lista', () => {
    const vista = rutinaVista({ activa: true, hoy: 3, ultima: { cuando: Date.now() - 12 * MIN, resultado: 'nada' } })
    llegan([vista])
    abrir(/^Rutinas…/)
    tecla('Enter')
    expect(opciones()).toEqual(['Correr ahora', 'Pausar'])
    expect(document.querySelector('.paleta-datos')).toHaveTextContent('hoy 3')
    tecla('ArrowLeft')
    expect(opciones()).toHaveLength(1)
    tecla('Enter')
    elegir(/^Pausar/)
    expect(station.api.activarRutina).toHaveBeenCalledExactlyOnceWith('gobia', 'runner', null)
    abrir(/^Rutinas…/)
    tecla('Enter')
    elegir(/^Correr ahora/)
    expect(station.api.correrRutina).toHaveBeenCalledExactlyOnceWith('gobia', 'runner', vista.huella)
  })

  it('el rechazo del daemon se lee en la barra', async () => {
    station.api.correrRutina.mockRejectedValueOnce(new Error('llegó a su tope de hoy'))
    llegan([rutinaVista()])
    abrir(/^Rutinas…/)
    tecla('Enter')
    elegir(/^Correr ahora/)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Rutinas: llegó a su tope de hoy'))
  })

  it('una que ya corre no se vuelve a lanzar', () => {
    llegan([rutinaVista({ corriendo: true, activa: true })])
    abrir(/^Rutinas…/)
    tecla('Enter')
    elegir(/^Correr ahora/)
    expect(station.api.correrRutina).not.toHaveBeenCalled()
  })

  it('una apagada que se mandó correr se puede parar mientras corre', () => {
    llegan([rutinaVista({ corriendo: true })])
    abrir(/^Rutinas…/)
    tecla('Enter')
    elegir(/^Pausar/)
    expect(station.api.activarRutina).toHaveBeenCalledExactlyOnceWith('gobia', 'runner', null)
  })

  it('pausada por errores se puede probar ya o apagar del todo', () => {
    llegan([rutinaVista({ activa: true, pausa: 'errores' })])
    abrir(/^Rutinas…/)
    tecla('Enter')
    expect(opciones().map((nombre) => nombre!.split(',')[0])).toEqual(['Activar', 'Correr ahora', 'Pausar'])
  })

  it.each<[Partial<RutinaVista>, string]>([
    [{}, 'apagada'],
    [{ activa: true }, 'activa'],
    [{ activa: true, ultima: { cuando: AHORA - 12 * MIN, resultado: 'nada' } }, 'activa · hace 12 min · nada'],
    [{ activa: true, pausa: 'errores' }, 'pausada hasta mañana · errores'],
    [{ activa: true, pausa: 'cuota' }, 'pausada hasta mañana'],
    [{ corriendo: true }, 'corriendo'],
  ])('%j se lee «%s»', (cambios, texto) => {
    expect(textoDeRutina(rutinaVista(cambios), AHORA)).toBe(texto)
  })

  it('«hace» solo donde cabe', () => {
    expect([0, 5 * MIN, 120 * MIN, 25 * 60 * MIN].map((ms) => hace(AHORA - ms, AHORA))).toEqual([
      'ahora',
      'hace 5 min',
      'hace 2 h',
      'ayer',
    ])
  })
})
