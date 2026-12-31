import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FINES_DE_INTENTO, intentoIdSchema, textoDeEncargoSchema } from '@estacion/protocol/intentos'
import { esAgenteConfig, type AgenteConfig } from '@estacion/protocol/proyectos'
import { z } from 'zod'

/** Lo que el daemon le deja escrito a `fi-bucle` para un intento. */
const trabajoSchema = z.object({
  nombre: z.string(),
  /** Donde debe correr: la carpeta del proyecto dentro de su copia. */
  carpeta: z.string().startsWith('/'),
  encargo: textoDeEncargoSchema,
  agente: z.custom<AgenteConfig>(esAgenteConfig),
  preparar: z.string().nullable(),
  verificar: z.string().nullable(),
  vueltas: z.number().int().min(1).max(20),
  minutosAgente: z.number().int().min(1).max(240),
  minutosVerificar: z.number().int().min(1).max(120),
  /** Con qué se mide lo que hace. */
  medida: z.object({
    repo: z.string().startsWith('/'),
    copia: z.string().startsWith('/'),
    rama: z.string(),
    base: z.string(),
    titulo: z.string(),
    verificar: z.string().nullable(),
  }),
})
export type Trabajo = z.infer<typeof trabajoSchema>

/** En `~/.fi` y no en `Application Support`: muchas herramientas de compilación no admiten un espacio en la ruta. */
export const carpetaDeIntentos = (home: string): string => join(home, '.fi', 'intentos')
/** Donde vive su registro. Su copia está en otra parte: aquí no escribe el agente. */
export const carpetaDeRegistro = (home: string, id: string): string => join(carpetaDeIntentos(home), 'registros', id)
export const ARCHIVO_DE_TRABAJO = 'intento.json'

export function leerTrabajo(home: string, id: string): Trabajo {
  const archivo = join(carpetaDeRegistro(home, intentoIdSchema.parse(id)), ARCHIVO_DE_TRABAJO)
  return trabajoSchema.parse(JSON.parse(readFileSync(archivo, 'utf8')))
}

const eventoSchema = z.discriminatedUnion('evento', [
  z.object({
    evento: z.literal('inicio'),
    proceso: z.object({ pid: z.number().int().min(2), inicio: z.string().min(1) }).nullable(),
  }),
  z.object({ evento: z.enum(['preparar-fin', 'verificar-fin']) }),
  z.object({ evento: z.literal('vuelta'), vuelta: z.number().int().positive() }),
  z.object({ evento: z.literal('agente-fin'), denegados: z.array(z.string()) }),
  z.object({ evento: z.literal('fin'), motivo: z.enum(FINES_DE_INTENTO), ms: z.number().int().nonnegative() }),
])

export interface Avance {
  /** `fi-bucle`, para saber si sigue vivo. */
  proceso: { pid: number; inicio: string } | null
  vuelta: number
  denegados: string[]
  /** Lo que cambie desde lo último que se fotografió es del agente, y no de `preparar` ni `verificar`. */
  delAgente: boolean
  /** Cuándo empezó y cuándo se supo de él por última vez, en ms. */
  desde: number
  hasta: number
  fin: { motivo: (typeof FINES_DE_INTENTO)[number]; ms: number } | null
}

/** Cómo va, según el registro de `fi-bucle`; `null` si no llegó a empezar. */
export function leerAvance(home: string, id: string): Avance | null {
  const base = carpetaDeRegistro(home, id)
  let texto: string
  try {
    const [corrida] = readdirSync(base, { withFileTypes: true }).filter((entrada) => entrada.isDirectory())
    if (corrida === undefined) return null
    texto = readFileSync(join(base, corrida.name, 'registro.jsonl'), 'utf8')
  } catch {
    return null
  }
  const avance: Avance = { proceso: null, vuelta: 0, denegados: [], delAgente: false, desde: 0, hasta: 0, fin: null }
  for (const linea of texto.split('\n')) {
    let crudo: unknown
    try {
      crudo = JSON.parse(linea)
    } catch {
      // La última puede estar a medio escribir.
      continue
    }
    const leido = eventoSchema.safeParse(crudo)
    if (!leido.success) continue
    const { data } = leido
    const cuando = Date.parse(String((crudo as { ts?: unknown }).ts)) || 0
    if (data.evento === 'inicio') avance.desde = cuando
    avance.hasta = cuando
    // Mientras corren `preparar` (tras `inicio`) y `verificar` (tras `agente-fin`), no.
    avance.delAgente = data.evento !== 'inicio' && data.evento !== 'agente-fin'
    if (data.evento === 'inicio') avance.proceso = data.proceso
    else if (data.evento === 'vuelta') avance.vuelta = data.vuelta
    else if (data.evento === 'agente-fin') avance.denegados.push(...data.denegados)
    else if (data.evento === 'fin') avance.fin = data
  }
  return avance
}
