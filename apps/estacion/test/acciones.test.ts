import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { alRecibirAccion, emitirAccion } from '../src/renderer/acciones.js'

describe('bus de acciones', () => {
  const delMenu = new Set<(accion: string) => void>()

  beforeEach(() => {
    delMenu.clear()
    vi.stubGlobal('window', {
      estacion: {
        onMenu: (cb: (accion: string) => void) => {
          delMenu.add(cb)
          return () => delMenu.delete(cb)
        },
      },
    })
  })

  afterEach(() => vi.unstubAllGlobals())

  it('entrega una sola vez lo que emite la paleta', () => {
    const cb = vi.fn()
    const soltar = alRecibirAccion(cb)
    emitirAccion('limpiar')
    expect(cb.mock.calls).toEqual([['limpiar']])
    soltar()
  })

  it('reenvía el menú nativo', () => {
    const cb = vi.fn()
    const soltar = alRecibirAccion(cb)
    for (const emitir of delMenu) emitir('buscar')
    expect(cb.mock.calls).toEqual([['buscar']])
    soltar()
  })

  it('al soltar deja de recibir de ambas fuentes sin afectar a los demás', () => {
    const uno = vi.fn()
    const otro = vi.fn()
    const soltarUno = alRecibirAccion(uno)
    const soltarOtro = alRecibirAccion(otro)
    soltarUno()
    emitirAccion('copiar')
    expect(delMenu.size).toBe(1)
    expect(uno).not.toHaveBeenCalled()
    expect(otro).toHaveBeenCalledExactlyOnceWith('copiar')
    soltarOtro()
  })

  it('tolera que un oyente se suelte mientras se reparte la acción', () => {
    const segundo = vi.fn()
    const soltar = alRecibirAccion(() => soltar())
    const soltarSegundo = alRecibirAccion(segundo)
    emitirAccion('pegar')
    expect(segundo).toHaveBeenCalledOnce()
    soltarSegundo()
  })
})
