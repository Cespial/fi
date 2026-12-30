// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { render } from '@testing-library/react'
import { expect, it } from 'vitest'
import paquete from '../package.json' with { type: 'json' }
import { EstadoVacio } from '../src/renderer/EstadoVacio.js'

it('sin terminales enseña la línea del encabezado y cómo abrir una', () => {
  const { container } = render(<EstadoVacio />)
  expect([...container.querySelectorAll('p')].map((linea) => linea.textContent)).toEqual([
    `φ v${paquete.version} · ⌘K comandos`,
    '⌘T terminal',
  ])
})
