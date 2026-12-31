export function cerrarDialogo(dialog: HTMLDialogElement | null): void {
  if (!dialog?.open) return
  if (typeof dialog.close === 'function') dialog.close()
  else dialog.removeAttribute('open')
}

/**
 * Cierra ya la franja abierta, no en el siguiente render: `close()` devuelve el foco
 * a la terminal y retira el `inert` del modal. Si lo que se pida después se
 * ejecutara antes, lo que enfoque (búsqueda, renombre, otro panel) lo perdería.
 */
export function cerrarFranja(): void {
  cerrarDialogo(document.querySelector<HTMLDialogElement>('dialog.paleta[open]'))
}
