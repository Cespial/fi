import { expect, test } from 'vitest'
import type { SessionInfo } from '@estacion/protocol'
import { groupSessions } from '../src/renderer/group-sessions.js'

const HOME = '/Users/x'

function sesion(over: Partial<SessionInfo> & { id: string; liveCwd: string }): SessionInfo {
  return {
    name: null,
    cwd: over.liveCwd,
    title: '',
    command: null,
    createdAt: 1,
    alive: true,
    exitCode: null,
    ...over,
  }
}

test('agrupa por liveCwd con la carpeta como etiqueta', () => {
  const groups = groupSessions(
    [
      sesion({ id: 'a', liveCwd: '/u/kelsen' }),
      sesion({ id: 'b', liveCwd: '/u/kelsen' }),
      sesion({ id: 'c', liveCwd: '/u/tribai' }),
    ],
    HOME,
  )
  expect(groups).toHaveLength(2)
  expect(groups.map((g) => g.label).sort()).toEqual(['kelsen', 'tribai'])
})

test('el grupo del home se titula ~', () => {
  const groups = groupSessions([sesion({ id: 'a', liveCwd: HOME })], HOME)
  expect(groups[0]!.label).toBe('~')
})

test('dentro del grupo, la más antigua primero: orden estable', () => {
  const groups = groupSessions(
    [sesion({ id: 'nueva', liveCwd: '/p', createdAt: 2 }), sesion({ id: 'vieja', liveCwd: '/p', createdAt: 1 })],
    HOME,
  )
  expect(groups[0]!.sessions.map((s) => s.id)).toEqual(['vieja', 'nueva'])
})

test('los grupos se ordenan por su sesión más antigua, no por recencia', () => {
  const groups = groupSessions(
    [
      sesion({ id: 'g2-nueva', liveCwd: '/b', createdAt: 3 }),
      sesion({ id: 'g1-vieja', liveCwd: '/a', createdAt: 1 }),
      sesion({ id: 'g2-vieja', liveCwd: '/b', createdAt: 2 }),
    ],
    HOME,
  )
  // La sesión más antigua de /a es createdAt 1 y la de /b es 2: /a primero.
  expect(groups.map((g) => g.label)).toEqual(['a', 'b'])
})

test('una sesión se muda de grupo cuando cambia su liveCwd', () => {
  const antes = groupSessions([sesion({ id: 'a', liveCwd: '/p' })], HOME)
  const despues = groupSessions([sesion({ id: 'a', liveCwd: '/q' })], HOME)
  expect(antes[0]!.label).toBe('p')
  expect(despues[0]!.label).toBe('q')
})
