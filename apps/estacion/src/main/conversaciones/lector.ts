import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import zlib from 'node:zlib'
import {
  esCarpetaEscribible,
  esIdConversacion,
  MAX_TITULO,
  type AgenteConversacion,
} from '../../shared/conversaciones.js'
import { enUnaLinea } from './texto.js'

/**
 * Los registros de Claude Code y de Codex: un JSON por línea, en un formato que
 * nadie documenta. Lo que no se entiende se salta.
 */
export interface Archivo {
  ruta: string
  agente: AgenteConversacion
  id: string
  /** Fecha de modificación y tamaño: si no cambian, no se vuelve a leer. */
  mtime: number
  tamano: number
}

export interface Conversacion {
  ruta: string
  agente: AgenteConversacion
  id: string
  carpeta: string
  fecha: number
  titulo: string | null
  /** Lo primero que pidió la persona. `null` también si se abrió con el informe de arranque y tiene título. */
  encargo: string | null
}

/** Si ese primer encargo, ya en una línea, es el que fi manda al abrir un agente. */
export type EsArranque = (encargo: string) => boolean

type Registro = Record<string, unknown>
const TROZO_BYTES = 4 * 1024 * 1024
/** Más larga que esto no es algo que se dijo: es un adjunto o un volcado. */
const MAX_LINEA = 8 * 1024 * 1024
/** El primer encargo puede ir detrás de adjuntos y resultados. */
const MAX_CABECERA = 8 * 1024 * 1024
const COLA_BYTES = 128 * 1024
/** Por archivo, ya descomprimido. */
const MAX_ARCHIVO = 512 * 1024 * 1024
const NUEVA_LINEA = 10
// `O_NONBLOCK`: abrir un FIFO sin escritor esperaría para siempre.
const SOLO_LECTURA = constants.O_RDONLY | constants.O_NONBLOCK

function registro(valor: unknown): Registro | null {
  return typeof valor === 'object' && valor !== null && !Array.isArray(valor) ? (valor as Registro) : null
}
function parsear(linea: string): Registro | null {
  try {
    return registro(JSON.parse(linea))
  } catch {
    return null
  }
}

/** Codex comprime las que llevan tiempo quietas. */
export const estaComprimido = (ruta: string) => ruta.endsWith('.zst')

async function* leerPlano(archivo: FileHandle, desde: number, primero: number, maximo: number): AsyncGenerator<Buffer> {
  for (let leidos = 0; leidos < maximo;) {
    const pedidos = Math.min(leidos === 0 ? primero : TROZO_BYTES, maximo - leidos)
    const { bytesRead, buffer } = await archivo.read(Buffer.allocUnsafeSlow(pedidos), 0, pedidos, desde + leidos)
    if (bytesRead === 0) return
    leidos += bytesRead
    yield buffer.subarray(0, bytesRead)
  }
}

async function* leerComprimido(archivo: FileHandle, maximo: number): AsyncGenerator<Buffer> {
  // Un archivo pequeño puede inflarse a gigas: el tope cuenta lo ya descomprimido.
  const salida = archivo
    .createReadStream({ autoClose: false, highWaterMark: 256 * 1024 })
    .on('error', () => salida.destroy())
    .pipe(zlib.createZstdDecompress({ chunkSize: 1024 * 1024 }))
  let leidos = 0
  for await (const trozo of salida as AsyncIterable<Buffer>) {
    yield trozo
    leidos += trozo.length
    if (leidos >= maximo) return
  }
}

interface Bloque {
  datos: Buffer
  /** Dónde empieza en el archivo (ya descomprimido). */
  en: number
}

interface Tramo {
  desde?: number
  maximo: number
  /** Cuánto leer la primera vez: a menudo basta con el principio. */
  primero?: number
}

/**
 * El archivo en bloques de líneas enteras; el último puede no serlo. Una línea
 * descomunal se salta sin guardarla. Quien lo recorre puede dejarlo en cualquier momento.
 */
