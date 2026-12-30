// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BarraEstado } from '../src/renderer/BarraEstado.js'

afterEach(cleanup)

describe('BarraEstado', () => {
  it('pinta segmentos con su tono, separa solo entre ellos y no anuncia cambios', () => {
    const { container } = render(
      <BarraEstado
        izquierda={[
          { id: 'agente', texto: 'shell', principal: true },
          { id: 'directorio', texto: '~/x' },
          { id: 'ultimo', texto: 'código 1', principal: true },
        ]}
        derecha={[]}
      />,
    )
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'off')
    expect(container.querySelectorAll('.segmento-separador')).toHaveLength(2)
    expect(screen.getByText('shell').closest('.segmento')).toHaveClass('segmento-principal')
    expect(screen.getByText('~/x').closest('.segmento')).not.toHaveClass('segmento-principal')
    expect(screen.getByText('código 1').closest('.segmento')).toHaveClass('segmento-principal')
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('un aviso ocupa el lugar de la izquierda, se anuncia y deja la derecha', () => {
    const barra = (texto: string | null, error = false) => (
      <BarraEstado
        izquierda={[{ id: 'agente', texto: 'shell' }]}
        derecha={[{ id: 'x', texto: 'dos' }]}
        aviso={texto === null ? null : { texto, error }}
      />
    )
    const { container, rerender } = render(barra(null))
    // La región ya está montada: si apareciera con el texto dentro, no se anunciaría.
    const region = container.querySelector('[aria-live="polite"]')!
    expect(region).toBeEmptyDOMElement()
    rerender(barra('5 terminales reabiertas.'))
    expect(region).toHaveTextContent('5 terminales reabiertas.')
    expect(region).toHaveAttribute('title', '5 terminales reabiertas.')
    expect(screen.queryByText('shell')).not.toBeInTheDocument()
    expect(screen.getByText('dos')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    rerender(barra('codex: no instalado', true))
    expect(screen.getByRole('alert')).toHaveTextContent('codex: no instalado')
    rerender(barra(null))
    expect(screen.getByText('shell')).toBeInTheDocument()
  })

  it('los segmentos con acción son botones y no le quitan el foco a la terminal', () => {
    const onClick = vi.fn()
    render(<BarraEstado izquierda={[{ id: 'agente', texto: 'claude', titulo: 'Abrir', onClick }]} derecha={[]} />)
    const boton = screen.getByRole('button', { name: 'claude' })
    const presion = createEvent.mouseDown(boton)
    fireEvent(boton, presion)
    expect(presion.defaultPrevented).toBe(true)
    fireEvent.click(boton)
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('al cambiar el valor renueva el texto (para animarlo) sin recrear el botón', () => {
    const barra = (texto: string) => (
      <BarraEstado izquierda={[{ id: 'agente', texto, onClick: vi.fn() }]} derecha={[]} />
    )
    const { rerender } = render(barra('claude'))
    const boton = screen.getByRole('button')
    const texto = screen.getByText('claude')
    rerender(barra('claude'))
    expect(screen.getByText('claude')).toBe(texto)
    rerender(barra('shell'))
    expect(screen.getByRole('button')).toBe(boton)
    expect(texto).not.toBeInTheDocument()
  })
})
