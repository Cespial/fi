// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TerminarTerminalDialog } from '../src/renderer/TerminarTerminalDialog.js'

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  })
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute('open')
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('confirmación para terminar terminal', () => {
  const objetivo = { id: 'aaaaaaaaaaaaaaaa', name: 'servidor local' }
  const base = { terminal: objetivo, pending: false, error: null, onConfirm: vi.fn(), onClose: vi.fn() }
  const dialogo = () => screen.getByRole('dialog', { name: 'Terminar proceso' })
  let ahora = 0
  beforeEach(() => {
    ahora = 1_000
    vi.spyOn(performance, 'now').mockImplementation(() => ahora)
  })

  it('pregunta en una línea, con el foco dentro y sus dos salidas con nombre completo', () => {
    const onConfirm = vi.fn()
    const onClose = vi.fn()
    render(<TerminarTerminalDialog {...base} onConfirm={onConfirm} onClose={onClose} />)
    expect(dialogo()).toHaveFocus()
    expect(dialogo()).toHaveAccessibleDescription('¿Terminar «servidor local»?')
    const [confirmar, cancelar] = screen.getAllByRole('button')
    expect(confirmar).toHaveAccessibleName('Terminar proceso')
    expect(confirmar).toHaveTextContent('↵ terminar')
    expect(cancelar).toHaveAccessibleName('Cancelar')
    expect(cancelar).toHaveTextContent('esc cancelar')
    fireEvent.click(confirmar!)
    expect(onConfirm).toHaveBeenCalledOnce()
    fireEvent.click(cancelar!)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('↵ confirma, pero no el de un doble Enter, uno mantenido ni el segundo clic', () => {
    const onConfirm = vi.fn()
    render(<TerminarTerminalDialog {...base} onConfirm={onConfirm} />)
    ahora += 150
    fireEvent.keyDown(dialogo(), { key: 'Enter' })
    ahora += 1_000
    fireEvent.keyDown(dialogo(), { key: 'Enter', repeat: true })
    fireEvent.keyDown(dialogo(), { key: ' ' })
    fireEvent.keyDown(screen.getByRole('button', { name: 'Cancelar' }), { key: 'Enter' })
    fireEvent.click(screen.getByRole('button', { name: 'Terminar proceso' }), { detail: 2 })
    expect(onConfirm).not.toHaveBeenCalled()
    fireEvent.keyDown(dialogo(), { key: 'Enter' })
    expect(onConfirm).toHaveBeenCalledOnce()
  })

  it('Esc cierra si no hay nada pendiente; en curso o mantenido, no, y nunca llega al navegador', () => {
    const onClose = vi.fn()
    const view = render(<TerminarTerminalDialog {...base} onClose={onClose} pending />)
    // `fireEvent` devuelve `false` si se evitó lo que haría el navegador.
    for (let i = 0; i < 5; i++) expect(fireEvent.keyDown(dialogo(), { key: 'Escape' })).toBe(false)
    view.rerender(<TerminarTerminalDialog {...base} onClose={onClose} error="no se pudo" />)
    expect(fireEvent.keyDown(dialogo(), { key: 'Escape', repeat: true })).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
    expect(fireEvent.keyDown(dialogo(), { key: 'Escape' })).toBe(false)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('si el navegador lo cierra a la fuerza, vuelve mientras haya operación o error; si no, avisa al padre', () => {
    const onClose = vi.fn()
    const cerrarALaFuerza = () => {
      const dialog = document.querySelector('dialog')!
      dialog.removeAttribute('open')
      fireEvent(dialog, new Event('close'))
    }
    const view = render(<TerminarTerminalDialog {...base} onClose={onClose} pending />)
    cerrarALaFuerza()
    expect(dialogo()).toHaveAttribute('open')
    expect(dialogo()).toHaveFocus()
    view.rerender(<TerminarTerminalDialog {...base} onClose={onClose} error="no se pudo" />)
    cerrarALaFuerza()
    expect(screen.getByRole('alert')).toHaveTextContent('no se pudo')
    expect(onClose).not.toHaveBeenCalled()
    view.rerender(<TerminarTerminalDialog {...base} onClose={onClose} />)
    cerrarALaFuerza()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('mientras termina no se cancela ni se repite, y un error se puede reintentar', () => {
    const onClose = vi.fn()
    const onConfirm = vi.fn()
    const props = { ...base, onConfirm, onClose }
    const view = render(<TerminarTerminalDialog {...props} pending />)
    expect(dialogo()).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByRole('status')).toHaveTextContent('Terminando proceso…')
    ahora += 1_000
    fireEvent(dialogo(), new Event('cancel', { cancelable: true }))
    fireEvent.keyDown(dialogo(), { key: 'Enter' })
    expect(onClose).not.toHaveBeenCalled()
    expect(onConfirm).not.toHaveBeenCalled()

    view.rerender(<TerminarTerminalDialog {...props} error="termd rechazó la operación" />)
    expect(screen.getByRole('alert')).toHaveTextContent('termd rechazó la operación')
    expect(dialogo()).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Reintentar' })).toHaveTextContent('↵ reintentar')
    fireEvent.keyDown(dialogo(), { key: 'Enter' })
    expect(onConfirm).toHaveBeenCalledOnce()
    fireEvent(dialogo(), new Event('cancel', { cancelable: true }))
    expect(onClose).toHaveBeenCalledOnce()
  })
})
