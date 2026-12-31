import type { Terminal } from '@xterm/xterm'
import { expect, it, vi } from 'vitest'
import { pintarEntreFotogramas } from '../src/renderer/salida-sincronizada.js'

function terminal(pintor: object | undefined = { _isPaused: false, _renderRows: vi.fn() }) {
  let alAbrir: (modos: number[]) => boolean = () => true
  let alPintar = () => {}
  const dispose = vi.fn()
  const term = {
    rows: 24,
    modes: { synchronizedOutputMode: false },
    onRender: (cb: () => void) => {
      alPintar = cb
      return { dispose }
    },
    parser: {
      registerCsiHandler: (_id: object, cb: typeof alAbrir) => {
        alAbrir = cb
        return { dispose }
      },
    },
    _core: { _renderService: pintor },
  }
  let hora = 0
  const soltar = pintarEntreFotogramas(term as unknown as Terminal, () => hora)
  return {
    term,
    soltar,
    dispose,
    pintado: () => alPintar(),
    abrir: (cuando: number, ...modos: number[]) => {
      hora = cuando
      return alAbrir(modos)
    },
  }
}

it('pinta el fotograma ya cerrado solo si hace rato que no se pinta, y la secuencia sigue su camino', () => {
  const _renderRows = vi.fn()
  const { abrir, pintado, term } = terminal({ _isPaused: false, _renderRows })
  expect(abrir(50, 2026)).toBe(false)
  expect(abrir(60, 25)).toBe(false)
  expect(_renderRows).not.toHaveBeenCalled()
  expect(abrir(60, 2026)).toBe(false)
  expect(_renderRows).toHaveBeenCalledExactlyOnceWith(0, 23)
  pintado()
  abrir(100, 2026)
  // Repetir el modo dentro de un fotograma abierto no lo da por terminado.
  term.modes.synchronizedOutputMode = true
  abrir(900, 2026)
  expect(_renderRows).toHaveBeenCalledOnce()
})

it('oculta no pinta, y sin la pieza interna de xterm queda como venía', () => {
  const _renderRows = vi.fn()
  terminal({ _isPaused: true, _renderRows }).abrir(100, 2026)
  expect(_renderRows).not.toHaveBeenCalled()
  const { abrir, soltar, dispose } = terminal(undefined)
  expect(abrir(100, 2026)).toBe(false)
  soltar()
  expect(dispose).toHaveBeenCalledTimes(2)
})
