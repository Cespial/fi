// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { alRecibirAccion } from '../src/renderer/acciones.js'
import { cambiaLaLinea, escucharAtajos } from '../src/renderer/atajos-teclado.js'

const SIN = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }

describe('escucharAtajos', () => {
  const acciones: string[] = []
  const alProceso = vi.fn()
  const sueltas: Array<() => void> = []
  let terminal: HTMLTextAreaElement

  beforeEach(() => {
    acciones.length = 0
    alProceso.mockClear()
    Object.defineProperty(window, 'estacion', { configurable: true, value: { onMenu: () => () => undefined } })
    sueltas.push(
      escucharAtajos(),
      alRecibirAccion((accion) => acciones.push(accion)),
    )
    // xterm escucha en captura sobre su textarea.
    terminal = document.body.appendChild(document.createElement('textarea'))
    terminal.addEventListener('keydown', alProceso, true)
  })
  afterEach(() => {
    for (const soltar of sueltas.splice(0)) soltar()
    terminal.remove()
  })
  const pulsar = (key: string, resto: KeyboardEventInit = {}) => {
    const evento = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...resto })
    terminal.dispatchEvent(evento)
    return evento
  }

  it.each([
    ['Tab', { ctrlKey: true }, 'terminal-anterior'],
    ['Enter', { metaKey: true, shiftKey: true }, 'ampliar-panel'],
  ])('%s con %j se atiende antes de que la terminal lo mande al shell', (key, teclas, accion) => {
    expect(pulsar(key, teclas).defaultPrevented).toBe(true)
    // Mantenido no repite la acción, pero tampoco se cuela.
    pulsar(key, { ...teclas, repeat: true })
    expect(acciones).toEqual([accion])
    expect(alProceso).not.toHaveBeenCalled()
  })

  it.each([
    ['Tab', {}],
    ['Tab', { shiftKey: true }],
    ['Tab', { ctrlKey: true, shiftKey: true }],
    ['Enter', {}],
    ['Enter', { metaKey: true }],
    ['Enter', { metaKey: true, shiftKey: true, altKey: true }],
    // Fuera de una terminal es del campo que tenga el teclado.
    ['ArrowUp', { metaKey: true }],
  ])('%s con %j sigue su camino', (key, teclas) => {
    pulsar(key, teclas)
    expect(alProceso).toHaveBeenCalledOnce()
    expect(acciones).toEqual([])
  })

  it('⌘↑ y ⌘↓ son de la terminal, también mantenidas; en una TUI y con otros modificadores siguen su camino', () => {
    const wrap = document.body.appendChild(document.createElement('div'))
    wrap.className = 'terminal-wrap'
    wrap.innerHTML = '<div class="terminal-host"></div><div class="barra-busqueda"></div>'
    wrap.firstElementChild!.append(terminal)
    expect(pulsar('ArrowUp', { metaKey: true }).defaultPrevented).toBe(true)
    pulsar('ArrowUp', { metaKey: true, repeat: true })
    pulsar('ArrowDown', { metaKey: true })
    expect(acciones.splice(0)).toEqual(['comando-anterior', 'comando-anterior', 'comando-siguiente'])
    expect(alProceso).not.toHaveBeenCalled()

    pulsar('ArrowUp', { metaKey: true, altKey: true })
    pulsar('ArrowUp', { metaKey: true, ctrlKey: true })
    pulsar('ArrowUp', { metaKey: true, shiftKey: true })
    pulsar('ArrowUp')
    wrap.classList.add('en-alterna')
    expect(pulsar('ArrowUp', { metaKey: true }).defaultPrevented).toBe(false)
    expect(alProceso).toHaveBeenCalledTimes(5)
    wrap.classList.remove('en-alterna')
    wrap.lastElementChild!.append(terminal)
    pulsar('ArrowUp', { metaKey: true })
    expect(acciones).toEqual([])
    wrap.remove()
  })
})

describe('cambiaLaLinea', () => {
  it.each([
    ['a', {}, true],
    ['Backspace', {}, true],
    ['c', { ctrlKey: true }, true],
    ['Dead', { altKey: true }, true],
    // xterm sí manda estas al proceso con ⌘.
    ['Backspace', { metaKey: true }, true],
    ['Enter', { metaKey: true }, true],
    ['Enter', { altKey: true }, true],
    ['Enter', { shiftKey: true }, true],
    // Envía la línea tal como está.
    ['Enter', {}, false],
    ['Shift', { shiftKey: true }, false],
    ['Meta', { metaKey: true }, false],
    ['k', { metaKey: true }, false],
    ['ArrowLeft', { metaKey: true, altKey: true }, false],
    ['ArrowUp', { metaKey: true }, false],
    ['Tab', { ctrlKey: true }, false],
    ['Enter', { metaKey: true, shiftKey: true }, false],
  ])('%s con %j: %s', (key, teclas, esperado) => {
    expect(cambiaLaLinea({ ...SIN, key, ...teclas })).toBe(esperado)
  })
})
