import { execFile, spawn } from 'node:child_process'
import { constants } from 'node:os'

export interface OpcionesProceso {
  carpeta: string
  entorno: NodeJS.ProcessEnv
  /** Lo que recibe por stdin; sin ella, stdin queda vacío. */
  entrada?: string
  limiteMs: number
  /** Espera entre la señal amable y SIGKILL. */
  graciaMs: number
  detener: AbortSignal
  alRecibir: (trozo: Buffer, canal: 'stdout' | 'stderr') => void
  /**
   * El pid que tendrá el programa, que es también el de su grupo. No empieza hasta que esto
   * acabe: si quien lo lanza muere antes de dejarlo apuntado, no queda nada corriendo.
   */
  alEmpezar?: (pid: number) => Promise<void>
}

export interface ResultadoProceso {
  fin: 'salio' | 'tiempo' | 'detenido'
  codigo: number
  ms: number
}

/** Tope para vaciar la salida cuando un descendiente que cambió de grupo retiene la tubería. */
const DRENAJE_MS = 2_000

function espera(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref())
}

function senalarGrupo(pid: number, senal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, senal)
    return true
  } catch (error) {
    // macOS responde EPERM mientras en el grupo solo quedan zombis por recoger.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function grupoTerminado(pid: number, plazoMs: number): Promise<boolean> {
  const limite = Date.now() + plazoMs
  while (senalarGrupo(pid, 0)) {
    if (Date.now() >= limite) return false
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return true
}

interface Proceso {
  padre: number
  grupo: number
  /** Con el pid lo identifica: un pid se reutiliza, no con la misma hora de inicio. */
  inicio: string
}

/** Los procesos vivos; vacío si `ps` falla. */
function listarProcesos(): Promise<Map<number, Proceso>> {
  return new Promise((resolve) => {
    // En UTC, la misma hora de inicio se escribe igual aunque el Mac cambie de zona.
    const env = { ...process.env, LC_ALL: 'C', TZ: 'UTC' }
    const argumentos = ['-axo', 'pid=,ppid=,pgid=,stat=,lstart=']
    execFile('/bin/ps', argumentos, { env, maxBuffer: 16 * 1024 * 1024 }, (_error, salida) => {
      const procesos = new Map<number, Proceso>()
      for (const [, pid, padre, grupo, inicio] of salida.matchAll(
        /^\s*(\d+)\s+(\d+)\s+(\d+)\s+[^Z\s]\S*\s+(.+?)\s*$/gm,
      )) {
        procesos.set(Number(pid), { padre: Number(padre), grupo: Number(grupo), inicio: inicio! })
      }
      resolve(procesos)
    })
  })
}

/**
 * Descendientes que cambiaron de sesión: la señal al grupo no los alcanza. Se
 * anotan mientras corre el comando, porque al morir su padre pierden el rastro.
 */
class Descendientes {
  readonly #vistos = new Map<number, string>()
  #reloj: NodeJS.Timeout | undefined
  #espera = 50
  #activo = true

  constructor(private readonly raiz: number) {
    this.#programar()
  }

  #programar(): void {
    this.#reloj = setTimeout(() => {
      void this.#anotar().then(() => {
        this.#espera = Math.min(2 * this.#espera, 2_000)
        if (this.#activo) this.#programar()
      })
    }, this.#espera)
  }

  /** Suma los nuevos y devuelve los anotados que siguen vivos fuera del grupo del comando. */
  async #anotar(): Promise<number[]> {
    const procesos = await listarProcesos()
    const vivos = new Set(
      [...this.#vistos].filter(([pid, inicio]) => procesos.get(pid)?.inicio === inicio).map(([pid]) => pid),
    )
    let antes: number
    do {
      antes = vivos.size
      for (const [pid, { padre, inicio }] of procesos) {
        // La raíz solo cuenta mientras el comando no se ha recogido: después su pid es de cualquiera.
        if (vivos.has(pid) || !(vivos.has(padre) || (this.#activo && padre === this.raiz))) continue
        vivos.add(pid)
        this.#vistos.set(pid, inicio)
      }
    } while (vivos.size > antes)
    return [...vivos].filter((pid) => procesos.get(pid)!.grupo !== this.raiz)
  }

  /** La raíz ya terminó, o va a terminar: no se le buscan más hijos. */
  soltarRaiz(): void {
    this.#activo = false
    clearTimeout(this.#reloj)
  }

  async senalar(senal: NodeJS.Signals): Promise<void> {
    for (const pid of await this.#anotar()) {
      try {
        process.kill(pid, senal)
      } catch {
        // Murió entre medias.
      }
    }
  }

  async terminados(plazoMs: number): Promise<boolean> {
    const limite = Date.now() + plazoMs
    while ((await this.#anotar()).length > 0) {
      if (Date.now() >= limite) return false
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return true
  }
}

/** Señala al grupo y a los descendientes que salieron de él, y espera a que mueran; al cabo de la gracia, SIGKILL. */
async function matarTodo(pid: number, descendientes: Descendientes, amable: NodeJS.Signals, graciaMs: number) {
  // Antes que al grupo: al morir sus padres, los que aún no se han anotado se perderían.
  await descendientes.senalar('SIGTERM')
  senalarGrupo(pid, amable)
  const muertos = await Promise.all([grupoTerminado(pid, graciaMs), descendientes.terminados(graciaMs)])
  if (!muertos.includes(false)) return
  senalarGrupo(pid, 'SIGKILL')
  await descendientes.senalar('SIGKILL')
  await Promise.all([grupoTerminado(pid, graciaMs), descendientes.terminados(graciaMs)])
}

/** Un proceso de `ejecutar` que se reconoce después de que muera quien lo lanzó. */
export interface Huerfano {
  pid: number
  inicio: string
}

/** Lo que identifica a ese proceso; `null` si ya no está. */
export async function identificar(pid: number): Promise<Huerfano | null> {
  const inicio = (await listarProcesos()).get(pid)?.inicio
  return inicio === undefined ? null : { pid, inicio }
}

/** Termina lo que dejó corriendo un proceso que murió sin poder limpiar. Si el pid ya es de otro, no toca nada. */
export async function terminarHuerfano({ pid, inicio }: Huerfano, graciaMs: number): Promise<void> {
  const proceso = (await listarProcesos()).get(pid)
  if (proceso?.inicio !== inicio || proceso.grupo !== pid) return
  const descendientes = new Descendientes(pid)
  await descendientes.senalar('SIGTERM')
  descendientes.soltarRaiz()
  await matarTodo(pid, descendientes, 'SIGTERM', graciaMs)
}

/** Espera una línea y se convierte en el programa, con el mismo pid. Si la tubería se cierra sin ella, sale. */
const PUERTA = ['/bin/sh', '-c', 'read -r _ && exec "$@"', 'sh']

/**
 * Corre un comando en su propio grupo de procesos y no vuelve hasta que murieron
 * el grupo entero y los descendientes que salieron de él, también si el comando
 * salió bien y dejó hijos atrás.
 */
export async function ejecutar(argv: string[], opciones: OpcionesProceso): Promise<ResultadoProceso> {
  const { carpeta, entorno, entrada, limiteMs, graciaMs, detener, alRecibir, alEmpezar } = opciones
  const inicio = performance.now()
  const resultado = (fin: ResultadoProceso['fin'], codigo: number): ResultadoProceso => ({
    fin,
    codigo,
    ms: Math.round(performance.now() - inicio),
  })
  if (detener.aborted) return resultado('detenido', 130)

  const [programa, ...argumentos] = alEmpezar === undefined ? argv : [...PUERTA, ...argv]
  const hijo = spawn(programa!, argumentos, { cwd: carpeta, env: entorno, detached: true, stdio: 'pipe' })
  const cerrado = new Promise<void>((resolve) => hijo.once('close', () => resolve()))
  const salida = new Promise<number>((resolve) => {
    hijo.once('exit', (codigo, senal) => resolve(codigo ?? 128 + constants.signals[senal!]))
    hijo.once('error', (error) => {
      alRecibir(Buffer.from(`No se pudo ejecutar «${argv[0]}»: ${error.message}\n`), 'stderr')
      resolve(127)
    })
  })
  const { pid } = hijo
  if (pid === undefined) return resultado('salio', await salida)

  hijo.stdout.on('data', (trozo: Buffer) => alRecibir(trozo, 'stdout'))
  hijo.stderr.on('data', (trozo: Buffer) => alRecibir(trozo, 'stderr'))
  // Un agente que sale sin leer su encargo cierra la tubería: cuenta su código, no el EPIPE.
  hijo.stdin.on('error', () => {})
  if (alEmpezar === undefined) hijo.stdin.end(entrada)
  else {
    const abrir = () => void hijo.stdin.end(`\n${entrada ?? ''}`)
    void alEmpezar(pid).then(abrir, abrir)
  }

  // Último recurso: si fi-bucle cae por un error propio, el grupo no le sobrevive.
  const alSalir = () => void senalarGrupo(pid, 'SIGKILL')
  process.once('exit', alSalir)
  const descendientes = new Descendientes(pid)
  hijo.once('exit', () => descendientes.soltarRaiz())
  let reloj: NodeJS.Timeout | undefined
  let alDetener = () => {}
  try {
    const primero = await Promise.race([
      salida,
      new Promise<'tiempo'>((resolve) => (reloj = setTimeout(() => resolve('tiempo'), limiteMs))),
      new Promise<'detenido'>((resolve) => {
        alDetener = () => resolve('detenido')
        detener.addEventListener('abort', alDetener, { once: true })
      }),
    ])
    await matarTodo(pid, descendientes, primero === 'detenido' ? 'SIGINT' : 'SIGTERM', graciaMs)
    await Promise.race([cerrado, espera(DRENAJE_MS)])
    if (primero === 'tiempo') return resultado('tiempo', 124)
    if (primero === 'detenido') return resultado('detenido', 130)
    return resultado('salio', primero)
  } finally {
    clearTimeout(reloj)
    descendientes.soltarRaiz()
    detener.removeEventListener('abort', alDetener)
    process.off('exit', alSalir)
    hijo.stdout.destroy()
    hijo.stderr.destroy()
  }
}
