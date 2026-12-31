import { randomBytes } from 'node:crypto'
import { mkdirSync, watch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  AVISO_CARPETA_AJENA,
  AVISO_DUENO_AJENO,
  AVISO_ESCRITURA_AJENA,
  AVISO_NO_ES_ARCHIVO,
  dentroDeHorario,
  minutosDeCada,
  type ConfigEjecutable,
} from '@estacion/protocol/proyectos'
import { MAX_BANDEJA, type EntradaBandeja, type EstadoRutinas, type RutinaVista } from '@estacion/protocol/rutinas'
import { identificar, terminarHuerfano } from '../bucle/proceso.js'
import { leerConfigEjecutable } from '../config-ejecutable.js'
import { definiciones, type Definicion } from './definicion.js'
import { correrRutina, GRACIA_MS, type Ejecucion } from './ejecucion.js'
import { guardar, leerGuardado, type EstadoDeRutina, type Guardado } from './estado.js'
import { bateriaBaja, buscarEnRuta, entornoDelAgente, rutaDelShell, soloAbsolutas } from './sistema.js'

export const MAX_DIARIO_EN_TOTAL = 96
const ERRORES_PARA_PAUSAR = 3
const TIC_MS = 60_000
const DE_OTRO = [AVISO_CARPETA_AJENA, AVISO_DUENO_AJENO, AVISO_ESCRITURA_AJENA, AVISO_NO_ES_ARCHIVO]

export interface DepsRutinas {
  home: string
  /** Donde el daemon guarda lo suyo. */
  carpetaDeDatos: string
  entorno: NodeJS.ProcessEnv
  avisarFallo: (mensaje: string) => void
  ahora?: () => number
  bateriaBaja?: () => Promise<boolean>
  rutaDelShell?: (detener: AbortSignal) => Promise<string | null>
  correr?: (
    definicion: Definicion,
    detener: AbortSignal,
    alEmpezar: (pid: number) => Promise<void>,
  ) => Promise<Ejecucion>
}

/** Lo que pidió el usuario no se puede hacer; el mensaje se le enseña. */
export class RutinaRechazada extends Error {}

function diaLocal(momento: number): string {
  const fecha = new Date(momento)
  return [fecha.getFullYear(), fecha.getMonth() + 1, fecha.getDate()].join('-')
}

/** Vuelve al día de antes de `guardado`, como al corregir el reloj pasada la medianoche. Más atrás, el malo era el guardado. */
function esElDiaDeAntes(dia: string, guardado: string): boolean {
  const [este, anotado] = [dia, guardado].map((texto) => {
    const [ano, mes, fecha] = texto.split('-').map(Number)
    return Date.UTC(ano!, mes! - 1, fecha)
  })
  return anotado! - este! === 24 * 60 * 60_000
}

/**
 * Las rutinas de este Mac: un planificador que corre una a la vez, con topes. El
 * archivo solo las define; correr exige que el usuario haya activado esa definición.
 */
export class Rutinas {
  readonly #deps: Required<DepsRutinas>
  readonly #ruta: string
  readonly #guardado: Guardado
  readonly #oyentes = new Set<() => void>()
  readonly #detener = new AbortController()
  #definiciones: Definicion[] = []
  #tarea: { clave: string; fin: Promise<void>; pausar: AbortController } | null = null
  #emitido = ''
  /** El PATH del usuario, solo con carpetas absolutas; `null` mientras su shell no lo diga. */
  #path: string | null = null
  #ubicando: Promise<void> | null = null
  #reloj: NodeJS.Timeout | undefined
  #vigilante: FSWatcher | undefined
  #recarga: NodeJS.Timeout | undefined

