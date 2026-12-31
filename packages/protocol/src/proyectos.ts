/**
 * Lo que `~/.fi/config.json` puede ejecutar: agentes, proyectos, procesos y
 * bucles. Lo comparten la app y `fi-bucle`, así que aquí no entra nada de Node.
 */
import { z } from 'zod'

export type IntegracionAgente = 'claude' | 'codex' | 'grok' | 'ninguna'

/** Una CLI de agente que fi sabe abrir en una terminal. */
export interface AgenteConfig {
  id: string
  nombre: string
  comando: string
  argumentos: string[]
  /** Bandera con la que la CLI recibe el modelo; `null` = se lanza siempre sin modelo. */
  flagModelo: string | null
  modelos: string[]
  /** De qué CLI son las señales que fi puede pedir. No se deduce del comando. */
  integracion: IntegracionAgente
  /** Argumentos del modo sin interacción; `null` = los de su integración (`modoBucle`). */
  bucle: string[] | null
  /** Solo con integración `claude`: fi lo abre con `--remote-control`. Ausente = no. */
  remoto?: boolean
}

export interface ProcesoConfig {
  id: string
  nombre: string
  /** Exactamente uno de `comando` o `agente` (id de un agente) no es `null`. */
  comando: string | null
  agente: string | null
  soloLectura: boolean
}

export interface BucleConfig {
  id: string
  nombre: string
  /** Id de un agente con modo sin interacción. */
  agente: string
  encargo: string
  verificar: string
  /** 1–20 */
  vueltas: number
  /** 1–240, por vuelta. */
  minutosAgente: number
  /** 1–120, por vuelta. */
  minutosVerificar: number
}

/** Un agente que corre solo cada cierto tiempo, sin poder cambiar nada. Aquí solo se define: se activa desde fi. */
export interface RutinaConfig {
  id: string
  nombre: string
  /** Id de un agente que fi sabe limitar a solo leer (`modoRutina`). */
  agente: string
  encargo: string
  /** Como se escribió: `15m` a `24h`. */
  cada: string
  /** `HH:MM-HH:MM` en hora local; `null` = a cualquier hora. */
  horario: string | null
  /** 1–96 */
  maximoDiario: number
  /** 1–30, por ejecución. */
  minutos: number
}

export interface ProyectoConfig {
  id: string
  nombre: string
  /** Como se escribió: `~`, `~/…` o absoluta. Se usa con `expandirCarpeta`. */
  carpeta: string
  procesos: ProcesoConfig[]
  bucles: BucleConfig[]
  /** Ausente = ninguna. */
  rutinas?: RutinaConfig[]
  /** Con qué se comprueban los intentos de un encargo. Ausente = lo que verifique su primer bucle. */
  verificar?: string
  /** Corre una vez en la copia de cada intento, antes del agente: `npm ci`. */
  preparar?: string
  /** Se añade al `arranque` global; `false` lo apaga en este proyecto. */
  arranque?: string | false
}

export const MAX_AGENTES = 16
export const MAX_PROYECTOS = 32
export const MAX_PROCESOS = 16
export const MAX_BUCLES = 8
export const MAX_RUTINAS = 8
export const MAX_RUTINAS_EN_TOTAL = 16
export const MAX_AVISOS = 8
export const MAX_LARGO_AVISO = 200
const MAX_LARGO_ARRANQUE = 4_000
/** El encargo ya compuesto (global, proyecto y sustituciones), en UTF-8. */
export const MAX_BYTES_ARRANQUE = 4_096

const SE_IGNORO = 'sin agentes, proyectos ni dictado'
export const AVISO_ESCRITURA_AJENA = `otros usuarios pueden escribirlo; ${SE_IGNORO}`
export const AVISO_NO_ES_ARCHIVO = `no es un archivo normal; ${SE_IGNORO}`
export const AVISO_JSON_INVALIDO = 'error de sintaxis; sigue lo anterior'
export const AVISO_DUENO_AJENO = `es de otro usuario; ${SE_IGNORO}`
export const AVISO_CARPETA_AJENA = `otros usuarios pueden cambiar su carpeta; ${SE_IGNORO}`

