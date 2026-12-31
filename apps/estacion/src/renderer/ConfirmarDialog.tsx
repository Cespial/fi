import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'

interface Props {
  /** Nombre accesible del diálogo; a la vista queda la pregunta. */
  titulo: string
  pregunta: ReactNode
  /** Lo que hay que saber antes de aceptar. */
  detalle?: ReactNode
  /** El verbo de la pista, y el nombre completo de la acción. */
  verbo: string
  confirmar: string
  /** El verbo de la pista de esc. */
  cancelar?: string
  enCurso: string
  pending: boolean
  error: string | null
  onConfirm: () => void
  onClose: () => void
}

/** El segundo golpe de un doble Enter cae aquí: no puede confirmar nada. */
const DOBLE_PULSACION_MS = 300

/**
 * Confirmación de algo que cierra procesos, en la franja inferior. Se monta
 * abierta; el padre es dueño de la operación. El foco lo tiene el propio diálogo:
 * solo ↵ confirma, y un espacio de lo que se estuviera tecleando no hace nada.
 */
export function ConfirmarDialog(props: Props) {
  const { titulo, pregunta, detalle, verbo, confirmar, cancelar = 'cancelar' } = props
  const { enCurso, pending, error, onConfirm, onClose } = props
  const dialogRef = useRef<HTMLDialogElement>(null)
  const abiertoRef = useRef(0)

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) return
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
    }
    abiertoRef.current = performance.now()
    dialog.focus()
    return () => {
      if (!dialog.open) return
      if (typeof dialog.close === 'function') dialog.close()
      else dialog.removeAttribute('open')
    }
  }, [])

  // Un botón que se deshabilita suelta el foco: vuelve al diálogo.
  useEffect(() => dialogRef.current?.focus(), [pending])

  const alTeclear = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key === 'Escape') {
      // Aquí y no en `cancel`: tras varios Esc seguidos Chromium cierra aunque se le diga que no.
      event.preventDefault()
      // Uno mantenido no se lleva un error que acaba de salir.
      if (!event.repeat && !pending) onClose()
      return
    }
    // En «esc cancelar», Enter es ese botón.
    if (event.key !== 'Enter' || (event.target as Element).matches('[data-cancelar]')) return
    event.preventDefault()
    if (event.repeat || pending || performance.now() - abiertoRef.current < DOBLE_PULSACION_MS) return
    onConfirm()
  }

  return (
    <dialog
      ref={dialogRef}
      className="franja confirmacion"
      tabIndex={-1}
      aria-label={titulo}
      aria-describedby="confirmacion-pregunta confirmacion-detalle"
      aria-busy={pending}
      onKeyDown={alTeclear}
      onCancel={(event) => {
        event.preventDefault()
        if (!pending) onClose()
      }}
      // Si aun así se cerró: vuelve mientras haya algo que esperar o que leer, y si no, el padre se entera.
      onClose={() => {
        const dialog = dialogRef.current
        if (dialog === null || dialog.open) return
        if (!pending && error === null) return onClose()
        dialog.showModal()
        dialog.focus()
      }}
    >
      <p id="confirmacion-pregunta" className="franja-campo">
        <span className="franja-barra" aria-hidden="true" />
        <span className="franja-linea">{pregunta}</span>
      </p>
      {detalle !== undefined && (
        <p id="confirmacion-detalle" className="franja-detalle">
          {detalle}
        </p>
      )}
      {error !== null && (
        <p className="franja-detalle franja-error" role="alert">
          {error}
        </p>
      )}
      <div className="franja-pie">
        {pending ? (
          <span role="status">{enCurso}</span>
        ) : (
          <>
            <button
              type="button"
              aria-label={error === null ? confirmar : 'Reintentar'}
              // El segundo clic de un doble clic en la paleta también cae aquí.
              onClick={(event) => {
                if (event.detail < 2) onConfirm()
              }}
            >
              ↵ {error === null ? verbo : 'reintentar'}
            </button>
            <button
              type="button"
              aria-label={cancelar === 'cancelar' ? 'Cancelar' : 'Cerrar'}
              data-cancelar=""
              onClick={onClose}
            >
              esc {cancelar}
            </button>
          </>
        )}
      </div>
    </dialog>
  )
}
