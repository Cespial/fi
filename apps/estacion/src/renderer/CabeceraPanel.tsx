import { Icono } from './Icono.js'

interface Props {
  titulo: string
  sidebarOculta: boolean
  onMostrarSidebar: () => void
}

/** Título de ventana y zona de arrastre. `franja-arrastre` es el selector con el que App devuelve el foco. */
export function CabeceraPanel({ titulo, sidebarOculta, onMostrarSidebar }: Props) {
  return (
    <header className="cabecera-panel franja-arrastre">
      {sidebarOculta && (
        <button
          type="button"
          className="btn-sidebar fi-boton-icono"
          title="Mostrar barra lateral (⌘B)"
          aria-label="Mostrar barra lateral"
          onClick={onMostrarSidebar}
        >
          <Icono nombre="panel-lateral" />
        </button>
      )}
      <span className="cabecera-titulo">{titulo}</span>
    </header>
  )
}
