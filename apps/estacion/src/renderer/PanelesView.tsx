import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent as EventoDeRaton,
} from 'react'
import {
  cajas,
  divisores,
  enfocar,
  fijarProporcion,
  PROPORCION_MAX,
  PROPORCION_MIN,
  type Caja,
  type Disposicion,
  type Divisor,
} from './paneles.js'
import type { SalidaPedida } from './salida-terminal.js'
import { TerminalView } from './TerminalView.js'

export interface PropsPaneles {
  disposicion: Disposicion
  /** Sesiones cuya `TerminalView` sigue montada (`siguientesMontadas`); incluye las visibles. */
  montadas: readonly string[]
  /** Hay un chat o un borrador delante: el árbol se conserva, sin nada visible ni con foco. */
  oculto: boolean
  /** Sesiones a las que fi no envía teclas. */
  soloLectura: ReadonlySet<string>
  /** Sesiones cuyas teclas se descartan por ahora; se pregunta con cada una. */
  retieneTeclas?: (sesion: string) => boolean
  fontSize: number
  fontFamily: string
  copiarAlSeleccionar: boolean
  onCopiarSalida?: (salida: SalidaPedida) => void
  /** Clic en un panel, arrastre o doble clic en un divisor. */
  onCambiar: (siguiente: Disposicion) => void
}

const PASO_TECLADO = 0.05

const enPorcentaje = ({ x, y, ancho, alto }: Caja): CSSProperties => ({
  left: `${x * 100}%`,
  top: `${y * 100}%`,
  width: `${ancho * 100}%`,
  height: `${alto * 100}%`,
})

/**
 * Un contenedor plano: cada `TerminalView` es hermana de las demás con
 * `key = sessionId`, dentro de una caja que se posiciona. Anidarlas como el
 * árbol las remontaría al dividir, y remontar pierde las marcas.
 */
export function PanelesView({ disposicion, montadas, oculto, soloLectura, onCambiar, ...terminal }: PropsPaneles) {
  const lienzoRef = useRef<HTMLDivElement>(null)
  // Un arrastre dura muchos renders y el árbol puede cambiar a mitad (un
  // proceso que termina): cada paso parte de lo último, no de lo que había al empezar.
  const actualRef = useRef({ disposicion, onCambiar })
  useLayoutEffect(() => {
    actualRef.current = { disposicion, onCambiar }
  })

  const cambiar = (por: (d: Disposicion) => Disposicion) => {
    const { disposicion: antes, onCambiar: avisar } = actualRef.current
    const siguiente = por(antes)
    if (siguiente !== antes) avisar(siguiente)
  }

  const hojas = cajas(disposicion)
  return (
    <div className="paneles" ref={lienzoRef} hidden={oculto || hojas.length === 0}>
      {/* Orden fijo, no el de uso: React reordenaría moviendo nodos, y un nodo
          que se mueve pierde el foco y su scroll. */}
      {[...montadas].sort().map((sesion) => {
        const hoja = hojas.find((una) => una.sesion === sesion)
        const conFoco = hoja !== undefined && hoja.hoja === disposicion.foco
        const clase = conFoco ? 'panel-caja' : 'panel-caja panel-sin-foco'
        const alEntrar = hoja === undefined ? undefined : () => cambiar((d) => enfocar(d, hoja.hoja))
        return (
          <div
            key={sesion}
            data-sesion={sesion}
            className={clase}
            role="presentation"
            hidden={hoja === undefined}
            style={hoja === undefined ? undefined : enPorcentaje(hoja.caja)}
            onMouseDownCapture={alEntrar}
            // Un clic en el margen dejaría el teclado sin dueño.
            onMouseDown={(evento) => {
              if ((evento.target as Element).closest('.xterm, .barra-busqueda') === null) evento.preventDefault()
            }}
            onFocusCapture={alEntrar}
          >
            <TerminalView
              {...terminal}
              sessionId={sesion}
              visible={hoja !== undefined && !oculto}
              conFoco={conFoco && !oculto}
              soloLectura={soloLectura.has(sesion)}
              medida={hoja && `${hoja.caja.ancho}×${hoja.caja.alto}`}
            />
          </div>
        )
      })}
      {divisores(disposicion).map((divisor) => (
        <DivisorPanel
          key={divisor.division}
          divisor={divisor}
          medirLienzo={() => lienzoRef.current!.getBoundingClientRect()}
          onProporcion={(proporcion) => cambiar((d) => fijarProporcion(d, divisor.division, proporcion))}
        />
      ))}
    </div>
  )
}

interface PropsDivisor {
  divisor: Divisor
  medirLienzo: () => DOMRect
  onProporcion: (proporcion: number) => void
}

function DivisorPanel({ divisor, medirLienzo, onProporcion }: PropsDivisor) {
  const { eje, proporcion, caja, region } = divisor
  const enFila = eje === 'fila'
  const [arrastrando, setArrastrando] = useState(false)
  const soltarRef = useRef<(() => void) | null>(null)
  // Si la división desaparece a mitad del arrastre, sus oyentes se van con ella.
  useEffect(() => () => soltarRef.current?.(), [])

  const empezar = (evento: EventoDeRaton) => {
    // Ni selección de texto ni foco: el teclado sigue en la terminal.
    evento.preventDefault()
    if (evento.button !== 0) return
    soltarRef.current?.()
    const lienzo = medirLienzo()
    const largo = enFila ? region.ancho * lienzo.width : region.alto * lienzo.height
    const inicio = enFila ? evento.clientX : evento.clientY
    const mover = (e: MouseEvent) => {
      // El botón se soltó donde no llegó el `mouseup`.
      if ((e.buttons & 1) === 0) return soltar()
      if (largo > 0) onProporcion(proporcion + ((enFila ? e.clientX : e.clientY) - inicio) / largo)
    }
    const soltar = () => {
      soltarRef.current = null
      setArrastrando(false)
      window.removeEventListener('mousemove', mover)
      window.removeEventListener('mouseup', soltar)
    }
    soltarRef.current = soltar
    setArrastrando(true)
    window.addEventListener('mousemove', mover)
    window.addEventListener('mouseup', soltar)
  }

  const conTeclado = (evento: KeyboardEvent) => {
    if (evento.metaKey || evento.ctrlKey || evento.altKey) return
    const [menos, mas] = enFila ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown']
    if (evento.key === menos) onProporcion(proporcion - PASO_TECLADO)
    else if (evento.key === mas) onProporcion(proporcion + PASO_TECLADO)
    else if (evento.key === 'Enter') onProporcion(0.5)
    else return
    evento.preventDefault()
  }

  return (
    // Un `separator` que se puede enfocar es un control (ARIA 1.2); la regla lo toma por decoración.
    /* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */
    <div
      className={`divisor-panel divisor-${eje}${arrastrando ? ' arrastrando' : ''}`}
      role="separator"
      aria-label="Cambiar el tamaño de los paneles"
      aria-orientation={enFila ? 'vertical' : 'horizontal'}
      aria-valuemin={PROPORCION_MIN * 100}
      aria-valuemax={PROPORCION_MAX * 100}
      aria-valuenow={Math.round(proporcion * 100)}
      tabIndex={0}
      style={enPorcentaje(caja)}
      onMouseDown={empezar}
      onDoubleClick={() => onProporcion(0.5)}
      onKeyDown={conTeclado}
    />
    /* eslint-enable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */
  )
}