export const AGENTES_POR_DEFECTO: AgenteConfig[] = [
  { id: 'claude', nombre: 'Claude', comando: 'claude', integracion: 'claude' as const },
  { id: 'codex', nombre: 'Codex', comando: 'codex', integracion: 'codex' as const },
  { id: 'grok', nombre: 'Grok', comando: 'grok', integracion: 'grok' as const },
  { id: 'gemini', nombre: 'Gemini', comando: 'gemini', integracion: 'ninguna' as const },
].map((agente) => ({ ...agente, argumentos: [], flagModelo: '--model', modelos: [], bucle: null }))

const INTEGRACIONES: readonly unknown[] = ['claude', 'codex', 'grok', 'ninguna'] satisfies IntegracionAgente[]
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/

type Registro = Record<string, unknown>

function esRegistro(valor: unknown): valor is Registro {
  return typeof valor === 'object' && valor !== null && !Array.isArray(valor)
}

function esTextoDeUnaLinea(valor: unknown, maximo: number): valor is string {
  // `\p{Cc}` son los controles C0, DEL y C1; `\p{Zl}` y `\p{Zp}`, los
  // separadores Unicode de línea y párrafo. El texto se escribe en un shell:
  // un solo salto bastaría para ejecutar una segunda línea.
  return typeof valor === 'string' && valor !== '' && valor.length <= maximo && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(valor)
}

function esListaDe(valor: unknown, maximo: number, esElemento: (elemento: unknown) => boolean): boolean {
  return Array.isArray(valor) && valor.length <= maximo && valor.every(esElemento)
}

function sinRepetidos(lista: ReadonlyArray<{ id: string }>): boolean {
  return new Set(lista.map(({ id }) => id)).size === lista.length
}

/** Comprueba un agente ya completo. Es el límite que comparten el archivo y el IPC. */
export function esAgenteConfig(valor: unknown): valor is AgenteConfig {
  if (!esRegistro(valor)) return false
  const { id, nombre, comando, argumentos, flagModelo, modelos, integracion, bucle, remoto } = valor
  const esArgumento = (argumento: unknown) => esTextoDeUnaLinea(argumento, 256)
  return (
    typeof id === 'string' &&
    ID.test(id) &&
    esTextoDeUnaLinea(nombre, 64) &&
    nombre.trim() !== '' &&
    esTextoDeUnaLinea(comando, 256) &&
    !/^\s/.test(comando) &&
    esListaDe(argumentos, 16, esArgumento) &&
    (flagModelo === null || (typeof flagModelo === 'string' && /^--?[A-Za-z][A-Za-z0-9-]{0,31}$/.test(flagModelo))) &&
    esListaDe(modelos, 32, (modelo) => typeof modelo === 'string' && /^[A-Za-z0-9._:/@-]{1,128}$/.test(modelo)) &&
    INTEGRACIONES.includes(integracion) &&
    (bucle === null || esListaDe(bucle, 16, esArgumento)) &&
    (remoto === undefined || typeof remoto === 'boolean')
  )
}

export function esListaDeAgentes(valor: unknown): valor is AgenteConfig[] {
  return (
    Array.isArray(valor) &&
    valor.length >= 1 &&
    valor.length <= MAX_AGENTES &&
    valor.every(esAgenteConfig) &&
    sinRepetidos(valor)
  )
}

/**
 * La lista del archivo sustituye a la de defecto. Cada agente se valida por
 * separado: uno mal escrito se descarta sin llevarse a los demás.
 */
