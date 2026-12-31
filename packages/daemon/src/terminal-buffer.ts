import { SerializeAddon } from '@xterm/addon-serialize'
import xtermHeadless from '@xterm/headless'
import type { IBuffer, IBufferCell, Terminal } from '@xterm/headless'
import { LINEAS_DE_SCROLLBACK, MAX_SESSION_METADATA_LENGTH } from '@estacion/protocol'
import { UnicodeGraphemesAddon } from './anchos.js'
import type { SenalPty } from './atencion.js'
import type { Pantalla } from './mesa.js'
import { CONSULTA_DE_DETECCION, RegistrosPrograma, RESPUESTA_DE_DETECCION } from './estado-programa.js'

// El build de @xterm/headless es un bundle CJS minificado que copia sus
// exports con un `for...in` en tiempo de ejecución. El lexer estático que
// Node usa para interoperar CJS→ESM no detecta ese patrón, así que
// `import { Terminal } from '@xterm/headless'` falla con
// "does not provide an export named 'Terminal'" fuera de bundlers como
// Vite/Vitest. Importar el default y desestructurar sí funciona porque
// exporta el objeto real ya poblado.
const { Terminal: TerminalCtor } = xtermHeadless

// SerializeAddon puede emitir SGR por cada cambio de atributos y secuencias
// auxiliares para preservar wraps/celdas vacías. Este presupuesto es un límite
// superior deliberadamente holgado de una transición completa fg+bg RGB y
// todas las banderas que soporta xterm. No se usa como estimación de memoria
// promedio: existe para poder rechazar ANTES de materializar el string.
const MAX_SERIALIZED_STYLE_TRANSITION_BYTES = 160
const MAX_SERIALIZED_LINE_FIXED_BYTES = 256
const MAX_SERIALIZED_SNAPSHOT_FIXED_BYTES = 4_096

export class SnapshotBudgetExceededError extends Error {
  constructor(
    readonly estimatedBytes: number,
    readonly maxBytes: number,
  ) {
    super(`el snapshot PTY puede requerir ${estimatedBytes} bytes y excede el límite de ${maxBytes}`)
    this.name = 'SnapshotBudgetExceededError'
  }
}

function sameStyle(left: IBufferCell, right: IBufferCell): boolean {
  return (
    left.getFgColorMode() === right.getFgColorMode() &&
    left.getFgColor() === right.getFgColor() &&
    left.getBgColorMode() === right.getBgColorMode() &&
    left.getBgColor() === right.getBgColor() &&
    left.isInverse() === right.isInverse() &&
    left.isBold() === right.isBold() &&
    left.isUnderline() === right.isUnderline() &&
    left.isOverline() === right.isOverline() &&
    left.isBlink() === right.isBlink() &&
    left.isInvisible() === right.isInvisible() &&
    left.isItalic() === right.isItalic() &&
    left.isDim() === right.isDim() &&
    left.isStrikethrough() === right.isStrikethrough()
  )
}

function addBounded(current: number, addition: number, maxBytes: number): number {
  if (current > maxBytes || addition > maxBytes - current) return maxBytes + 1
  return current + addition
}

/**
 * Cota superior de la salida de SerializeAddon sin construir el snapshot.
 *
 * - mide el UTF-8 real de cada grapheme (incluidos emoji/combining marks);
 * - cobra una secuencia SGR máxima por transición de estilo;
 * - cobra una línea completa adicional por los artefactos que el serializer
 *   usa para reconstruir wraps y fondos de celdas vacías.
 *
 * El recorrido reutiliza dos celdas y se detiene en cuanto supera el límite,
 * por lo que un buffer hostil no crea millones de objetos temporales.
 */
