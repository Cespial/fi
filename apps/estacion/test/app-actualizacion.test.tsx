// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionInfo } from '@estacion/protocol'

vi.mock('../src/renderer/TerminalView.js', () => ({
  TerminalView: (props: { sessionId: string }) => <div className="terminal-host" data-testid={props.sessionId} />,
}))

import { App } from '../src/renderer/App.js'
import { publicarAtencion } from '../src/renderer/atencion-store.js'
import { CLAVE_ESPACIO, type EspacioGuardado } from '../src/renderer/espacio-guardado.js'
import { TerminarActualizacionDialog } from '../src/renderer/TerminarActualizacionDialog.js'
import { hayAlgoCorriendo } from '../src/renderer/useActualizacion.js'
import { atencion } from './helpers/atencion.js'
import { createStation, session, SESSION_A, SESSION_B, SESSION_C } from './helpers/estacion-falsa.js'

const AVISO = 'fi se actualizó · ⌘K, terminar la actualización'
const PENDIENTE = 'actualización pendiente'
const SIN_VUELTA = { terminales: 0, conLinea: 0 }
const COMANDO = 'Terminar la actualización…'

let station: ReturnType<typeof createStation>
const emitir = (canal: string, ...args: unknown[]) => act(async () => station.emit(canal, ...args))
const enBarra = () => screen.queryByText(AVISO, { selector: '.barra-estado-aviso' })
async function abrir(sesiones: SessionInfo[]): Promise<void> {
  await act(async () => void render(<App />))
  await emitir('atencion', [])
  await emitir('sessions', sesiones)
}
async function enPaleta(): Promise<HTMLElement | null> {
  await emitir('menu', 'paleta')
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'actualización' } })
  return screen.queryByRole('option', { name: COMANDO })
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
})

describe('actualización a medias', () => {
  it('al día no dice ni ofrece nada', async () => {
    await abrir([session(SESSION_A)])
    expect(enBarra()).toBeNull()
    expect(screen.queryByRole('button', { name: PENDIENTE })).toBeNull()
    expect(await enPaleta()).toBeNull()
  })

  it('aunque otro aviso lo pise, el pie lo sigue diciendo, y un clic abre la confirmación', async () => {
    station.api.actualizacionPendiente.mockResolvedValue(true)
    await abrir([session(SESSION_A)])
    await emitir('error', { message: 'otra cosa' })
    expect(enBarra()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: PENDIENTE }))
    expect(screen.getByRole('dialog', { name: 'Terminar la actualización' })).toBeInTheDocument()
  })

  it('lo dice una vez y se retira; ⌘K lo ofrece mientras dure', async () => {
    station.api.actualizacionPendiente.mockResolvedValue(true)
    await abrir([session(SESSION_A)])
    expect(enBarra()).toBeInTheDocument()
    act(() => void vi.advanceTimersByTime(8_000))
    expect(enBarra()).toBeNull()
    expect(screen.getByRole('button', { name: PENDIENTE })).toBeInTheDocument()

    await emitir('status', 'disconnected')
    await emitir('status', 'connected')
    expect(enBarra()).toBeNull()
    expect(await enPaleta()).toBeInTheDocument()
    await emitir('menu', 'paleta')

    station.api.actualizacionPendiente.mockResolvedValue(false)
    await emitir('status', 'disconnected')
    await emitir('status', 'connected')
    expect(await enPaleta()).toBeNull()
  })

  it('⌘K la termina tras confirmar: guarda lo que hay, y al volver vacío lo reabre sin ejecutar', async () => {
    station.api.actualizacionPendiente.mockResolvedValue(true)
    const sesiones = [
      session(SESSION_A, { cwd: '/p', liveCwd: '/p', command: 'pnpm dev' }),
      session(SESSION_B, { cwd: '/q', liveCwd: '/q' }),
      session(SESSION_C, { alive: false, exitCode: 0 }),
    ]
    await abrir(sesiones)
    fireEvent.click((await enPaleta())!)
    const dialogo = screen.getByRole('dialog', { name: 'Terminar la actualización' })
    expect(dialogo).toHaveTextContent(
      'Se cerrarán 2 terminales, 1 terminal que ya terminó y 1 proceso en marcha. Vuelven en su carpeta, sin el historial en pantalla; 1 con su línea escrita, sin ejecutar.',
    )
    expect(dialogo).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }))
    expect(screen.queryByRole('dialog', { name: 'Terminar la actualización' })).toBeNull()
    expect(station.api.terminarActualizacion).not.toHaveBeenCalled()

    fireEvent.click((await enPaleta())!)
    let terminar!: () => void
    station.api.terminarActualizacion.mockImplementation(
      () => new Promise<undefined>((resolver) => (terminar = () => resolver(undefined))),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar y terminar' }))
    expect(screen.getByText('Terminando la actualización…')).toBeInTheDocument()
    // Guardado ya, sin esperar a la agrupación, y a salvo de las bajas que vengan.
    await emitir('sessions', [])
    const guardadas = (JSON.parse(localStorage.getItem(CLAVE_ESPACIO)!) as EspacioGuardado).terminales
    expect(guardadas.map(({ carpeta, prefill }) => [carpeta, prefill])).toEqual([
      ['/p', 'pnpm dev'],
      ['/q', null],
    ])

    station.api.actualizacionPendiente.mockResolvedValue(false)
    await emitir('status', 'disconnected')
    await emitir('atencion', null)
    await emitir('status', 'connected')
    await emitir('atencion', [])
    await emitir('sessions', [])
    await act(async () => terminar())
    expect(screen.queryByRole('dialog', { name: 'Terminar la actualización' })).toBeNull()
    expect(station.api.create.mock.calls.map(([opciones]) => opciones)).toEqual([
      { cwd: '/p', command: null, cols: 80, rows: 24, prefill: 'pnpm dev' },
      { cwd: '/q', command: null, cols: 80, rows: 24 },
    ])
    expect(await enPaleta()).toBeNull()
  })

  it('un agente a mitad de turno se ve antes de confirmar', async () => {
    station.api.actualizacionPendiente.mockResolvedValue(true)
    await abrir([session(SESSION_A, { name: 'Gobia' }), session(SESSION_B)])
    await emitir('atencion', [
      atencion({ id: SESSION_A, state: 'busy', source: 'hook' }),
      atencion({ id: SESSION_B, state: 'busy', source: 'mark' }),
    ])
    fireEvent.click((await enPaleta())!)
    expect(screen.getByText('«Gobia» está trabajando y se cortará.').tagName).toBe('STRONG')
  })

  it('si mientras se lee el error fi se recupera sola, la confirmación se quita', async () => {
    station.api.actualizacionPendiente.mockResolvedValue(true)
    station.api.terminarActualizacion.mockRejectedValue(new Error('No arrancó.'))
    await abrir([session(SESSION_A)])
    fireEvent.click((await enPaleta())!)
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Cerrar y terminar' })))
    station.api.actualizacionPendiente.mockResolvedValue(false)
    await emitir('status', 'disconnected')
    await emitir('status', 'connected')
    expect(screen.queryByRole('dialog', { name: 'Terminar la actualización' })).toBeNull()
  })

  it('si no se pudo, lo explica y deja reintentar', async () => {
    station.api.actualizacionPendiente.mockResolvedValue(true)
    station.api.terminarActualizacion.mockRejectedValue(new Error('No terminó a tiempo.'))
    await abrir([session(SESSION_A)])
    fireEvent.click((await enPaleta())!)
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Cerrar y terminar' })))
    expect(screen.getAllByRole('alert').some((alerta) => alerta.textContent === 'No terminó a tiempo.')).toBe(true)
    expect(screen.getByRole('button', { name: 'Reintentar' })).toBeInTheDocument()
  })
})

