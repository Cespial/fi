import * as pty from 'node-pty'

export interface PtyOptions {
  cwd: string
  cols: number
  rows: number
  env?: Record<string, string>
  maxPendingInputBytes?: number
}

// El renderer admite un paste de hasta 1 MiB. Otro MiB de margen evita que un
// byte/comando todavía en drain convierta un paste válido en cierre de sesión.
export const DEFAULT_MAX_PENDING_PTY_INPUT_BYTES = 2 * 1024 * 1024

/**
 * Lo más que se guarda sin leer de lo que el terminal contesta solo. Da de sobra
 * para la paleta de 256 colores entera; más es un `cat` de un archivo con consultas.
 */
const MAX_RESPUESTAS_PENDIENTES = 16 * 1024

export class PtyWriteQueueCompatibilityError extends Error {
  readonly code = 'PTY_WRITE_QUEUE_INCOMPATIBLE' as const

  constructor(message = 'node-pty no expone la cola de escritura esperada por Estación') {
    super(message)
    this.name = 'PtyWriteQueueCompatibilityError'
  }
}

export class PtyWriteQueueOverloadedError extends Error {
  readonly code = 'OVERLOADED' as const

  constructor(
    readonly pendingBytes: number,
    readonly incomingBytes: number,
    readonly maxPendingBytes: number,
  ) {
    super(`el backlog PTY excedería ${maxPendingBytes} bytes`)
    this.name = 'PtyWriteQueueOverloadedError'
  }
}

/**
 * Contrato deliberadamente estrecho con node-pty 1.1.0 para obtener el drain
 * que su API pública no expone. Cualquier cambio de forma falla cerrado en vez
 * de degradar silenciosamente a una cola ilimitada.
 */
export function pendingNodePtyWriteBytes(value: unknown): number {
  if (typeof value !== 'object' || value === null) throw new PtyWriteQueueCompatibilityError()
  const stream = (value as Record<string, unknown>)._writeStream
  if (typeof stream !== 'object' || stream === null) throw new PtyWriteQueueCompatibilityError()
  const queue = (stream as Record<string, unknown>)._writeQueue
  if (!Array.isArray(queue)) throw new PtyWriteQueueCompatibilityError()

  let total = 0
  for (const rawTask of queue) {
    if (typeof rawTask !== 'object' || rawTask === null) throw new PtyWriteQueueCompatibilityError()
    const task = rawTask as Record<string, unknown>
    if (!Buffer.isBuffer(task.buffer)) throw new PtyWriteQueueCompatibilityError()
    if (
      !Number.isSafeInteger(task.offset) ||
      (task.offset as number) < 0 ||
      (task.offset as number) > task.buffer.length
    ) {
      throw new PtyWriteQueueCompatibilityError()
    }
    const remaining = task.buffer.length - (task.offset as number)
    if (remaining > Number.MAX_SAFE_INTEGER - total) throw new PtyWriteQueueCompatibilityError()
    total += remaining
  }
  return total
}

export class PtyHost {
  readonly pid: number
  #pty: pty.IPty
  #alive = true
  #maxPendingInputBytes: number
  /** Bytes de respuestas escritos desde la última vez que la cola estuvo vacía. */
  #respuestas = 0