export function fusionarAgentes(crudo: unknown): AgenteConfig[] {
  if (!Array.isArray(crudo)) return AGENTES_POR_DEFECTO
  const agentes = new Map<string, AgenteConfig>()
  for (const entrada of crudo) {
    if (agentes.size === MAX_AGENTES) break
    if (!esRegistro(entrada)) continue
    const { id, nombre, comando, argumentos = [], flagModelo = null, modelos = [], bucle = null } = entrada
    const { integracion = id === 'claude' || id === 'codex' || id === 'grok' ? id : 'ninguna' } = entrada
    const { remoto } = entrada
    const base = { id, nombre, comando, argumentos, flagModelo, modelos, integracion, bucle }
    const agente: unknown = remoto === undefined ? base : { ...base, remoto }
    if (esAgenteConfig(agente) && !agentes.has(agente.id)) agentes.set(agente.id, agente)
  }
  return agentes.size === 0 ? AGENTES_POR_DEFECTO : [...agentes.values()]
}

/** Su conversación se puede seguir desde claude.ai o el móvil, y se guarda en Anthropic. */
export function esRemoto({ integracion, argumentos, remoto }: AgenteConfig): boolean {
  return integracion === 'claude' && (remoto === true || argumentos.some(pideRemoto))
}
const pideRemoto = (argumento: string): boolean => /^--(?:remote-control|rc)(?:=|$)/.test(argumento)

/** Los argumentos con los que fi abre un agente en una terminal. No valen para el bucle. */
export function argumentosDeApertura(agente: AgenteConfig): string[] {
  const falta = esRemoto(agente) && !agente.argumentos.some(pideRemoto)
  return falta ? [...agente.argumentos, '--remote-control'] : agente.argumentos
}

/**
 * Argumentos con los que un agente corre sin interacción, con el encargo por
 * stdin; `null` si no se sabe cómo. Nunca incluye banderas de permisos.
 */
export function modoBucle(agente: AgenteConfig): string[] | null {
  if (agente.bucle !== null) return agente.bucle
  if (agente.integracion === 'claude') return ['-p', '--output-format', 'stream-json', '--verbose']
  if (agente.integracion === 'codex') return ['exec', '-']
  // `grok -p` no lee stdin: exige el encargo como argumento, a la vista de `ps`. Desde un archivo es el mismo modo.
  if (agente.integracion === 'grok') return ['--prompt-file', '/dev/stdin']
  return null
}

/** Lo que vale para un bucle que no lo diga, y para los intentos. */
export const LIMITES_DE_BUCLE = { vueltas: 5, minutosAgente: 45, minutosVerificar: 15 }

/**
 * Con quién se intenta un encargo en ese proyecto: los agentes de sus procesos y bucles que
 * corren sin interacción. Claude, Codex, y otro solo si el usuario dijo cómo (`bucle`).
 */
export function agentesDeIntentos(proyecto: ProyectoConfig, agentes: readonly AgenteConfig[]): AgenteConfig[] {
  const suyos = [...proyecto.procesos, ...proyecto.bucles].map(({ agente }) => agente)
  const pueden = agentes.filter(({ integracion, bucle }) => bucle !== null || /^(?:claude|codex)$/.test(integracion))
  return pueden.filter(({ id }) => suyos.includes(id))
}

/** Con qué se comprueba un intento. Sin nada que lo compruebe, una vuelta y sin veredicto. */
export function verificacionDeIntentos({ verificar, bucles }: ProyectoConfig): typeof LIMITES_DE_BUCLE & {
  verificar: string | null
} {
  if (verificar !== undefined) return { verificar, ...LIMITES_DE_BUCLE }
  const [bucle] = bucles
  if (bucle === undefined) return { ...LIMITES_DE_BUCLE, verificar: null, vueltas: 1 }
  const { vueltas, minutosAgente, minutosVerificar } = bucle
  return { verificar: bucle.verificar, vueltas, minutosAgente, minutosVerificar }
}

/**
 * Con qué limita cada CLI a su agente a leer. Comprobado en su ayuda y su
 * documentación, que se citan en `2026-12-30-fi-rutinas-design.md`.
 */
