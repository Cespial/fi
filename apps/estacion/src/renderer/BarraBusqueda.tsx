import { useEffect, useId, useRef, useState } from 'react'
import { etiquetaResultados } from './busqueda.js'

interface Props {
  onBuscar: (texto: string) => void
  onSiguiente: () => void
  onAnterior: () => void
  onCerrar: () => void
  indice: number
  total: number
}

/** El campo de la franja, en el sitio de la barra de estado: así no tapa ninguna coincidencia. Se detiene donde
 * empieza lo que la barra tiene que decir. */
export function BarraBusqueda({ onBuscar, onSiguiente, onAnterior, onCerrar, indice, total }: Props) {
  const [texto, setTexto] = useState('')
  const idTeclas = useId()
  const inputRef = useRef<HTMLInputElement>(null)

  // La barra se monta al abrirse: el foco va al campo sin que el usuario
  // tenga que hacer clic, como en Ghostty.
  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  return (
    <div className="barra-busqueda franja-campo">
      <span className="franja-barra" aria-hidden="true" />
      <span aria-hidden="true">buscar</span>
      <input
        ref={inputRef}
        value={texto}
        aria-label="Buscar en terminal"
        aria-describedby={idTeclas}
        onChange={(e) => {
          setTexto(e.target.value)
          onBuscar(e.target.value)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            onCerrar()
          } else if (e.key === 'Enter') {
            e.preventDefault()
            if (e.shiftKey) onAnterior()
            else onSiguiente()
          }
        }}
      />
      <span id={idTeclas} className="solo-lector">
        Enter, siguiente; Mayúsculas Enter, anterior; Escape cierra.
      </span>
      <span className="barra-busqueda-contador" role="status" aria-live="polite" aria-atomic="true">
        {etiquetaResultados(indice, total, texto !== '')}
      </span>
    </div>
  )
}