  constructor(options: PtyOptions) {
    const maxPendingInputBytes = options.maxPendingInputBytes ?? DEFAULT_MAX_PENDING_PTY_INPUT_BYTES
    if (!Number.isSafeInteger(maxPendingInputBytes) || maxPendingInputBytes < 1) {
      throw new Error('maxPendingInputBytes debe ser un entero positivo')
    }
    this.#maxPendingInputBytes = maxPendingInputBytes
    const shell = process.env.SHELL ?? '/bin/zsh'
    // El lanzador arranca termd con ELECTRON_RUN_AS_NODE=1 para que el binario
    // de Electron se comporte como Node. Heredarlo en los shells del usuario
    // rompe cualquier app Electron lanzada desde ellos: se limpia aquí, en el
    // único punto que fabrica entornos de shell.
    const env = {
      ...process.env,
      ...options.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
    } as Record<string, string>
    delete env.ELECTRON_RUN_AS_NODE
    // Un daemon lanzado a mano desde esta terminal se registraría con un build que no es el suyo.
    delete env.ESTACION_DAEMON_BUILD
    // Ni hereda el encargo que era para el agente de esa terminal.
    if (options.env?.FI_ARRANQUE === undefined) delete env.FI_ARRANQUE
    // Misma familia de fuga: si a termd lo lanzó (directa o indirectamente) un
    // Claude Code, sus marcadores de sesión llegan hasta aquí, y el `claude`
    // que el usuario corra DENTRO de Estación se cree sesión hija: apaga sus
    // transcripts y hereda una identidad que no es suya. Los shells del
    // usuario nacen limpios de la genealogía de su lanzador.
    for (const clave of Object.keys(env)) {
      if (
        clave.startsWith('CLAUDE_CODE_') ||
        clave === 'CLAUDECODE' ||
        clave === 'CLAUDE_PID' ||
        clave === 'CLAUDE_EFFORT'
      ) {
        delete env[clave]
      }
    }
    // Arrancando desde el Dock nadie hereda LANG (`launchctl getenv LANG` está
    // vacío) y los shells nacen en locale C: acentos y UTF-8 rotos. Solo se
    // rellena si falta — un LANG del usuario manda sobre este default.
    if (!env.LANG) env.LANG = 'en_US.UTF-8'
    this.#pty = pty.spawn(shell, ['-l'], {
      name: 'xterm-256color',
      cwd: options.cwd,
      cols: options.cols,
      rows: options.rows,
      env,
    })
    try {
      pendingNodePtyWriteBytes(this.#pty)
    } catch (error) {
      try {
        this.#pty.kill()
      } catch {
        // El contrato ya falló; conservar el error de compatibilidad original.
      }
      throw error
    }
    this.pid = this.#pty.pid
    this.#pty.onExit(() => {
      this.#alive = false
    })
  }

  /** `/dev/ttysNNN`; `null` si node-pty deja de decirlo. */
  get tty(): string | null {
    const { ptsName } = this.#pty as unknown as { ptsName?: unknown }
    return typeof ptsName === 'string' && /^\/dev\/\w+$/.test(ptsName) ? ptsName : null
  }

  get alive(): boolean {
    return this.#alive
  }

  onData(callback: (data: string) => void): void {
    this.#pty.onData(callback)
  }

  onExit(callback: (exitCode: number) => void): void {
    this.#pty.onExit(({ exitCode }) => callback(exitCode))
  }

  write(data: string | Uint8Array): void {
    if (!this.#alive) return
    const payload = typeof data === 'string' ? data : Buffer.from(data)
    const incomingBytes = typeof payload === 'string' ? Buffer.byteLength(payload, 'utf8') : payload.byteLength
    let pendingBytes: number
    try {
      pendingBytes = pendingNodePtyWriteBytes(this.#pty)
    } catch (error) {
      this.#killForInputFailure()
      throw error
    }
    if (incomingBytes > this.#maxPendingInputBytes - pendingBytes) {
      this.#killForInputFailure()
      throw new PtyWriteQueueOverloadedError(pendingBytes, incomingBytes, this.#maxPendingInputBytes)
    }
    this.#pty.write(payload)
  }

  /** Una respuesta del terminal, que nadie tecleó: si no cabe se descarta, sin cerrar la PTY como hace `write`. */
  responder(data: string | Uint8Array): void {
    const pendientes = this.pendingInputBytes()
    if (pendientes === 0) this.#respuestas = 0
    const bytes = Buffer.byteLength(data)
    if (this.#respuestas + bytes > MAX_RESPUESTAS_PENDIENTES || pendientes + bytes > this.#maxPendingInputBytes) return
    this.#respuestas += bytes
    this.write(data)
  }

  pendingInputBytes(): number {
    if (!this.#alive) return 0
    try {
      return pendingNodePtyWriteBytes(this.#pty)
    } catch (error) {
      this.#killForInputFailure()
      throw error
    }
  }

  resize(cols: number, rows: number): void {
    if (this.#alive) this.#pty.resize(cols, rows)
  }

  kill(): void {
    if (!this.#alive) return
    this.#alive = false
    this.#pty.kill()
  }

  #killForInputFailure(): void {
    try {
      this.kill()
    } catch {
      // La violación de backlog/compatibilidad sigue siendo el error autoritativo.
    }
  }
}