const LIMITES = {
  claude: {
    // Con `=`: estas opciones admiten varios valores y se tragarían lo que siga.
    argumentos: [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--restricted',
      '--tools=Read,Grep,Glob',
      // Un hook ejecuta comandos aunque el agente no pueda.
      '--settings={"disableAllHooks":true}',
      '--strict-mcp-config',
      '--disallowedTools=mcp__*',
      '--permission-mode=dontAsk',
      '--permission-prompts=none',
      '--no-session-persistence',
    ],
    permite: 'leer y buscar en la carpeta; ni comandos ni red',
  },
  codex: {
    argumentos: [
      'exec',
      '--sandbox',
      'read-only',
      // Los servidores MCP corren fuera de la caja de arena, y una regla `allow` saca comandos de ella.
      '--ignore-user-config',
      '--ignore-rules',
      '--ephemeral',
      '-c',
      'features.hooks=false',
      '-c',
      'features.apps=false',
      '-c',
      'approval_policy="never"',
      '-c',
      'web_search="disabled"',
      '-',
    ],
    permite: 'leer archivos y comandos que no escriban; sin red',
  },
}

/**
 * El primer argumento de la configuración que una rutina no admite. Solo vale el
 * modelo: cualquier otra opción podría devolverle al agente lo que se le quita.
 */
function argumentoAjeno(argumentos: readonly string[]): string | null {
  for (let i = 0; i < argumentos.length; i++) {
    const argumento = argumentos[i]!
    if (/^(?:--model|--effort)=[^=]+$/.test(argumento)) continue
    if (!/^(?:-m|--model|--effort)$/.test(argumento) || !/^[^-]/.test(argumentos[++i] ?? '')) return argumento
  }
  return null
}

/**
 * Cómo corre un agente en una rutina: sin interacción, con el encargo por stdin
 * y **limitado por su propia CLI** a leer. `motivo`: fi no puede asegurarlo y esa
 * rutina no se ofrece.
 */
export function modoRutina(agente: AgenteConfig): { argumentos: string[]; permite: string } | { motivo: string } {
  const { nombre, comando, argumentos, integracion } = agente
  if (integracion === 'grok') {
    // Sus hooks no se pueden apagar al lanzarlo, y si su caja de arena no se aplica avisa y sigue sin ella.
    return {
      motivo: `${nombre} no tiene rutinas: sus hooks ejecutarían comandos y su caja de arena puede no aplicarse`,
    }
  }
  if (integracion === 'ninguna') return { motivo: `fi no sabe limitar a ${nombre} a solo leer` }
  // Un lanzador recibe los límites, pero nada asegura que se los pase a la CLI.
  if (comando !== integracion) {
    const visible = comando.slice(0, 64)
    return { motivo: `fi no puede comprobar que «${visible}» respete los límites; usa un agente con «${integracion}»` }
  }
  const ajeno = argumentoAjeno(argumentos)
  if (ajeno !== null) return { motivo: `con «${ajeno.slice(0, 64)}», fi no puede asegurar que ${nombre} solo lea` }
  return LIMITES[integracion]
}

/** Minutos de `cada`; `null` si no vale. */
export function minutosDeCada(cada: string): number | null {
  const [, cuanto, unidad] = /^([1-9]\d{0,3})([mh])$/.exec(cada) ?? []
  if (cuanto === undefined) return null
  const minutos = Number(cuanto) * (unidad === 'h' ? 60 : 1)
  return minutos >= 15 && minutos <= 24 * 60 ? minutos : null
}

const HORARIO = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/

