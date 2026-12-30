// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Icono } from '../src/renderer/Icono.js'
import { CARPETA_RENDERER } from './helpers/tokens.js'

afterEach(cleanup)

describe('Icono', () => {
  it('es decorativo, de trazo fino y hereda el color', () => {
    const svg = render(<Icono nombre="terminal" />).container.querySelector('svg')
    expect(svg).toHaveAttribute('aria-hidden', 'true')
    expect(svg).toHaveAttribute('focusable', 'false')
    expect(svg).toHaveAttribute('stroke', 'currentColor')
    expect(svg).toHaveAttribute('stroke-width', '1.5')
    expect(svg).toHaveAttribute('width', '16')
    expect(svg).toHaveClass('fi-icono')
  })

  it('admite el tamaño de meta y clases extra', () => {
    const svg = render(<Icono nombre="cerrar" tam={12} className="otra" />).container.querySelector('svg')
    expect(svg).toHaveAttribute('height', '12')
    expect(svg).toHaveClass('fi-icono', 'otra')
  })

  it('es el único punto de entrada a lucide-react', () => {
    const culpables = readdirSync(CARPETA_RENDERER, { recursive: true, encoding: 'utf8' })
      .filter((archivo) => /\.tsx?$/.test(archivo))
      .filter((archivo) => /from ['"]lucide-react/.test(readFileSync(CARPETA_RENDERER + archivo, 'utf8')))
    expect(culpables).toEqual(['Icono.tsx'])
  })
})
