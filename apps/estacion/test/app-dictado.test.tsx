// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SessionInfo } from '@estacion/protocol'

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
import type { EventoDictado } from '../src/shared/dictado.js'
import { createStation, session, SESSION_A, SESSION_B } from './helpers/estacion-falsa.js'

let station: ReturnType<typeof createStation>
let escrito: string[]
const sueltas: Array<() => void> = []
const emitir = (canal: string, ...args: unknown[]) => act(() => station.emit(canal, ...args))
const dice = (evento: { id: number; t: EventoDictado['t'] } & Record<string, unknown>) => emitir('dictado', evento)
const franja = () => screen.queryByRole('group', { name: 'Dictado' })

async function abrir(sesiones: SessionInfo[] = [session(SESSION_A), session(SESSION_B)]) {
  station.api.dictadoDisponible.mockResolvedValue(true)
  await act(async () => void render(<App />))
  emitir('sessions', sesiones)
  screen.getByTestId(SESSION_A).focus()
}
/** ⌘ derecha, dos toques. */
function dobleToque() {
  for (let i = 0; i < 2; i++) {
    fireEvent.keyDown(document.activeElement!, { key: 'Meta', code: 'MetaRight', metaKey: true })
    fireEvent.keyUp(document.activeElement!, { key: 'Meta', code: 'MetaRight' })
  }
}

beforeEach(() => {
  localStorage.clear()
  publicarAtencion(null)
  station = createStation()
  station.api.escribirPortapapeles.mockResolvedValue(undefined)
  Object.defineProperty(window, 'estacion', { configurable: true, value: station.api })
  Element.prototype.scrollIntoView = vi.fn()
  escrito = []
  for (const id of [SESSION_A, SESSION_B]) {
    sueltas.push(
      recibirDictado(id, (texto) => {
        escrito.push(`${id === SESSION_A ? 'A' : 'B'}:${texto}`)
        return true
      }),
    )
  }
})
afterEach(() => {
  for (const soltar of sueltas.splice(0)) soltar()
  cleanup()
})

it('enseña lo que entiende cuando ya escucha, y lo escribe donde empezó aunque cambie el foco', async () => {
  await abrir()
  dobleToque()
  expect(station.api.dictadoEmpezar).toHaveBeenCalledWith(1, true, null)
  expect(franja()).toBeNull()
  expect(document.querySelector('[data-segmento="dictado"]')).toBeNull()
  dice({ id: 1, t: 'escuchando' })
  dice({ id: 1, t: 'parcial', firme: 'Revisa', provisional: 'los cambios' })
  expect(franja()).toHaveTextContent('Revisa los cambios')
  expect(document.querySelector('[data-segmento="dictado"]')).toHaveTextContent('dictando')
  // El teclado no se mueve de la terminal.
  expect(screen.getByTestId(SESSION_A)).toHaveFocus()
  emitir('menu', 'sesion-2')
  // De otro dictado: no cuenta.
  dice({ id: 7, t: 'final', texto: 'ajeno' })
  dice({ id: 1, t: 'final', texto: 'Revisa los cambios' })
  expect(escrito).toEqual(['A:Revisa los cambios '])
  expect(franja()).toBeNull()
  expect(station.api.input).not.toHaveBeenCalled()
})