/** Si ese momento, en hora local, cae en el horario. `22:00-06:00` pasa por la medianoche; el final no entra. */
export function dentroDeHorario(horario: string | null, momento: Date): boolean {
  if (horario === null) return true
  const [h1, m1, h2, m2] = HORARIO.exec(horario)!.slice(1).map(Number) as [number, number, number, number]
  const desde = h1 * 60 + m1
  const hasta = h2 * 60 + m2
  const ahora = momento.getHours() * 60 + momento.getMinutes()
  return desde < hasta ? ahora >= desde && ahora < hasta : ahora >= desde || ahora < hasta
}

const idSchema = z.string().regex(ID)
const lineaSchema = (maximo: number) => z.string().refine((valor) => esTextoDeUnaLinea(valor, maximo))
const nombreSchema = lineaSchema(64).refine((valor) => valor.trim() !== '')
const comandoSchema = lineaSchema(2_048).refine((valor) => !/^\s/.test(valor))
const carpetaSchema = lineaSchema(1_024).refine(
  (valor) => (valor === '~' || valor.startsWith('~/') || valor.startsWith('/')) && !valor.split('/').includes('..'),
)
const textoSchema = (maximo: number) =>
  z
    .string()
    .max(maximo)
    .refine((valor) => valor.trim() !== '' && !/\p{Cc}/u.test(valor.replace(/[\n\t]/g, '')))
const arranqueSchema = textoSchema(MAX_LARGO_ARRANQUE)

const procesoSchema = z
  .object({
    id: idSchema,
    nombre: nombreSchema,
    comando: comandoSchema.nullable(),
    agente: idSchema.nullable(),
    soloLectura: z.boolean(),
  })
  .strict()
  .refine(({ comando, agente }) => comando !== null || agente !== null, { error: 'falta el comando o el agente' })
  .refine(({ comando, agente }) => comando === null || agente === null, {
    error: 'lleva comando o agente, no ambos',
  })
  .refine(({ comando, soloLectura }) => comando !== null || !soloLectura, {
    error: 'soloLectura solo vale con comando',
  })

const bucleSchema = z
  .object({
    id: idSchema,
    nombre: nombreSchema,
    agente: idSchema,
    encargo: textoSchema(16_000),
    verificar: comandoSchema,
    vueltas: z.number().int().min(1).max(20),
    minutosAgente: z.number().int().min(1).max(240),
    minutosVerificar: z.number().int().min(1).max(120),
  })
  .strict()

const rutinaSchema = z
  .object({
    id: idSchema,
    nombre: nombreSchema,
    agente: idSchema,
    encargo: textoSchema(4_000),
    cada: z.string().refine((valor) => minutosDeCada(valor) !== null),
    horario: z
      .string()
      .regex(HORARIO)
      .refine((valor) => valor.slice(0, 5) !== valor.slice(6))
      .nullable(),
    maximoDiario: z.number().int().min(1).max(96),
    minutos: z.number().int().min(1).max(30),
  })
  .strict()

const proyectoSchema = z
  .object({
    id: idSchema,
    nombre: nombreSchema,
    carpeta: carpetaSchema,
    procesos: z.array(procesoSchema).max(MAX_PROCESOS).refine(sinRepetidos),
    bucles: z.array(bucleSchema).max(MAX_BUCLES).refine(sinRepetidos),
    rutinas: z.array(rutinaSchema).max(MAX_RUTINAS).refine(sinRepetidos).optional(),
    arranque: z.union([arranqueSchema, z.literal(false)]).optional(),
    verificar: comandoSchema.optional(),
    preparar: comandoSchema.optional(),
  })
  .strict()

const proyectosSchema = z.array(proyectoSchema).max(MAX_PROYECTOS).refine(sinRepetidos)

/** Comprueba una lista ya completa: el límite que cruza el IPC. */
export function esListaDeProyectos(valor: unknown): valor is ProyectoConfig[] {
  return proyectosSchema.safeParse(valor).success
}

/** El `arranque` global ya leído: el límite que cruza el IPC. */
export function esArranqueGlobal(valor: unknown): valor is string | null {
  return valor === null || arranqueSchema.safeParse(valor).success
}

