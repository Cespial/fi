// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  alCambiarBloques,
  conservarBloques,
  leerBloques,
  publicarBloques,
  useEstadoBloques,
  type EstadoBloques,
} from '../src/renderer/bloques-store.js'

const ESTADO: EstadoBloques = {
  hayMarcas: true,
  enPrompt: true,
  ultimo: { exit: 1 },
  cerrados: 1,
}

afterEach(() => {
  cleanup()
  publicarBloques('a', null)
  publicarBloques('b', null)
})

describe('useEstadoBloques', () => {
  it('sin sesión o sin publicar devuelve null', () => {
    expect(renderHook(() => useEstadoBloques(null)).result.current).toBeNull()
    expect(renderHook(() => useEstadoBloques('a')).result.current).toBeNull()
  })

  it('se actualiza al publicar y vuelve a null al retirar', () => {
    const { result } = renderHook(() => useEstadoBloques('a'))
    act(() => publicarBloques('a', ESTADO))
    expect(result.current).toEqual(ESTADO)
    act(() => publicarBloques('a', null))
    expect(result.current).toBeNull()
  })

  it('no vuelve a renderizar por lo que publique otra terminal', () => {
    let renders = 0
    renderHook(() => {
      renders += 1
      return useEstadoBloques('a')
    })
    act(() => publicarBloques('b', ESTADO))
    expect(renders).toBe(1)
  })

  it('cambia de sesión con la prop', () => {
    publicarBloques('b', ESTADO)
    const { result, rerender } = renderHook(({ id }) => useEstadoBloques(id), { initialProps: { id: 'a' } })
    expect(result.current).toBeNull()
    rerender({ id: 'b' })
    expect(result.current).toEqual(ESTADO)
  })
})

describe('memoria de las terminales', () => {
  it('olvida solo las que ya no existen, y avisa', () => {
    publicarBloques('a', ESTADO)
    publicarBloques('b', ESTADO)
    const avisar = vi.fn()
    const soltar = alCambiarBloques(avisar)
    conservarBloques(new Set(['a', 'b']))
    expect(avisar).not.toHaveBeenCalled()
    conservarBloques(new Set(['b']))
    soltar()
    publicarBloques('b', null)
    expect(avisar).toHaveBeenCalledOnce()
    expect(leerBloques('a')).toBeNull()
  })

  it('sobrevive a reabrir la ventana y descarta lo que no entiende', async () => {
    publicarBloques('a', ESTADO)
    const guardado = JSON.parse(localStorage.getItem('estacion.bloques')!) as object
    localStorage.setItem(
      'estacion.bloques',
      JSON.stringify({ ...guardado, x: null, y: { ...ESTADO, cerrados: 'uno' }, z: { ...ESTADO, ultimo: 3 } }),
    )
    vi.resetModules()
    const nuevo = await import('../src/renderer/bloques-store.js')
    expect(nuevo.leerBloques('a')).toEqual(ESTADO)
    expect(['x', 'y', 'z'].map(nuevo.leerBloques)).toEqual([null, null, null])

    localStorage.setItem('estacion.bloques', '{roto')
    vi.resetModules()
    expect((await import('../src/renderer/bloques-store.js')).leerBloques('a')).toBeNull()
  })
})
