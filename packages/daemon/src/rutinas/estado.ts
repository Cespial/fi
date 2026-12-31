import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { entradaSchema, huellaSchema, MAX_BANDEJA, RESULTADOS_RUTINA } from '@estacion/protocol/rutinas'
import { z } from 'zod'

const deRutinaSchema = z.object({
  /** La definición que activó el usuario; `null` = apagada. */
  huella: huellaSchema.nullable(),
  hoy: z.number().int().nonnegative(),
  /** Cuándo empezó la última. Se guarda antes de lanzarla: un relevo o una caída no la repiten. */
  inicio: z.number().int().nonnegative().nullable(),
  ultima: z.object({ cuando: z.number().int().nonnegative(), resultado: z.enum(RESULTADOS_RUTINA) }).nullable(),
  errores: z.number().int().nonnegative(),
  pausa: z.enum(['errores', 'cuota']).nullable(),
})
export type EstadoDeRutina = z.infer<typeof deRutinaSchema>

const guardadoSchema = z.object({
  version: z.literal(1),
  /** Día local al que corresponden las cuentas. */
  dia: z.string(),
  total: z.number().int().nonnegative(),
  rutinas: z.record(z.string(), deRutinaSchema),
  bandeja: z.array(entradaSchema).max(MAX_BANDEJA),
  /** Dónde estaba cada CLI la última vez que se encontró: es parte de lo que el usuario confirmó. */
  binarios: z.record(z.string(), z.string().startsWith('/')).default({}),
  /** El agente de la que corre: si el daemon muere de golpe, el siguiente lo termina. */
  agente: z
    .object({ pid: z.number().int().min(2), inicio: z.string().min(1) })
    .nullable()
    .default(null),
})
export type Guardado = z.infer<typeof guardadoSchema>

/** Lo guardado; vacío, con todo apagado, si no hay o no se entiende. */
export function leerGuardado(ruta: string): Guardado {
  try {
    return guardadoSchema.parse(JSON.parse(readFileSync(ruta, 'utf8')))
  } catch {
    return { version: 1, dia: '', total: 0, rutinas: {}, bandeja: [], binarios: {}, agente: null }
  }
}

/** Entero o nada: nadie lo lee a medias. */
export function guardar(ruta: string, guardado: object): void {
  const temporal = `${ruta}.${process.pid}.tmp`
  writeFileSync(temporal, JSON.stringify(guardado), { mode: 0o600 })
  renameSync(temporal, ruta)
}