function estimateBufferBytes(
  buffer: IBuffer,
  startRow: number,
  endRow: number,
  maxBytes: number,
  initial: number,
): number {
  let estimated = initial
  const first = buffer.getNullCell()
  const second = buffer.getNullCell()
  let previous = first

  for (let row = startRow; row < endRow; row++) {
    const line = buffer.getLine(row)
    if (line === undefined) continue
    // Cubre CRLF, cursor positioning, erase/cursor runs y el peor caso de
    // wrap forzado (`'-'.repeat(line.length)`) del SerializeAddon.
    estimated = addBounded(estimated, line.length + MAX_SERIALIZED_LINE_FIXED_BYTES, maxBytes)
    if (estimated > maxBytes) return estimated

    for (let column = 0; column < line.length; column++) {
      const cell = line.getCell(column, previous === first ? second : first)
      if (cell === undefined) continue
      if (cell.getWidth() !== 0) {
        estimated = addBounded(estimated, Buffer.byteLength(cell.getChars(), 'utf8'), maxBytes)
        if (!sameStyle(cell, previous)) {
          estimated = addBounded(estimated, MAX_SERIALIZED_STYLE_TRANSITION_BYTES, maxBytes)
        }
        if (estimated > maxBytes) return estimated
      }
      previous = cell
    }
  }
  return estimated
}

/**
 * Estado que ni SerializeAddon guarda ni la API pública dice. SerializeAddon
 * también lee `_core`; la versión de xterm está fijada y hay una prueba por modo.
 */
interface NucleoXterm {
  coreService: {
    isCursorHidden: boolean
    decPrivateModes: { cursorStyle?: 'block' | 'underline' | 'bar'; cursorBlink?: boolean }
  }
  coreMouseService: { activeEncoding: string }
  buffers: { active: { scrollTop: number; scrollBottom: number } }
}

const FORMAS_DE_CURSOR = { block: 2, underline: 4, bar: 6 }

/**
 * Sin esto, al reabrir fi con una TUI corriendo aparecía un cursor que ella había
 * ocultado, sus clics le llegaban en otra codificación y perdía su región de scroll.
 */
function modosQueFaltan(terminal: Terminal): string {
  const { coreService, coreMouseService, buffers } = (terminal as unknown as { _core: NucleoXterm })._core
  const { cursorStyle, cursorBlink } = coreService.decPrivateModes
  const { scrollTop, scrollBottom } = buffers.active
  // Siempre dicho: `reset()` no le devuelve el cursor a un visor que lo tenía oculto.
  let modos = coreService.isCursorHidden ? '\x1b[?25l' : '\x1b[?25h'
  if (cursorStyle !== undefined) modos += `\x1b[${FORMAS_DE_CURSOR[cursorStyle] - (cursorBlink ? 1 : 0)} q`
  if (coreMouseService.activeEncoding === 'SGR') modos += '\x1b[?1006h'
  if (coreMouseService.activeEncoding === 'SGR_PIXELS') modos += '\x1b[?1016h'
  // DECSTBM lleva el cursor al origen: se guarda y se devuelve.
  if (scrollTop !== 0 || scrollBottom !== terminal.rows - 1) {
    modos += `\x1b7\x1b[${scrollTop + 1};${scrollBottom + 1}r\x1b8`
  }
  return modos
}

/** Extrae la ruta de una carga OSC 7 (`file://host/ruta` URL-codificada). */
export function parseOsc7(data: string): string | null {
  if (!data.startsWith('file://')) return null
  const resto = data.slice('file://'.length)
  const barra = resto.indexOf('/')
  if (barra === -1) return null
  let ruta = resto.slice(barra)
  try {
    ruta = decodeURIComponent(ruta)
  } catch {
    // Codificación rota: la ruta cruda es mejor que nada.
  }
  if (!ruta.startsWith('/') || ruta.length > MAX_SESSION_METADATA_LENGTH) return null
  for (const character of ruta) {
    const code = character.charCodeAt(0)
    if (code === 0 || code === 0x7f || code < 0x20) return null
  }
  return ruta
}

