import { constants, mkdirSync, watch } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  AVISO_JSON_INVALIDO,
  avisoDeDesconfianza,
  esArchivoRegular,
  fusionarEjecutables,
  MAX_AVISOS,
} from '@estacion/protocol/proyectos'
import { acotarFuente, CONFIG_POR_DEFECTO, esTema, type Config } from '../shared/config-tipos.js'
import { fusionarDictado } from '../shared/dictado.js'
import { esCarpetaDeEncargos } from '../shared/encargos.js'

export { CONFIG_POR_DEFECTO, type Config }

export function rutaConfig(): string {
  return join(homedir(), '.fi', 'config.json')
}

/**
 * Un archivo escrito a mano falla de muchas maneras: falta, está vacío, tiene
 * una coma de más, o alguien escribió `fontSize: "grande"`. Ninguna de ellas
 * debe impedir que la app abra, así que cada campo se valida por separado y el
 * que no cuadre se queda con su default. Con un `aviso` de
 * `avisoDeDesconfianza` se ignora lo que acaba en una terminal: agentes, proyectos y dictado.
 */
export function fusionar(crudo: unknown, aviso: string | null = null): Config {
  if (typeof crudo !== 'object' || crudo === null || Array.isArray(crudo)) {
    return { ...CONFIG_POR_DEFECTO, ...fusionarEjecutables(null, aviso) }
  }
  const entrada = crudo as Record<string, unknown>
  const config: Config = { ...CONFIG_POR_DEFECTO, ...fusionarEjecutables(entrada, aviso) }

  if (typeof entrada.fontFamily === 'string' && entrada.fontFamily.trim() !== '') {
    config.fontFamily = entrada.fontFamily
  }
  if (typeof entrada.fontSize === 'number' && Number.isFinite(entrada.fontSize)) {
    // Los topes son los del menú Vista, no unos propios: el archivo no puede
    // pedir un tamaño al que los atajos no puedan volver.
    config.fontSize = acotarFuente(entrada.fontSize)
  }
  if (typeof entrada.copiarAlSeleccionar === 'boolean') {
    config.copiarAlSeleccionar = entrada.copiarAlSeleccionar
  }
  if (esTema(entrada.tema)) config.tema = entrada.tema
  if (typeof entrada.color === 'boolean') config.color = entrada.color
  // Sus correcciones cambian lo que se escribe en una terminal.
  if (aviso === null) config.dictado = fusionarDictado(entrada.dictado)
  const { encargos = null } = entrada
  if (encargos !== null) {
    if (aviso !== null) config.avisos = [aviso]
    else if (esCarpetaDeEncargos(encargos)) config.encargos = encargos
    else config.avisos = ['«encargos» no es una carpeta válida.', ...config.avisos].slice(0, MAX_AVISOS)
  }
  return config
}

/**
 * Lo último que se leyó bien de cada ruta. Una coma de más mientras se edita no
 * puede vaciar los proyectos ni quitar la solo lectura a lo que ya corre.
 */
const ultimasValidas = new Map<string, Config>()

export async function leerConfig(ruta: string = rutaConfig()): Promise<Config> {
  try {
    // Permisos y contenido salen del mismo descriptor: entre dos aperturas por
    // ruta, otro usuario podría cambiar el archivo.
    // `O_NONBLOCK`: abrir un FIFO sin escritor esperaría para siempre.
    const archivo = await open(ruta, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const datos = await archivo.stat()
      const carpetas = await Promise.all([dirname(ruta), dirname(await realpath(ruta))].map((carpeta) => stat(carpeta)))
      const aviso = avisoDeDesconfianza(datos, carpetas, process.getuid!())
      const texto = esArchivoRegular(datos) ? await archivo.readFile('utf8') : 'null'
      let crudo: unknown
      try {
        crudo = JSON.parse(texto)
      } catch {
        // Si el archivo no es de fiar, lo anterior tampoco se conserva.
        if (aviso !== null) return fusionar(null, aviso)
        return { ...(ultimasValidas.get(ruta) ?? CONFIG_POR_DEFECTO), avisos: [AVISO_JSON_INVALIDO] }
      }
      const config = fusionar(crudo, aviso)
      ultimasValidas.set(ruta, config)
      return config
    } finally {
      await archivo.close()
    }
  } catch {
    // Sin archivo o sin permisos: los defaults. Nada de esto puede dejar al
    // usuario sin app.
    ultimasValidas.delete(ruta)
    return { ...CONFIG_POR_DEFECTO }
  }
}

/**
 * Vigila el archivo y avisa con la configuración ya fusionada. Se vigila el
 * DIRECTORIO y no el archivo: muchos editores guardan escribiendo un temporal
 * y renombrando, y un watch sobre el inodo viejo se queda sordo tras el primer
 * guardado.
 */
export function vigilarConfig(ruta: string, alCambiar: (config: Config) => void): () => void {
  const carpeta = join(ruta, '..')
  let temporizador: NodeJS.Timeout | null = null
  let vigilante: ReturnType<typeof watch> | null = null
  try {
    // `fs.watch` exige que la carpeta ya exista. En una instalación nueva
    // `~/.fi` no la crea nadie más —el demonio vive en `~/.termd`, otra
    // carpeta—, así que sin este mkdir el primer arranque nunca vigila nada:
    // el usuario crea su primer `config.json` y no ve la recarga hasta
    // reiniciar, justo lo que esta tarea existe para evitar. Crearla aquí de
    // paso hace la función descubrible.
    mkdirSync(carpeta, { recursive: true, mode: 0o700 })
    vigilante = watch(carpeta, (_evento, archivo) => {
      if (archivo !== null && archivo !== 'config.json') return
      // Un guardado dispara varios eventos; se espera a que amaine.
      if (temporizador) clearTimeout(temporizador)
      temporizador = setTimeout(() => {
        void leerConfig(ruta).then(alCambiar)
      }, 120)
    })
  } catch (error) {
    // Solo se llega aquí si ni siquiera se pudo crear la carpeta (un volumen
    // de solo lectura, por ejemplo): el vigilante queda inerte —sin recarga
    // en vivo— pero la app abre igual, con los defaults o con lo que ya
    // hubiera leído `leerConfig` al arrancar.
    console.warn('no se pudo vigilar la carpeta de configuración', error)
  }
  return () => {
    if (temporizador) clearTimeout(temporizador)
    vigilante?.close()
  }
}
