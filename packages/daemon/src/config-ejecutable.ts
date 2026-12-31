import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  avisoDeDesconfianza,
  esArchivoRegular,
  fusionarEjecutables,
  type ConfigEjecutable,
} from '@estacion/protocol/proyectos'

/** Único punto del daemon y de `fi-bucle` donde se abre, se comprueba y se lee `config.json`. Lanza si no se puede leer. */
export function leerConfigEjecutable(home: string): ConfigEjecutable & { encabezado: boolean; claro: boolean } {
  const ruta = join(home, '.fi', 'config.json')
  // `O_NONBLOCK`: abrir un FIFO sin escritor esperaría para siempre.
  const archivo = openSync(ruta, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    // Permisos y contenido del mismo archivo abierto: no se puede cambiar entre medias.
    const datos = fstatSync(archivo)
    const carpetas = [dirname(ruta), dirname(realpathSync(ruta))].map((carpeta) => statSync(carpeta))
    const aviso = avisoDeDesconfianza(datos, carpetas, process.getuid!())
    let crudo: unknown = null
    try {
      if (esArchivoRegular(datos)) crudo = JSON.parse(readFileSync(archivo, 'utf8'))
    } catch (error) {
      // Mal escrito y además ajeno: pesa más lo segundo, y no vale nada de lo anterior.
      if (aviso === null) throw error
    }
    const { encabezado, tema } = (crudo ?? {}) as { encabezado?: unknown; tema?: unknown }
    return { ...fusionarEjecutables(crudo, aviso), encabezado: encabezado !== false, claro: tema === 'claro' }
  } finally {
    closeSync(archivo)
  }
}
