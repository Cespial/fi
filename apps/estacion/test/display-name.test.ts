import { expect, test } from 'vitest'
import type { SessionInfo } from '@estacion/protocol'
import { nombreDeCarpeta } from '../src/renderer/proyectos.js'
import { displayName, nombreVisible, shortenPath } from '../src/renderer/display-name.js'

function sesion(over: Partial<SessionInfo>): SessionInfo {
  return {
    id: 'a1b2c3d4e5f60718',
    name: null,
    cwd: '/u/p',
    title: '',
    liveCwd: '/u/p',
    command: null,
    createdAt: 1,
    alive: true,
    exitCode: null,
    ...over,
  }
}

test('el nombre de proceso gana al título vivo, no al renombre manual', () => {
  expect(nombreVisible(sesion({ name: 'mía', title: 'vim' }), 'Gobia · dev')).toBe('mía')
  expect(nombreVisible(sesion({ title: 'vim' }), 'Gobia · dev')).toBe('Gobia · dev')
  expect(nombreVisible(sesion({ title: 'vim' }), null)).toBe('vim')
  expect(nombreVisible(sesion({}), null)).toBe('p')
})

test('el renombre manual manda sobre todo', () => {
  expect(displayName(sesion({ name: 'mia', title: 'claude' }))).toBe('mia')
})

test('sin renombre manda el título vivo', () => {
  expect(displayName(sesion({ title: 'claude' }))).toBe('claude')
})

test('sin título cae a la carpeta del cwd vivo', () => {
  expect(displayName(sesion({ liveCwd: '/Users/x/kelsen' }))).toBe('kelsen')
  expect(displayName(sesion({ liveCwd: '/' }))).toBe('/')
})

test('shortenPath sustituye el home por ~', () => {
  expect(shortenPath('/Users/x', '/Users/x')).toBe('~')
  expect(shortenPath('/Users/x/kelsen', '/Users/x')).toBe('~/kelsen')
  expect(shortenPath('/usr/local', '/Users/x')).toBe('/usr/local')
  expect(shortenPath('/Users/xy', '/Users/x')).toBe('/Users/xy')
})

test('en la carpeta de un proyecto, su nombre en lugar del de la carpeta; lo que diga el usuario o un agente, antes', () => {
  const enWeb = { liveCwd: '/Users/x/web' }
  expect(nombreVisible(sesion({ ...enWeb, title: 'web' }), null, 'Sitio web')).toBe('Sitio web')
  expect(nombreVisible(sesion(enWeb), null, 'Sitio web')).toBe('Sitio web')
  expect(nombreVisible(sesion({ ...enWeb, title: '✳ Migrar' }), null, 'Sitio web')).toBe('✳ Migrar')
  expect(nombreVisible(sesion({ ...enWeb, name: 'mía' }), null, 'Sitio web')).toBe('mía')
  expect(nombreVisible(sesion(enWeb), 'Sitio web · Claude', 'Sitio web')).toBe('Sitio web · Claude')
  const proyecto = (nombre: string, carpeta: string) => ({ id: nombre, nombre, carpeta, procesos: [], bucles: [] })
  const proyectos = [proyecto('Sitio web', '~/web/'), proyecto('Api', '~/web/api')]
  const en = (liveCwd: string) => nombreDeCarpeta(sesion({ liveCwd }), proyectos, '/Users/x')
  expect(['web', 'web/src', 'web/src/ui', 'web/api', 'website', ''].map((una) => en(`/Users/x/${una}`))).toEqual([
    'Sitio web',
    'Sitio web · src',
    'Sitio web · ui',
    'Api',
    null,
    null,
  ])
})