export function esListaDeAvisos(valor: unknown): valor is string[] {
  return esListaDe(valor, MAX_AVISOS, (aviso) => esTextoDeUnaLinea(aviso, MAX_LARGO_AVISO))
}

/** Devuelve el elemento ya validado, o la razón por la que se descarta. */
type Lectura<T> = { valor: T } | { motivo: string }

function validar<T>(esquema: z.ZodType<T>, completo: Registro): Lectura<T> {
  const leido = esquema.safeParse(completo)
  if (leido.success) return { valor: leido.data }
  const fallo = leido.error.issues[0]!
  const campo = fallo.path[0]
  if (campo === undefined) return { motivo: fallo.message }
  return {
    motivo: completo[String(campo)] === undefined ? `falta «${String(campo)}»` : `«${String(campo)}» no es válido`,
  }
}

/** Cómo se nombra una lista en los avisos: «API, proceso 1», contando desde uno. */
interface Lugar {
  /** `''` o el proyecto que la contiene: «API, ». */
  dentroDe: string
  varios: string
  uno: string
}

function fusionarLista<T extends { id: string }>(
  crudo: unknown,
  { dentroDe, varios, uno }: Lugar,
  maximo: number,
  avisar: (aviso: string) => void,
  leer: (entrada: Registro) => Lectura<T>,
  alAceptar: (valor: T, entrada: Registro) => void = () => {},
): T[] {
  if (crudo === undefined) return []
  if (!Array.isArray(crudo)) {
    avisar(`${dentroDe}${varios}: debe ser una lista.`)
    return []
  }
  const aceptados = new Map<string, T>()
  for (const [indice, entrada] of crudo.entries()) {
    if (aceptados.size === maximo) {
      avisar(`${dentroDe}${varios}: solo se usan los primeros ${maximo}.`)
      break
    }
    const aqui = `${dentroDe}${uno} ${indice + 1}`
    if (!esRegistro(entrada)) {
      avisar(`${aqui}: debe ser un objeto.`)
      continue
    }
    const lectura = leer(entrada)
    // Solo los proyectos llevan su id: dentro de uno, el número ya ubica.
    const conId =
      dentroDe === '' && typeof entrada.id === 'string' && ID.test(entrada.id) ? `${aqui} («${entrada.id}»)` : aqui
    if ('motivo' in lectura) avisar(`${conId}: ${lectura.motivo}.`)
    else if (aceptados.has(lectura.valor.id)) avisar(`${conId}: el id ya existe.`)
    else {
      aceptados.set(lectura.valor.id, lectura.valor)
      alAceptar(lectura.valor, entrada)
    }
  }
  return [...aceptados.values()]
}

function leerProceso(entrada: Registro, agentes: readonly AgenteConfig[]): Lectura<ProcesoConfig> {
  const { id, nombre, comando = null, agente = null, soloLectura = false } = entrada
  const lectura = validar(procesoSchema, { id, nombre, comando, agente, soloLectura })
  if ('motivo' in lectura || lectura.valor.agente === null) return lectura
  const pedido = lectura.valor.agente
  return agentes.some((candidato) => candidato.id === pedido) ? lectura : { motivo: `el agente «${pedido}» no existe` }
}

function leerBucle(entrada: Registro, agentes: readonly AgenteConfig[]): Lectura<BucleConfig> {
  const { id, nombre, agente, encargo, verificar } = entrada
  const { vueltas, minutosAgente, minutosVerificar } = { ...LIMITES_DE_BUCLE, ...entrada }
  const completo = { id, nombre, agente, encargo, verificar, vueltas, minutosAgente, minutosVerificar }
  const lectura = validar(bucleSchema, completo)
  if ('motivo' in lectura) return lectura
  const elegido = agentes.find((candidato) => candidato.id === lectura.valor.agente)
  if (elegido === undefined) return { motivo: `el agente «${lectura.valor.agente}» no existe` }
  if (modoBucle(elegido) === null) {
    return { motivo: `el agente ${elegido.nombre} no declara cómo correr sin interacción (campo \`bucle\`)` }
  }
  return lectura
}

