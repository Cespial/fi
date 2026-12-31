import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { access, link, lstat, open, mkdir, realpath, rename, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { avisoDeDesconfianza, MAX_PROYECTOS } from '@estacion/protocol/proyectos'
import type { ProyectoConfig } from '../shared/config-tipos.js'
import { paraEscribir } from '../shared/proyecto-nuevo.js'
import { conProyecto, sinProyecto } from './editar-json.js'

/** Lo que se le dice al usuario tal cual: el archivo no se ha tocado. */
export class ConfigIntacta extends Error {}

const MAX_VUELTAS = 5

export interface ConfigLeida {
  /** El que hay detrás del enlace, si lo es. */
  destino: string
  /** `null`: aún no existe. */
  bytes: Buffer | null
  modo: number
  texto: string
  crudo: Record<string, unknown>
}

const esCodigo = (error: unknown, codigo: string) => (error as NodeJS.ErrnoException).code === codigo
const noExiste = (error: unknown) => {
  if (esCodigo(error, 'ENOENT')) return null
  throw error
}

function comprobarConfianza(archivo: Parameters<typeof avisoDeDesconfianza>[0], carpetas: (typeof archivo)[]): void {
  const uid = process.getuid!()
  const aviso = avisoDeDesconfianza(archivo, carpetas, uid)
  // El aviso acaba diciendo qué se ignoró al leerlo, que aquí no viene al caso.
  if (aviso !== null) throw new ConfigIntacta(`config.json: ${aviso.split(';')[0]}. Corrige sus permisos primero`)
  if (archivo.uid !== uid) throw new ConfigIntacta('config.json es de otro usuario')
}

/** Lee el archivo para cambiarlo. Lanza `ConfigIntacta` si fi no debe escribirlo. */
export async function leerParaCambiar(ruta: string): Promise<ConfigLeida> {
  // `O_NONBLOCK`: abrir un FIFO sin escritor esperaría para siempre.
  const archivo = await open(ruta, constants.O_RDONLY | constants.O_NONBLOCK).catch(noExiste)
  if (archivo === null) {
    if ((await lstat(ruta).catch(noExiste)) !== null) {
      throw new ConfigIntacta('config.json es un enlace a un archivo que no existe')
    }
    await mkdir(dirname(ruta), { recursive: true, mode: 0o700 })
    const carpeta = await stat(dirname(ruta))
    comprobarConfianza({ mode: constants.S_IFREG | 0o600, uid: process.getuid!() }, [carpeta])
    return { destino: ruta, bytes: null, modo: 0o600, texto: '{}\n', crudo: {} }
  }
  try {
    const datos = await archivo.stat()
    const destino = await realpath(ruta)
    comprobarConfianza(datos, await Promise.all([dirname(ruta), dirname(destino)].map((una) => stat(una))))
    // Renombrar encima pasaría por alto el «solo lectura» y separaría los dos nombres.
    await access(destino, constants.W_OK).catch(() => {
      throw new ConfigIntacta('config.json es de solo lectura')
    })
    if (datos.nlink > 1) throw new ConfigIntacta('config.json es un enlace duro; fi lo separaría del otro archivo')
    const bytes = await archivo.readFile()
    let texto: string
    let crudo: unknown
    try {
      // Con `fatal`: un byte que no se entiende se perdería al volver a escribirlo.
      texto = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      crudo = JSON.parse(texto)
    } catch {
      throw new ConfigIntacta(
        'config.json tiene comentarios, una coma de más u otro error de sintaxis; corrígelo antes',
      )
    }
    if (typeof crudo !== 'object' || crudo === null || Array.isArray(crudo)) {
      throw new ConfigIntacta('config.json no es un objeto { … }')
    }
    return { destino, bytes, modo: datos.mode & 0o777, texto, crudo: crudo as Record<string, unknown> }
  } finally {
    await archivo.close()
  }
}

/** Deja `contenido` completo en un archivo nuevo junto a `ruta`, y dice dónde. */
async function escribirAlLado(ruta: string, contenido: string | Buffer, modo: number): Promise<string> {
  const temporal = `${ruta}.fi-${process.pid}-${randomBytes(4).toString('hex')}`
  const archivo = await open(temporal, 'wx', modo)
  try {
    // Al crearlo se descuenta la `umask`.
    await archivo.chmod(modo)
    await archivo.writeFile(contenido)
    await archivo.sync()
  } catch (error) {
    await rm(temporal, { force: true })
    throw error
  } finally {
    await archivo.close()
  }
  return temporal
}

async function sigueIgual(ruta: string, { destino, bytes, modo }: ConfigLeida): Promise<boolean> {
  const ahora = await leerParaCambiar(ruta).catch(() => null)
  if (ahora === null || ahora.bytes === null) return false
  return ahora.destino === destino && ahora.modo === modo && ahora.bytes.equals(bytes!)
}

/** `false`: cambió desde que se leyó, y no se ha tocado. */
async function sustituir(ruta: string, leida: ConfigLeida, nuevo: string): Promise<boolean> {
  const temporal = await escribirAlLado(leida.destino, nuevo, leida.modo)
  try {
    if (leida.bytes === null) {
      // `link` y no `rename`: si alguien lo creó entretanto, gana el suyo.
      return await link(temporal, ruta).then(
        () => true,
        (error: unknown) => {
          if (esCodigo(error, 'EEXIST')) return false
          throw error
        },
      )
    }
    // Junto a la ruta de siempre: el destino de un enlace puede ser un repositorio.
    const anterior = `${ruta}.anterior`
    const copia = await escribirAlLado(anterior, leida.bytes, leida.modo)
    try {
      await rename(copia, anterior)
    } finally {
      await rm(copia, { force: true })
    }
    if (!(await sigueIgual(ruta, leida))) return false
    await rename(temporal, leida.destino)
    return true
  } finally {
    await rm(temporal, { force: true })
  }
}

const listaDe = (crudo: Record<string, unknown>): unknown[] => {
  const { proyectos = [] } = crudo
  if (!Array.isArray(proyectos)) throw new ConfigIntacta('en config.json, «proyectos» no es una lista')
  return proyectos
}

/** `cambiar` recibe lo último que hay; se vuelve a llamar si el archivo cambia antes de escribir. */
async function cambiarProyectos(
  ruta: string,
  cambiar: (leida: ConfigLeida, lista: unknown[]) => Promise<{ texto: string; lista: unknown[] }>,
): Promise<void> {
  for (let vuelta = 0; vuelta < MAX_VUELTAS; vuelta++) {
    const leida = await leerParaCambiar(ruta)
    const { texto, lista } = await cambiar(leida, listaDe(leida.crudo))
    // Lo que se escribe es lo que había más ese cambio, o no se escribe.
    if (!isDeepStrictEqual(JSON.parse(texto), { ...leida.crudo, proyectos: lista })) {
      throw new ConfigIntacta('fi no supo cambiar config.json sin alterar el resto')
    }
    if (await sustituir(ruta, leida, texto)) return
  }
  throw new ConfigIntacta('config.json no deja de cambiar; inténtalo otra vez')
}

/** `proponer` decide con el archivo recién leído qué se añade; si lanza, no se escribe nada. */
export async function anadirProyecto(
  ruta: string,
  proponer: (leida: ConfigLeida) => Promise<ProyectoConfig>,
): Promise<void> {
  await cambiarProyectos(ruta, async (leida, lista) => {
    if (lista.length >= MAX_PROYECTOS) throw new ConfigIntacta(`config.json ya tiene ${MAX_PROYECTOS} proyectos`)
    const nuevo = paraEscribir(await proponer(leida))
    return { texto: conProyecto(leida.texto, nuevo), lista: [...lista, nuevo] }
  })
}

/** Quita el proyecto con ese id si su carpeta, como está escrita, sigue siendo esa. */
export async function quitarProyecto(ruta: string, id: string, carpeta: string): Promise<void> {
  await cambiarProyectos(ruta, async ({ texto }, lista) => {
    const conSuId = lista.flatMap((uno, indice) => ((uno as { id?: unknown } | null)?.id === id ? [indice] : []))
    const [indice] = conSuId
    if (indice === undefined || (lista[indice] as { carpeta?: unknown }).carpeta !== carpeta) {
      throw new ConfigIntacta('ese proyecto cambió en config.json; míralo otra vez')
    }
    // Quitar uno haría aparecer al otro.
    if (conSuId.length > 1) throw new ConfigIntacta(`en config.json hay ${conSuId.length} proyectos con el id «${id}»`)
    return { texto: sinProyecto(texto, indice), lista: lista.toSpliced(indice, 1) }
  })
}