async function* bloques(ruta: string, { desde = 0, maximo, primero = TROZO_BYTES }: Tramo): AsyncGenerator<Bloque> {
  const archivo = await open(ruta, SOLO_LECTURA)
  try {
    if (!(await archivo.stat()).isFile()) return
    let resto: Buffer[] = []
    let pendiente = 0
    let saltando = false
    let leido = desde
    for await (const trozo of estaComprimido(ruta)
      ? leerComprimido(archivo, maximo)
      : leerPlano(archivo, desde, primero, maximo)) {
      const corte = trozo.lastIndexOf(NUEVA_LINEA)
      if (corte < 0) {
        if (!saltando) {
          resto.push(trozo)
          pendiente += trozo.length
        }
      } else {
        const principio = saltando ? trozo.indexOf(NUEVA_LINEA) + 1 : 0
        const enteras = trozo.subarray(principio, corte + 1)
        const en = leido + principio - pendiente
        yield { datos: resto.length === 0 ? enteras : Buffer.concat([...resto, enteras]), en }
        resto = [trozo.subarray(corte + 1)]
        pendiente = resto[0]!.length
        saltando = false
      }
      leido += trozo.length
      if (pendiente > MAX_LINEA) {
        resto = []
        pendiente = 0
        saltando = true
      }
    }
    if (pendiente > 0) yield { datos: Buffer.concat(resto), en: leido - pendiente }
  } finally {
    await archivo.close()
  }
}

function* lineasDe(bloque: Buffer): Generator<[inicio: number, fin: number]> {
  for (let inicio = 0; inicio < bloque.length;) {
    const salto = bloque.indexOf(NUEVA_LINEA, inicio)
    const fin = salto < 0 ? bloque.length : salto
    if (fin > inicio) yield [inicio, fin]
    inicio = fin + 1
  }
}

function textoDePartes(contenido: unknown, tipos: readonly string[]): string {
  if (typeof contenido === 'string') return contenido
  if (!Array.isArray(contenido)) return ''
  return contenido
    .flatMap((parte: unknown) => {
      const { type, text } = registro(parte) ?? {}
      return tipos.includes(type as string) && typeof text === 'string' ? [text] : []
    })
    .join('\n')
}

