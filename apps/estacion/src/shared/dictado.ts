export interface DictadoConfig {
  /** macOS no tiene `es-CO`: el más cercano es `es-MX`. */
  idioma: string
  vocabulario: string[]
  /** Lo que el motor oye mal → lo que se quiso decir. */
  correcciones: Record<string, string>
}

export const DICTADO_POR_DEFECTO: DictadoConfig = { idioma: 'es-MX', vocabulario: [], correcciones: {} }

/** El motor pide pocos términos y cortos: con más, empieza a oírlos donde no están. */
export const MAX_VOCABULARIO = 100
const MAX_CORRECCIONES = 200
const MAX_TERMINO = 64
/** Diez minutos hablando rápido no llegan a la cuarta parte. */
export const MAX_TEXTO_DICTADO = 64 * 1024

/** `fallo` es todo lo que no se puede explicar mejor: el auxiliar murió, se colgó o dijo algo que no se entiende. */
export const MOTIVOS_DICTADO = [
  'permiso-dado',
  'sin-permiso',
  'sin-soporte',
  'sin-idioma',
  'sin-modelo',
  'sin-microfono',
  'fallo',
] as const
export type MotivoDictado = (typeof MOTIVOS_DICTADO)[number]

export type EventoDictado = { id: number } & (
  | { t: 'escuchando' }
  | { t: 'parcial'; firme: string; provisional: string }
  | { t: 'final'; texto: string }
  /** `texto`: lo que se alcanzó a entender. */
  | { t: 'error'; motivo: MotivoDictado; texto: string }
)

const esTermino = (valor: unknown): valor is string =>
  typeof valor === 'string' && valor.length <= MAX_TERMINO && /^[^\p{C}\p{Zl}\p{Zp}]+$/u.test(valor)

export function esDictadoConfig(valor: unknown): valor is DictadoConfig {
  if (typeof valor !== 'object' || valor === null) return false
  const { idioma, vocabulario, correcciones } = valor as Record<string, unknown>
  return (
    esIdioma(idioma) &&
    Array.isArray(vocabulario) &&
    vocabulario.length <= MAX_VOCABULARIO &&
    vocabulario.every(esTermino) &&
    typeof correcciones === 'object' &&
    correcciones !== null &&
    Object.keys(correcciones).length <= MAX_CORRECCIONES &&
    Object.entries(correcciones).flat().every(esTermino)
  )
}

function esIdioma(valor: unknown): valor is string {
  return typeof valor === 'string' && /^[a-z]{2,3}-[A-Z]{2}$/.test(valor)
}

/** Lo que valga de la clave `dictado` del archivo; lo demás se queda con su valor por defecto. */
export function fusionarDictado(crudo: unknown): DictadoConfig {
  if (typeof crudo !== 'object' || crudo === null) return DICTADO_POR_DEFECTO
  const { idioma, vocabulario, correcciones } = crudo as Record<string, unknown>
  const pares = typeof correcciones === 'object' && correcciones !== null ? Object.entries(correcciones) : []
  return {
    idioma: esIdioma(idioma) ? idioma : DICTADO_POR_DEFECTO.idioma,
    vocabulario: Array.isArray(vocabulario) ? vocabulario.filter(esTermino).slice(0, MAX_VOCABULARIO) : [],
    correcciones: Object.fromEntries(
      pares.filter((par): par is [string, string] => par.every(esTermino)).slice(0, MAX_CORRECCIONES),
    ),
  }
}

/** Una sola línea y sin nada invisible: lo dictado nunca lleva un Enter ni una secuencia de control. */
export function limpiarDictado(texto: string): string {
  return texto
    .replace(/[\p{Cc}\p{Z}]+/gu, ' ')
    .replace(/\p{C}/gu, '')
    .trim()
}

/** Reemplaza palabras completas, sin distinguir mayúsculas, y de una pasada: lo corregido no se vuelve a corregir. */
export function corregirDictado(texto: string, correcciones: Record<string, string>): string {
  const porOido = new Map(Object.entries(correcciones).map(([oido, dicho]) => [oido.toLowerCase(), dicho]))
  if (porOido.size === 0) return texto
  const alternativas = [...porOido.keys()]
    // La más larga primero: «pul ricues» antes que «pul».
    .sort((a, b) => b.length - a.length)
    // Ni `-` ni `/`: con la bandera `u`, escapar lo que no hace falta es un error de sintaxis.
    .map((oido) => oido.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'))
  const patron = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alternativas.join('|')})(?![\\p{L}\\p{N}_])`, 'giu')
  return texto.replace(patron, (oido) => porOido.get(oido.toLowerCase()) ?? oido)
}

export function esEventoDictado(valor: unknown): valor is EventoDictado {
  if (typeof valor !== 'object' || valor === null) return false
  const evento = valor as Record<string, unknown>
  const esTexto = (campo: unknown) => typeof campo === 'string' && campo.length <= MAX_TEXTO_DICTADO
  if (!esIdDictado(evento.id)) return false
  switch (evento.t) {
    case 'escuchando':
      return true
    case 'parcial':
      return esTexto(evento.firme) && esTexto(evento.provisional)
    case 'final':
      return esTexto(evento.texto)
    case 'error':
      return (MOTIVOS_DICTADO as readonly unknown[]).includes(evento.motivo) && esTexto(evento.texto)
    default:
      return false
  }
}

export function esIdDictado(valor: unknown): valor is number {
  return Number.isSafeInteger(valor) && Number(valor) > 0
}
