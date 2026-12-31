import { z } from 'zod'

/** Lo que cruza al mirar una terminal y responderle desde la mesa. Sin nada de Node: también lo usa el renderer. */
export const LINEAS_VISTAZO = 8
/** En puntos de código. */
export const MAX_LARGO_LINEA_VISTAZO = 400
export const MAX_RESPUESTA = 8_000

/**
 * Lo que no se ve, o cambia cómo se lee: controles, bidireccionales y demás.
 * Se salva el que une un emoji con otro (👩‍💻): sin él se verían partidos.
 */
const ENTRE_EMOJIS = String.raw`(?<=\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]?)\u200D(?=\p{Extended_Pictographic})`
const INVISIBLE = String.raw`\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}`
const INVISIBLES = new RegExp(`(?!${ENTRE_EMOJIS})[${INVISIBLE}]`, 'gu')
/** En una línea, sin invisibles y con ese largo como mucho. */
export const lineaVisible = (texto: string, maximo: number = MAX_LARGO_LINEA_VISTAZO): string =>
  Array.from(texto.replace(/\s/gu, ' ').replace(INVISIBLES, ''))
    .slice(0, maximo)
    .join('')
    // El corte pudo dejarlo sin su pareja.
    .replace(/\u200D$/u, '')

export const vistazoSchema = z
  .object({
    type: z.literal('peek'),
    /** Texto plano: sin controles ni caracteres invisibles. */
    lineas: z
      .array(
        z
          .string()
          .max(2 * MAX_LARGO_LINEA_VISTAZO)
          .regex(new RegExp(`^(?:[^${INVISIBLE}]|${ENTRE_EMOJIS})*$`, 'u')),
      )
      .max(LINEAS_VISTAZO),
    seq: z.number().int().nonnegative(),
    /** Consta un agente leyendo en su campo de texto, y no espera un permiso ni una respuesta suya. */
    responde: z.boolean(),
    /** Por qué no responde, si es algo que se pasa solo o se arregla en su terminal. */
    porque: z.enum(['trabaja', 'escrito']).optional(),
  })
  .strict()
export type Vistazo = z.infer<typeof vistazoSchema>

/** Por qué no se escribió nada. `cambio`: ya no es lo que se veía. `aqui-no`: nadie que lea texto, o hay algo a medio escribir. `no-llego`: se pegó y no se vio en su campo, así que no se envió; puede haber quedado ahí. */
export const rechazoSchema = z.enum(['cambio', 'aqui-no', 'no-llego'])
export type Rechazo = z.infer<typeof rechazoSchema>

/** Lo que se manda con `reply`, sin decir a quién. */
export const respuestaSchema = z
  .object({
    /** El de la atención que se veía al empezar a escribir. */
    seq: z.number().int().nonnegative(),
    texto: z
      .string()
      .max(MAX_RESPUESTA)
      .regex(/^(?:[\n\t]|\P{Cc})+$/u),
  })
  .strict()
export type Respuesta = z.infer<typeof respuestaSchema>
