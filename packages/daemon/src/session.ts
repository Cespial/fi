import { randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import {
  LINEAS_DE_SCROLLBACK,
  MAX_PTY_COLUMNS,
  MAX_PTY_ROWS,
  sinInvisibles,
  type SessionAttention,
  type Rechazo,
  type Respuesta,
  type SessionInfo,
} from '@estacion/protocol'
import { esDeSoloLectura, lineaSinEnvoltorios } from './agentes-terminal.js'
import { aplicarSenal, atencionInicial, atencionPublica, claseDeEntrada, type Senal } from './atencion.js'
import {
  admiteTexto,
  agenteLeyendo,
  comoPegado,
  esperaAlAbrir,
  leerPantalla,
  seVeEscrito,
  type EstadoMesa,
  type Lectura,
} from './mesa.js'
import { DEFAULT_MAX_PENDING_PTY_INPUT_BYTES, PtyHost } from './pty-host.js'
import { TerminalBuffer } from './terminal-buffer.js'

export interface SessionOptions {
  cwd: string
  command: string | null
  /** Queda escrito en el prompt, sin Enter. Excluyente con `command`. */
  prefill?: string
  /** Encargo que recibe la primera vez el agente de `command`. */
  arranque?: string
  /** Empieza con la línea de fi. */
  encabezado?: boolean
  cols: number
  rows: number
  env?: Record<string, string>
  maxPendingInputBytes?: number
  /** Cuánto espera el comando inicial al primer prompt. */
  esperaPromptMs?: number
}

// Un shell sin marcas (bash, zsh sin shim) no avisa de su prompt: pasado este
// plazo el comando se escribe igual y lo recoge cuando esté listo.
const ESPERA_PROMPT_MS = 3_000

/**
 * Respuestas del terminal (ESC…) y señales (^C, ^D): las espera un programa que
 * ya corre, p. ej. un `.zshrc` que consulta el cursor. No son texto del prompt.
 */
function esControl(data: string | Uint8Array): boolean {
  const codigo = typeof data === 'string' ? data.charCodeAt(0) : data[0]
  return codigo !== undefined && codigo < 0x20 && codigo !== 0x09 && codigo !== 0x0a && codigo !== 0x0d
}

function empiezaPor(data: string | Uint8Array, inicio: string): boolean {
  if (typeof data === 'string') return data.startsWith(inicio)
  return String.fromCharCode(...data.subarray(0, inicio.length)) === inicio
}

/** `ESC [`, `ESC ]` y `ESC P`: respuestas automáticas y eventos de foco. Nadie las tecleó. */
function esRespuestaAutomatica(data: string | Uint8Array): boolean {
  return ['\x1b[', '\x1b]', '\x1bP'].some((inicio) => empiezaPor(data, inicio))
}

/**
 * Lo que el xterm del visor contesta a una consulta (DA, DSR, DECRQM, colores,
 * DECRQSS). Más estricto que `esRespuestaAutomatica`, porque puede descartarse:
 * un pegado y las flechas también empiezan por `ESC [`.
 */
export function esRespuestaAConsulta(data: string | Uint8Array): boolean {
  if (data.length > 256) return false
  const texto = typeof data === 'string' ? data : Buffer.from(data).toString('latin1')
  // eslint-disable-next-line no-control-regex -- son secuencias de control.
  return /^\x1b(?:\[[?>]?[\d;]*(?:[cnR]|\$y)|\](?:4|1[0-2]);[^\x07\x1b]*(?:\x07|\x1b\\)|P[01]\$r[^\x1b]*\x1b\\)$/.test(
    texto,
  )
}

const ENTRE_DIBUJOS_MS = 30
/** Lo que se espera a ver escrito lo pegado; y a verlo borrado. */
const PLAZO_ECO_MS = 2_000
const PLAZO_BORRAR_MS = 600
const REPOSO_ANTES_DE_ENTER_MS = 100
/** Cada cuánto se busca en la pantalla un menú que nadie anuncia, mientras cambie. */
const ENTRE_MIRADAS_MS = 200
/** Con el Mac cargado, `ps` puede no contestar a tiempo, y un menú quieto no vuelve a cambiar la pantalla: se insiste, cada vez menos. */
const MIRADAS_SIN_CODEX = 20
const MAX_ENTRE_MIRADAS_MS = 5_000

/** Cuánto vale saber quién lee: el vistazo se pide cuatro veces por segundo. */
const VIGENCIA_LECTOR_MS = 1_000

/** Lo que se escribe al ver el primer prompt: el comando con su Enter, o el texto sin enviar. */
export function lineaInicial(options: Pick<SessionOptions, 'command' | 'prefill'>): string | null {
  return options.command === null ? (options.prefill ?? null) : `${options.command}\r`
}

/**
 * Escribe un chunk en el emulador del demonio dejando la cola de visores
 * consistente pase lo que pase, y devuelve si el chunk entró.
 *
 * `WriteBuffer.write` de xterm LANZA cuando se acumulan más de 50 MB sin
 * drenar («write data discarded, use flow control to avoid losing data»). La
 * llamada vive dentro del manejador de datos de la PTY, y node-pty no envuelve
 * a sus emisores en `try/catch`: sin este catch la excepción escala a
 * excepción no capturada y se lleva por delante al demonio ENTERO —todas
 * las PTY— porque el usuario hizo
 * `cat` de un archivo enorme.
 *
 * Deshacer la marca encolada tampoco es cosmético: si la escritura falla, ese
 * chunk nunca entró al emulador y su callback no se disparará jamás, así que
 * la marca se quedaría en la cola para siempre y `onResponse` decidiría quién
 * contesta las consultas del programa con el estado de visor de otro chunk —de
 * forma permanente—.
 */
export function escribirEnBuffer(
  buffer: Pick<TerminalBuffer, 'write'>,
  cola: boolean[],
  data: string,
  huboVisor: boolean,
): boolean {
  cola.push(huboVisor)
  try {
    buffer.write(data, () => {
      cola.shift()
    })
    return true
  } catch (error) {
    // La marca recién encolada es siempre la última: el callback de un chunk
    // anterior solo puede haber quitado de la CABEZA, y el de este no existe
    // porque el chunk no llegó a entrar. Por eso `pop` retira la nuestra.
    cola.pop()
    console.warn(
      `termd: el emulador descartó ${data.length} caracteres de salida de una sesión ` +
        '(buffer de escritura lleno); esa parte no estará en el snapshot al reenganchar, ' +
        'pero la sesión sigue viva',
      error,
    )
    return false
  }
}

export class Session {
  readonly id = randomBytes(8).toString('hex')
  /** Lo ven los procesos de esta terminal; no protege de ellos, sino de lo que solo sale por la PTY. */
  readonly tokenSenal = randomBytes(16).toString('hex')
  readonly pid: number

  #pty: PtyHost
  #buffer: TerminalBuffer
  #options: SessionOptions
  #createdAt = Date.now()
  #alive = true
  #exitCode: number | null = null
  #name: string | null = null
  #title = ''
  #liveCwd: string
  #outputListeners = new Set<(data: string) => void>()
  #exitListeners = new Set<(exitCode: number) => void>()
  #metaListeners = new Set<() => void>()
  #atencion = atencionInicial(this.id, this.#createdAt)
  #atencionListeners = new Set<() => void>()
  #ultimoComando: string | null = null
  #lector: { cuando: number; agente: Promise<string | null> } | null = null
  /** La respuesta que se está escribiendo. `ajena`: alguien tecleó en la terminal entretanto. */
  #respuesta: { ajena: boolean } | null = null
  #mirada: NodeJS.Timeout | null = null
  #reintento = false
  // FIFO de "¿había visor enganchado?" por cada chunk que entró a #buffer,
  // en el mismo orden en que #buffer los va a parsear. Ver el porqué junto
  // a donde se empuja y donde se lee.
  #huboVisorPorChunk: boolean[] = []
  // Comando inicial o prefill (`inicial`), y lo tecleado tras él, a la espera del primer prompt.
  // `null` en cuanto se escribe: desde ahí la entrada va directa a la PTY.
  #enEspera: {
    inicial: string | null
    entradas: Array<string | Uint8Array>
    bytes: number
    plazo: NodeJS.Timeout
  } | null = null

  constructor(options: SessionOptions) {
    if (
      !Number.isSafeInteger(options.cols) ||
      !Number.isSafeInteger(options.rows) ||
      options.cols < 1 ||
      options.rows < 1 ||
      options.cols > MAX_PTY_COLUMNS ||
      options.rows > MAX_PTY_ROWS
    ) {
      throw new RangeError(`geometría PTY fuera de rango: ${options.cols}×${options.rows}`)
    }
    // node-pty resuelve el `chdir` dentro del proceso hijo (spawn-helper): un
    // cwd inexistente NUNCA lanza desde `pty.spawn`, solo produce un proceso
    // que nace y muere async con código de salida 1, sin avisar al llamador.
    // Se valida aquí, síncrono, para que el `try/catch` del servidor IPC
    // tenga algo que atrapar en vez de una sesión fantasma.
    if (!statSync(options.cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`el directorio de trabajo no existe: ${options.cwd}`)
    }
    this.#options = options
    this.#liveCwd = options.cwd
    this.#buffer = new TerminalBuffer(options.cols, options.rows)
    this.#buffer.onTitleChange((title) => {
      this.#title = title
      this.#emitMeta()
    })
    this.#buffer.onCwdChange((cwd) => {
      this.#liveCwd = cwd
      this.#emitMeta()
    })
    this.#buffer.onSenal((senal) => this.recibirSenal(senal))
    this.#pty = new PtyHost({
      cwd: options.cwd,
      cols: options.cols,
      rows: options.rows,
      env: { ...options.env, ESTACION_SESSION: this.id, FI_SENAL_TOKEN: this.tokenSenal },
      maxPendingInputBytes: options.maxPendingInputBytes,
    })
    this.pid = this.#pty.pid

    this.#buffer.onResponse((data, propia) => {
      // Hay dos emuladores: este y el del visor. Si están los dos, contesta el
      // visor —su terminal ya lo hace— y el demonio se calla, porque una
      // respuesta duplicada confunde al programa. Sin visor, contesta este: es
      // lo que impide que un agente con la ventana cerrada se cuelgue.
      //
      // La decisión NO puede leer #outputListeners.size en vivo: xterm parsea
      // diferido (si esta es la primera escritura de una ráfaga, programa el
      // parseo con un macrotask en vez de consumirlo ya mismo), así que puede
      // pasar un attach o un detach en la ventana entre que la consulta ENTRÓ
      // al buffer y que el emulador GENERA esta respuesta. Leer en vivo en
      // ese momento decidiría con el visor equivocado: con un attach en el
      // medio, nadie contesta (el cuelgue que esta tarea existe para
      // arreglar); con un detach en el medio, contestan los dos (duplicado).
      // Por eso se consulta el estado que había cuando el chunk que se está
      // parseando AHORA (la cabeza de la cola, en el mismo orden FIFO en que
      // #buffer los procesa) entró. Si la cola está vacía —no debería pasar,
      // toda respuesta nace de parsear un chunk— el respaldo es el estado en
      // vivo.
      const huboVisor = this.#huboVisorPorChunk.length > 0 ? this.#huboVisorPorChunk[0] : this.#outputListeners.size > 0
      if (huboVisor && !propia) return
      try {
        this.#pty.responder(data)
      } catch (error) {
        // PtyHost ya mata la sesión al perder el contrato de drain. La respuesta automática nace de un callback de xterm:
        // dejarla escapar tumbaría el daemon completo.
        console.warn(`estacion: se cerró una PTY al responder al terminal: ${(error as Error).message}`)
      }
    })

    this.#pty.onData((data) => {
      // Fan-out síncrono: no espera el parse del buffer. La garantía de que el
      // attach no pierde bytes vive ahora en IpcServer (suscripción y marcador
      // de serialize en el mismo bloque síncrono) — ver el caso 'attach'.
      //
      // Se congela aquí, síncrono con la llegada del chunk, si había visor
      // enganchado — es el momento correcto porque #buffer.write puede
      // parsearlo recién en un macrotask futuro (ver el porqué en onResponse
      // arriba). El callback de #buffer.write se dispara cuando ESE chunk
      // terminó de parsearse (mismo patrón que usa TerminalBuffer.serialize),
      // así que ahí es donde se retira de la cola: no antes. Encolar y escribir
      // van juntos en `escribirEnBuffer` justo para que un fallo del buffer no
      // deje la cola desalineada (ver su documentación).
      escribirEnBuffer(this.#buffer, this.#huboVisorPorChunk, data, this.#outputListeners.size > 0)
      // El fan-out ocurre pase lo que pase con el buffer: el emulador del
      // demonio es para el snapshot, pero el visor pinta de este chorro. Que
      // el buffer se atragante no puede dejar la pantalla del usuario muda.
      for (const listener of this.#outputListeners) listener(data)
      this.#buscarMenu()
    })

    this.#pty.onExit((exitCode) => {
      this.#alive = false
      this.#descartarEspera()
      this.#exitCode = exitCode
      // Detrás de lo que quede por parsear: una marca atrasada no puede
      // dejar «en curso» a una sesión muerta.
      const morir = () => this.recibirSenal({ tipo: 'muerte', exit: exitCode })
      try {
        this.#buffer.write('', morir)
      } catch {
        morir()
      }
      for (const listener of this.#exitListeners) listener(exitCode)
    })

    const linea = lineaInicial(options)
    if (linea !== null) {
      // Escribirlo ya lo mostraría dos veces: el eco de la tty mientras el
      // shell arranca y, después, el del propio prompt.
      this.#enEspera = {
        inicial: linea,
        entradas: [],
        bytes: Buffer.byteLength(linea),
        plazo: setTimeout(() => this.#soltarEsperaSegura(), options.esperaPromptMs ?? ESPERA_PROMPT_MS),
      }
      // Solo su prompt prueba que el shim corrió: un `.zshenv` pudo mover ZDOTDIR,
      // y otros shells (fish) emiten marcas propias.
      const conShim = options.env?.ESTACION_USER_ZDOTDIR !== undefined
      this.#buffer.onPrompt(() => this.#soltarEsperaSegura(conShim))
    }
  }

  info(): SessionInfo {
    return {
      id: this.id,
      name: this.#name,
      cwd: this.#options.cwd,
      title: this.#title,
      liveCwd: this.#liveCwd,
      command: this.#options.command,
      createdAt: this.#createdAt,
      alive: this.#alive,
      exitCode: this.#exitCode,
    }
  }

  onOutput(callback: (data: string) => void): () => void {
    this.#outputListeners.add(callback)
    return () => this.#outputListeners.delete(callback)
  }

  get viva(): boolean {
    return this.#alive
  }

  atencion(): SessionAttention {
    return atencionPublica(this.#atencion)
  }

  recibirSenal(senal: Senal): void {
    const siguiente = aplicarSenal(this.#atencion, senal, Date.now())
    if (siguiente === this.#atencion) return
    this.#atencion = siguiente
    for (const listener of this.#atencionListeners) listener()
  }

  /** La última línea que ejecutó, dicha por el shim de zsh; nunca leída de la pantalla. `null`: no se sabe. */
  get ultimoComando(): string | null {
    return this.#ultimoComando
  }

  anotarComando(comando: string | null): void {
    this.#ultimoComando = comando
  }

  /** Las últimas líneas de lo que se ve y si se le puede responder. No engancha ni cambia nada. */
  async vistazo(): Promise<EstadoMesa> {
    const agente = await this.#quienLee()
    if (agente !== null) await this.#asentar()
    const { lineas, campo } = leerPantalla(this.#buffer.pantalla())
    const { seq } = this.#atencion
    const responde = agente !== null && this.#admite(agente, campo)
    const porque = agente === null || responde ? null : this.#porQueNo(agente, campo)
    return { lineas, seq, responde, ...(porque !== null && { porque }) }
  }

  #porQueNo(agente: string, campo: Lectura['campo']): NonNullable<EstadoMesa['porque']> | null {
    const { state, source } = this.#atencion
    if (state === 'needs-you' || esDeSoloLectura(homedir(), this.#options.cwd, this.#options.command)) return null
    // Que haya un comando en marcha no dice si el agente hace algo.
    if (!admiteTexto(this.#atencion, agente)) return state === 'busy' && source !== 'mark' ? 'trabaja' : null
    return campo === 'lleno' ? 'escrito' : null
  }

  #buscarMenu(intentos = MIRADAS_SIN_CODEX): void {
    // Lo recién pintado no espera al próximo reintento.
    if (this.#mirada !== null && this.#reintento) {
      clearTimeout(this.#mirada)
      this.#mirada = null
    }
    this.#reintento = intentos < MIRADAS_SIN_CODEX
    this.#mirada ??= setTimeout(
      () => {
        this.#mirada = null
        void this.#mirarMenu(intentos).catch(() => {})
      },
      Math.min(MAX_ENTRE_MIRADAS_MS, ENTRE_MIRADAS_MS * 2 ** (MIRADAS_SIN_CODEX - intentos)),
    )
  }

  async #mirarMenu(intentos: number): Promise<void> {
    // Lo recién llegado puede no estar dibujado, y nadie volvería a mirar.
    await this.#dibujar()
    const { menu, conHooks, programa, state } = this.#atencion
    // Quien dice su estado no necesita que se le adivine; en su prompt, el shell tampoco.
    if (!this.#alive || conHooks || programa !== null || !(menu || state === 'busy' || state === 'unknown')) return
    const seVe = () => this.#alive && esperaAlAbrir(this.#buffer.pantalla())
    if (seVe() === menu) return
    if (!menu && (await this.#quienLeeYa()) !== 'codex') {
      if (intentos > 1) this.#buscarMenu(intentos - 1)
      return
    }
    this.recibirSenal({ tipo: 'menu', visible: seVe() })
  }

  /**
   * Escribe al agente que está leyendo, si todo sigue como se veía. El Enter va
   * aparte, cuando el texto ya se ve en su campo: junto a él, un permiso que se
   * abriera justo entonces lo tomaría por un «sí», y si el agente muere, el shell
   * ejecutaría lo pegado.
   */
  async responder(respuesta: Respuesta): Promise<Rechazo | null> {
    if (this.#respuesta !== null) return 'aqui-no'
    const esta = { ajena: false }
    this.#respuesta = esta
    try {
      return await this.#responder(respuesta, esta)
    } finally {
      this.#respuesta = null
    }
  }

  async #responder({ seq, texto: pedido }: Respuesta, esta: { ajena: boolean }): Promise<Rechazo | null> {
    // En la pantalla no se comprueba lo que no se ve: no se manda.
    const texto = sinInvisibles(pedido)
    if (texto.trim() === '') return 'aqui-no'
    // Primero lo que falte por dibujar: cuenta lo que hay, no lo que había.
    await this.#dibujar()
    await this.#asentar()
    if (seq !== this.#atencion.seq) return 'cambio'
    const agente = await this.#quienLeeYa()
    await this.#dibujar()
    if (seq !== this.#atencion.seq) return 'cambio'
    // `!` cambia el campo de Claude y de Codex al de órdenes para el shell.
    if (texto.trimStart().startsWith('!')) return 'aqui-no'
    if (agente === null || esta.ajena || !this.#admite(agente, leerPantalla(this.#buffer.pantalla()).campo)) {
      return 'aqui-no'
    }
    const seVe = () => seVeEscrito(this.#buffer.pantalla(), texto)
    // Ya no la misma `seq`: Codex deja de decir «terminó» al recibir el pegado.
    const sigueIgual = () => this.#alive && !esta.ajena && admiteTexto(this.#atencion, agente)
    this.#pty.write(comoPegado(texto))
    if (await this.#hasta(seVe, PLAZO_ECO_MS, sigueIgual)) {
      const sigue = (await this.#quienLeeYa()) === agente
      // Tiempo para que asome lo que haya provocado el propio texto: un permiso tomaría el Enter por un «sí».
      await new Promise((resolve) => setTimeout(resolve, REPOSO_ANTES_DE_ENTER_MS))
      await this.#dibujar()
      if (sigue && sigueIgual() && seVe()) {
        this.#pty.write('\r')
        this.recibirSenal({ tipo: 'visto', seq: this.#atencion.seq })
        return null
      }
    }
    return (await this.#retirar(texto, agente, esta)) ? 'cambio' : 'no-llego'
  }

  /** Borra lo pegado si sigue en el campo del mismo agente, letra a letra: en un diálogo no hace nada. */
  async #retirar(texto: string, agente: string, esta: { ajena: boolean }): Promise<boolean> {
    const esSeguro = () =>
      this.#alive && !esta.ajena && this.#atencion.state !== 'needs-you' && seVeEscrito(this.#buffer.pantalla(), texto)
    if (!esSeguro() || (await this.#quienLeeYa()) !== agente || !esSeguro()) return false
    this.#pty.write('\x7f'.repeat(Array.from(texto).length))
    return this.#hasta(
      () => leerPantalla(this.#buffer.pantalla()).campo === 'vacio',
      PLAZO_BORRAR_MS,
      () => this.#alive,
    )
  }

  async #hasta(ocurre: () => boolean, plazo: number, mientras: () => boolean): Promise<boolean> {
    const fin = performance.now() + plazo
    do {
      await new Promise((resolve) => setTimeout(resolve, ENTRE_DIBUJOS_MS))
      await this.#dibujar()
      if (!mientras()) return false
      if (ocurre()) return true
    } while (performance.now() < fin)
    return false
  }

  #admite(agente: string, campo: Lectura['campo']): boolean {
    return (
      campo === 'vacio' &&
      admiteTexto(this.#atencion, agente) &&
      this.#enEspera === null &&
      this.#buffer.pantalla().pegaEntreCorchetes &&
      !esDeSoloLectura(homedir(), this.#options.cwd, this.#options.command)
    )
  }

  #dibujar(): Promise<void> {
    return new Promise((resolve, reject) => {
      // Una terminal cerrada entretanto ya no dibuja; a una atrasada sí se la espera: lo que falta puede ser un permiso.
      const vigia = setInterval(() => {
        if (this.#alive) return
        clearInterval(vigia)
        resolve()
      }, PLAZO_BORRAR_MS)
      try {
        this.#buffer.write('', () => {
          clearInterval(vigia)
          resolve()
        })
      } catch (error) {
        clearInterval(vigia)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  /** Trabajando, una CLI se redibuja diez veces por segundo; a mitad de un dibujo, su cursor no está en su campo. */
  async #asentar(): Promise<void> {
    if (this.#atencion.state === 'needs-you' || leerPantalla(this.#buffer.pantalla()).campo !== null) return
    await new Promise((resolve) => setTimeout(resolve, ENTRE_DIBUJOS_MS))
    await this.#dibujar()
  }

  #quienLeeYa(): Promise<string | null> {
    this.#lector = null
    return this.#quienLee()
  }

  #quienLee(): Promise<string | null> {
    const { tty } = this.#pty
    if (tty === null || !this.#alive) return Promise.resolve(null)
    const ahora = performance.now()
    if (this.#lector === null || ahora - this.#lector.cuando >= VIGENCIA_LECTOR_MS) {
      this.#lector = { cuando: ahora, agente: agenteLeyendo(tty) }
    }
    return this.#lector.agente
  }

  onAtencion(callback: () => void): () => void {
    this.#atencionListeners.add(callback)
    return () => this.#atencionListeners.delete(callback)
  }

  onExit(callback: (exitCode: number) => void): void {
    this.#exitListeners.add(callback)
  }

  onMetaChange(callback: () => void): () => void {
    this.#metaListeners.add(callback)
    return () => this.#metaListeners.delete(callback)
  }

  rename(name: string | null): void {
    this.#name = name
    this.#emitMeta()
  }

  clearBuffer(): void {
    this.#buffer.reset()
  }

  write(data: string | Uint8Array): void {
    if (esRespuestaAConsulta(data)) return this.#pty.responder(data)
    // Ganar o perder el foco no es escribir.
    const esFoco = data.length === 3 && ['\x1b[I', '\x1b[O'].some((foco) => empiezaPor(data, foco))
    if (this.#respuesta !== null && !esFoco) this.#respuesta.ajena = true
    if (data.length > 0 && !esRespuestaAutomatica(data)) {
      const clase = claseDeEntrada(data)
      this.recibirSenal({ tipo: 'entrada', clase })
    }
    if (this.#enEspera !== null) {
      if (this.#options.command === null && this.#enEspera.inicial !== null && data.length > 0 && !esControl(data)) {
        // El usuario se adelantó al prompt: su Enter ejecutaría un prefill que aún no ha visto.
        this.#enEspera.bytes -= Buffer.byteLength(this.#enEspera.inicial)
        this.#enEspera.inicial = null
      }
      const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
      const limite = this.#options.maxPendingInputBytes ?? DEFAULT_MAX_PENDING_PTY_INPUT_BYTES
      if (this.pendingInputBytes() + bytes > limite) {
        // Lo retenido cuenta en el mismo presupuesto: PtyHost decide.
        this.#soltarEspera()
      } else if (!esControl(data)) {
        this.#enEspera.entradas.push(data)
        this.#enEspera.bytes += bytes
        return
      }
    }
    this.#pty.write(data)
  }

  pendingInputBytes(): number {
    return this.#pty.pendingInputBytes() + (this.#enEspera?.bytes ?? 0)
  }

  cellCount(): number {
    return this.#options.cols * this.#options.rows
  }

  bufferCellBudget(): number {
    return this.#options.cols * (this.#options.rows + LINEAS_DE_SCROLLBACK)
  }

  resize(cols: number, rows: number): void {
    if (
      !Number.isSafeInteger(cols) ||
      !Number.isSafeInteger(rows) ||
      cols < 1 ||
      rows < 1 ||
      cols > MAX_PTY_COLUMNS ||
      rows > MAX_PTY_ROWS
    ) {
      throw new RangeError(`geometría PTY fuera de rango: ${cols}×${rows}`)
    }
    this.#pty.resize(cols, rows)
    this.#buffer.resize(cols, rows)
    this.#options = { ...this.#options, cols, rows }
  }

  snapshot(maxBytes = Number.MAX_SAFE_INTEGER): Promise<string> {
    return this.#buffer.serialize(maxBytes)
  }

  kill(): void {
    this.#descartarEspera()
    this.#pty.kill()
  }

  dispose(): void {
    this.#descartarEspera()
    if (this.#mirada !== null) clearTimeout(this.#mirada)
    this.#alive = false
    this.#pty.kill()
    this.#buffer.dispose()
    this.#outputListeners.clear()
    this.#exitListeners.clear()
    this.#metaListeners.clear()
    this.#atencionListeners.clear()
  }

  #descartarEspera(): void {
    if (this.#enEspera === null) return
    clearTimeout(this.#enEspera.plazo)
    this.#enEspera = null
  }

  /** Escribe el comando inicial y, detrás, lo que se haya tecleado esperándolo. */
  #soltarEspera(conEnvoltorios = false): void {
    const { inicial = null, entradas = [] } = this.#enEspera ?? {}
    this.#descartarEspera()
    if (inicial !== null) {
      const conBanderas = () =>
        inicial.replace(/^[^\r]+/, (linea) => lineaSinEnvoltorios(linea, this.#options.env ?? {}))
      this.#pty.write(conEnvoltorios ? inicial : conBanderas())
    }
    for (const entrada of entradas) this.#pty.write(entrada)
  }

  /** Desde un temporizador o un callback de xterm: una excepción tumbaría el daemon. */
  #soltarEsperaSegura(conEnvoltorios = false): void {
    try {
      this.#soltarEspera(conEnvoltorios)
    } catch (error) {
      console.warn(`termd: se cerró una PTY al escribir su comando inicial: ${(error as Error).message}`)
    }
  }

  #emitMeta(): void {
    for (const listener of this.#metaListeners) listener()
  }
}