/** Lo que la CLI añade a los mensajes del usuario: instrucciones, contexto, avisos. */
const ANADIDO = /^\s*(?:<[a-z][\w-]*>|# AGENTS\.md|Caveat: )/

interface Dicho {
  texto: string
  /** Lo escribió la persona, y no un aviso, una tarea programada ni otro agente. */
  suyo: boolean
}

function dichoEnClaude(linea: Registro): Dicho | null {
  if ((linea.type !== 'user' && linea.type !== 'assistant') || linea.isMeta === true || linea.isSidechain === true) {
    return null
  }
  const texto = textoDePartes(registro(linea.message)?.content, ['text'])
  const origen = linea.turnOrigin
  return { texto, suyo: linea.type === 'user' && (origen === undefined || origen === null || origen === 'human') }
}

function dichoEnCodex(linea: Registro): Dicho | null {
  const mensaje = linea.type === 'response_item' ? registro(linea.payload) : null
  if (mensaje?.type !== 'message' || (mensaje.role !== 'user' && mensaje.role !== 'assistant')) return null
  const texto = textoDePartes(mensaje.content, ['input_text', 'output_text'])
  const suyo = mensaje.role === 'user'
  return suyo && ANADIDO.test(texto) ? null : { texto, suyo }
}

/** Lo que el usuario o el agente dijeron en esa línea; `null` si es otra cosa (un resultado, un adjunto, un registro). */
function dichoEn(agente: AgenteConversacion, linea: Buffer): Dicho | null {
  if (!puedeSerDicho(agente, linea)) return null
  const datos = parsear(linea.toString('utf8'))
  const dicho = datos && (agente === 'claude' ? dichoEnClaude(datos) : dichoEnCodex(datos))
  return dicho === null || dicho.texto.trim() === '' ? null : dicho
}

/**
 * Descarta sin interpretar el JSON casi todo lo que no es conversación. Dentro
 * de un texto las comillas van escapadas: estas marcas solo pueden ser claves.
 */
function puedeSerDicho(agente: AgenteConversacion, linea: Buffer): boolean {
  if (agente === 'codex') return linea.includes('"type":"message"')
  if (/^\{"type":"(?!user"|assistant")/.test(linea.toString('latin1', 0, 24))) return false
  // La marca de un resultado va al principio de la línea y su texto, detrás.
  if (linea.toString('latin1', 0, 2_048).includes('"type":"tool_result"') && !linea.includes('"type":"text"'))
    return false
  return linea.includes('"type":"user"') || linea.includes('"type":"assistant"')
}

/** En qué partes del archivo se dijo algo. Solo números: el texto nunca se copia al índice. */
export interface Posiciones {
  /** Hasta dónde se ha mirado. Los registros solo crecen: se sigue desde ahí. */
  hasta: number
  /** Principio y longitud de cada línea, por parejas. */
  lineas: number[]
}

/** `null`: se dejó a medias. */
export async function posicionar(
  { ruta, agente }: Pick<Archivo, 'ruta' | 'agente'>,
  previas: Posiciones | undefined,
  sigue: () => boolean,
): Promise<Posiciones | null> {
  const lineas = [...(previas?.lineas ?? [])]
  let hasta = previas?.hasta ?? 0
  for await (const { datos, en } of bloques(ruta, { desde: hasta, maximo: MAX_ARCHIVO })) {
    if (!sigue()) return null
    // A medio escribir: la próxima vez estará entera.
    if (datos.at(-1) !== NUEVA_LINEA) break
    for (const [inicio, fin] of lineasDe(datos)) {
      if (dichoEn(agente, datos.subarray(inicio, fin)) !== null) lineas.push(en + inicio, fin - inicio)
    }
    hasta = en + datos.length
  }
  return { hasta, lineas }
}

/** Lo dicho en esas partes del archivo; `null` si ya no están ahí (el archivo se reescribió). */
export function leerDichos(
  { ruta, agente }: Pick<Archivo, 'ruta' | 'agente'>,
  { lineas }: Posiciones,
): string[] | null {
  const archivo = openSync(ruta, SOLO_LECTURA)
  try {
    if (!fstatSync(archivo).isFile()) return null
    const textos: string[] = []
    for (let i = 0; i < lineas.length; i += 2) {
      const largo = lineas[i + 1]!
      const linea = Buffer.allocUnsafe(largo)
      const dicho = readSync(archivo, linea, 0, largo, lineas[i]!) === largo ? dichoEn(agente, linea) : null
      if (dicho === null) return null
      textos.push(dicho.texto)
    }
    return textos
  } finally {
    closeSync(archivo)
  }
}

/** Lo dicho en un archivo comprimido: no se puede saltar a una parte, hay que recorrerlo. `null`: se dejó a medias. */
export async function recorrerDichos(
  { ruta, agente }: Pick<Archivo, 'ruta' | 'agente'>,
  sigue: () => boolean,
): Promise<string[] | null> {
  const textos: string[] = []
  for await (const { datos } of bloques(ruta, { maximo: MAX_ARCHIVO })) {
    if (!sigue()) return null
    for (const [inicio, fin] of lineasDe(datos)) {
      const dicho = dichoEn(agente, datos.subarray(inicio, fin))
      if (dicho !== null) textos.push(dicho.texto)
    }
  }
  return textos
}

/** Cómo llama Claude Code a la carpeta de un proyecto. */
const nombreDeProyecto = (carpeta: string) => carpeta.replace(/[^A-Za-z0-9]/g, '-')

const comoTitulo = (valor: unknown): string | null =>
  (typeof valor === 'string' && enUnaLinea(valor, MAX_TITULO)) || null
const encargoDe = (dicho: Dicho | null): string | null =>
  dicho?.suyo && !ANADIDO.test(dicho.texto) ? comoTitulo(dicho.texto) : null

async function leerCola(ruta: string, tamano: number): Promise<string[]> {
  const archivo = await open(ruta, SOLO_LECTURA)
  try {
    const desde = Math.max(0, tamano - COLA_BYTES)
    const { bytesRead, buffer } = await archivo.read(Buffer.alloc(COLA_BYTES), 0, COLA_BYTES, desde)
    const lineas = buffer.toString('utf8', 0, bytesRead).split('\n')
    return desde === 0 ? lineas : lineas.slice(1)
  } finally {
    await archivo.close()
  }
}

/** Sin sesión de terminal ni de escritorio detrás: `claude -p`, rutinas y corredores. */
const sinPersona = (entrada: unknown) => typeof entrada === 'string' && entrada.startsWith('sdk')

async function metadatosDeClaude(
  { ruta, mtime, tamano }: Archivo,
  esArranque: EsArranque,
): Promise<Omit<Conversacion, 'ruta' | 'agente' | 'id'> | null> {
  const proyecto = basename(dirname(ruta))
  let carpeta: string | null = null
  let primera: string | null = null
  let deCola: string | null = null
  let interactiva: boolean | null = null
  let encargo: string | null = null
  /** El informe de arranque no distingue una conversación de otra: solo a falta de algo mejor. */
  let informe: string | null = null
  let titulo: string | null = null
  let fecha = Number.NaN
  const mirar = (datos: Registro) => {
    if (typeof datos.entrypoint === 'string') interactiva = interactiva === true || !sinPersona(datos.entrypoint)
    if (esCarpetaEscribible(datos.cwd)) {
      deCola ??= datos.cwd
      // Se reanuda desde donde se abrió; un `cd` a mitad cambia `cwd` y no el proyecto.
      if (nombreDeProyecto(datos.cwd) === proyecto) carpeta ??= datos.cwd
    }
  }

  const cola = (await leerCola(ruta, tamano)).map(parsear)
  let elegido = false
  for (const datos of cola) {
    if (datos === null) continue
    mirar(datos)
    if (datos.type === 'custom-title') {
      titulo = comoTitulo(datos.customTitle) ?? titulo
      elegido = true
    } else if (datos.type === 'ai-title' && !elegido) titulo = comoTitulo(datos.aiTitle) ?? titulo
    const cuando = typeof datos.timestamp === 'string' ? Date.parse(datos.timestamp) : Number.NaN
    if (cuando <= Date.now()) fecha = cuando
  }

  cabecera: for await (const { datos: bloque } of bloques(ruta, { maximo: MAX_CABECERA, primero: COLA_BYTES })) {
    for (const [inicio, fin] of lineasDe(bloque)) {
      const linea = bloque.subarray(inicio, fin)
      // Antes de saber de quién es y dónde empezó, cualquier línea sirve; después solo se busca el encargo.
      const datos: Registro | null = interactiva === null || primera === null ? parsear(linea.toString('utf8')) : null
      if (datos !== null) {
        if (datos.isSidechain === true) return null
        mirar(datos)
        if (esCarpetaEscribible(datos.cwd)) primera ??= datos.cwd
      }
      if (interactiva === false) return null
      if (encargo === null) {
        const dicho = encargoDe(dichoEn('claude', linea))
        if (dicho !== null && esArranque(dicho)) informe ??= dicho
        else encargo = dicho
      }
      const basta = encargo !== null || (informe !== null && titulo !== null)
      if (basta && primera !== null && interactiva !== null) break cabecera
    }
  }
  if (informe !== null) encargo = titulo === null ? (encargo ?? informe) : null
  // La de la cola, solo si la cabecera no dijo ninguna: ahí ya pudo haber un `cd`.
  const donde = carpeta ?? primera ?? deCola
  if (donde === null || interactiva === false || (encargo ?? titulo) === null) return null
  return { carpeta: donde, fecha: Number.isNaN(fecha) ? mtime : fecha, titulo, encargo }
}

async function metadatosDeCodex(
  { ruta, id, mtime }: Archivo,
  esArranque: EsArranque,
): Promise<Omit<Conversacion, 'ruta' | 'agente' | 'id'> | null> {
  let carpeta: string | null = null
  let informe: string | null = null
  for await (const { datos: bloque } of bloques(ruta, { maximo: MAX_CABECERA, primero: COLA_BYTES })) {
    for (const [inicio, fin] of lineasDe(bloque)) {
      const linea = bloque.subarray(inicio, fin)
      if (carpeta === null) {
        // La primera línea dice de quién es. Una bifurcada trae después la de su madre.
        const primera = parsear(linea.toString('utf8'))
        const datos = primera?.type === 'session_meta' ? registro(primera.payload) : null
        if (datos === null || datos.id !== id || !esCarpetaEscribible(datos.cwd)) return null
        const deAlguien = datos.thread_source === undefined || datos.thread_source === 'user'
        if (typeof datos.source !== 'string' || datos.source === 'exec' || !deAlguien) return null
        carpeta = datos.cwd
        continue
      }
      const encargo = encargoDe(dichoEn('codex', linea))
      if (encargo === null) continue
      if (!esArranque(encargo)) return { carpeta, fecha: mtime, titulo: null, encargo }
      informe ??= encargo
    }
  }
  return carpeta === null || informe === null ? null : { carpeta, fecha: mtime, titulo: null, encargo: informe }
}

/** `null`: no es una conversación de una persona (un subagente, una sesión sin terminal) o no se entiende. */
export async function leerMetadatos(
  archivo: Archivo,
  esArranque: EsArranque = () => false,
): Promise<Conversacion | null> {
  const { ruta, agente, id } = archivo
  if (!esIdConversacion(id)) return null
  const datos = await (agente === 'claude'
    ? metadatosDeClaude(archivo, esArranque)
    : metadatosDeCodex(archivo, esArranque))
  return datos && { ruta, agente, id, ...datos }
}
