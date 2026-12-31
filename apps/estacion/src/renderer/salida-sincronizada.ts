import type { Terminal } from '@xterm/xterm'

/** Sin pintar más de esto, un programa que dibuja se ve parado. */
const MAX_SIN_PINTAR_MS = 50

interface PorDentro {
  _core?: { _renderService?: { _isPaused?: boolean; _renderRows?: (desde: number, hasta: number) => void } }
}

/**
 * Con la salida sincronizada (modo 2026), xterm pinta en el siguiente fotograma del navegador
 * después de que el programa cierra el suyo. Si el programa abre otro enseguida, ese momento
 * cae siempre dentro de uno abierto y no se pinta nunca. Al abrir uno, el anterior está
 * entero en el búfer: si hace rato que no se pinta, se pinta ahí mismo.
 *
 * xterm no tiene una forma pública de pintar ya; si en otra versión no está esta, queda como venía.
 */
export function pintarEntreFotogramas(term: Terminal, ahora: () => number = () => performance.now()): () => void {
  let ultimo = ahora()
  const alPintar = term.onRender(() => {
    ultimo = ahora()
  })
  const alAbrir = term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (modos) => {
    if (modos.includes(2026) && !term.modes.synchronizedOutputMode && ahora() - ultimo > MAX_SIN_PINTAR_MS) {
      const pintor = (term as unknown as PorDentro)._core?._renderService
      if (pintor?._isPaused === false) pintor._renderRows?.(0, term.rows - 1)
    }
    // Quien atiende la secuencia es xterm.
    return false
  })
  return () => {
    alPintar.dispose()
    alAbrir.dispose()
  }
}
