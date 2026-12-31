// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../src/renderer/TerminalView.js', () => ({
  TerminalView: ({ sessionId }: { sessionId: string }) => <div data-testid={sessionId} className="terminal-host" />,
}))

import { App } from '../src/renderer/App.js'
import { fusionar } from '../src/main/config.js'
import type { ProyectoConfig } from '../src/shared/config-tipos.js'
import type { PropuestaProyecto } from '../src/shared/proyecto-nuevo.js'
import { createStation, session, SESSION_A } from './helpers/estacion-falsa.js'
import { encargoVista } from './helpers/intentos.js'

const WEB: ProyectoConfig = {
  id: 'web',
  nombre: 'Web',
  carpeta: '~/web',
  procesos: [
    { id: 'claude', nombre: 'Claude', comando: null, agente: 'claude', soloLectura: false },
    { id: 'dev', nombre: 'dev', comando: 'npm run dev', agente: null, soloLectura: false },
  ],
  bucles: [],
  verificar: 'npm run test',
}
const PROPUESTA: PropuestaProyecto = { proyecto: WEB, huella: 'a'.repeat(64), impedimento: null }
const TIENDA = { ...WEB, id: 'tienda', nombre: 'Tienda', carpeta: '~/tienda' }

let station: ReturnType<typeof createStation>
let reloj = 0
const emitir = (canal: string, ...args: unknown[]) => act(async () => station.emit(canal, ...args))
const campo = () => screen.getByRole('combobox')
/** Con tiempo de leer lo anterior. */
const tecla = (key: string, espera = 1_000) =>
  act(async () => {
    reloj += espera
    fireEvent.keyDown(campo(), { key })
  })
const opciones = () => screen.queryAllByRole('option').map((opcion) => opcion.getAttribute('aria-label'))
const datos = () => [...document.querySelectorAll('.paleta-datos > div')].map((fila) => fila.textContent)
const pie = () => [...document.querySelectorAll('.franja-pie button')].map((boton) => boton.textContent)
const barra = () => screen.getByRole('status', { name: 'Barra de estado' })
const configurar = (...proyectos: ProyectoConfig[]) => emitir('config', fusionar({ proyectos }))

beforeEach(async () => {
  localStorage.clear()
  vi.spyOn(Date, 'now').mockImplementation(() => reloj)
  station = createStation()
  station.api.mirarCarpeta.mockResolvedValue(PROPUESTA)
  Object.defineProperty(window, 'estacion', { configurable: true, value: station.api })
  Element.prototype.scrollIntoView = vi.fn()
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  })
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute('open')
  })
  render(<App />)
  await emitir('sessions', [session(SESSION_A, { liveCwd: '/Users/test/web/src' })])
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('sin proyectos dice qué son y ofrece la carpeta; ↵ la enseña, ↵ la añade y queda elegida', async () => {
  await configurar()
  expect(station.api.mirarCarpeta).not.toHaveBeenCalled()
  await emitir('menu', 'proyectos')
  expect(station.api.mirarCarpeta).toHaveBeenCalledExactlyOnceWith('/Users/test/web/src')
  expect(screen.getByText('Un proyecto es una carpeta con sus agentes, sus comandos y sus pruebas.')).toBeVisible()
  expect(opciones()).toEqual(['Añadir Web como proyecto'])
  expect(pie()).toEqual(['↵ ver'])
  await tecla('Enter')
  expect(opciones()).toEqual(['Añadir'])
  expect(datos()).toEqual([
    'NombreWeb',
    'Carpeta~/web',
    'AbreClaude',
    'npm run dev',
    'Verificarnpm run test',
    'Se escribe en~/.fi/config.json · nada se ejecuta hasta que lo abras',
  ])
  expect(pie()).toEqual(['↵ añadir', '← volver'])
  // El segundo toque de un doble ↵ no da tiempo a leer nada.
  await tecla('Enter', 100)
  expect(station.api.anadirProyecto).not.toHaveBeenCalled()

  let contestar = (_id: string) => {}
  station.api.anadirProyecto.mockReturnValueOnce(new Promise((resolver) => (contestar = resolver)))
  await tecla('Enter')
  await tecla('Enter')
  expect(station.api.anadirProyecto).toHaveBeenCalledExactlyOnceWith('/Users/test/web/src', PROPUESTA.huella)
  station.api.mirarCarpeta.mockResolvedValue(null)
  await configurar(TIENDA, WEB)
  await act(async () => contestar('web'))
  expect(opciones()).toEqual(['Tienda, ~/tienda', 'Web, ~/web'])
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Web')
  expect(barra()).toHaveTextContent('Web añadido')
})

