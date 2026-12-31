import { INVISIBLE } from '@estacion/protocol/invisibles'
/** Qué se puede hacer con un archivo dejado en la carpeta de encargos. Solo `listo` trae texto y ruta. */
export type EstadoEncargo = 'listo' | 'sin-descargar' | 'gdoc' | 'largo' | 'ilegible' | 'nombre'

/** Un archivo que dejó otro. Todo su texto es de terceros: es para pintar, nunca para ejecutar. */
export interface Encargo {
  /** `<carpeta>/<archivo>`, tal como están en el disco. */
  id: string
  /** La carpeta que lo contiene: el proyecto, según quien lo dejó. */
  carpeta: string
  nombre: string
  estado: EstadoEncargo
  /** Tamaño y fecha: si cambian, es otro encargo. */
  firma: string
  /** ms epoch */
  cuando: number
  /** Lo que dice `de:`; no se comprueba. */
  autor: string | null
  titulo: string
  texto: string
  /** Lleva caracteres que no se ven; en `texto` salen como `⟨U+202E⟩`. */
  ocultos: boolean
  /** La de `texto`. */
  huella: string
  /** La de Drive: solo dice dónde dejar el resultado. Absoluta y sin nada que cambie una frase. */
  ruta: string | null
}

export interface EstadoEncargos {
  /** `carpeta`: no está o no deja leerse. `plazo`: no contestó a tiempo. */
  problema: 'carpeta' | 'plazo' | null
  encargos: Encargo[]
}

export const MAX_ENCARGOS = 50
export const MAX_TEXTO_ENCARGO = 8_000
/** Lo que Grok admite en su enlace. */
export const MAX_TEXTO_GROK = 1_000
const MAX_ID = 600
const ESTADOS: ReadonlySet<unknown> = new Set<EstadoEncargo>([
  'listo',
  'sin-descargar',
  'gdoc',
  'largo',
  'ilegible',
  'nombre',
])

const CON_INVISIBLES = new RegExp(`[${INVISIBLE}]`, 'u')

const enUnaLinea = (valor: unknown, maximo: number): valor is string =>
  typeof valor === 'string' && valor.length <= maximo && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(valor)
const limpia = (valor: unknown, maximo: number): valor is string =>
  enUnaLinea(valor, maximo) && !CON_INVISIBLES.test(valor)
export const esRutaLimpia = (valor: unknown): valor is string => limpia(valor, 4_096) && valor.startsWith('/')
export const esHuellaDeEncargo = (valor: unknown): valor is string =>
  typeof valor === 'string' && /^[a-f0-9]{16}$/.test(valor)

export const esIdDeEncargo = (valor: unknown): valor is string =>
  typeof valor === 'string' && valor !== '' && valor.length <= MAX_ID
export const esFirmaDeEncargo = (valor: unknown): valor is string =>
  typeof valor === 'string' && /^\d{1,16}-\d{1,16}$/.test(valor)

/** Como se escribe en `config.json`: `~/…` o absoluta, sin subir de carpeta. */
export const esCarpetaDeEncargos = (valor: unknown): valor is string =>
  limpia(valor, 1_024) && /^~?\/[^/]/.test(valor) && !valor.split('/').includes('..')

function esEncargo(valor: unknown): valor is Encargo {
  if (typeof valor !== 'object' || valor === null) return false
  const { id, carpeta, nombre, estado, firma, cuando, autor, titulo, texto, ocultos, huella, ruta } = valor as Record<
    string,
    unknown
  >
  return (
    esIdDeEncargo(id) &&
    limpia(carpeta, 255) &&
    limpia(nombre, 255) &&
    ESTADOS.has(estado) &&
    esFirmaDeEncargo(firma) &&
    Number.isFinite(cuando) &&
    (autor === null || limpia(autor, 64)) &&
    limpia(titulo, 400) &&
    typeof texto === 'string' &&
    texto.length <= MAX_TEXTO_ENCARGO &&
    !/(?![\n\t])\p{Cc}/u.test(texto) &&
    typeof ocultos === 'boolean' &&
    esHuellaDeEncargo(huella) &&
    (estado === 'listo' ? esRutaLimpia(ruta) : ruta === null)
  )
}

export function esEstadoEncargos(valor: unknown): valor is EstadoEncargos {
  if (typeof valor !== 'object' || valor === null) return false
  const { problema, encargos } = valor as Record<string, unknown>
  return (
    (problema === null || problema === 'carpeta' || problema === 'plazo') &&
    Array.isArray(encargos) &&
    encargos.length <= MAX_ENCARGOS &&
    encargos.every(esEncargo)
  )
}

export const esTextoParaGrok = (valor: unknown): valor is string =>
  typeof valor === 'string' && valor.trim() !== '' && valor.length <= MAX_TEXTO_GROK

/** Hasta donde cabe, sin partir un emoji. */
export function recortarParaGrok(texto: string): { texto: string; recortado: boolean } {
  const limpio = texto
    .replace(/\r\n?/g, '\n')
    .replace(/(?![\n\t])\p{Cc}/gu, '')
    .replace(/\p{Cs}/gu, '\ufffd')
    .trim()
  if (limpio.length <= MAX_TEXTO_GROK) return { texto: limpio, recortado: false }
  return { texto: limpio.slice(0, MAX_TEXTO_GROK).replace(/[\ud800-\udbff]$/, ''), recortado: true }
}
