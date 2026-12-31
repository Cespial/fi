import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { LINEAS_VISTAZO, lineaVisible, type SessionAttention, type Vistazo } from '@estacion/protocol'
import { AGENTES_POR_DEFECTO } from '@estacion/protocol/proyectos'

/** Lo que se ve en una terminal, de arriba abajo. */
export interface Pantalla {
  lineas: string[]
  /** `null` = oculto: así lo dejan los menús de las CLI. */
  cursor: { fila: number; columna: number } | null
  /** Detrás del cursor solo hay texto de muestra: «Ask Codex to do anything». */
  muestra: boolean
  /** El programa pidió recibir los pegados entre corchetes. */
  pegaEntreCorchetes: boolean
}

/** Solo trazos: el borde de una caja o una regla. */
const MARCO = /^[\s\u2500-\u259f]*[\u2500-\u259f][\s\u2500-\u259f]*$|^\s*[-=_]{3,}\s*$/u
/** Los costados de una caja alrededor de texto. */
const COSTADOS = /^(\s*)[│┃|](?=\s)|\s[│┃|]\s*$/gu
/** Donde una CLI espera texto. `❯ 1. Sí` es una opción; `!`, en algunas, una orden para el shell. */
const CAMPO = /^\s*(?:[│┃|]\s*)?[❯›>](?:\s|$)/u
const OPCION = /^\s*(?:[│┃|]\s*)?[❯›>]\s*\d+[.)]/u
/** Un campo con un texto larguísimo a medio escribir. */
const MAX_ALTO_CAMPO = 40
/** Lo que no se ve, o cambia cómo se lee. */
const INVISIBLES = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]/gu

/** La fila donde empieza el campo en el que está el cursor; `null` = el cursor no está en ninguno. */
function inicioDelCampo({ lineas, cursor }: Pantalla, conVacias = false): number | null {
  if (cursor === null) return null
  for (let fila = cursor.fila; fila >= 0 && cursor.fila - fila < MAX_ALTO_CAMPO; fila--) {
    const linea = lineas[fila] ?? ''
    if (OPCION.test(linea) || MARCO.test(linea)) return null
    const signo = CAMPO.exec(linea)
    // En su propia fila, el cursor va detrás del signo.
    if (signo !== null) return fila < cursor.fila || cursor.columna >= signo[0].trimEnd().length ? fila : null
    if (linea.trim() === '' && !conVacias) return null
  }
  return null
}

/** Sin espacios ni nada invisible: cada CLI parte los renglones a su manera. */
const apretar = (texto: string): string => texto.replace(/\s/gu, '').replace(INVISIBLES, '')

/** Lo escrito en el campo que empieza en esa fila, sin su signo ni su marco. */
function contenidoDelCampo({ lineas, cursor, muestra }: Pantalla, inicio: number): string {
  let fin = cursor!.fila + 1
  while (fin < lineas.length && lineas[fin]!.trim() !== '' && !MARCO.test(lineas[fin]!)) fin++
  const filas = lineas.slice(inicio, fin).map((linea) => linea.replace(COSTADOS, '$1 '))
  filas[0] = filas[0]!.replace(CAMPO, '')
  const signo = CAMPO.exec(lineas[inicio]!)![0].length
  // El cursor justo tras el signo y todo atenuado: ahí no ha escrito nadie.
  if (muestra && fin === inicio + 1 && cursor!.columna <= signo) return ''
  return apretar(filas.join(''))
}