it('con proyectos va al final, y ← vuelve a ella', async () => {
  await configurar(TIENDA)
  await emitir('menu', 'proyectos')
  expect(opciones()).toEqual(['Tienda, ~/tienda', 'Añadir Web como proyecto'])
  await tecla('ArrowUp')
  await tecla('Enter')
  await tecla('ArrowLeft')
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Añadir Web como proyecto')
  expect(station.api.anadirProyecto).not.toHaveBeenCalled()
})

it('si no se pudo, lo dice y vuelve a mirar', async () => {
  await configurar()
  station.api.anadirProyecto.mockRejectedValueOnce(new Error('la carpeta cambió'))
  await emitir('menu', 'proyectos')
  await tecla('Enter')
  await tecla('Enter')
  expect(screen.getByRole('alert')).toHaveTextContent('la carpeta cambió')
  expect(opciones()).toEqual(['Añadir Web como proyecto'])
  expect(station.api.mirarCarpeta).toHaveBeenCalledTimes(2)
})

it('si fi no puede escribir el archivo, dice por qué y ofrece copiarlo o abrirlo', async () => {
  station.api.mirarCarpeta.mockResolvedValue({ ...PROPUESTA, impedimento: 'config.json tiene comentarios' })
  station.api.escribirPortapapeles.mockResolvedValue(undefined)
  await configurar()
  await emitir('menu', 'proyectos')
  await tecla('Enter')
  expect(datos()[0]).toBe('fi no lo escribeconfig.json tiene comentarios')
  expect(opciones()).toEqual(['Copiar el proyecto, para pegarlo en «proyectos»', 'Abrir configuración'])
  await tecla('Enter')
  expect(JSON.parse(station.api.escribirPortapapeles.mock.lastCall![0] as string)).toEqual({
    id: 'web',
    nombre: 'Web',
    carpeta: '~/web',
    procesos: [
      { id: 'claude', nombre: 'Claude', agente: 'claude' },
      { id: 'dev', nombre: 'dev', comando: 'npm run dev' },
    ],
    verificar: 'npm run test',
  })
  await tecla('ArrowDown')
  await tecla('Enter')
  expect(station.api.abrirConfig).toHaveBeenCalledOnce()
  expect(station.api.anadirProyecto).not.toHaveBeenCalled()
})

it('una carpeta que no vale sale apagada con su motivo; sin nada que ofrecer, cómo empezar', async () => {
  station.api.mirarCarpeta.mockResolvedValue({ nombre: 'web', motivo: 'su ruta lleva caracteres que no se ven' })
  await configurar()
  await emitir('menu', 'proyectos')
  expect(opciones()).toEqual(['Añadir web como proyecto, no se puede: su ruta lleva caracteres que no se ven'])
  await tecla('Enter')
  expect(datos()).toEqual([])
  await tecla('Escape')
  station.api.mirarCarpeta.mockResolvedValue(null)
  await emitir('menu', 'proyectos')
  expect(screen.getByText(/Entra en la suya con cd y vuelve a ⌘P/)).toBeVisible()
})

it('⌫ quita el proyecto tras confirmar; escribiendo, borra lo escrito', async () => {
  station.api.mirarCarpeta.mockResolvedValue(null)
  await configurar(TIENDA, WEB)
  await emitir('intentos', [{ ...encargoVista(), proyecto: 'tienda' }])
  await emitir('menu', 'proyectos')
  expect(pie()).toEqual(['↵ abrir', '⌫ quitar'])
  fireEvent.change(campo(), { target: { value: 'ti' } })
  expect(pie()).toEqual(['↵ abrir'])
  fireEvent.change(campo(), { target: { value: '' } })
  await tecla('Backspace')
  expect(opciones()).toEqual(['Quitar de fi'])
  expect(datos()).toEqual([
    'Sale de config.jsonel proyecto · 2 procesos',
    'Carpeta~/tienda · no se toca, ni sus terminales abiertas',
    'Intentos1 sin descartar; desde ⌘P ya no se verán',
    'Copia~/.fi/config.json.anterior',
  ])
  await tecla('Escape')
  expect(opciones()).toHaveLength(2)
  await tecla('Backspace')
  await tecla('Enter')
  expect(station.api.quitarProyecto).toHaveBeenCalledExactlyOnceWith('tienda', '~/tienda')
  expect(barra()).toHaveTextContent('Tienda quitado de fi')

  station.api.quitarProyecto.mockRejectedValueOnce(new Error('ese proyecto cambió'))
  await tecla('Backspace')
  await tecla('Enter')
  expect(screen.getByRole('alert')).toHaveTextContent('ese proyecto cambió')
})
