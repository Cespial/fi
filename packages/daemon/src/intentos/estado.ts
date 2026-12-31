import { readFileSync } from 'node:fs'
import { encargoVistaSchema, intentoVistaSchema, MAX_ENCARGOS_GUARDADOS } from '@estacion/protocol/intentos'
import { z } from 'zod'

const encargoSchema = encargoVistaSchema.extend({
  /** El repositorio del que salió. */
  raiz: z.string().startsWith('/'),
  /** Los que quedan: el último en descartarse se lleva el encargo. */
  intentos: z.array(intentoVistaSchema),
})
export type Encargo = z.infer<typeof encargoSchema>

const guardadoSchema = z.object({ version: z.literal(2), encargos: z.array(encargoSchema).max(MAX_ENCARGOS_GUARDADOS) })

/** Los encargos que hay; ninguno si no hay archivo. Lanza si no se entiende: sus copias y ramas siguen en el disco. */
export function leerEncargos(ruta: string): Encargo[] {
  let texto: string
  try {
    texto = readFileSync(ruta, 'utf8')
  } catch {
    return []
  }
  return guardadoSchema.parse(JSON.parse(texto)).encargos
}
