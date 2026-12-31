import type { BrowserWindow } from 'electron'
import type { DaemonClient } from '@estacion/client'
import type { EntradaBandeja } from '@estacion/protocol'
import { beforeEach, expect, it, vi } from 'vitest'
import { entradaBandeja } from './helpers/rutinas.js'

const electron = vi.hoisted(() => ({
  avisos: [] as Array<{ opciones: { title: string; body: string }; emit: (evento: string) => void }>,
}))
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  class Notification extends EventEmitter {
    static isSupported = () => true
    show = vi.fn()
    constructor(readonly opciones: { title: string; body: string }) {
      super()
      electron.avisos.push(this)
    }
  }
  return { Notification }
})

import { conectarAvisosDeRutinas } from '../src/main/avisos-rutinas.js'

const LUEGO = Date.now() + 60_000

function montar() {
  let emitir = (_estado: { bandeja: EntradaBandeja[] }) => {}
  const baja = vi.fn()
  const client = {
    onRoutines: (cb: typeof emitir) => {
      emitir = cb
      return baja
    },
  }
  const window = {
    isDestroyed: () => false,
    isMinimized: () => true,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
  }
  const abrir = vi.fn()
  const soltar = conectarAvisosDeRutinas(window as unknown as BrowserWindow, client as unknown as DaemonClient, abrir)
  return { llega: (...bandeja: EntradaBandeja[]) => emitir({ bandeja }), window, abrir, soltar, baja }
}

beforeEach(() => {
  electron.avisos.length = 0
})

it('dice de qué rutina es y nunca lo que escribió el modelo; el clic abre la bandeja', () => {
  const { llega, window, abrir } = montar()
  llega(entradaBandeja({ cuando: LUEGO, frase: 'dato privado', nombre: 'Run\u202ener' }))
  expect(electron.avisos.map(({ opciones }) => opciones)).toEqual([
    { title: 'Gobia · Runner', body: 'Hay algo que revisar.' },
  ])
  electron.avisos[0]!.emit('click')
  expect(window.restore).toHaveBeenCalled()
  expect(window.focus).toHaveBeenCalled()
  expect(abrir).toHaveBeenCalledOnce()
})

it('una vez por entrada, y nada de lo que ya estaba ni de un cambio de definición', () => {
  const { llega } = montar()
  const nueva = entradaBandeja({ tipo: 'errores', cuando: LUEGO })
  const vieja = entradaBandeja({ id: '00000000000000e2', cuando: 1 })
  const cambio = entradaBandeja({ id: '00000000000000e3', tipo: 'cambio', cuando: LUEGO })
  llega(vieja, nueva, cambio)
  llega(vieja, nueva, cambio)
  expect(electron.avisos.map(({ opciones }) => opciones.body)).toEqual(['No terminó bien.'])
})

it('al cerrar la ventana deja de escuchar', () => {
  const { soltar, baja } = montar()
  soltar()
  expect(baja).toHaveBeenCalledOnce()
})
