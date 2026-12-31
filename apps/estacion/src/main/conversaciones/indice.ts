import { chmod, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import {
  esCarpetaEscribible,
  esIdConversacion,
  MAX_TITULO,
  type AgenteConversacion,
} from '../../shared/conversaciones.js'
import {
  estaComprimido,
  leerDichos,
  leerMetadatos,
  posicionar,
  recorrerDichos,
  type Archivo,
  type Conversacion,
  type EsArranque,
  type Posiciones,
} from './lector.js'
import { plegar } from './texto.js'

export interface Origenes {
  claude: string
  codex: string
  /** Donde están las demás cuentas de Claude: carpetas `.claude-*` con su propio `projects`. */
  cuentas: string
}

/** Lo que se sabe de un archivo; `conversacion: null` = no es de una persona, y no hay que volver a mirarlo. */
interface Entrada {
  ruta: string
  mtime: number
  tamano: number
  conversacion: Omit<Conversacion, 'ruta'> | null
  posiciones?: Posiciones
}

export interface Dicho {
  texto: string
  /** `plegar(texto)` */
  plegado: string
}

const VERSION = 3
const A_LA_VEZ = 8
const GUARDAR_CADA_MS = 5_000
/** Letras de lo dicho que se guardan en memoria. */
const MAX_EN_MEMORIA = 32 * 1024 * 1024
const EN_CLAUDE = /^([0-9a-f-]{36})\.jsonl$/
const EN_CODEX = /^rollout-.*-([0-9a-f-]{36})\.jsonl(?:\.zst)?$/

/** Con cada archivo por orden y unos pocos a la vez. */
async function enTandas<T, R>(lista: readonly T[], hacer: (uno: T) => Promise<R>): Promise<R[]> {
  const salida: R[] = []
  let siguiente = 0
  const obrero = async () => {
    for (let i = siguiente++; i < lista.length; i = siguiente++) salida[i] = await hacer(lista[i]!)
  }
  await Promise.all(Array.from({ length: A_LA_VEZ }, obrero))
  return salida
}

/** Los archivos de esa carpeta, hasta `niveles` por debajo. Lo que no se deja leer, no está. */
async function archivosEn(carpeta: string, niveles: number): Promise<string[]> {
  const contenido = await readdir(carpeta, { withFileTypes: true }).catch(() => [])
  const deDentro = await Promise.all(
    contenido.map(async (uno) => {
      if (uno.isFile()) return [join(carpeta, uno.name)]
      return uno.isDirectory() && niveles > 0 ? archivosEn(join(carpeta, uno.name), niveles - 1) : []
    }),
  )
  return deDentro.flat()
}

/** De las otras cuentas solo se mira `projects`: al lado están sus credenciales. */
async function carpetasDeClaude({ claude, cuentas }: Origenes): Promise<string[]> {
  const contenido = await readdir(cuentas, { withFileTypes: true }).catch(() => [])
  const otras = contenido.filter(
    (uno) => uno.isDirectory() && uno.name.startsWith('.claude-') && esCarpetaEscribible(join(cuentas, uno.name)),
  )
  return [...new Set([claude, ...otras.map(({ name }) => join(cuentas, name))])]
}

async function listar(origenes: Origenes): Promise<Archivo[]> {
  const buscar = async (agente: AgenteConversacion, carpeta: string, niveles: number, patron: RegExp) =>
    (await archivosEn(carpeta, niveles)).flatMap((ruta) => {
      const id = patron.exec(ruta.slice(ruta.lastIndexOf('/') + 1))?.[1]
      return esIdConversacion(id) ? [{ ruta, agente, id }] : []
    })
  const hallados = (
    await Promise.all([
      ...(await carpetasDeClaude(origenes)).map((cuenta) => buscar('claude', join(cuenta, 'projects'), 1, EN_CLAUDE)),
      buscar('codex', join(origenes.codex, 'sessions'), 3, EN_CODEX),
    ])
  ).flat()
  const conDatos = await enTandas(hallados, async (archivo) => {
    const datos = await stat(archivo.ruta).catch(() => null)
    return datos?.isFile() && datos.size > 0 ? [{ ...archivo, mtime: datos.mtimeMs, tamano: datos.size }] : []
  })
  return conDatos.flat()
}

function esConversacion(valor: unknown): valor is Entrada['conversacion'] {
  if (valor === null) return true
  if (typeof valor !== 'object') return false
  const { id, agente, carpeta, fecha, titulo, encargo } = valor as Record<string, unknown>
  const texto = (uno: unknown) => uno === null || (typeof uno === 'string' && uno.length <= 2 * MAX_TITULO + 2)
  return (
    esIdConversacion(id) &&
    (agente === 'claude' || agente === 'codex') &&
    esCarpetaEscribible(carpeta) &&
    typeof fecha === 'number' &&
    texto(titulo) &&
    texto(encargo)
  )
}

const esPosiciones = (valor: unknown): boolean => {
  if (valor === undefined) return true
  const { hasta, lineas } = (valor ?? {}) as Record<string, unknown>
  const natural = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0
  return natural(hasta) && Array.isArray(lineas) && lineas.length % 2 === 0 && lineas.every(natural)
}

async function leerIndice(ruta: string): Promise<Map<string, Entrada>> {
  try {
    const { v, entradas } = JSON.parse(await readFile(ruta, 'utf8')) as { v: unknown; entradas: Entrada[] }
    if (v !== VERSION) return new Map()
    return new Map(
      entradas
        .filter((entrada) => esConversacion(entrada.conversacion) && esPosiciones(entrada.posiciones))
        .map((entrada) => [entrada.ruta, entrada]),
    )
  } catch {
    // Falta o está corrupto: se rehace.
    return new Map()
  }
}

/** Los metadatos de las conversaciones y dónde está lo dicho en cada una, al día con lo que hay en el disco. */
export function crearIndice(ruta: string, origenes: Origenes, esArranque?: EsArranque) {
  let entradas: Map<string, Entrada> | null = null
  let enCurso: Promise<void> | null = null
  let sinGuardar = false

  const actualizar = async (): Promise<void> => {
    const conocidas = (entradas ??= await leerIndice(ruta))
    const archivos = (await listar(origenes)).sort((a, b) => b.mtime - a.mtime)
    const presentes = new Set(archivos.map((archivo) => archivo.ruta))
    for (const suya of conocidas.keys()) {
      if (!presentes.has(suya)) sinGuardar = conocidas.delete(suya)
    }
    await enTandas(archivos, async (archivo) => {
      const { ruta: suya, mtime, tamano } = archivo
      const previa = conocidas.get(suya)
      if (previa?.mtime === mtime && previa.tamano === tamano) return
      // Si no se dejó leer, no se sabe qué es: se mira otra vez la próxima.
      const conversacion = await leerMetadatos(archivo, esArranque).catch(() => undefined)
      if (conversacion === undefined) return void conocidas.delete(suya)
      const posiciones = (previa?.posiciones?.hasta ?? Infinity) <= tamano ? previa?.posiciones : undefined
      conocidas.set(suya, { ruta: suya, mtime, tamano, conversacion, posiciones })
      sinGuardar = true
    })
    await guardar()
  }

  const guardar = async (): Promise<void> => {
    if (!sinGuardar || entradas === null) return
    sinGuardar = false
    const provisional = `${ruta}.nuevo`
    try {
      await writeFile(provisional, JSON.stringify({ v: VERSION, entradas: [...entradas.values()] }), { mode: 0o600 })
      // Si ya existía, `mode` no se aplica.
      await chmod(provisional, 0o600)
      await rename(provisional, ruta)
    } catch {
      // Sin sitio: la próxima vez se vuelve a leer.
    }
  }

  const leer = async (conversacion: Conversacion, entrada: Entrada, sigue: () => boolean): Promise<string[] | null> => {
    if (estaComprimido(conversacion.ruta)) return recorrerDichos(conversacion, sigue)
    // Dos vueltas: si el archivo se reescribió, se recorre de nuevo.
    for (let vuelta = 0; vuelta < 2; vuelta++) {
      if (!(await situar(conversacion, entrada, sigue))) return null
      const textos = leerDichos(conversacion, entrada.posiciones!)
      if (textos !== null) return textos
      entrada.posiciones = undefined
    }
    return null
  }

  /** `false`: se dejó a medias. */
  const situar = async (conversacion: Conversacion, entrada: Entrada, sigue: () => boolean): Promise<boolean> => {
    const previas = entrada.posiciones
    if (previas !== undefined && previas.hasta >= entrada.tamano) return true
    const nuevas = await posicionar(conversacion, previas, sigue)
    if (nuevas === null) return false
    sinGuardar ||= nuevas.hasta !== previas?.hasta
    entrada.posiciones = nuevas
    return true
  }

  // Solo en memoria, y solo mientras viva este hilo: teclear otra letra no vuelve a leer nada.
  const enMemoria = new Map<string, { mtime: number; dichos: Dicho[] }>()
  let letras = 0

  /** Lo dicho en una conversación; `null` si se dejó a medias. */
  const dichos = async (conversacion: Conversacion, sigue: () => boolean): Promise<Dicho[] | null> => {
    const { ruta: suya } = conversacion
    const entrada = entradas?.get(suya)
    if (entrada === undefined) return null
    const leida = enMemoria.get(suya)
    if (leida?.mtime === entrada.mtime) return leida.dichos
    const { mtime } = entrada
    const textos = await leer(conversacion, entrada, sigue)
    if (textos === null) return null
    const nuevos = textos.map((texto) => ({ texto, plegado: plegar(texto) }))
    if (letras < MAX_EN_MEMORIA) {
      for (const texto of textos) letras += texto.length
      enMemoria.set(suya, { mtime, dichos: nuevos })
    }
    return nuevos
  }

  const situarSolo = (conversacion: Conversacion, sigue: () => boolean) =>
    situar(conversacion, entradas!.get(conversacion.ruta)!, sigue)

  /** De la más reciente a la más antigua, con lo que se sepa hasta ahora. */
  const conocidas = (): Conversacion[] => {
    // La misma puede estar en dos cuentas, o entera y comprimida: vale la última que se tocó.
    const porId = new Map<string, Entrada & { conversacion: object }>()
    for (const entrada of entradas?.values() ?? []) {
      const { conversacion, mtime } = entrada
      if (conversacion === null || (porId.get(conversacion.id)?.mtime ?? 0) >= mtime) continue
      porId.set(conversacion.id, { ...entrada, conversacion })
    }
    return [...porId.values()]
      .map(({ ruta: suya, conversacion }) => ({ ...conversacion, ruta: suya }))
      .sort((a, b) => b.fecha - a.fecha)
  }

  return {
    conocidas,
    dichos,
    /** Mira qué cambió en el disco. */
    alDia: (): Promise<void> =>
      (enCurso ??= actualizar().finally(() => {
        enCurso = null
      })),
    /** Recorre las que faltan, para que buscar en ellas no espere. Se puede dejar a medias y seguir otro día. */
    preparar: async (sigue: () => boolean, enMemoriaTambien = false): Promise<void> => {
      let guardado = performance.now()
      for (const conversacion of conocidas()) {
        if (!sigue()) break
        const entrada = entradas!.get(conversacion.ruta)!
        const situada = (entrada.posiciones?.hasta ?? -1) >= entrada.tamano
        if (estaComprimido(conversacion.ruta) || (situada && !enMemoriaTambien)) continue
        // Deja oír que ya se pide otra cosa.
        await setImmediate()
        await (enMemoriaTambien ? dichos : situarSolo)(conversacion, sigue).catch(() => null)
        if (performance.now() - guardado > GUARDAR_CADA_MS) {
          await guardar()
          guardado = performance.now()
        }
      }
      await guardar()
    },
  }
}

export type Indice = ReturnType<typeof crearIndice>
