import type { IMarker, Terminal } from '@xterm/xterm'
import { esIntacta } from './bloques-store.js'

/** Lo que zsh dice de un trabajo en segundo plano: `[1] 4242` al lanzarlo, `[1]  + 4242 suspended  vim` con ⌃Z. */
const TRABAJO = /^\[\d+\]\s+(?:\d+(?:\s+\d+)*\s*$|[+-]?\s*(?:\d+\s+)?(?:running|suspended|stopped)\b)/

interface Prompt {
  /** Dónde queda el cursor si no hay nada escrito. */
  limpio: { marca: IMarker; columna: number } | null
  /** Desde el último prompt salió algo del usuario: puede haber una línea a medias. */
  tecleado: boolean
  /** Lo último que salió no acababa la línea: seguirá ahí en el próximo prompt. */
  resto: boolean
  trabajos: boolean
  enSitio: () => boolean
}

const prompts = new Map<string, Prompt>()
/** Las que fi abrió con una línea ya escrita. */
const conLinea = new Set<string>()

const nuevo = (): Prompt => ({
  limpio: null,
  tecleado: false,
  resto: false,
  trabajos: false,
  enSitio: () => false,
})

function de(sesion: string): Prompt {
  const suyo = prompts.get(sesion) ?? nuevo()
  prompts.set(sesion, suyo)
  return suyo
}

/** Carpetas donde se pidió una así y aún no ha llegado: el daemon no dice cuál es. */
const pedidas: string[] = []

export function esperarConLinea(cwd: string): void {
  pedidas.push(cwd)
}

export function alLlegarConLinea(sesion: string, cwd: string): void {
  const cual = pedidas.indexOf(cwd)
  if (cual < 0) return
  pedidas.splice(cual, 1)
  conLinea.add(sesion)
}

export function anotarTecleado(sesion: string, datos: string): void {
  const suyo = de(sesion)
  suyo.tecleado = true
  // Enter la envía, ⌃C la borra y ⌃D cierra a quien leía; lo que venga detrás ya es de la siguiente.
  suyo.resto = !['\r', '\n', '\x03', '\x04'].includes(datos.at(-1) ?? '')
}

/**
 * Consta que en esa terminal no hay nada que perder: un shell en su prompt, sin
 * nada escrito ni trabajos detrás. Ante la duda, `false`.
 */
export function promptVacio(sesion: string): boolean {
  if (conLinea.has(sesion)) return false
  const suyo = prompts.get(sesion)
  // Recién abierta: su primer prompt pudo llegar antes que la vista.
  if (esIntacta(sesion) && !suyo?.tecleado) return !suyo?.limpio || suyo.limpio.marca.isDisposed || suyo.enSitio()
  return suyo !== undefined && !suyo.tecleado && !suyo.trabajos && suyo.enSitio()
}

export function olvidarPrompts(vivas: ReadonlySet<string>): void {
  for (const id of prompts.keys()) if (!vivas.has(id)) prompts.delete(id)
  for (const id of conLinea) if (!vivas.has(id)) conLinea.delete(id)
}

/** Sigue los prompts de una terminal montada. Devuelve cómo soltarla. */
export function vigilarPrompt(term: Terminal, sesion: string): () => void {
  const suyo = de(sesion)
  let empieza = false
  let miradas: IMarker | null = null

  const soltar = () => {
    suyo.limpio?.marca.dispose()
    suyo.limpio = null
  }
  const buscarTrabajos = () => {
    const { active } = term.buffer
    // La primera vez, todo; luego, lo que haya salido desde el prompt anterior.
    const desde = miradas === null || miradas.line < 0 ? 0 : miradas.line
    for (let fila = desde; fila <= active.baseY + active.cursorY && !suyo.trabajos; fila++) {
      suyo.trabajos = TRABAJO.test(active.getLine(fila)?.translateToString(true) ?? '')
    }
    miradas?.dispose()
    miradas = term.registerMarker(0)
  }
  suyo.enSitio = () => {
    const { active } = term.buffer
    if (suyo.limpio === null || active.type !== 'normal') return false
    return suyo.limpio.marca.line === active.baseY + active.cursorY && suyo.limpio.columna === active.cursorX
  }

  const marcas = term.parser.registerOscHandler(133, (datos) => {
    soltar()
    empieza = datos.startsWith('A')
    if (empieza) suyo.tecleado = suyo.resto
    // Las usan los bloques.
    return false
  })
  // zsh pide los pegados entre corchetes justo cuando acaba de pintar el prompt y empieza a leer.
  const lee = term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (modos) => {
    if (!empieza || !modos.includes(2004) || term.buffer.active.type !== 'normal') return false
    empieza = false
    buscarTrabajos()
    suyo.limpio = { marca: term.registerMarker(0), columna: term.buffer.active.cursorX }
    return false
  })
  return () => {
    marcas.dispose()
    lee.dispose()
    miradas?.dispose()
    soltar()
    suyo.enSitio = () => false
  }
}
