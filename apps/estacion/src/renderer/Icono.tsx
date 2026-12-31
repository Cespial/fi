import { PanelLeft, type LucideIcon } from 'lucide-react'

export type NombreIcono = 'panel-lateral'

const ICONOS: Record<NombreIcono, LucideIcon> = { 'panel-lateral': PanelLeft }

/**
 * Único punto de entrada a `lucide-react`. Siempre decorativo: el nombre
 * accesible lo pone el control que lo contiene.
 */
export function Icono({ nombre }: { nombre: NombreIcono }) {
  const Trazo = ICONOS[nombre]
  return <Trazo size={16} strokeWidth={1.5} aria-hidden="true" focusable="false" className="fi-icono" />
}
