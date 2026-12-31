/** Un encargo que varios agentes intentan a la vez, cada uno en su copia del repositorio. Sin nada de Node: lo usa el renderer. */
import { z } from 'zod'
import { huellaSchema, lineaSchema, momentoSchema, rutinaIdSchema } from './rutinas.js'
import { MAX_SESSION_METADATA_LENGTH } from './version.js'

export const MAX_INTENTOS_A_LA_VEZ = 3
/** Cada uno conserva sus copias en el disco hasta descartarlas. */
export const MAX_ENCARGOS_GUARDADOS = 16
export const MAX_LARGO_ENCARGO = 8_000

export const intentoIdSchema = z.string().regex(/^[0-9a-f]{16}$/)
const commitSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
/** Va en una línea de shell que se deja escrita: ni comillas ni nada que interpretar. */
const ramaDeIntentoSchema = z.string().regex(/^fi\/[a-z0-9][a-z0-9-]{0,99}$/)
const cuentaSchema = z.number().int().nonnegative()
const agenteSchema = z.object({ id: rutinaIdSchema, nombre: lineaSchema(64) })

/**
 * Cómo acabó. Casi todos son los motivos con los que termina `fi-bucle`. `interrumpido`:
 * murió sin llegar a decirlo. `no-creado`: su copia no se pudo hacer.
 */
export const FINES_DE_INTENTO = [
  'verde',
  'sin-verificar',
  'vueltas',
  'sin-cambios',
  'preparar',
  'agente',
  'cuota',
  'tiempo',
  'detenido',
  'interrumpido',
  'no-creado',
] as const
export type FinDeIntento = (typeof FINES_DE_INTENTO)[number]

export const intentoVistaSchema = z
  .object({
    id: intentoIdSchema,
    agente: agenteSchema.strict(),
    /** `null` mientras no se crea su copia, y si no se pudo. */
    rama: ramaDeIntentoSchema.nullable(),
    /** El repositorio de fi que tiene esa rama. El del usuario no la tiene, ni su copia hace falta. */
    repo: lineaSchema(MAX_SESSION_METADATA_LENGTH).nullable(),
    estado: z.enum(['preparando', 'corriendo', 'midiendo', 'terminado', 'descartando']),
    /** Su terminal; `null` si no tiene o ya se cerró. */
    sesion: intentoIdSchema.nullable(),
    /** La que corre o la última que corrió; 0 = ninguna aún. */
    vuelta: cuentaSchema,
    fin: z.enum(FINES_DE_INTENTO).nullable(),
    ms: cuentaSchema,
    /** Lo último de su rama; `null` si aún no se ha guardado. Lo que sigue se cuenta entre la base y él. */
    commit: commitSchema.nullable(),
    archivos: cuentaSchema,
    /** De esos, los que no se cuentan por líneas. */
    binarios: cuentaSchema,
    mas: cuentaSchema,
    menos: cuentaSchema,
    /** Archivos nuevos que Git ignora: no van en la rama, y descartar los pierde. */
    ignorados: cuentaSchema,
    /** La verificación pasó con justo este `commit`. */
    verificado: z.boolean(),
    /** Cambió pruebas, o lo que nombra la verificación. */
    tocoPruebas: z.boolean(),
    /** Cambió algo que Git ignora y que ya estaba (`.env`, `node_modules`): su rama no lo lleva. */
    tocoDependencias: z.boolean(),
    /** Ramas y stash de su copia con trabajo que no está en la comparación; descartar los pierde. `null`: no se pudo comprobar. */
    aparte: cuentaSchema.nullable(),
    /** De todo lo que se perdería al descartar; `null` = no se ha podido medir. */
    marca: huellaSchema.nullable(),
    /** El usuario ya lo unió: descartarlo no pierde nada. */
    unido: z.boolean(),
    /** Lo que hay que saber además: por qué no se pudo, o qué permiso le faltó. */
    nota: lineaSchema(300).nullable(),
  })
  .strict()
export type IntentoVista = z.infer<typeof intentoVistaSchema>

export const encargoVistaSchema = z
  .object({
    id: intentoIdSchema,
    proyecto: rutinaIdSchema,
    nombreProyecto: lineaSchema(64),
    /** La del proyecto, absoluta. */
    carpeta: lineaSchema(MAX_SESSION_METADATA_LENGTH),
    base: commitSchema,
    /** El principio del encargo, en una línea. */
    titulo: lineaSchema(120),
    cuando: momentoSchema,
    vueltas: z.number().int().positive(),
    /** Cuándo acabó el último; `null` si alguno sigue. */
    listo: momentoSchema.nullable(),
    /** Ya se abrió su comparación, o se quitó de la bandeja. */
    visto: z.boolean(),
    intentos: z.array(intentoVistaSchema).min(1).max(MAX_INTENTOS_A_LA_VEZ),
  })
  .strict()
export type EncargoVista = z.infer<typeof encargoVistaSchema>

/** Lo que se confirma antes de empezar, ya resuelto por el daemon. */
export const planSchema = z
  .object({
    /** De todo lo que decide qué se ejecuta y desde qué commit. */
    huella: huellaSchema,
    agentes: z
      .array(agenteSchema.extend({ comando: lineaSchema(8_192) }).strict())
      .min(1)
      .max(MAX_INTENTOS_A_LA_VEZ),
    commit: commitSchema,
    rama: lineaSchema(255).nullable(),
    /** Hay cambios sin commit en la carpeta: los intentos no los ven. */
    sinGuardar: z.boolean(),
    preparar: lineaSchema(2_048).nullable(),
    verificar: lineaSchema(2_048).nullable(),
    vueltas: z.number().int().positive(),
    minutosAgente: z.number().int().positive(),
    /** Cuántos más caben ahora mismo entre todos los proyectos. */
    libres: cuentaSchema,
  })
  .strict()
export type PlanDeIntentos = z.infer<typeof planSchema>

/** El encargo, tal como lo recibirá el agente por stdin. */
export const textoDeEncargoSchema = z
  .string()
  .max(MAX_LARGO_ENCARGO)
  .regex(/^(?:[\n\t]|\P{Cc})+$/u)
  .refine((texto) => texto.trim() !== '')

/** Empieza lo que se confirmó: con otro `huella`, el daemon lo rechaza. */
export const encargarSchema = z
  .object({
    t: z.literal('attempt-start'),
    proyecto: rutinaIdSchema,
    huella: huellaSchema,
    agentes: z.array(rutinaIdSchema).min(1).max(MAX_INTENTOS_A_LA_VEZ),
    encargo: textoDeEncargoSchema,
  })
  .strict()