it.each([
  [0, 0, 0, 'No hay nada abierto que cerrar.'],
  [0, 2, 0, 'Se cerrarán 2 terminales que ya terminaron.'],
  [1, 0, 0, 'Se cerrará 1 terminal.'],
  [3, 1, 2, 'Se cerrarán 3 terminales, 1 terminal que ya terminó y 2 procesos en marcha.'],
])('la confirmación cuenta %i terminales, %i terminadas y %i procesos', (terminales, terminadas, procesos, texto) => {
  const nada = { pending: false, error: null, onConfirm: vi.fn(), onClose: vi.fn() }
  render(
    <TerminarActualizacionDialog
      {...nada}
      {...{ terminales, terminadas, procesos, vuelta: SIN_VUELTA }}
      trabajando={[]}
    />,
  )
  expect(screen.getByRole('dialog')).toHaveTextContent(texto)
})

it.each([
  [1, 1, 0, 'Vuelve en su carpeta, sin el historial en pantalla.'],
  [1, 1, 1, 'Vuelve en su carpeta, sin el historial en pantalla; con su línea escrita, sin ejecutar.'],
  [3, 3, 1, 'Vuelven en su carpeta, sin el historial en pantalla; 1 con su línea escrita, sin ejecutar.'],
  [17, 16, 0, 'Vuelven 16, en su carpeta, sin el historial en pantalla.'],
  [1, 0, 0, 'No se reabren.'],
])('de %i terminales vuelven %i, %i con su línea', (terminales, vuelven, conLinea, texto) => {
  const nada = { pending: false, error: null, onConfirm: vi.fn(), onClose: vi.fn() }
  const vuelta = { terminales: vuelven, conLinea }
  render(
    <TerminarActualizacionDialog
      {...nada}
      {...{ terminales, vuelta }}
      terminadas={0}
      procesos={0}
      trabajando={['a', 'b']}
    />,
  )
  expect(screen.getByRole('dialog')).toHaveTextContent('2 agentes están trabajando y se cortarán. Se cerrar')
  expect(screen.getByRole('dialog')).toHaveTextContent(texto)
})

describe('hayAlgoCorriendo', () => {
  const shell = session(SESSION_A)
  const conComando = session(SESSION_A, { command: 'pnpm dev' })
  const bucle = session(SESSION_A, { command: 'fi-bucle app/verde' })
  const marcas = { hayMarcas: true, ultimo: null, cerrados: 1 }
  it.each([
    ['un shell en su prompt', shell, atencion({ state: 'idle', source: 'mark' }), null, false],
    ['algo tecleado a mano', shell, atencion({ state: 'busy', source: 'mark' }), null, true],
    ['un comando que ya terminó', conComando, atencion({ state: 'done', source: 'mark' }), null, false],
    ['un agente que espera', shell, atencion({ state: 'idle', source: 'hook' }), null, true],
    ['un bucle en marcha', bucle, atencion({ state: 'busy', source: 'hook' }), null, true],
    ['un bucle terminado', bucle, atencion({ state: 'done', source: 'hook', reason: 'loop-ok' }), null, false],
    // Un daemon 3.7 no informa: quedan las marcas que vio la vista y el comando.
    ['3.7: en el prompt', conComando, null, { ...marcas, enPrompt: true }, false],
    ['3.7: ocupado', shell, null, { ...marcas, enPrompt: false }, true],
    ['3.7: con comando y sin marcas', conComando, null, null, true],
    ['3.7: un shell sin marcas', shell, null, null, false],
  ])('%s', (_caso, sesion, estado, bloques, corre) => {
    expect(hayAlgoCorriendo(sesion, estado, bloques)).toBe(corre)
  })
})