/** OSC 0/2 es salida no confiable: nunca puede inflar ni inyectar controles en SessionInfo. */
export function sanitizeTerminalTitle(title: string): string {
  let clean = ''
  for (const character of title) {
    const code = character.charCodeAt(0)
    if (code <= 0x1f || code === 0x7f) continue
    if (clean.length + character.length > MAX_SESSION_METADATA_LENGTH) break
    clean += character
  }
  return clean
}

/**
 * OSC 133, con el mismo criterio que el renderer (`leerMarca`): `A`, `C` o `D`,
 * solas o seguidas de `;`. Un código fuera de 0–255 es un fin sin código.
 */
function leerMarca(datos: string): SenalPty | null {
  if (datos.length > 1 && datos[1] !== ';') return null
  if (datos[0] === 'A' || datos[0] === 'C') return { tipo: 'marca', marca: datos[0] }
  if (datos[0] !== 'D') return null
  const codigo = Number(/^D;(\d{1,3})(?:;|$)/.exec(datos)?.[1] ?? Number.NaN)
  return { tipo: 'marca', marca: 'D', exit: codigo <= 255 ? codigo : null }
}

const ENTRE_DETECCIONES_MS = 1_000

/** OSC 9: `4;…` es una barra de progreso (ConEmu); lo demás, un aviso cuyo texto no se guarda. */
function leerOsc9(datos: string): SenalPty | null {
  if (!datos.startsWith('4;')) return { tipo: 'aviso' }
  const valor = /^4;([0-4])(?:;|$)/.exec(datos)?.[1]
  return valor === undefined ? null : { tipo: 'progreso', valor: Number(valor) }
}

export class TerminalBuffer {
  #terminal: Terminal
  #serializer: SerializeAddon
  #titleListeners = new Set<(title: string) => void>()
  #cwdListeners = new Set<(cwd: string) => void>()
  #responseListeners = new Set<(data: string, propia: boolean) => void>()
  #promptListeners = new Set<() => void>()
  #senalListeners = new Set<(senal: SenalPty) => void>()
  #programas = new RegistrosPrograma()
  #ultimaDeteccion = Number.NEGATIVE_INFINITY
  /** Posición del cursor al llegar la última marca de prompt, hasta que se dibuja. */
  #marcaDePrompt: { x: number; y: number } | null = null

