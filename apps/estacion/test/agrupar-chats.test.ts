import { expect, test } from 'vitest'
import type { ChatInfo } from '@estacion/protocol'
import { agruparChats } from '../src/renderer/agrupar-chats.js'

const HOME = '/Users/x'
const AHORA = Date.UTC(2026, 7, 11, 12, 0, 0)
const DIA = 24 * 60 * 60 * 1000

function chat(over: Partial<ChatInfo> & { id: string }): ChatInfo {
  return {
    runtimeId: 'claude-agent-sdk',
    profile: 'native-compat',
    sourceCwd: HOME,
    cwd: HOME,
    worktree: null,
    titulo: 't',
    name: null,
    ultimoMensaje: '',
    estado: 'waiting',
    createdAt: AHORA,
    ultimaActividad: AHORA,
    sessionId: null,
    ...over,
  }
}

test('por recencia agrupa en Hoy, Ayer, Esta semana y Anteriores', () => {
  const grupos = agruparChats(
    [
      chat({ id: 'a', ultimaActividad: AHORA }),
      chat({ id: 'b', ultimaActividad: AHORA - DIA }),
      chat({ id: 'c', ultimaActividad: AHORA - 3 * DIA }),
      chat({ id: 'd', ultimaActividad: AHORA - 30 * DIA }),
    ],
    'recencia',
    AHORA,
    HOME,
  )
  expect(grupos.map((g) => g.label)).toEqual(['Hoy', 'Ayer', 'Esta semana', 'Anteriores'])
})

test('por recencia, dentro del grupo manda la actividad más reciente', () => {
  const grupos = agruparChats(
    [chat({ id: 'viejo', ultimaActividad: AHORA - 3600_000 }), chat({ id: 'nuevo', ultimaActividad: AHORA })],
    'recencia',
    AHORA,
    HOME,
  )
  expect(grupos[0]!.chats.map((c) => c.id)).toEqual(['nuevo', 'viejo'])
})

test('por proyecto agrupa por sourceCwd estable, no por el worktree efectivo', () => {
  const grupos = agruparChats(
    [
      chat({ id: 'a', sourceCwd: HOME, cwd: `${HOME}/.worktrees/a` }),
      chat({ id: 'b', sourceCwd: `${HOME}/kelsen`, cwd: `${HOME}/.worktrees/b` }),
      chat({ id: 'c', sourceCwd: `${HOME}/kelsen`, cwd: `${HOME}/.worktrees/c` }),
    ],
    'proyecto',
    AHORA,
    HOME,
  )
  expect(grupos.map((g) => g.label).sort()).toEqual(['kelsen', '~'])
  expect(grupos.find((grupo) => grupo.label === 'kelsen')?.chats.map((entry) => entry.id)).toEqual(['b', 'c'])
})

test('los grupos vacíos no aparecen', () => {
  const grupos = agruparChats([chat({ id: 'a' })], 'recencia', AHORA, HOME)
  expect(grupos).toHaveLength(1)
  expect(grupos[0]!.label).toBe('Hoy')
})

test('por proyecto, el grupo con actividad más reciente va primero', () => {
  const grupos = agruparChats(
    [
      chat({ id: 'viejo', sourceCwd: '/a', ultimaActividad: AHORA - 5000 }),
      chat({ id: 'nuevo', sourceCwd: '/b', ultimaActividad: AHORA }),
    ],
    'proyecto',
    AHORA,
    HOME,
  )
  expect(grupos.map((g) => g.label)).toEqual(['b', 'a'])
})
