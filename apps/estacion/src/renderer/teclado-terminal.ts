import { useEffect, type RefObject } from 'react'

const CROMO = '.sidebar, .cabecera-panel, .barra-estado'

export const tecladoEnTerminal = (): boolean => Boolean(document.activeElement?.closest('.terminal-host'))

/** Lleva el teclado a la terminal del panel con foco. */
export function enfocarTerminal(): void {
  document
    .querySelector<HTMLElement>('.panel-caja:not(.panel-sin-foco, [hidden]) .xterm-helper-textarea')
    ?.focus({ preventScroll: true })
}

/**
 * Un clic en la interfaz no le quita el teclado a la terminal. Con Tab y Enter
 * todo sigue siendo alcanzable, y si el foco ya estaba en otra parte (un nombre
 * a medio escribir), el clic lo mueve como siempre.
 */
export function useConservarTeclado(layoutRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const layout = layoutRef.current
    if (layout === null) return
    const alPulsar = (evento: MouseEvent) => {
      if (tecladoEnTerminal() && (evento.target as Element).closest(CROMO) !== null) evento.preventDefault()
    }
    layout.addEventListener('mousedown', alPulsar)
    return () => layout.removeEventListener('mousedown', alPulsar)
  }, [layoutRef])
}
