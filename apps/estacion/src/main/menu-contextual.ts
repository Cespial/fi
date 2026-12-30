export interface ItemContextual {
  accion: string
  label: string
  enabled: boolean
}

/**
 * La forma del menú del botón derecho, sin tocar Electron: así se puede probar
 * qué se ofrece y qué queda en gris sin arrancar una ventana.
 */
export function plantillaContextual(haySeleccion: boolean): ItemContextual[] {
  return [
    { accion: 'copiar', label: 'Copiar', enabled: haySeleccion },
    { accion: 'pegar', label: 'Pegar', enabled: true },
    { accion: 'seleccionar-todo', label: 'Seleccionar todo', enabled: true },
    { accion: 'buscar', label: 'Buscar…', enabled: true },
    { accion: 'limpiar', label: 'Limpiar pantalla', enabled: true },
  ]
}

/** El menú del botón derecho sobre una fila de chat en la sidebar. */
export function plantillaContextualChat(): ItemContextual[] {
  return [
    { accion: 'renombrar', label: 'Renombrar', enabled: true },
    { accion: 'borrar', label: 'Borrar', enabled: true },
  ]
}

/** El menú del botón derecho sobre una fila de terminal en la sidebar. */
export function plantillaContextualTerminal(): ItemContextual[] {
  return [
    { accion: 'renombrar', label: 'Renombrar', enabled: true },
    { accion: 'duplicar', label: 'Duplicar', enabled: true },
    { accion: 'matar', label: 'Terminar proceso', enabled: true },
  ]
}
