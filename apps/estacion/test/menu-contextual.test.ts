import { describe, expect, it } from 'vitest'
import {
  plantillaContextual,
  plantillaContextualChat,
  plantillaContextualTerminal,
} from '../src/main/menu-contextual.js'

describe('plantillaContextual', () => {
  it('ofrece copiar, pegar, seleccionar todo, buscar y limpiar', () => {
    expect(plantillaContextual(true).map((i) => i.accion)).toEqual([
      'copiar',
      'pegar',
      'seleccionar-todo',
      'buscar',
      'limpiar',
    ])
  })

  it('deshabilita copiar cuando no hay selección', () => {
    const sinSeleccion = plantillaContextual(false)
    expect(sinSeleccion.find((i) => i.accion === 'copiar')?.enabled).toBe(false)
    expect(sinSeleccion.find((i) => i.accion === 'pegar')?.enabled).toBe(true)
  })

  it('habilita copiar cuando hay selección', () => {
    expect(plantillaContextual(true).find((i) => i.accion === 'copiar')?.enabled).toBe(true)
  })

  it('etiqueta todo en español', () => {
    for (const item of plantillaContextual(true)) {
      expect(item.label).not.toBe('')
      expect(item.label).toMatch(/^[A-ZÁÉÍÓÚÑ]/)
    }
  })
})

describe('plantillaContextualChat', () => {
  it('ofrece renombrar y borrar, ambos habilitados', () => {
    const items = plantillaContextualChat()
    expect(items.map((i) => i.accion)).toEqual(['renombrar', 'borrar'])
    expect(items.every((i) => i.enabled)).toBe(true)
  })
})

describe('plantillaContextualTerminal', () => {
  it('ofrece renombrar, duplicar y matar, todos habilitados', () => {
    const items = plantillaContextualTerminal()
    expect(items.map((i) => i.accion)).toEqual(['renombrar', 'duplicar', 'matar'])
    expect(items.at(-1)?.label).toBe('Terminar proceso')
    expect(items.every((i) => i.enabled)).toBe(true)
  })
})
