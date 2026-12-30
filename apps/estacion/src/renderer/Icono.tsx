import {
  Bot,
  ChevronDown,
  FileText,
  Folder,
  GitBranch,
  Globe,
  MessageSquare,
  PanelLeft,
  Pencil,
  Plus,
  Search,
  SquareTerminal,
  X,
  type LucideIcon,
} from 'lucide-react'

export type NombreIcono =
  | 'terminal'
  | 'chat'
  | 'agente'
  | 'buscar'
  | 'cerrar'
  | 'mas'
  | 'chevron-abajo'
  | 'panel-lateral'
  | 'rama'
  | 'carpeta'
  | 'archivo'
  | 'globo'
  | 'lapiz'

const ICONOS: Record<NombreIcono, LucideIcon> = {
  terminal: SquareTerminal,
  chat: MessageSquare,
  agente: Bot,
  buscar: Search,
  cerrar: X,
  mas: Plus,
  'chevron-abajo': ChevronDown,
  'panel-lateral': PanelLeft,
  rama: GitBranch,
  carpeta: Folder,
  archivo: FileText,
  globo: Globe,
  lapiz: Pencil,
}

/**
 * Único punto de entrada a `lucide-react`. Siempre decorativo: el nombre
 * accesible lo pone el control que lo contiene. 12 px solo junto a texto de 11–12.
 */
export function Icono({ nombre, tam = 16, className }: { nombre: NombreIcono; tam?: 16 | 12; className?: string }) {
  const Trazo = ICONOS[nombre]
  return (
    <Trazo
      size={tam}
      strokeWidth={1.5}
      aria-hidden="true"
      focusable="false"
      className={className === undefined ? 'fi-icono' : `fi-icono ${className}`}
    />
  )
}
