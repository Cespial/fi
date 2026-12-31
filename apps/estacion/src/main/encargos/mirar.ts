import { conMarcas, INVISIBLE } from '@estacion/protocol/invisibles'
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import {
  esIdDeEncargo,
  MAX_ENCARGOS,
  MAX_TEXTO_ENCARGO,
  type Encargo,
  type EstadoEncargos,
} from '../../shared/encargos.js'
import { huellaDe } from './huella.js'

export interface Peticion {
  raiz: string
  /** Las firmas de la mirada anterior: lo que no ha cambiado desde entonces ya está entero. */
  anteriores: Record<string, string>
  /** `id firma` de lo ya visto. */
  vistos: string[]
  /** El que el usuario pidió traer aunque no esté en el Mac. */
  forzar: string | null
}

export interface Mirada extends EstadoEncargos {
  firmas: Record<string, string>
  /** Hay alguno llegando: conviene volver a mirar pronto. */
  llegando: boolean
}

const MAX_CARPETAS = 64
const MAX_ARCHIVOS = 500
/** Ningún texto que quepa ocupa más. */
const MAX_BYTES = MAX_TEXTO_ENCARGO * 4 + 3
/** Los nombres que caben en una frase para un agente sin cambiarla: letras, números y puntuación corriente. */
const NOMBRE_SEGURO = /^[\p{L}\p{M}\p{N} ._,()+&-]{1,120}$/u
const INVISIBLES = new RegExp(`[${INVISIBLE}]`, 'gu')
const MARCAS = /⟨U\+[0-9A-F]{4,6}⟩/g

const claveDeVisto = (id: string, firma: string) => `${id} ${firma}`
const limpiar = (texto: string, maximo: number) =>
  Array.from(
    texto
      .replace(/\s+/gu, ' ')
      .replace(INVISIBLES, '')
      .replace(/\p{Cs}/gu, '')
      .trim(),
  )
    .slice(0, maximo)
    .join('')

