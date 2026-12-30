// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { leerDecoracionesBusqueda, leerTemaXterm, observarTema } from '../src/renderer/tema-xterm.js'
import { leerTokens } from './helpers/tokens.js'

function estilos(tema: 'oscuro' | 'claro', cambios: Record<string, string> = {}) {
  const tokens = { ...leerTokens()[tema], ...cambios }
  // El espacio inicial imita lo que devuelve getComputedStyle con variables.
  return { getPropertyValue: (nombre: string) => (nombre in tokens ? ` ${tokens[nombre]}` : '') }
}

describe('leerTemaXterm', () => {
  it('lee el tema oscuro de los tokens', () => {
    expect(leerTemaXterm(estilos('oscuro'))).toEqual({
      background: '#000000',
      foreground: '#ededed',
      cursor: '#6b6b6b',
      cursorAccent: '#ffffff',
      selectionBackground: '#ededed',
      selectionForeground: '#000000',
      black: '#1a1a1a',
      red: '#ec6a70',
      green: '#4cb782',
      yellow: '#d9a441',
      blue: '#6090f0',
      magenta: '#c08bd6',
      cyan: '#4fb3c0',
      white: '#c9c9c9',
      brightBlack: '#8a8a8a',
      brightRed: '#f59397',
      brightGreen: '#78d3a4',
      brightYellow: '#e9c26e',
      brightBlue: '#8fb1f8',
      brightMagenta: '#d6ace8',
      brightCyan: '#82d2dc',
      brightWhite: '#ededed',
      scrollbarSliderBackground: 'rgba(255, 255, 255, 0.16)',
      scrollbarSliderHoverBackground: 'rgba(255, 255, 255, 0.28)',
      scrollbarSliderActiveBackground: 'rgba(255, 255, 255, 0.28)',
    })
  })

  it('lee el tema claro de los tokens', () => {
    expect(leerTemaXterm(estilos('claro'))).toMatchObject({
      background: '#ffffff',
      foreground: '#171717',
      blue: '#2253cf',
      brightWhite: '#f0f0f0',
    })
  })

  it('omite los colores sin token para que xterm use los suyos', () => {
    expect(leerTemaXterm({ getPropertyValue: () => '' })).toEqual({})
  })
})

describe('leerDecoracionesBusqueda', () => {
  // xterm descarta el alfa del fondo de una decoración: si llegara el rgba tal
  // cual, la coincidencia se pintaría con el color pleno.
  it('entrega fondos opacos, ya mezclados con el fondo de la terminal', () => {
    expect(leerDecoracionesBusqueda(estilos('oscuro'))).toEqual({
      matchBackground: '#2e2e2e',
      matchBorder: '#8a8a8a',
      matchOverviewRuler: '#8a8a8a',
      activeMatchBackground: '#595959',
      activeMatchBorder: '#ffffff',
      activeMatchColorOverviewRuler: '#ffffff',
    })
  })

  it('acepta el alfa sin cero inicial que deja el minificador', () => {
    const minificado = estilos('oscuro', { '--busqueda-coincidencia': 'rgba(217,164,65,.3)' })
    expect(leerDecoracionesBusqueda(minificado).matchBackground).toBe('#413114')
  })

  it('deja pasar un color que ya es opaco o que no sabe mezclar', () => {
    expect(leerDecoracionesBusqueda(estilos('oscuro', { '--busqueda-coincidencia': '#112233' })).matchBackground).toBe(
      '#112233',
    )
    expect(leerDecoracionesBusqueda(estilos('oscuro', { '--term-fondo': 'black' })).matchBackground).toBe(
      'rgba(255, 255, 255, 0.18)',
    )
  })
})

describe('observarTema', () => {
  afterEach(() => {
    delete document.documentElement.dataset.tema
    delete document.documentElement.dataset.color
  })

  it('avisa cuando cambia data-tema o data-color y calla al soltarlo', async () => {
    const alCambiar = vi.fn()
    const soltar = observarTema(alCambiar)
    document.documentElement.dataset.tema = 'claro'
    await vi.waitFor(() => expect(alCambiar).toHaveBeenCalledOnce())
    document.documentElement.dataset.color = 'true'
    await vi.waitFor(() => expect(alCambiar).toHaveBeenCalledTimes(2))
    document.documentElement.setAttribute('lang', 'es')
    soltar()
    document.documentElement.dataset.tema = 'oscuro'
    await Promise.resolve()
    expect(alCambiar).toHaveBeenCalledTimes(2)
  })
})
