// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CabeceraPanel } from '../src/renderer/CabeceraPanel.js'

afterEach(cleanup)

describe('CabeceraPanel', () => {
  it('con la sidebar oculta ofrece mostrarla desde el selector que usa App para el foco', () => {
    const onMostrarSidebar = vi.fn()
    const { container } = render(<CabeceraPanel titulo="zsh" sidebarOculta onMostrarSidebar={onMostrarSidebar} />)
    const boton = screen.getByRole('button', { name: 'Mostrar barra lateral' })
    expect(boton).toBe(container.querySelector('.cabecera-panel.franja-arrastre .btn-sidebar'))
    expect(boton).toHaveAttribute('title', 'Mostrar barra lateral (⌘B)')
    fireEvent.click(boton)
    expect(onMostrarSidebar).toHaveBeenCalledOnce()
    expect(screen.getByText('zsh')).toHaveClass('cabecera-titulo')
  })

  it('con la sidebar visible solo queda el título', () => {
    render(<CabeceraPanel titulo="fi" sidebarOculta={false} onMostrarSidebar={vi.fn()} />)
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.getByText('fi')).toBeInTheDocument()
  })
})
