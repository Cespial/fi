import { Fragment } from 'react'
import type { SegmentoEstado } from './estado-segmentos.js'
import type { AvisoDeBarra } from './useAvisoDeBarra.js'

function Segmento({ segmento }: { segmento: SegmentoEstado }) {
  const { id, texto, titulo, principal, onClick } = segmento
  const contenido = (
    // La clave recrea solo el texto: es lo que se anima cuando cambia, sin
    // perder el foco del botón que lo contiene.
    <span key={texto} className="segmento-valor">
      {texto}
    </span>
  )
  const comunes = {
    className: principal ? 'segmento segmento-principal' : 'segmento',
    'data-segmento': id,
    title: titulo,
  }
  if (onClick === undefined) return <span {...comunes}>{contenido}</span>
  return (
    // Sin mousedown el clic no le quita el foco a la terminal; con Tab sigue siendo enfocable.
    <button type="button" {...comunes} onMouseDown={(evento) => evento.preventDefault()} onClick={onClick}>
      {contenido}
    </button>
  )
}

function Lado({ segmentos }: { segmentos: SegmentoEstado[] }) {
  return (
    <div className="barra-estado-lado">
      {segmentos.map((segmento, indice) => (
        <Fragment key={segmento.id}>
          {indice > 0 && (
            <span className="segmento-separador" aria-hidden="true">
              ·
            </span>
          )}
          <Segmento segmento={segmento} />
        </Fragment>
      ))}
    </div>
  )
}

interface Props {
  izquierda: SegmentoEstado[]
  derecha: SegmentoEstado[]
  /** Mientras está, ocupa el sitio de la izquierda. */
  aviso?: AvisoDeBarra | null
}

export function BarraEstado({ izquierda, derecha, aviso = null }: Props) {
  return (
    // Esta línea cambia demasiado para leerla en voz alta; solo se anuncia el aviso.
    <div className="barra-estado" role="status" aria-live="off" aria-label="Barra de estado">
      {/* Montado siempre: un lector de pantalla no anuncia una región que aparece ya con texto. */}
      <span className="barra-estado-aviso" aria-live="polite" title={aviso?.texto}>
        {aviso !== null && (aviso.error ? <span role="alert">{aviso.texto}</span> : aviso.texto)}
      </span>
      {aviso === null && <Lado segmentos={izquierda} />}
      <Lado segmentos={derecha} />
    </div>
  )
}