it('Esc y un dictado en silencio no escriben nada', async () => {
  await abrir()
  dobleToque()
  fireEvent.keyDown(document.activeElement!, { key: 'Escape', code: 'Escape' })
  expect(station.api.dictadoCancelar).toHaveBeenCalledWith(1)
  dice({ id: 1, t: 'final', texto: 'tarde' })
  dobleToque()
  dice({ id: 2, t: 'final', texto: '' })
  expect(escrito).toEqual([])
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('si la terminal se cerró, conserva el texto y ofrece copiarlo', async () => {
  await abrir()
  dobleToque()
  emitir('sessions', [session(SESSION_B)])
  dice({ id: 1, t: 'final', texto: 'no te pierdas' })
  expect(escrito).toEqual([])
  const dialogo = screen.getByRole('dialog', { name: 'Dictado sin escribir' })
  expect(dialogo).toHaveTextContent('no te pierdas')
  fireEvent.click(screen.getByRole('button', { name: 'Copiar el dictado' }))
  expect(station.api.escribirPortapapeles).toHaveBeenCalledWith('no te pierdas')
  expect(screen.queryByRole('dialog', { name: 'Dictado sin escribir' })).toBeNull()
})

/** Mantener ⌘ derecha hasta que empieza. */
async function mantener() {
  fireEvent.keyDown(document.activeElement!, { key: 'Meta', code: 'MetaRight', metaKey: true })
  await vi.waitFor(() => expect(station.api.dictadoEmpezar).toHaveBeenCalled())
}

it('⌘Tab nada más empezar no deja rastro', async () => {
  await abrir()
  await mantener()
  fireEvent.blur(window)
  expect(station.api.dictadoCancelar).toHaveBeenCalledWith(1)
  dice({ id: 1, t: 'final', texto: 'ruido' })
  expect(escrito).toEqual([])
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('al salir de fi con ⌘ abajo tras hablar, lo dicho no se escribe: se ofrece copiarlo', async () => {
  await abrir()
  const reloj = vi.spyOn(performance, 'now')
  await mantener()
  const inicio = performance.now()
  reloj.mockReturnValue(inicio + 1_000)
  fireEvent.blur(window)
  reloj.mockRestore()
  expect(station.api.dictadoTerminar).toHaveBeenCalledWith(1)
  dice({ id: 1, t: 'final', texto: 'algo importante' })
  expect(escrito).toEqual([])
  expect(screen.getByRole('dialog', { name: 'Dictado sin escribir' })).toHaveTextContent('algo importante')
})

it.each([
  ['llega', () => dice({ id: 1, t: 'final', texto: 'corre' }), ['A:corre ', 'Enter']],
  ['falla', () => dice({ id: 1, t: 'error', motivo: 'fallo', texto: '' }), ['Enter']],
  ['se cancela', () => void fireEvent.keyDown(document.activeElement!, { key: 'Escape', code: 'Escape' }), ['Enter']],
])('un Enter tras terminar espera al texto; si %s, sale detrás', async (_caso, acabar, esperado) => {
  await abrir()
  dobleToque()
  fireEvent.keyDown(document.activeElement!, { key: 'Meta', code: 'MetaRight', metaKey: true })
  fireEvent.keyUp(document.activeElement!, { key: 'Meta', code: 'MetaRight' })
  trasElDictado(SESSION_A, () => escrito.push('Enter'))
  expect(escrito).toEqual([])
  acabar()
  expect(escrito).toEqual(esperado)
})

it('si el auxiliar cae, lo dice; y si había texto, lo conserva', async () => {
  await abrir()
  dobleToque()
  dice({ id: 1, t: 'escuchando' })
  dice({ id: 1, t: 'error', motivo: 'fallo', texto: '' })
  expect(franja()).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent('Dictado: se interrumpió')
  dobleToque()
  dice({ id: 2, t: 'error', motivo: 'fallo', texto: 'a medias' })
  expect(screen.getByRole('dialog', { name: 'Dictado sin escribir' })).toHaveTextContent('a medias')
  station.api.escribirPortapapeles.mockRejectedValueOnce(new Error('sin foco'))
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Copiar el dictado' })))
  expect(screen.getByRole('alert')).toHaveTextContent('Copiar el dictado: sin foco')
})

it('dice cómo arreglar el permiso, y cuándo ya se puede', async () => {
  await abrir()
  dobleToque()
  dice({ id: 1, t: 'error', motivo: 'permiso-dado', texto: '' })
  expect(screen.getByText(/micrófono permitido/)).toBeInTheDocument()
  dobleToque()
  dice({ id: 2, t: 'error', motivo: 'sin-permiso', texto: '' })
  expect(screen.getByRole('alert')).toHaveTextContent('Privacidad y seguridad › Micrófono')
})

it('no dicta a un campo de fi, sin conexión ni donde no se ofrece', async () => {
  await abrir()
  const campo = document.body.appendChild(document.createElement('input'))
  campo.focus()
  dobleToque()
  campo.remove()
  screen.getByTestId(SESSION_A).focus()
  emitir('status', 'disconnected')
  dobleToque()
  cleanup()
  station.api.dictadoDisponible.mockRejectedValue(new Error('x'))
  await act(async () => void render(<App />))
  emitir('sessions', [session(SESSION_A)])
  screen.getByTestId(SESSION_A).focus()
  dobleToque()
  expect(station.api.dictadoEmpezar).not.toHaveBeenCalled()
})
