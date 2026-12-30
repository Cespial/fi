import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import type { DaemonClient } from '@estacion/client'
import type { SessionAttention, SessionInfo } from '@estacion/protocol'
import { beforeEach, expect, it, vi } from 'vitest'
import { CONFIG_POR_DEFECTO, type Config } from '../src/shared/config-tipos.js'
import { atencion } from './helpers/atencion.js'

const electron = vi.hoisted(() => ({
  setBadge: vi.fn(),
  avisos: [] as Array<{ opciones: { title: string; body: string }; emit: (evento: string) => void }>,
}))
vi.mock('electron', async () => {
  const { EventEmitter: Emisor } = await import('node:events')
  class Notification extends Emisor {
    static isSupported = () => true
    show = vi.fn()
    constructor(readonly opciones: { title: string; body: string }) {
      super()
      electron.avisos.push(this)
    }
  }
  return { app: { dock: { setBadge: electron.setBadge } }, Notification }
})

import { conectarAvisos } from '../src/main/conectar-avisos.js'

const ID = 'aaaaaaaaaaaaaaaa'
const sesion: SessionInfo = {
  id: ID,
  name: null,
  cwd: '/tmp/gobia',
  title: 'lo que diga el proceso',
  liveCwd: '/tmp/gobia',
  command: 'pnpm dev',
  createdAt: 1,
  alive: true,
  exitCode: null,
}
const config: Config = {
  ...CONFIG_POR_DEFECTO,
  proyectos: [
    {
      id: 'gobia',
      nombre: 'Gobia',
      carpeta: '/tmp/gobia',
      bucles: [],
      procesos: [{ id: 'dev', nombre: 'dev', comando: 'pnpm dev', agente: null, soloLectura: false }],
    },
  ],
}

function montar() {
  const oyentes = new EventEmitter()
  const suscribir = (canal: string) => (cb: (...args: never[]) => void) => {
    oyentes.on(canal, cb as () => void)
    return () => oyentes.off(canal, cb as () => void)
  }
  const client = {
    onAttention: suscribir('atencion'),
    onSessions: suscribir('sesiones'),
    onStatus: suscribir('status'),
    attentionSeen: vi.fn(),
  }
  const window = Object.assign(new EventEmitter(), {
    foco: false,
    minimizada: false,
    isDestroyed: () => false,
    isFocused: () => window.foco,
    isMinimized: () => window.minimizada,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
  })
  const irATerminal = vi.fn()
  const conexion = conectarAvisos(
    window as unknown as BrowserWindow,
    client as unknown as DaemonClient,
    () => config,
    irATerminal,
  )
  const estado = (...estados: SessionAttention[]) => oyentes.emit('atencion', estados)
  return { ...conexion, client, window, irATerminal, oyentes, estado }
}
const pide = (cambios: Partial<SessionAttention> = {}) =>
  atencion({ id: ID, reason: 'permission', since: Date.now() + 1_000, ...cambios })

beforeEach(() => {
  electron.avisos.length = 0
  electron.setBadge.mockClear()
})

it('avisa cuando conoce la terminal, con el nombre de su proceso, y el clic lleva a ella', () => {
  const { estado, oyentes, window, irATerminal } = montar()
  estado(pide())
  expect(electron.setBadge).toHaveBeenLastCalledWith('1')
  expect(electron.avisos).toHaveLength(0)
  oyentes.emit('sesiones', [sesion])
  expect(electron.avisos.map(({ opciones }) => opciones)).toEqual([
    { title: 'Gobia · dev', body: 'Necesita tu permiso.' },
  ])

  window.minimizada = true
  electron.avisos[0]!.emit('click')
  expect(window.restore).toHaveBeenCalledOnce()
  expect(window.show).toHaveBeenCalledOnce()
  expect(window.focus).toHaveBeenCalledOnce()
  expect(irATerminal).toHaveBeenCalledExactlyOnceWith(ID)
})

it('una terminal reabierta conserva en el aviso el nombre de su proceso', () => {
  const { alCambiarOrigenes, estado, oyentes } = montar()
  alCambiarOrigenes([{ id: ID, cwd: '/tmp/gobia', command: 'pnpm dev' }])
  oyentes.emit('sesiones', [{ ...sesion, command: null }])
  estado(pide())
  expect(electron.avisos[0]!.opciones.title).toBe('Gobia · dev')
})

it('reconectar con el mismo estado no repite el aviso', () => {
  const { estado, oyentes } = montar()
  oyentes.emit('sesiones', [sesion])
  estado(pide())
  oyentes.emit('status', 'disconnected')
  expect(electron.setBadge).toHaveBeenLastCalledWith('')
  oyentes.emit('status', 'connected')
  oyentes.emit('sesiones', [sesion])
  estado(pide())
  expect(electron.avisos).toHaveLength(1)
})

it('la que está a la vista se marca vista al volver el foco a la ventana', () => {
  const { alCambiarVisibles, client, estado, oyentes, window } = montar()
  oyentes.emit('sesiones', [sesion])
  alCambiarVisibles([ID])
  estado(pide({ seq: 7 }))
  expect(client.attentionSeen).not.toHaveBeenCalled()
  window.foco = true
  window.emit('focus')
  expect(client.attentionSeen).toHaveBeenCalledExactlyOnceWith(ID, 7)
})

it('al cerrar la ventana retira la insignia y deja de escuchar', () => {
  const { desmontar, estado, oyentes } = montar()
  oyentes.emit('sesiones', [sesion])
  estado(pide({ since: 1 }))
  desmontar()
  expect(electron.setBadge).toHaveBeenLastCalledWith('')
  estado(pide({ seq: 9 }))
  expect(electron.avisos).toHaveLength(0)
})
