import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { cerrarDialogo, cerrarFranja } from './cerrar-franja.js'

interface Props<T> {
  /** `null` = cerrada. Uno distinto con ella abierta la empieza de nuevo. */
  contenido: T | null
  clase: string
  idTitulo: string
  onCerrar: () => void
  /** `apertura`: distinta cada vez que se abre; como `key`, empieza de cero. */
  children: (contenido: T, apertura: number) => ReactNode
}

/** La franja inferior con el teclado dentro. El foco va a su campo, y al cerrarla vuelve a donde estaba. */
export function DialogoFranja<T>({ contenido, clase, idTitulo, onCerrar, children }: Props<T>) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  // Lo que se pinta sobrevive a `contenido = null` mientras dura el fundido de salida.
  const [pintado, setPintado] = useState<T | null>(contenido)
  const [apertura, setApertura] = useState(0)
  const [previo, setPrevio] = useState(contenido)
  if (contenido !== previo) {
    setPrevio(contenido)
    if (contenido !== null) {
      setPintado(contenido)
      setApertura(apertura + 1)
    }
  }
  const montada = pintado !== null

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) return
    if (contenido !== null) {
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') dialog.showModal()
        else dialog.setAttribute('open', '')
      }
      dialog.querySelector<HTMLElement>('input, textarea')?.focus()
      return
    }
    cerrarDialogo(dialog)
    let vigente = true
    // La salida la anima el CSS: aquí solo se espera a que termine, dure lo que dure.
    const animaciones = typeof dialog.getAnimations === 'function' ? dialog.getAnimations() : []
    void Promise.allSettled(animaciones.map((animacion) => animacion.finished)).then(() => {
      if (vigente) setPintado(null)
    })
    return () => {
      vigente = false
    }
  }, [contenido, apertura])

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    return () => cerrarDialogo(dialog)
  }, [montada])

  if (pintado === null) return null

  const cerrar = () => {
    cerrarFranja()
    onCerrar()
  }
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Es el clic fuera; con teclado cierra Esc.
    <dialog
      ref={dialogRef}
      className={`franja ${clase}`}
      aria-labelledby={idTitulo}
      onCancel={(event) => {
        event.preventDefault()
        cerrar()
      }}
      // Chromium puede cerrarla sin preguntar; el padre no se quedaría creyéndola abierta.
      onClose={() => {
        if (dialogRef.current?.open === false) onCerrar()
      }}
      onMouseDown={(event) => {
        // El contenido cubre toda la caja: pulsar el propio diálogo es pulsar su fondo.
        if (event.target === event.currentTarget) cerrar()
        // Pulsar una fila o una pista no le quita el foco al campo.
        if (!(event.target as Element).matches('input, textarea')) event.preventDefault()
      }}
    >
      {children(pintado, apertura)}
    </dialog>
  )
}
