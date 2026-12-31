/** Lo que el daemon cuenta de las rutinas y lo que dejaron en la bandeja. Sin nada de Node: lo usa el renderer. */
import { z } from 'zod'
import { MAX_SESSION_METADATA_LENGTH } from './version.js'

export const MAX_BANDEJA = 64
export const MAX_LARGO_FRASE = 200

export const rutinaIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/)
/** De la definición completa: rutina, agente, comando con sus argumentos y carpeta. */
export const huellaSchema = z.string().regex(/^[0-9a-f]{64}$/)
export const entradaIdSchema = z.string().regex(/^[0-9a-f]{16}$/)

export const lineaSchema = (maximo: number) =>
  z
    .string()
    .max(maximo)
    .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]*$/u)
export const momentoSchema = z.number().int().nonnegative()

/** `detenida`: la cortó fi al cerrarse; no cuenta como error. */
export const RESULTADOS_RUTINA = ['nada', 'atencion', 'error', 'cuota', 'detenida'] as const
export type ResultadoRutina = (typeof RESULTADOS_RUTINA)[number]

export const rutinaVistaSchema = z
  .object({
    proyecto: rutinaIdSchema,
    rutina: rutinaIdSchema,
    nombreProyecto: lineaSchema(64),
    nombre: lineaSchema(64),
    /** Lo que se confirma al activarla, ya resuelto por el daemon. */
    agente: lineaSchema(64),
    comando: lineaSchema(8_192),
    permite: lineaSchema(200),
    carpeta: lineaSchema(MAX_SESSION_METADATA_LENGTH),
    encargo: z.string().max(4_000),
    cada: lineaSchema(8),
    horario: lineaSchema(16).nullable(),
    maximoDiario: z.number().int().positive(),
    minutos: z.number().int().positive(),
    huella: huellaSchema,
    activa: z.boolean(),
    corriendo: z.boolean(),
    /** Las dos, hasta mañana: con `errores` corre entonces una vez, y sigue solo si sale bien. */
    pausa: z.enum(['errores', 'cuota']).nullable(),
    ultima: z
      .object({ cuando: momentoSchema, resultado: z.enum(RESULTADOS_RUTINA) })
      .strict()
      .nullable(),
    /** Ejecuciones de hoy. */
    hoy: z.number().int().nonnegative(),
  })
  .strict()
export type RutinaVista = z.infer<typeof rutinaVistaSchema>

export const entradaSchema = z
  .object({
    id: entradaIdSchema,
    /** `cambio`: su definición cambió y se desactivó. */
    tipo: z.enum(['atencion', 'errores', 'cuota', 'cambio']),
    proyecto: rutinaIdSchema,
    rutina: rutinaIdSchema,
    nombreProyecto: lineaSchema(64),
    nombre: lineaSchema(64),
    /** Con `atencion`, texto de un modelo: solo se pinta, y nunca sale en un aviso de macOS. */
    frase: lineaSchema(MAX_LARGO_FRASE),
    cuando: momentoSchema,
    /** El informe legible de esa ejecución. */
    registro: lineaSchema(MAX_SESSION_METADATA_LENGTH).regex(/^\//).nullable(),
  })
  .strict()
export type EntradaBandeja = z.infer<typeof entradaSchema>

export interface EstadoRutinas {
  rutinas: RutinaVista[]
  bandeja: EntradaBandeja[]
}