function leerRutina(entrada: Registro, agentes: readonly AgenteConfig[]): Lectura<RutinaConfig> {
  const { id, nombre, agente, encargo, cada, horario = null, maximoDiario = 24, minutos = 5 } = entrada
  const lectura = validar(rutinaSchema, { id, nombre, agente, encargo, cada, horario, maximoDiario, minutos })
  if ('motivo' in lectura) return lectura
  const elegido = agentes.find((candidato) => candidato.id === lectura.valor.agente)
  if (elegido === undefined) return { motivo: `el agente «${lectura.valor.agente}» no existe` }
  const modo = modoRutina(elegido)
  return 'motivo' in modo ? modo : lectura
}

/**
 * Cada proyecto, proceso, bucle y rutina se valida por separado: el que no cuadra se
 * descarta sin llevarse a los demás y deja una línea en `avisos`.
 */
export function fusionarProyectos(
  crudo: unknown,
  agentes: readonly AgenteConfig[],
): { proyectos: ProyectoConfig[]; avisos: string[] } {
  const avisos: string[] = []
  let total = 0
  let rutinasEnTotal = 0
  const avisar = (aviso: string) => {
    if (total++ < MAX_AVISOS) avisos.push(aviso.slice(0, MAX_LARGO_AVISO))
  }
  const proyectos = fusionarLista<ProyectoConfig>(
    crudo,
    { dentroDe: '', varios: 'Proyectos', uno: 'Proyecto' },
    MAX_PROYECTOS,
    avisar,
    ({ id, nombre, carpeta }) => validar(proyectoSchema, { id, nombre, carpeta, procesos: [], bucles: [] }),
    (proyecto, { procesos, bucles, rutinas, arranque, ...entrada }) => {
      // Un control bidireccional en el nombre cambiaría cómo se lee el aviso.
      const dentroDe = `${proyecto.nombre.replace(/\p{Cf}/gu, '')}, `
      if (arranque === false) proyecto.arranque = false
      else if (arranque !== undefined && arranque !== null) {
        // Un texto que no vale no se lleva el proyecto.
        const leido = arranqueSchema.safeParse(arranque)
        if (leido.success) proyecto.arranque = leido.data
        else avisar(`${dentroDe}«arranque» no es válido.`)
      }
      for (const campo of ['verificar', 'preparar'] as const) {
        const valor = entrada[campo] ?? undefined
        if (valor === undefined) continue
        const leido = comandoSchema.safeParse(valor)
        if (leido.success) proyecto[campo] = leido.data
        else avisar(`${dentroDe}«${campo}» no es válido.`)
      }
      const deProcesos = { dentroDe, varios: 'procesos', uno: 'proceso' }
      proyecto.procesos = fusionarLista(procesos, deProcesos, MAX_PROCESOS, avisar, (entrada) =>
        leerProceso(entrada, agentes),
      )
      const deBucles = { dentroDe, varios: 'bucles', uno: 'bucle' }
      proyecto.bucles = fusionarLista(bucles, deBucles, MAX_BUCLES, avisar, (entrada) => leerBucle(entrada, agentes))
      const deRutinas = { dentroDe, varios: 'rutinas', uno: 'rutina' }
      const leidas = fusionarLista(rutinas, deRutinas, MAX_RUTINAS, avisar, (entrada) => leerRutina(entrada, agentes))
      const caben = leidas.slice(0, MAX_RUTINAS_EN_TOTAL - rutinasEnTotal)
      if (caben.length < leidas.length) {
        avisar(`${dentroDe}rutinas: solo se usan ${MAX_RUTINAS_EN_TOTAL} entre todos los proyectos.`)
      }
      rutinasEnTotal += caben.length
      if (caben.length > 0) proyecto.rutinas = caben
    },
  )
  if (total > MAX_AVISOS) avisos[MAX_AVISOS - 1] = `Y ${total - MAX_AVISOS + 1} avisos más.`
  return { proyectos, avisos }
}

