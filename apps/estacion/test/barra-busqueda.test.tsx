// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { BarraBusqueda } from '../src/renderer/BarraBusqueda.js'

afterEach(cleanup)

it('toma el foco, cuenta los resultados y se maneja entera con el teclado', () => {
  const props = { onBuscar: vi.fn(), onSiguiente: vi.fn(), onAnterior: vi.fn(), onCerrar: vi.fn() }
  const vista = render(<BarraBusqueda {...props} indice={-1} total={0} />)
  const campo = screen.getByRole('textbox', { name: 'Buscar en terminal' })
  const contador = screen.getByRole('status')
  expect(campo).toHaveFocus()
  // Sin botones a la vista, las teclas se dicen a quien no ve la pantalla.
  expect(campo).toHaveAccessibleDescription(/siguiente.*anterior.*cierra/)
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
  expect(contador).toBeEmptyDOMElement()

  fireEvent.change(campo, { target: { value: 'error' } })
  expect(props.onBuscar).toHaveBeenCalledExactlyOnceWith('error')
  expect(contador).toHaveTextContent('sin resultados')
  vista.rerender(<BarraBusqueda {...props} indice={2} total={12} />)
  expect(contador).toHaveTextContent('3 de 12')

  fireEvent.keyDown(campo, { key: 'Enter' })
  expect(props.onSiguiente).toHaveBeenCalledOnce()
  expect(props.onAnterior).not.toHaveBeenCalled()
  fireEvent.keyDown(campo, { key: 'Enter', shiftKey: true })
  expect(props.onAnterior).toHaveBeenCalledOnce()
  fireEvent.keyDown(campo, { key: 'Escape' })
  expect(props.onCerrar).toHaveBeenCalledOnce()
})