/** Lo que enseñan en lugar de un pegado largo. */
const PEGADO_PLEGADO = /^(?:\[Pasted(?:text|Content)#?\d+[^\]]*\])+$/iu
const MIN_COLA = 40

/** Si ese texto, y nada más, es lo que hay en el campo. De uno que no cabe se reconoce el final, donde está el cursor. */
export function seVeEscrito(pantalla: Pantalla, texto: string): boolean {
  if (pantalla.cursor === null) return false
  const buscado = apretar(texto)
  const inicio = inicioDelCampo(pantalla, true)
  if (inicio !== null) {
    const escrito = contenidoDelCampo(pantalla, inicio)
    if (escrito === buscado || PEGADO_PLEGADO.test(escrito)) return true
  }
  if (buscado.length < MIN_COLA) return false
  const { fila } = pantalla.cursor
  const hasta = pantalla.lineas
    .slice(Math.max(0, fila - MIN_COLA), fila + 1)
    .map((linea) => linea.replace(COSTADOS, '$1 '))
  return apretar(hasta.join('')).endsWith(buscado.slice(-MIN_COLA))
}

export interface Lectura {
  /** Las últimas con algo que leer. */
  lineas: string[]
  /** El campo en el que está el cursor. `lleno`: hay algo escrito, y una respuesta se le pegaría detrás. */
  campo: 'vacio' | 'lleno' | null
}

/**
 * Lo último que dijo quien está en la terminal: sin líneas vacías ni marcos, y
 * sin su campo de texto ni lo que pinte debajo (atajos, barra de estado), que
 * cambia solo y no dice nada. Es un recorte: sirve para saber en qué va, nunca
 * para aprobar nada.
 */
export function leerPantalla(pantalla: Pantalla): Lectura {
  const campo = inicioDelCampo(pantalla)
  const utiles = pantalla.lineas
    .slice(0, campo ?? undefined)
    .filter((linea) => !MARCO.test(linea))
    .map((linea) => lineaVisible(linea.replace(COSTADOS, '$1 ')).trimEnd())
    .filter((linea) => linea.trim() !== '')
    .slice(-LINEAS_VISTAZO)
  const sangria = Math.min(...utiles.map((linea) => linea.search(/\S/u)))
  const lineas = utiles.map((linea) => linea.slice(sangria))
  if (campo === null) return { lineas, campo: null }
  return { lineas, campo: contenidoDelCampo(pantalla, campo) === '' ? 'vacio' : 'lleno' }
}

/**
 * Si a ese agente se le puede escribir así. Nunca al que te necesita: en su
 * diálogo, el Enter que envía el texto acepta la primera opción (Codex aprueba
 * el comando aunque el texto diga que no). Trabajando, solo a Claude, que
 * encola lo que recibe; de los demás no consta.
 */
export function admiteTexto({ state }: Pick<SessionAttention, 'state'>, agente: string): boolean {
  return state === 'idle' || state === 'done' || (agente === 'claude' && state !== 'needs-you')
}

/** Los menús con que Codex se para al abrir, sin decirlo por ningún otro lado: qué pregunta y su primera opción. */
const AL_ABRIR_CODEX = [
  { pregunta: /^Trust this folder\?/, primera: 'Trust and continue' },
  { pregunta: /^Hooks need review$/, primera: 'Review hooks' },
]

/**
 * Si en la pantalla está uno de esos menús esperando: la pregunta, sus opciones
 * con una elegida y las teclas, y nada más debajo. Un texto que solo lo cite
 * tiene algo detrás. Falta saber quién lo pinta: eso no lo dice la pantalla.
 */
export function esperaAlAbrir({ lineas }: Pick<Pantalla, 'lineas'>): boolean {
  const utiles = lineas.map((linea) => linea.trim()).filter((linea) => linea !== '')
  if (!/^enter \S+ · esc \S+$/.test(utiles.pop() ?? '')) return false
  const opciones: string[] = []
  while (/^(?:› )?\d\. /.test(utiles.at(-1) ?? '')) opciones.unshift(utiles.pop()!)
  if (opciones.length < 2 || opciones.filter((opcion) => opcion.startsWith('›')).length !== 1) return false
  return AL_ABRIR_CODEX.some(
    ({ pregunta, primera }) =>
      opciones[0]!.replace(/^› /, '') === `1. ${primera}` && utiles.some((linea) => pregunta.test(linea)),
  )
}

export type EstadoMesa = Omit<Vistazo, 'type'>
export const VISTAZO_VACIO: EstadoMesa = { lineas: [], seq: 0, responde: false }

/** Las CLI que leen del teclado en su propio campo. Un lanzador (`cca`) las deja en su mismo grupo de procesos. */
const AGENTES = new Set(AGENTES_POR_DEFECTO.map(({ comando }) => comando))
const INTERPRETES = /^(?:node|bun|deno|python[\d.]*|perl|ruby|sh|bash|zsh|dash|ksh)$/

/** `null`: `ssh claude`, `vim codex` o `zsh -c 'claude …'` no son un agente. */
function agenteDe(argumentos: string): string | null {
  const [programa = '', primero = ''] = argumentos.split(' ')
  const nombre = basename(programa)
  const suyo = INTERPRETES.test(nombre) ? basename(primero) : nombre
  return AGENTES.has(suyo) ? suyo : null
}

/** Qué agente lee del teclado. `tabla`: `pgid tpgid args`, una línea por proceso de la terminal. `modos`: lo que dice `stty -a`. */
export function quienLee(tabla: string, modos: string): string | null {
  // En modo canónico nadie lee tecla a tecla (`claude -p`, un bucle): lo escrito lo recogería después el shell.
  if (!/(?:^|\s)-icanon\b/.test(modos)) return null
  for (const linea of tabla.split('\n')) {
    const [, grupo, enPrimerPlano, argumentos] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(linea) ?? []
    const agente = grupo !== undefined && grupo === enPrimerPlano ? agenteDe(argumentos!) : null
    if (agente !== null) return agente
  }
  return null
}

/** Lo dice el núcleo del sistema, no la PTY: a esta la puede imitar la salida de cualquier programa. */
const consultas = (tty: string): Array<[string, string[]]> => [
  ['/bin/ps', ['-ww', '-o', 'pgid=,tpgid=,args=', '-t', basename(tty)]],
  ['/bin/stty', ['-f', tty, '-a']],
]
const OPCIONES = { encoding: 'utf8', timeout: 1_000, maxBuffer: 8 * 1024 * 1024 } as const

const ejecutar = promisify(execFile)
/** Sin bloquear el daemon: `null` también si no contestan a tiempo. */
export async function agenteLeyendo(tty: string): Promise<string | null> {
  try {
    const [tabla, modos] = await Promise.all(
      consultas(tty).map(([programa, argumentos]) => ejecutar(programa, argumentos, OPCIONES)),
    )
    return quienLee(tabla!.stdout, modos!.stdout)
  } catch {
    return null
  }
}

/** Con más de 800 caracteres, Claude Code cambia el pegado por «[Pasted text]» y lo trata como traído de otra parte. */
const MAX_PEGADO = 700

/** Entre corchetes y sin Enter: ese va aparte, cuando el texto ya se ve en su campo. */
export function comoPegado(texto: string): string {
  // Para Claude Code, un Enter tras `\` baja de línea en vez de enviar.
  const letras = Array.from(texto.replaceAll('\n', '\r').replace(/\\$/, '\\ '))
  let pegados = ''
  for (let i = 0; i < letras.length; i += MAX_PEGADO) {
    pegados += `\x1b[200~${letras.slice(i, i + MAX_PEGADO).join('')}\x1b[201~`
  }
  return pegados
}