export interface ConfigEjecutable {
  agentes: AgenteConfig[]
  proyectos: ProyectoConfig[]
  /** Encargo con el que se abre un agente desde un proyecto; `null` = sin informe. */
  arranque: string | null
  avisos: string[]
}

/** Lo que hace falta de `fs.Stats`. */
export interface DatosDeStat {
  mode: number
  uid: number
}

const escribiblePorOtros = ({ mode }: DatosDeStat): boolean => (mode & 0o022) !== 0
const deOtroUsuario = (datos: DatosDeStat, uid: number): boolean => datos.uid !== uid && datos.uid !== 0

/** Un FIFO o un dispositivo ni siquiera se leen: podrían no terminar nunca. */
export function esArchivoRegular({ mode }: DatosDeStat): boolean {
  return (mode & 0o170000) === 0o100000
}

/**
 * La única regla de confianza sobre `config.json`: contiene comandos que se
 * lanzan con un Enter, así que nadie más que el usuario (o root) puede haberlo
 * escrito ni reemplazado. Devuelve el aviso que lo explica, o `null` si es de fiar.
 * `carpetas` son la que lo contiene y, si es un enlace, también la del destino.
 */
export function avisoDeDesconfianza(
  archivo: DatosDeStat,
  carpetas: readonly DatosDeStat[],
  uid: number,
): string | null {
  if (!esArchivoRegular(archivo)) return AVISO_NO_ES_ARCHIVO
  if (deOtroUsuario(archivo, uid)) return AVISO_DUENO_AJENO
  if (escribiblePorOtros(archivo)) return AVISO_ESCRITURA_AJENA
  if (carpetas.some((carpeta) => deOtroUsuario(carpeta, uid) || escribiblePorOtros(carpeta))) return AVISO_CARPETA_AJENA
  return null
}

/** La parte ejecutable de `config.json`, ya leído. `dictado` no se ejecuta, pero cambia lo que se escribe en una terminal:
 * lo lee la app, bajo la misma regla, y aquí cuenta para avisar. Con un `aviso` de `avisoDeDesconfianza` se ignora entera. */
export function fusionarEjecutables(crudo: unknown, aviso: string | null = null): ConfigEjecutable {
  const { agentes: deAgentes, proyectos: deProyectos, arranque = null, dictado } = esRegistro(crudo) ? crudo : {}
  if (aviso !== null) {
    // Sin nada de eso en el archivo no se ignoró nada. Lo que no se pudo ni leer sí se dice.
    const habia = [deAgentes, deProyectos, arranque ?? undefined, dictado].some((valor) => valor !== undefined)
    const avisos = habia || aviso === AVISO_NO_ES_ARCHIVO ? [aviso] : []
    return { agentes: AGENTES_POR_DEFECTO, proyectos: [], arranque: null, avisos }
  }
  const agentes = fusionarAgentes(deAgentes)
  const { proyectos, avisos } = fusionarProyectos(deProyectos, agentes)
  if (esArranqueGlobal(arranque)) return { agentes, proyectos, arranque, avisos }
  return { agentes, proyectos, arranque: null, avisos: ['«arranque» no es válido.', ...avisos].slice(0, MAX_AVISOS) }
}

/** Ruta absoluta y sin barras sobrantes: es el `cwd` con el que se crean y se reconocen las terminales. */
export function expandirCarpeta(carpeta: string, home: string): string {
  const absoluta = carpeta === '~' || carpeta.startsWith('~/') ? `${home}/${carpeta.slice(1)}` : carpeta
  return `/${absoluta
    .split('/')
    .filter((parte) => parte !== '' && parte !== '.')
    .join('/')}`
}
