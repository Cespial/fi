import type { NombreIcono } from './Icono.js'

export type Presentacion = 'una-linea' | 'colapsable' | 'oculta'

export interface ConfigHerramienta {
  presentacion: Presentacion
  /** `null` = sin icono propio. */
  icono: NombreIcono | null
}

/**
 * Config declarativa por herramienta (práctica claudecodeui): el transcript se
 * lee de corrido porque cada herramienta sabe cuánto espacio merece. Lo
 * desconocido cae en `colapsable` — nunca se oculta algo que no reconocemos.
 */
const CONFIG: Record<string, ConfigHerramienta> = {
  Read: { presentacion: 'una-linea', icono: 'archivo' },
  Glob: { presentacion: 'una-linea', icono: 'buscar' },
  Grep: { presentacion: 'una-linea', icono: 'buscar' },
  WebFetch: { presentacion: 'una-linea', icono: 'globo' },
  WebSearch: { presentacion: 'una-linea', icono: 'globo' },
  Bash: { presentacion: 'colapsable', icono: 'terminal' },
  Edit: { presentacion: 'colapsable', icono: 'lapiz' },
  Write: { presentacion: 'colapsable', icono: 'lapiz' },
  NotebookEdit: { presentacion: 'colapsable', icono: 'lapiz' },
  Task: { presentacion: 'colapsable', icono: 'agente' },
  TodoWrite: { presentacion: 'oculta', icono: null },
}

export function configDeHerramienta(nombre: string): ConfigHerramienta {
  return CONFIG[nombre] ?? { presentacion: 'colapsable', icono: null }
}

/** Preview truncado en vez de esconder todo (práctica claude-code-webui). */
export function recortar(texto: string, maxLineas: number): { visible: string; restantes: number } {
  // Un salto final no es una línea más: contarlo mostraría un "+1" fantasma.
  const lineas = texto.replace(/\n$/, '').split('\n')
  if (lineas.length <= maxLineas) return { visible: texto, restantes: 0 }
  return { visible: lineas.slice(0, maxLineas).join('\n'), restantes: lineas.length - maxLineas }
}
