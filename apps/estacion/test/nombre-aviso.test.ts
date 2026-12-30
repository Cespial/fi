import { describe, expect, it } from 'vitest'
import { nombreParaAviso } from '../src/shared/nombre-aviso.js'

const nombre = (name: string | null, proceso: string | null = null, cwd = '/Users/x/gobia') =>
  nombreParaAviso({ name, cwd }, proceso)

describe('nombreParaAviso', () => {
  it('prefiere el nombre del usuario, luego el proceso y luego la carpeta de creación', () => {
    expect(nombre('mía', 'Gobia · dev')).toBe('mía')
    expect(nombre(null, 'Gobia · dev')).toBe('Gobia · dev')
    expect(nombre(null)).toBe('gobia')
  })

  it('no usa el título ni la carpeta viva, que los escribe el proceso', () => {
    const sesion = { name: null, cwd: '/a/b', title: 'pulsa aquí', liveCwd: '/a/urgente' }
    expect(nombreParaAviso(sesion, null)).toBe('b')
  })

  it('quita controles y bidireccionales y colapsa espacios', () => {
    expect(nombre('  a\u202eb\u2066c\u200b  \u0007 d\u001b ')).toBe('abc d')
    expect(nombre('a\nb\tc\u2028d')).toBe('a b c d')
  })

  it('recorta a 40 caracteres sin partir un emoji', () => {
    expect(nombre('a'.repeat(40))).toBe('a'.repeat(40))
    expect(nombre('a'.repeat(41))).toBe(`${'a'.repeat(40)}…`)
    expect(nombre('😀'.repeat(41))).toBe(`${'😀'.repeat(40)}…`)
  })

  it('un candidato que queda vacío cede el turno; sin ninguno, «Terminal»', () => {
    expect(nombre('\u202e', 'Gobia · dev')).toBe('Gobia · dev')
    expect(nombre(' ', '\u200b', '/')).toBe('Terminal')
  })
})
