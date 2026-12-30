// @vitest-environment jsdom

import { act, cleanup, fireEvent, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { alRecibirAccion, emitirAccion } from '../src/renderer/acciones.js'
import { DURACION_AVISO_MS, useAvisoDeBarra } from '../src/renderer/useAvisoDeBarra.js'

beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(window, 'estacion', { configurable: true, value: { onMenu: () => () => undefined } })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('avisos en la barra', () => {
  const montar = () => {
    const { result } = renderHook(() => useAvisoDeBarra())
    return {
      texto: () => result.current.aviso?.texto ?? null,
      avisar: (texto: string) => act(() => result.current.avisarEnBarra(texto)),
      fallar: (contexto: string, error: unknown) => act(() => result.current.fallar(contexto, error)),
    }
  }

  it('lo informativo caduca; un error se queda y nadie lo tapa', () => {
    const { texto, avisar, fallar } = montar()
    avisar('listo')
    expect(texto()).toBe('listo')
    act(() => void vi.advanceTimersByTime(DURACION_AVISO_MS))
    expect(texto()).toBeNull()

    fallar('codex', 'no instalado')
    avisar('listo')
    act(() => void vi.advanceTimersByTime(10 * DURACION_AVISO_MS))
    expect(texto()).toBe('codex: no instalado')
  })

  it.each([
    ['un clic', () => fireEvent.mouseDown(document.body)],
    ['Enter', () => fireEvent.keyDown(document.body, { key: 'Enter' })],
    ['una acción de fi', () => act(() => emitirAccion('paleta'))],
  ])('un error se retira con %s, no con otra tecla', (_caso, accion) => {
    const { texto, fallar } = montar()
    fallar('Copiar ruta', new Error('ocupado'))
    fireEvent.keyDown(document.body, { key: 'a' })
    expect(texto()).toBe('Copiar ruta: ocupado')
    accion()
    expect(texto()).toBeNull()
  })

  it('la acción que retira uno puede traer el siguiente', () => {
    const { texto, fallar } = montar()
    fallar('uno', 'x')
    const soltar = alRecibirAccion(() => fallar('dos', 'y'))
    act(() => emitirAccion('matar'))
    soltar()
    expect(texto()).toBe('dos: y')
  })
})
