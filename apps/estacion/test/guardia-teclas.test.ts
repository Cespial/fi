// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  empezoAqui,
  esperarTerminal,
  noHabraTerminal,
  trasDialogoNativo,
  vigilarTeclas,
} from '../src/renderer/guardia-teclas.js'

let ahora: number
let dejar: () => void
const campo = (id: string) => document.getElementById(id)!

/** Si la terminal o el campo de ese id se queda la tecla. */
function pulsar(id: string, key: string, mas: KeyboardEventInit = {}): boolean {
  const evento = new KeyboardEvent('keydown', { key, code: key, bubbles: true, ...mas })
  campo(id).dispatchEvent(evento)
  return empezoAqui(evento)
}
const soltar = (key: string) => void window.dispatchEvent(new KeyboardEvent('keyup', { key, code: key }))
/** Baja y sube. */
function tocar(id: string, key: string, mas: KeyboardEventInit = {}): boolean {
  const suya = pulsar(id, key, mas)
  ahora += 50
  soltar(key)
  return suya
}
function nuevaTerminal(id: string): void {
  document.body.insertAdjacentHTML('beforeend', `<div class="terminal-host"><textarea id="${id}"></textarea></div>`)
}
/** jsdom no emite `focusin` con todos los caminos: se despacha a mano. */
const enfocar = (id: string) => void campo(id).dispatchEvent(new FocusEvent('focusin', { bubbles: true }))

beforeEach(() => {
  ahora = 10_000
  vi.spyOn(performance, 'now').mockImplementation(() => ahora)
  document.body.innerHTML = '<input id="franja" />'
  nuevaTerminal('a')
  nuevaTerminal('b')
  dejar = vigilarTeclas()
})
afterEach(() => {
  dejar()
  vi.restoreAllMocks()
})

it.each(['Enter', 'Escape', 'Tab'])('%s mantenido desde la franja no llega a la terminal', (key) => {
  pulsar('franja', key)
  for (let i = 0; i < 40; i++) {
    ahora += 100
    expect(pulsar('a', key, { repeat: true })).toBe(false)
  }
  // Ni un segundo toque dentro del margen, ni lo que repita ese toque.
  soltar(key)
  ahora += 299
  expect(pulsar('a', key)).toBe(false)
  expect(pulsar('a', key, { repeat: true })).toBe(false)
  soltar(key)
  ahora += 300
  expect(pulsar('a', key)).toBe(true)
  expect(pulsar('a', key, { repeat: true })).toBe(true)
})

it('lo que empieza en una terminal es suyo, repetido o dos veces seguidas, y de ninguna otra', () => {
  expect(tocar('a', 'Enter')).toBe(true)
  expect(pulsar('a', 'Enter')).toBe(true)
  expect(pulsar('a', 'Enter', { repeat: true })).toBe(true)
  expect(pulsar('b', 'Enter', { repeat: true })).toBe(false)
  // Los atajos del menú sí van pasando de panel en panel.
  pulsar('a', 'ArrowRight', { metaKey: true, altKey: true })
  expect(pulsar('b', 'ArrowRight', { metaKey: true, altKey: true, repeat: true })).toBe(true)
})

it('seguir pulsando la misma tecla sin parar solo pierde los primeros 300 ms', () => {
  tocar('franja', 'a')
  const llegan = Array.from({ length: 10 }, () => {
    ahora += 10
    return tocar('a', 'a')
  })
  expect(llegan).toEqual([false, false, false, false, false, true, true, true, true, true])
})

it('escribir otra cosa después de aceptar devuelve el Enter enseguida', () => {
  tocar('franja', 'Enter')
  expect(tocar('a', 'l')).toBe(true)
  expect(tocar('a', 'Enter')).toBe(true)
})

it.each([{ metaKey: true }, { altKey: true }])('con modificadores (%o) también, aunque ⌘ se trague el keyup', (mas) => {
  pulsar('franja', 'Enter', mas)
  ahora += 200
  expect(pulsar('a', 'Enter', { ...mas, repeat: true })).toBe(false)
  if (mas.metaKey) {
    ahora += 200
    soltar('Meta')
  }
  ahora += 200
  expect(pulsar('a', 'Enter', mas)).toBe(false)
})

it('una terminal que se está abriendo: ninguna lo recibe hasta 300 ms después de que tenga el foco', () => {
  pulsar('franja', 'Enter')
  esperarTerminal()
  soltar('Enter')
  ahora += 2_000
  expect(tocar('a', 'Enter')).toBe(false)
  // Volver a pedirla, ya con la pulsación lejos, no cambia lo que se espera.
  ahora += 2_000
  esperarTerminal()
  enfocar('a')
  expect(tocar('a', 'Enter')).toBe(false)
  ahora += 1_000
  nuevaTerminal('nueva')
  enfocar('nueva')
  ahora += 299
  expect(tocar('nueva', 'Enter')).toBe(false)
  ahora += 300
  expect(tocar('nueva', 'Enter')).toBe(true)
  expect(tocar('a', 'Enter')).toBe(true)
})

it('si no llega a abrirse, el Enter vuelve; y sin haber aceptado nada con el teclado no se retiene', () => {
  tocar('franja', 'Enter')
  esperarTerminal()
  ahora += 1_000
  noHabraTerminal()
  expect(tocar('a', 'Enter')).toBe(true)
  esperarTerminal()
  expect(tocar('a', 'Enter')).toBe(true)

  ahora += 1_000
  tocar('franja', 'Enter')
  esperarTerminal()
  ahora += 5_000
  expect(tocar('a', 'Enter')).toBe(true)
})

it('una repetición cuyo principio no se vio (otra app, un diálogo de macOS) no es de nadie', () => {
  expect(pulsar('a', 'Enter', { repeat: true })).toBe(false)
  pulsar('a', 'x')
  window.dispatchEvent(new Event('blur'))
  expect(pulsar('a', 'x', { repeat: true })).toBe(false)
  trasDialogoNativo()
  ahora += 200
  expect(tocar('a', 'Enter')).toBe(false)
  ahora += 300
  expect(tocar('a', 'Enter')).toBe(true)
})

it('el segundo clic de un doble clic en la franja no llega a la terminal que había detrás', () => {
  const recibido = vi.fn()
  document.body.addEventListener('mousedown', recibido)
  const clic = (id: string, detail: number) =>
    campo(id).dispatchEvent(new MouseEvent('mousedown', { detail, bubbles: true, cancelable: true }))
  clic('franja', 1)
  expect(clic('a', 2)).toBe(false)
  expect(recibido).toHaveBeenCalledOnce()
  clic('a', 1)
  expect(clic('a', 2)).toBe(true)
  expect(recibido).toHaveBeenCalledTimes(3)
})