  constructor(deps: DepsRutinas) {
    this.#deps = {
      ahora: Date.now,
      bateriaBaja,
      rutaDelShell: (detener) => rutaDelShell({ ...entornoDelAgente(deps.entorno), HOME: deps.home }, detener),
      correr: async (definicion, detener, alEmpezar) => {
        const entorno = entornoDelAgente(deps.entorno)
        const PATH = this.#path ?? soloAbsolutas(entorno.PATH ?? '')
        const opciones = { home: deps.home, entorno: { ...entorno, PATH }, detener, ahora: new Date(), alEmpezar }
        return correrRutina(definicion, opciones)
      },
      ...deps,
    }
    this.#ruta = join(deps.carpetaDeDatos, 'rutinas.json')
    this.#guardado = leerGuardado(this.#ruta)
    this.recargar()
  }

  /** Empieza a mirar cada minuto. Tras dormir el Mac el reloj suena una vez, no las que se perdió. */
  iniciar(): void {
    const carpeta = join(this.#deps.home, '.fi')
    try {
      mkdirSync(carpeta, { recursive: true, mode: 0o700 })
      // La carpeta y no el archivo: muchos editores lo reemplazan al guardar.
      this.#vigilante = watch(carpeta, (_evento, archivo) => {
        if (archivo !== null && archivo !== 'config.json') return
        clearTimeout(this.#recarga)
        this.#recarga = setTimeout(() => {
          this.recargar()
          if (this.#definiciones.some(({ ubicada }) => !ubicada)) void this.#ubicar()
        }, 120)
      })
      this.#vigilante.on('error', () => this.#vigilante?.close())
    } catch (error) {
      // Sin vigilante, el cambio se ve en el siguiente minuto.
      this.#deps.avisarFallo(`no se pudo vigilar config.json: ${(error as Error).message}`)
    }
    this.#reloj = setInterval(() => void this.tic(), TIC_MS)
    if (this.#definiciones.length > 0) void this.#ubicar()
    const { agente } = this.#guardado
    if (agente === null) return void this.tic()
    // Cuenta como una corriendo: hasta que muera no empieza otra.
    const fin = terminarHuerfano(agente, GRACIA_MS)
      .then(() => {
        this.#guardado.agente = null
        this.#guardar(false)
      })
      .catch((error: unknown) => this.#deps.avisarFallo(`rutinas: ${(error as Error).message}`))
      .finally(() => {
        this.#tarea = null
        void this.tic()
      })
    this.#tarea = { clave: '', fin, pausar: new AbortController() }
  }

  estado(): EstadoRutinas {
    return { rutinas: this.#definiciones.map((definicion) => this.#vista(definicion)), bandeja: this.#guardado.bandeja }
  }

  onCambio(oyente: () => void): () => void {
    this.#oyentes.add(oyente)
    return () => this.#oyentes.delete(oyente)
  }

  get corriendo(): boolean {
    return this.#tarea !== null
  }

  /** Mientras haya una, el daemon no se apaga por falta de uso. */
  hayActivas(): boolean {
    return this.#definiciones.some((definicion) => {
      return this.#de(definicion.clave).huella === definicion.huella
    })
  }

  /** Activa esa definición exacta, la que el usuario vio al confirmar. */
  activar(proyecto: string, rutina: string, huella: string): void {
    const { clave } = this.#confirmada(proyecto, rutina, huella)
    this.#guardado.rutinas[clave] = { ...this.#de(clave), huella, inicio: null, errores: 0, pausa: null }
    this.#guardado.bandeja = this.#guardado.bandeja.filter(
      (entrada) => entrada.tipo === 'atencion' || claveDe(entrada) !== clave,
    )
    this.#guardar()
    void this.tic()
  }

  pausar(proyecto: string, rutina: string): void {
    const clave = `${proyecto}/${rutina}`
    this.#guardado.rutinas[clave] = { ...this.#de(clave), huella: null, pausa: null }
    this.#guardar()
    if (this.#tarea?.clave === clave) this.#tarea.pausar.abort()
  }

  /** Una vez, ya, aunque no esté activa ni sea su hora. */
  async correrAhora(proyecto: string, rutina: string, huella: string): Promise<void> {
    const revisar = (): Definicion => {
      const definicion = this.#confirmada(proyecto, rutina, huella)
      if (this.#tarea !== null) throw new RutinaRechazada('ya hay una rutina corriendo')
      if (!this.#cabe(definicion)) throw new RutinaRechazada('llegó a su tope de hoy')
      return definicion
    }
    revisar()
    if (await this.#deps.bateriaBaja()) throw new RutinaRechazada('la batería está baja')
    await this.#ubicar()
    this.#lanzar(revisar())
  }

  vista(id: string): void {
    this.#guardado.bandeja = this.#guardado.bandeja.filter((entrada) => entrada.id !== id)
    this.#guardar()
  }

  /** Lee otra vez `config.json`: una activa cuya definición cambió queda apagada. */
  recargar(): void {
    let config: ConfigEjecutable | null = null
    try {
      config = leerConfigEjecutable(this.#deps.home)
      this.#definiciones = definiciones(config, this.#deps.home, this.#guardado.binarios)
    } catch (error) {
      // Con un error de sintaxis sigue lo anterior, como en la app; sin archivo no hay rutinas.
      if (!(error instanceof SyntaxError)) this.#definiciones = []
    }
    try {
      this.#girarDia()
      // De un archivo ajeno no sale nada, tampoco la orden de apagar.
      if (config !== null && !config.avisos.some((aviso) => DE_OTRO.includes(aviso))) this.#apagarLasQueCambiaron()
    } catch (error) {
      this.#deps.avisarFallo(`rutinas: ${(error as Error).message}`)
    }
    this.#avisar()
  }

  /** Corre la más atrasada, si le toca a alguna. */
  async tic(): Promise<void> {
    try {
      this.recargar()
      if (this.#siguiente() === undefined || (await this.#deps.bateriaBaja())) return
      await this.#ubicar()
      // Mientras tanto pudo cambiar todo.
      const definicion = this.#siguiente()
      if (definicion !== undefined) this.#lanzar(definicion)
    } catch (error) {
      this.#deps.avisarFallo(`rutinas: ${(error as Error).message}`)
    }
  }

  /** Detiene la que corra y espera a que muera con sus procesos. */
  async cerrar(): Promise<void> {
    clearInterval(this.#reloj)
    clearTimeout(this.#recarga)
    this.#vigilante?.close()
    this.#detener.abort()
    await this.#tarea?.fin
  }

  /** Busca las CLI en el PATH del usuario. Una que no aparece conserva su última ruta: al correr, ella dirá que falta. */
  #ubicar(): Promise<void> {
    this.#ubicando ??= this.#buscarBinarios()
      .catch((error: unknown) => this.#deps.avisarFallo(`rutinas: ${(error as Error).message}`))
      .finally(() => (this.#ubicando = null))
    return this.#ubicando
  }

  async #buscarBinarios(): Promise<void> {
    const ruta = soloAbsolutas((await this.#deps.rutaDelShell(this.#detener.signal)) ?? '')
    if (ruta === '') return
    this.#path = ruta
    const binarios = { ...this.#guardado.binarios }
    for (const cli of ['claude', 'codex']) {
      const archivo = buscarEnRuta(cli, ruta)
      if (archivo !== null) binarios[cli] = archivo
    }
    if (isDeepStrictEqual(binarios, this.#guardado.binarios)) return
    this.#guardado.binarios = binarios
    this.#guardar(false)
    this.recargar()
  }

  #de(clave: string): EstadoDeRutina {
    const nueva = { huella: null, hoy: 0, inicio: null, ultima: null, errores: 0, pausa: null }
    return this.#guardado.rutinas[clave] ?? nueva
  }

  #confirmada(proyecto: string, rutina: string, huella: string): Definicion {
    this.recargar()
    const definicion = this.#definiciones.find(({ clave }) => clave === `${proyecto}/${rutina}`)
    if (definicion === undefined) throw new RutinaRechazada('esa rutina ya no está en la configuración')
    if (definicion.huella !== huella) throw new RutinaRechazada('su definición cambió; revísala y confírmala otra vez')
    if (!definicion.ubicada) {
      void this.#ubicar()
      throw new RutinaRechazada(`no se encontró «${definicion.argv[0]}» en el PATH de tu terminal; inténtalo otra vez`)
    }
    return definicion
  }

  #cabe({ clave, rutina }: Definicion): boolean {
    return this.#de(clave).hoy < rutina.maximoDiario && this.#guardado.total < MAX_DIARIO_EN_TOTAL
  }

  #siguiente(): Definicion | undefined {
    if (this.#tarea !== null || this.#detener.signal.aborted) return undefined
    const ahora = this.#deps.ahora()
    return this.#definiciones
      .map((definicion) => {
        const { inicio } = this.#de(definicion.clave)
        // Un inicio en el futuro es de antes de corregir el reloj del Mac.
        const cuenta = inicio !== null && inicio <= ahora
        return {
          definicion,
          atraso: cuenta ? ahora - inicio - minutosDeCada(definicion.rutina.cada)! * 60_000 : Infinity,
        }
      })
      .filter(({ definicion, atraso }) => {
        const { huella, pausa } = this.#de(definicion.clave)
        return (
          definicion.ubicada &&
          atraso >= 0 &&
          huella === definicion.huella &&
          pausa === null &&
          this.#cabe(definicion) &&
          dentroDeHorario(definicion.rutina.horario, new Date(ahora))
        )
      })
      .reduce<{ definicion: Definicion; atraso: number } | undefined>(
        (mayor, candidata) => (mayor === undefined || candidata.atraso > mayor.atraso ? candidata : mayor),
        undefined,
      )?.definicion
  }

  #lanzar(definicion: Definicion): void {
    const { clave } = definicion
    const inicio = this.#deps.ahora()
    const antes = this.#de(clave)
    this.#guardado.rutinas[clave] = { ...antes, inicio, hoy: antes.hoy + 1 }
    this.#guardado.total++
    // Si no se puede apuntar no corre: se quedaría sin topes.
    this.#guardar(false)
    const pausar = new AbortController()
    const tarea = { clave, pausar, fin: Promise.resolve() }
    this.#tarea = tarea
    tarea.fin = this.#deps
      .correr(definicion, AbortSignal.any([this.#detener.signal, pausar.signal]), (pid) => this.#apuntar(pid))
      .then((ejecucion) => {
        // Pudo acabar justo al pausarla: lo que diga ya no lo espera nadie.
        const detenida: Ejecucion = { resultado: 'detenida', frase: '', registro: null }
        this.#anotar(definicion, inicio, pausar.signal.aborted ? detenida : ejecucion)
      })
      .catch((error: unknown) => this.#deps.avisarFallo(`rutina ${clave}: ${(error as Error).message}`))
      .finally(() => {
        this.#tarea = null
        this.#avisar()
      })
    this.#avisar()
  }

  /** Deja dicho qué proceso es el agente, por si este daemon muere sin poder detenerlo. */
  async #apuntar(pid: number): Promise<void> {
    const tarea = this.#tarea
    const agente = await identificar(pid)
    if (this.#tarea !== tarea || agente === null) return
    this.#guardado.agente = agente
    try {
      this.#guardar(false)
    } catch (error) {
      this.#deps.avisarFallo(`rutinas: ${(error as Error).message}`)
    }
  }

  #anotar(definicion: Definicion, cuando: number, { resultado, frase, registro }: Ejecucion): void {
    const { clave } = definicion
    const estado = { ...this.#de(clave), ultima: { cuando, resultado } }
    if (resultado === 'error') estado.errores++
    else if (resultado !== 'detenida') estado.errores = 0
    if (resultado === 'nada' || resultado === 'atencion') {
      this.#guardado.bandeja = this.#guardado.bandeja.filter(
        (entrada) => entrada.tipo !== 'errores' || claveDe(entrada) !== clave,
      )
    }
    if (resultado === 'atencion') this.#dejar(definicion, 'atencion', frase, registro)
    // La que corrió una vez sin estar activa no se pausa: no iba a volver a correr.
    if (estado.huella !== null) {
      if (resultado === 'cuota') {
        estado.pausa = 'cuota'
        this.#dejar(definicion, 'cuota', 'Límite de uso; sigue mañana', registro)
      } else if (resultado === 'error' && estado.errores >= ERRORES_PARA_PAUSAR) {
        estado.pausa = 'errores'
        this.#dejar(definicion, 'errores', `Pausada hasta mañana tras ${estado.errores} errores: ${frase}`, registro)
      }
    } else if (resultado === 'error' || resultado === 'cuota') {
      this.#dejar(definicion, 'errores', `No terminó bien: ${frase}`, registro)
    }
    this.#guardado.rutinas[clave] = estado
    this.#guardado.agente = null
    this.#guardar()
  }

  /** Una por rutina y tipo: la nueva sustituye a la que siguiera sin ver. */
  #dejar(definicion: Definicion, tipo: EntradaBandeja['tipo'], frase: string, registro: string | null): void {
    const { clave, proyecto, rutina } = definicion
    const entrada: EntradaBandeja = {
      id: randomBytes(8).toString('hex'),
      tipo,
      proyecto: proyecto.id,
      rutina: rutina.id,
      nombreProyecto: proyecto.nombre,
      nombre: rutina.nombre,
      frase: frase.length <= 200 ? frase : `${frase.slice(0, 199)}…`,
      cuando: this.#deps.ahora(),
      registro,
    }
    const otras = this.#guardado.bandeja.filter((otra) => otra.tipo !== tipo || claveDe(otra) !== clave)
    this.#guardado.bandeja = [...otras, entrada].slice(-MAX_BANDEJA)
  }

  #girarDia(): void {
    const dia = diaLocal(this.#deps.ahora())
    if (this.#guardado.dia === dia || esElDiaDeAntes(dia, this.#guardado.dia)) return
    const existentes = new Set(this.#definiciones.map(({ clave }) => clave))
    this.#guardado.dia = dia
    this.#guardado.total = 0
    this.#guardado.rutinas = Object.fromEntries(
      Object.entries(this.#guardado.rutinas)
        .filter(([clave, { huella }]) => huella !== null || existentes.has(clave))
        // La pausada por errores conserva su cuenta: otro más y espera al día siguiente.
        .map(([clave, estado]) => [clave, { ...estado, hoy: 0, pausa: null }]),
    )
    this.#guardar(false)
  }

  #apagarLasQueCambiaron(): void {
    let cambio = false
    for (const [clave, estado] of Object.entries(this.#guardado.rutinas)) {
      if (estado.huella === null) continue
      const definicion = this.#definiciones.find((candidata) => candidata.clave === clave)
      if (definicion?.huella === estado.huella) continue
      cambio = true
      this.#guardado.rutinas[clave] = { ...estado, huella: null, pausa: null }
      // Si la quitaron del archivo no hay nada que decidir.
      if (definicion !== undefined) {
        this.#dejar(definicion, 'cambio', 'Su definición cambió: revísala y actívala otra vez', null)
      }
    }
    if (cambio) this.#guardar(false)
  }

  #vista(definicion: Definicion): RutinaVista {
    const { clave, proyecto, rutina, agente, argv, permite, carpeta, huella } = definicion
    const { huella: activada, pausa, ultima, hoy } = this.#de(clave)
    const { encargo, cada, horario, maximoDiario, minutos } = rutina
    return {
      proyecto: proyecto.id,
      rutina: rutina.id,
      nombreProyecto: proyecto.nombre,
      nombre: rutina.nombre,
      agente,
      comando: argv.join(' '),
      permite,
      carpeta,
      encargo,
      cada,
      horario,
      maximoDiario,
      minutos,
      huella,
      activa: activada === huella,
      corriendo: this.#tarea?.clave === clave,
      pausa,
      ultima,
      hoy,
    }
  }

  #guardar(avisar = true): void {
    guardar(this.#ruta, this.#guardado)
    if (avisar) this.#avisar()
  }

  #avisar(): void {
    const ahora = JSON.stringify(this.estado())
    if (ahora === this.#emitido) return
    this.#emitido = ahora
    for (const oyente of this.#oyentes) oyente()
  }
}

function claveDe({ proyecto, rutina }: EntradaBandeja): string {
  return `${proyecto}/${rutina}`
}