/** `de:` en las primeras líneas, entre `---` o suelto, y la primera línea que ya no es encabezado. */
export function leerCabecera(texto: string): { autor: string | null; titulo: string } {
  const lineas = texto.split('\n').map((linea) => linea.trim())
  let desde = lineas.findIndex((linea) => linea !== '')
  if (desde === -1) return { autor: null, titulo: '' }
  let autor: string | null = null
  const conMarco = lineas[desde] === '---'
  if (conMarco) desde++
  for (let i = desde; i < Math.min(lineas.length, desde + 20); i++) {
    const campo = /^([\p{L}-]{1,20}):(?:\s+(.*))?$/u.exec(lineas[i]!)
    if (campo === null) {
      if (conMarco && lineas[i] !== '---') continue
      desde = conMarco ? i + 1 : i
      break
    }
    // Solo letras, números y poco más: acaba dentro de una frase para el agente.
    if (campo[1]!.toLowerCase() === 'de') {
      autor =
        limpiar(
          (campo[2] ?? '')
            .replace(MARCAS, '')
            .replace(INVISIBLES, '')
            .replace(/[^\p{L}\p{M}\p{N} ._-]/gu, ' '),
          24,
        ) || null
    }
    // Sin marco, `Asunto: …` al principio también puede ser el encargo: solo se salta `de:`.
    else if (!conMarco) {
      desde = i
      break
    }
    if (!conMarco) desde = i + 1
  }
  const titulo = lineas.slice(desde).find((linea) => linea !== '') ?? ''
  return { autor, titulo: limpiar(titulo.replace(/^#+\s*/, ''), 160) }
}

// `\p{L}` y `\p{M}` incluyen algunos que no se ven, como U+3164 y los selectores de variación.
const esNombreSeguro = (nombre: string) => NOMBRE_SEGURO.test(nombre) && nombre.search(INVISIBLES) === -1

interface Candidato {
  id: string
  carpeta: string
  nombre: string
  size: number
  mtimeMs: number
  blocks: number
}

/** `cambia`: ya no es el de la lista; se volverá a mirar. */
function leer(ruta: string, size: number): Buffer | 'cambia' | 'ilegible' {
  let fd: number | undefined
  try {
    // Ni un enlace puesto después del `lstat`, ni una tubería que espere para siempre.
    fd = openSync(ruta, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const antes = fstatSync(fd)
    // La carpeta también pudo cambiarse por un enlace.
    if (!antes.isFile() || antes.size !== size || realpathSync(ruta) !== ruta) return 'cambia'
    const bytes = readFileSync(fd)
    const despues = fstatSync(fd)
    return bytes.length === size && despues.size === size && despues.mtimeMs === antes.mtimeMs ? bytes : 'cambia'
  } catch {
    return 'ilegible'
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function texto(bytes: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n?/g, '\n')
  } catch {
    return null
  }
}

/**
 * Lo que hay en `<raiz>/<proyecto>/`, sin bajar más y sin escribir nada. Es
 * síncrono: corre en un proceso aparte, porque leer de Google Drive puede
 * quedarse esperando minutos.
 */
export function mirar({ raiz, anteriores, vistos, forzar }: Peticion): Mirada {
  const firmas: Record<string, string> = {}
  const candidatos: Candidato[] = []
  const yaVistos = new Set(vistos)
  let real: string
  let carpetas: string[]
  try {
    real = realpathSync(raiz)
    carpetas = readdirSync(real, { withFileTypes: true })
      .filter((entrada) => entrada.isDirectory() && !entrada.name.startsWith('.'))
      .map(({ name }) => name)
      .slice(0, MAX_CARPETAS)
  } catch {
    return { problema: 'carpeta', encargos: [], firmas, llegando: false }
  }
  for (const carpeta of carpetas) {
    let nombres: string[]
    try {
      nombres = readdirSync(join(real, carpeta))
    } catch {
      continue
    }
    const deEncargo = nombres.filter(
      (nombre) => /\.(?:md|gdoc)$/i.test(nombre) && !nombre.startsWith('.') && !/\.resultado\.md$/i.test(nombre),
    )
    for (const nombre of deEncargo.slice(0, MAX_ARCHIVOS)) {
      const id = `${carpeta}/${nombre}`
      if (!esIdDeEncargo(id)) continue
      try {
        const datos = lstatSync(join(real, carpeta, nombre))
        // Un enlace puede sacar de la carpeta. Uno vacío aún no ha llegado.
        if (!datos.isFile() || datos.size === 0) continue
        const { size, blocks, mtimeMs } = datos
        candidatos.push({ id, carpeta, nombre, size, blocks, mtimeMs })
      } catch {
        // Se fue entre una lectura y otra.
      }
    }
  }

  const encargos: Encargo[] = []
  let llegando = false
  for (const { id, carpeta, nombre, size, blocks, mtimeMs } of candidatos.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    const firma = `${size}-${Math.max(0, Math.trunc(mtimeMs))}`
    firmas[id] = firma
    if (encargos.length === MAX_ENCARGOS || yaVistos.has(claveDeVisto(id, firma))) continue
    const base: Encargo = {
      id,
      carpeta: limpiar(carpeta, 120),
      nombre: limpiar(nombre, 120),
      estado: 'listo',
      firma,
      cuando: mtimeMs,
      autor: null,
      titulo: '',
      texto: '',
      ocultos: false,
      huella: huellaDe(''),
      ruta: null,
    }
    if (/\.gdoc$/i.test(nombre)) encargos.push({ ...base, estado: 'gdoc' })
    else if (![nombre, carpeta].every(esNombreSeguro)) encargos.push({ ...base, estado: 'nombre' })
    else if (size > MAX_BYTES) encargos.push({ ...base, estado: 'largo' })
    // Con tamaño y sin bloques: Drive enseña el nombre, pero el contenido sigue en la nube. Leerlo lo descargaría.
    else if (blocks === 0 && forzar !== id) encargos.push({ ...base, estado: 'sin-descargar' })
    else if (anteriores[id] !== firma && forzar !== id) llegando = true
    else {
      const ruta = join(real, carpeta, nombre)
      const bytes = leer(ruta, size)
      if (bytes === 'cambia') {
        llegando = true
        continue
      }
      const crudo = bytes === 'ilegible' ? null : texto(bytes)
      if (crudo === null || crudo.includes('\0')) encargos.push({ ...base, estado: 'ilegible' })
      else {
        const visible = conMarcas(crudo)
        if (visible.length > MAX_TEXTO_ENCARGO) encargos.push({ ...base, estado: 'largo' })
        else {
          const ocultos = visible !== crudo
          encargos.push({ ...base, ...leerCabecera(visible), texto: visible, ocultos, huella: huellaDe(visible), ruta })
        }
      }
    }
  }
  return { problema: null, encargos, firmas, llegando }
}