  constructor(cols: number, rows: number) {
    this.#terminal = new TerminalCtor({
      cols,
      rows,
      scrollback: LINEAS_DE_SCROLLBACK,
      allowProposedApi: true,
    })
    this.#serializer = new SerializeAddon()
    this.#terminal.loadAddon(this.#serializer)
    // Los mismos anchos que el visor (`TerminalView`): si no, al reabrir fi la pantalla sería otra.
    this.#terminal.loadAddon(new UnicodeGraphemesAddon())
    this.#terminal.onTitleChange((title) => {
      const safeTitle = sanitizeTerminalTitle(title)
      for (const listener of this.#titleListeners) listener(safeTitle)
    })
    this.#terminal.parser.registerOscHandler(7, (data) => {
      const ruta = parseOsc7(data)
      if (ruta !== null) for (const listener of this.#cwdListeners) listener(ruta)
      return true
    })
    this.#terminal.parser.registerOscHandler(133, (data) => {
      if (data === 'A' || data.startsWith('A;')) this.#marcaDePrompt = this.#cursor()
      else this.#marcaDePrompt = null
      const senal = leerMarca(data)
      if (senal?.tipo === 'marca') {
        if (senal.marca === 'C') this.#programas.vaciar()
        else this.#programas.alPrompt()
      }
      this.#emitirSenal(senal)
      return true
    })
    this.#terminal.parser.registerOscHandler(7501, (data) => {
      if (data.trim() === CONSULTA_DE_DETECCION) this.#contestarDeteccion()
      else if (this.#programas.aplicar(data)) {
        this.#emitirSenal({ tipo: 'programa', resumen: this.#programas.resumen() })
      }
      return true
    })
    // RIS borra también los registros de OSC 7501. `false`: que xterm lo siga procesando.
    this.#terminal.parser.registerEscHandler({ final: 'c' }, () => {
      this.#programas.vaciar()
      this.#emitirSenal({ tipo: 'programa', resumen: null })
      return false
    })
    this.#terminal.parser.registerOscHandler(9, (data) => {
      this.#emitirSenal(leerOsc9(data))
      return true
    })
    this.#terminal.parser.registerOscHandler(777, (data) => {
      if (data.startsWith('notify;')) this.#emitirSenal({ tipo: 'aviso' })
      return true
    })
    // El BEL que cierra un OSC lo consume el parser y no llega aquí.
    this.#terminal.onBell(() => this.#emitirSenal({ tipo: 'campana' }))
    // La marca sale en `precmd`, antes de que zsh dibuje el prompt y ponga la
    // tty en modo crudo: lo escrito en ese hueco saldría con eco del kernel.
    // Que el cursor se mueva después de ella dice que el prompt ya está.
    this.#terminal.onCursorMove(() => {
      if (this.#marcaDePrompt === null) return
      const { x, y } = this.#cursor()
      if (x === this.#marcaDePrompt.x && y === this.#marcaDePrompt.y) return
      this.#marcaDePrompt = null
      for (const listener of this.#promptListeners) listener()
    })
    // `onData` de un terminal headless SOLO emite lo que genera el propio
    // emulador al responder consultas (DSR, DA1, DECRQM). Aquí no entra nada
    // tecleado: este terminal no tiene teclado.
    this.#terminal.onData((data) => this.#responder(data, false))
  }

  write(data: string, callback?: () => void): void {
    this.#terminal.write(data, callback)
  }

  resize(cols: number, rows: number): void {
    this.#terminal.resize(cols, rows)
  }

  /**
   * Vacía la cola de escritura, hace el preflight y serializa EN el instante
   * del mismo marcador. Un microtask entre esas operaciones dejaría entrar
   * chunks que no fueron presupuestados.
   */
  async serialize(maxBytes = Number.MAX_SAFE_INTEGER): Promise<string> {
    if ((!Number.isSafeInteger(maxBytes) && maxBytes !== Number.MAX_SAFE_INTEGER) || maxBytes < 1) {
      throw new RangeError('maxBytes debe ser un entero positivo')
    }
    return await new Promise<string>((resolve, reject) =>
      this.#terminal.write('', () => {
        try {
          const estimatedBytes = this.#estimateSnapshotUpperBound(maxBytes)
          if (estimatedBytes > maxBytes) throw new SnapshotBudgetExceededError(estimatedBytes, maxBytes)
          const snapshot =
            this.#serializer.serialize({ scrollback: LINEAS_DE_SCROLLBACK }) + modosQueFaltan(this.#terminal)
          const actualBytes = Buffer.byteLength(snapshot, 'utf8')
          // Defensa ante una futura versión del addon que añada una forma de
          // escape no cubierta por la cota. El preflight evita este caso con
          // la implementación fijada; la comprobación final impide enviarlo.
          if (actualBytes > maxBytes) throw new SnapshotBudgetExceededError(actualBytes, maxBytes)
          resolve(snapshot)
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      }),
    )
  }

  /** Lo que ya está dibujado, sin esperar a lo que quede por parsear. Un renglón que la terminal partió va entero. */
  pantalla(): Pantalla {
    const { buffer, cols, rows, modes } = this.#terminal
    const { baseY, cursorX, cursorY } = buffer.active
    const lineas: string[] = []
    let cursor = { fila: 0, columna: 0 }
    let partes = 0
    for (let fila = 0; fila < rows; fila++) {
      const linea = buffer.active.getLine(baseY + fila)
      const sigue = buffer.active.getLine(baseY + fila + 1)?.isWrapped === true && fila + 1 < rows
      const texto = linea?.translateToString(!sigue) ?? ''
      if (linea?.isWrapped === true && lineas.length > 0) {
        lineas[lineas.length - 1] += texto
        partes++
      } else {
        lineas.push(texto)
        partes = 0
      }
      if (fila === cursorY) cursor = { fila: lineas.length - 1, columna: partes * cols + cursorX }
    }
    // Un texto de muestra va atenuado o en gris; lo que escribe el usuario, en el color de siempre.
    const enCursor = buffer.active.getLine(baseY + cursorY)
    const resto = Array.from({ length: Math.max(0, cols - cursorX) }, (_, i) => enCursor?.getCell(cursorX + i)).filter(
      (celda) => celda !== undefined && celda.getChars().trim() !== '',
    )
    const muestra = resto.length > 0 && resto.every((celda) => celda!.isDim() !== 0 || !celda!.isFgDefault())
    const { isCursorHidden } = (this.#terminal as unknown as { _core: NucleoXterm })._core.coreService
    return { lineas, cursor: isCursorHidden ? null : cursor, muestra, pegaEntreCorchetes: modes.bracketedPasteMode }
  }

  #cursor(): { x: number; y: number } {
    const { cursorX, cursorY, baseY } = this.#terminal.buffer.active
    return { x: cursorX, y: baseY + cursorY }
  }

  #estimateSnapshotUpperBound(maxBytes: number): number {
    let estimated = MAX_SERIALIZED_SNAPSHOT_FIXED_BYTES
    const normal = this.#terminal.buffer.normal
    const normalRows = Math.min(normal.length, LINEAS_DE_SCROLLBACK + this.#terminal.rows)
    estimated = estimateBufferBytes(normal, normal.length - normalRows, normal.length, maxBytes, estimated)
    if (estimated > maxBytes) return estimated

    if (this.#terminal.buffer.active.type === 'alternate') {
      const alternate = this.#terminal.buffer.alternate
      estimated = estimateBufferBytes(alternate, 0, alternate.length, maxBytes, estimated)
    }
    return estimated
  }

  dispose(): void {
    this.#serializer.dispose()
    this.#terminal.dispose()
  }

  onTitleChange(callback: (title: string) => void): () => void {
    this.#titleListeners.add(callback)
    return () => this.#titleListeners.delete(callback)
  }

  onCwdChange(callback: (cwd: string) => void): () => void {
    this.#cwdListeners.add(callback)
    return () => this.#cwdListeners.delete(callback)
  }

  /** Hay un prompt dibujado y esperando entrada. Solo en shells que emiten OSC 133;A. */
  onPrompt(callback: () => void): () => void {
    this.#promptListeners.add(callback)
    return () => this.#promptListeners.delete(callback)
  }

  /** Lo que las secuencias del PTY dicen sobre si alguien te necesita. */
  onSenal(callback: (senal: SenalPty) => void): () => void {
    this.#senalListeners.add(callback)
    return () => this.#senalListeners.delete(callback)
  }

  #emitirSenal(senal: SenalPty | null): void {
    if (senal !== null) for (const listener of this.#senalListeners) listener(senal)
  }

  /** Una por segundo: un programa pregunta al empezar; un archivo lleno de consultas, miles de veces. */
  #contestarDeteccion(): void {
    const ahora = performance.now()
    if (ahora - this.#ultimaDeteccion < ENTRE_DETECCIONES_MS) return
    this.#ultimaDeteccion = ahora
    this.#responder(RESPUESTA_DE_DETECCION, true)
  }

  #responder(data: string, propia: boolean): void {
    for (const listener of this.#responseListeners) listener(data, propia)
  }

  /** `propia`: la contesta fi y no xterm; el visor, que es otro xterm, no la va a dar. */
  onResponse(callback: (data: string, propia: boolean) => void): () => void {
    this.#responseListeners.add(callback)
    return () => this.#responseListeners.delete(callback)
  }

  /** Vacía pantalla y scrollback. Es la fuente de verdad: lo limpiado no vuelve al reenganchar. */
  reset(): void {
    this.#terminal.reset()
    this.#terminal.clear()
  }
}
