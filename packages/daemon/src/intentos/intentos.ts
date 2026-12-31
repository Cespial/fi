import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  MAX_ENCARGOS_GUARDADOS,
  MAX_INTENTOS_A_LA_VEZ,
  type EncargoVista,
  type FinDeIntento,
  type IntentoVista,
  type PlanDeIntentos,
} from '@estacion/protocol/intentos'
import {
  agentesDeIntentos,
  expandirCarpeta,
  modoBucle,
  verificacionDeIntentos,
  type AgenteConfig,
  type ProyectoConfig,
} from '@estacion/protocol/proyectos'
import { comandoVisible } from '../bucle/agente.js'
import { esperarFin, terminarDespegados, terminarHuerfano, type Ventana } from '../bucle/proceso.js'
import { fraseSegura } from '../bucle/texto.js'
import { leerConfigEjecutable } from '../config-ejecutable.js'
import { guardar } from '../rutinas/estado.js'
import type { SessionManager } from '../session-manager.js'
import { Copias, type Origen } from './copias.js'
import { leerEncargos, type Encargo } from './estado.js'
import { Medidor, type Medida } from './medidor.js'
import {
  ARCHIVO_DE_TRABAJO,
  carpetaDeIntentos,
  carpetaDeRegistro,
  leerAvance,
  leerTrabajo,
  type Avance,
  type Trabajo,
} from './trabajo.js'

/** Lo que tarda `fi-bucle` en matar a su agente cuando se cierra su terminal, y algo más. */
const ESPERA_FIN_MS = 12_000
/** Cada cuánto se mira en qué vuelta van: a la terminal, una vuelta nueva no le cambia el estado. */
const PULSO_MS = 1_000

export interface DepsIntentos {
  home: string
  /** Donde el daemon guarda lo suyo. */
  carpetaDeDatos: string
  terminales: SessionManager
  avisarFallo: (mensaje: string) => void
  copias?: Copias
  ahora?: () => number
  /** Solo las pruebas la acortan. */
  esperaFinMs?: number
}

/** Lo que pidió el usuario no se puede hacer; el mensaje se le enseña. */
export class IntentoRechazado extends Error {}

interface Plan {
  vista: PlanDeIntentos
  proyecto: ProyectoConfig
  carpeta: string
  origen: Origen
  agentes: AgenteConfig[]
}

/** Lo que se dice de una copia que no se ha medido: nada. Unas cuentas viejas engañarían. */
const SIN_MEDIR = {
  commit: null,
  archivos: 0,
  binarios: 0,
  mas: 0,
  menos: 0,
  ignorados: 0,
  verificado: false,
  tocoPruebas: false,
  tocoDependencias: false,
  aparte: 0,
  marca: null,
  unido: false,
}

const POR_EMPEZAR = { ...SIN_MEDIR, rama: null, repo: null, sesion: null, vuelta: 0, fin: null, ms: 0, nota: null }

const nuevoId = (): string => randomBytes(8).toString('hex')
const mensajeDe = (error: unknown): string => fraseSegura((error as Error).message, 240)

/** `fi/2026-12-30-arregla-la-suma-claude` */
export function nombreDeRama(ahora: Date, encargo: string, agente: string): string {
  const dos = (n: number) => String(n).padStart(2, '0')
  const dia = `${ahora.getFullYear()}-${dos(ahora.getMonth() + 1)}-${dos(ahora.getDate())}`
  const palabras =
    encargo
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .match(/[a-z0-9]+/g) ?? []
  let corto = ''
  for (const palabra of palabras) {
    const siguiente = corto === '' ? palabra.slice(0, 32) : `${corto}-${palabra}`
    if (siguiente.length > 32) break
    corto = siguiente
  }
  return `fi/${[dia, corto || 'encargo', agente].join('-')}`
}

/** Lo que recibe el agente. Que no toque nada más lo procura su copia, no este texto. */
function encargoDeIntento(encargo: string, rama: string): string {
  return `${encargo}

Trabajas en una copia aparte del repositorio, en la rama ${rama}. Quédate en ella: no cambies de rama, no unas nada
y no hagas push. Puedes dejar los cambios sin commit.`
}

/**
 * Un encargo, varios agentes a la vez, cada uno en su copia. Aquí se crean,
 * se siguen y se borran; elegir y unir es cosa del usuario.
 */
export class Intentos {
  readonly #deps: Required<DepsIntentos>
  readonly #ruta: string
  readonly #oyentes = new Set<() => void>()
  readonly #colas = new Map<string, Promise<unknown>>()
  /** Las terminales en las que su línea llegó a correr. */
  readonly #empezaron = new Set<string>()
  /** Lo que ocuparán las copias aprobadas que aún no existen. */
  readonly #porOcupar = new Map<string, number>()
  #pulso: NodeJS.Timeout | undefined
  #encargos: Encargo[] = []
  #bajas: Array<() => void> = []
  #emitido = ''

  constructor(deps: DepsIntentos) {
    this.#deps = {
      copias: new Copias(carpetaDeIntentos(deps.home)),
      ahora: Date.now,
      esperaFinMs: ESPERA_FIN_MS,
      ...deps,
    }
    this.#ruta = join(deps.carpetaDeDatos, 'intentos.json')
    try {
      this.#encargos = leerEncargos(this.#ruta)
    } catch {
      // Se aparta para no pisarlo: es lo único que dice de quién son las copias y ramas que quedan.
      const aparte = `${this.#ruta}.ilegible`
      renameSync(this.#ruta, aparte)
      deps.avisarFallo(`intentos: no se entiende ${this.#ruta}; se apartó en ${aparte}`)
    }
  }

  /** Recoge lo que dejó a medias el daemon anterior: sus terminales murieron con él. */
  iniciar(): void {
    const { terminales } = this.#deps
    this.#bajas = [
      terminales.onAtencion(() => this.#mirarTerminales()),
      terminales.onChange(() => this.#mirarTerminales()),
    ]
    for (const encargo of this.#encargos) {
      for (const intento of encargo.intentos) {
        intento.sesion = null
        if (intento.estado === 'descartando') void this.#borrar(encargo, intento)
        else if (intento.estado !== 'terminado') void this.#terminar(encargo, intento)
      }
    }
    void this.#enCola('sueltas', () => this.#recogerSueltas()).catch((error: unknown) =>
      this.#deps.avisarFallo(`intentos: ${mensajeDe(error)}`),
    )
  }

  /** Copias de las que no se sabe nada: ocupan disco, y solo el usuario puede decir si sobran. */
  async #recogerSueltas(): Promise<void> {
    const { copias, ahora } = this.#deps
    const ids = await copias.ids()
    // Después de leer el disco: un encargo de ahora mismo ya está apuntado cuando aparece su copia.
    const conocidas = new Set(this.#encargos.flatMap(({ intentos }) => intentos.map(({ id }) => id)))
    const sueltas = ids.filter((id) => !conocidas.has(id))
    while (sueltas.length > 0 && this.#encargos.length < MAX_ENCARGOS_GUARDADOS) {
      this.#encargos.push({
        id: nuevoId(),
        proyecto: 'sin-dueno',
        nombreProyecto: 'Copias sin dueño',
        carpeta: '/',
        raiz: '/',
        base: '0'.repeat(40),
        titulo: 'fi no sabe de qué encargo eran; siguen en el disco hasta descartarlas',
        cuando: ahora(),
        vueltas: 1,
        listo: ahora(),
        visto: false,
        intentos: sueltas.splice(0, MAX_INTENTOS_A_LA_VEZ).map((id) => ({
          ...POR_EMPEZAR,
          id,
          agente: { id: 'copia', nombre: `Copia ${id.slice(0, 6)}` },
          estado: 'terminado',
          fin: 'interrumpido',
        })),
      })
      this.#apuntar()
    }
  }

  estado(): EncargoVista[] {
    return this.#encargos.map(({ raiz: _raiz, ...vista }) => vista)
  }

  onCambio(oyente: () => void): () => void {
    this.#oyentes.add(oyente)
    return () => this.#oyentes.delete(oyente)
  }

  async planear(proyecto: string): Promise<PlanDeIntentos> {
    return (await this.#planear(proyecto)).vista
  }

  /** Empieza lo que el usuario leyó y confirmó. Vuelve enseguida: las copias se crean después. */
  async empezar(pedido: { proyecto: string; huella: string; agentes: string[]; encargo: string }): Promise<void> {
    const { vista, proyecto, carpeta, origen, agentes } = await this.#planear(pedido.proyecto)
    if (vista.huella !== pedido.huella) throw new IntentoRechazado('algo cambió desde que lo leíste; revísalo otra vez')
    const elegidos = agentes.filter(({ id }) => pedido.agentes.includes(id))
    if (elegidos.length !== pedido.agentes.length) throw new IntentoRechazado('ese agente no está en el proyecto')
    // De aquí a apuntarlo no se espera nada: dos encargos a la vez no pueden pasar juntos por el tope.
    const libres = this.#libres()
    if (elegidos.length > libres) {
      throw new IntentoRechazado(
        libres === 0
          ? `ya hay ${MAX_INTENTOS_A_LA_VEZ} intentos corriendo`
          : `ahora ${libres === 1 ? 'solo cabe 1 intento más' : `solo caben ${libres} intentos más`}`,
      )
    }
    if (this.#encargos.length >= MAX_ENCARGOS_GUARDADOS) {
      throw new IntentoRechazado(`hay ${MAX_ENCARGOS_GUARDADOS} encargos sin descartar; descarta alguno`)
    }
    const aprobado = [...this.#porOcupar.values()].reduce((total, bytes) => total + bytes, 0)
    try {
      this.#deps.copias.caber(aprobado + elegidos.length * origen.pesa)
    } catch (error) {
      throw new IntentoRechazado(mensajeDe(error))
    }
    const encargo: Encargo = {
      id: nuevoId(),
      proyecto: proyecto.id,
      nombreProyecto: proyecto.nombre,
      carpeta,
      raiz: origen.raiz,
      base: origen.commit,
      titulo: fraseSegura(pedido.encargo, 120) || 'Encargo',
      cuando: this.#deps.ahora(),
      vueltas: vista.vueltas,
      listo: null,
      visto: false,
      intentos: elegidos.map(({ id, nombre }) => ({
        ...POR_EMPEZAR,
        id: nuevoId(),
        agente: { id, nombre },
        estado: 'preparando',
      })),
    }
    this.#encargos.push(encargo)
    try {
      this.#guardar()
    } catch (error) {
      // Sin apuntarlo, una caída dejaría copias de las que nadie sabría nada.
      this.#encargos = this.#encargos.filter((otro) => otro !== encargo)
      throw error
    }
    for (const [indice, intento] of encargo.intentos.entries()) {
      this.#porOcupar.set(intento.id, origen.pesa)
      const trabajo = {
        nombre: `${proyecto.nombre} · intento ${intento.agente.nombre}`,
        encargo: pedido.encargo,
        agente: elegidos[indice]!,
        preparar: proyecto.preparar ?? null,
        ...verificacionDeIntentos(proyecto),
      }
      void this.#enCola(intento.id, () =>
        this.#crear(encargo, intento, trabajo, origen).finally(() => this.#porOcupar.delete(intento.id)),
      )
    }
  }

  /** Mide otra vez su copia, por si alguien siguió trabajando en ella. */
  async revisar(id: string): Promise<IntentoVista> {
    const { encargo, intento } = this.#buscar(id)
    return this.#enCola(id, async () => {
      if (intento.estado !== 'terminado') throw new IntentoRechazado('ese intento sigue corriendo')
      if (intento.rama === null) throw new IntentoRechazado('ese intento no llegó a tener su copia')
      try {
        await this.#medir(encargo, intento, true)
        intento.nota = notaDe(intento, intento.fin!, leerAvance(this.#deps.home, id)?.denegados ?? [])
      } catch (error) {
        intento.nota = notaDeFallo(error)
        throw error
      } finally {
        this.#apuntar()
      }
      return intento
    }).catch((error: unknown) => {
      throw error instanceof IntentoRechazado ? error : new IntentoRechazado(mensajeDe(error))
    })
  }

  /**
   * Borra su copia. `marca`: la de lo que el usuario vio que perdería; `null`, que sabe que no se
   * pudo medir. Vuelve antes de borrar, que puede tardar.
   */
  async descartar(id: string, marca: string | null): Promise<void> {
    const { encargo, intento } = this.#buscar(id)
    if (intento.estado === 'descartando') return
    if (intento.estado === 'terminado') {
      if (intento.rama !== null) await this.revisar(id).catch(() => undefined)
      if (intento.marca !== marca) {
        throw new IntentoRechazado(
          intento.marca === null
            ? 'no se pudo medir lo que hay en su copia; si aun así quieres, descártalo otra vez'
            : 'cambió desde que lo miraste; revísalo otra vez',
        )
      }
    } else if (marca !== null) throw new IntentoRechazado('ese intento sigue corriendo')
    intento.estado = 'descartando'
    this.#guardar()
    void this.#borrar(encargo, intento)
  }

  marcarVisto(id: string): void {
    const encargo = this.#encargos.find((candidato) => candidato.id === id)
    if (encargo === undefined || encargo.visto) return
    encargo.visto = true
    this.#apuntar()
  }

  /** Espera a lo que esté a medias. Lo que corre muere con sus terminales, y lo recoge el daemon siguiente. */
  async cerrar(): Promise<void> {
    for (const baja of this.#bajas) baja()
    clearTimeout(this.#pulso)
    await Promise.allSettled(this.#colas.values())
  }

  #libres(): number {
    const vivos = this.#encargos
      .flatMap(({ intentos }) => intentos)
      .filter(({ estado }) => estado === 'preparando' || estado === 'corriendo')
    return Math.max(0, MAX_INTENTOS_A_LA_VEZ - vivos.length)
  }

  async #planear(id: string): Promise<Plan> {
    const { home, copias } = this.#deps
    try {
      const config = leerConfigEjecutable(home)
      const proyecto = config.proyectos.find((candidato) => candidato.id === id)
      if (proyecto === undefined) throw new IntentoRechazado('ese proyecto ya no está en la configuración')
      const agentes = agentesDeIntentos(proyecto, config.agentes).slice(0, MAX_INTENTOS_A_LA_VEZ)
      if (agentes.length === 0) throw new IntentoRechazado('añade Claude o Codex a los procesos del proyecto')
      const carpeta = expandirCarpeta(proyecto.carpeta, home)
      mkdirSync(carpetaDeIntentos(home), { recursive: true, mode: 0o700 })
      const origen = await copias.mirar(carpeta)
      const { verificar, vueltas, minutosAgente, minutosVerificar } = verificacionDeIntentos(proyecto)
      const preparar = proyecto.preparar ?? null
      const decide = [
        id,
        carpeta,
        origen.commit,
        agentes,
        preparar,
        verificar,
        vueltas,
        minutosAgente,
        minutosVerificar,
      ]
      const vista = {
        huella: createHash('sha256').update(JSON.stringify(decide)).digest('hex'),
        agentes: agentes.map((agente) => ({
          id: agente.id,
          nombre: agente.nombre,
          comando: comandoVisible(agente, modoBucle(agente)!),
        })),
        commit: origen.commit,
        rama: origen.rama,
        sinGuardar: origen.sinGuardar,
        preparar,
        verificar,
        vueltas,
        minutosAgente,
        libres: this.#libres(),
      }
      return { vista, proyecto, carpeta, origen, agentes }
    } catch (error) {
      throw error instanceof IntentoRechazado ? error : new IntentoRechazado(mensajeDe(error))
    }
  }

  #buscar(id: string): { encargo: Encargo; intento: IntentoVista } {
    for (const encargo of this.#encargos) {
      const intento = encargo.intentos.find((candidato) => candidato.id === id)
      if (intento !== undefined) return { encargo, intento }
    }
    throw new IntentoRechazado('ese intento ya no existe')
  }

  /** De a una por clave: crear, medir y borrar el mismo worktree no se cruzan. */
  #enCola<T>(clave: string, hacer: () => Promise<T>): Promise<T> {
    const tarea = (this.#colas.get(clave) ?? Promise.resolve()).then(hacer)
    const fin = tarea
      .catch(() => undefined)
      .then(() => {
        if (this.#colas.get(clave) === fin) this.#colas.delete(clave)
      })
    this.#colas.set(clave, fin)
    return tarea
  }

  async #crear(
    encargo: Encargo,
    intento: IntentoVista,
    trabajo: Omit<Trabajo, 'carpeta' | 'medida'>,
    { sub }: Origen,
  ): Promise<void> {
    const { copias, home, terminales, ahora } = this.#deps
    // Lo descartaron antes de que le tocara.
    if (intento.estado !== 'preparando') return
    let creada: string | undefined
    try {
      const rama = nombreDeRama(new Date(ahora()), trabajo.encargo, intento.agente.id)
      // De una en una: el disco que queda se mira antes de cada una.
      const crear = () => copias.crear(intento.id, encargo.raiz, { rama, base: encargo.base })
      creada = await this.#enCola('crear', crear)
      if (intento.estado !== 'preparando') return
      intento.rama = rama
      intento.repo = await copias.repo(intento.id)
      const registro = carpetaDeRegistro(home, intento.id)
      mkdirSync(registro, { recursive: true, mode: 0o700 })
      const carpeta = join(creada, sub)
      const suyo: Trabajo = {
        ...trabajo,
        carpeta,
        encargo: encargoDeIntento(trabajo.encargo, rama),
        medida: await this.#medida(encargo, intento, trabajo.verificar),
      }
      writeFileSync(join(registro, ARCHIVO_DE_TRABAJO), JSON.stringify(suyo), { mode: 0o600 })
      const terminal = terminales.create({
        cwd: carpeta,
        command: `fi-bucle --intento ${intento.id}`,
        cols: 80,
        rows: 24,
      })
      intento.sesion = terminal.id
      intento.estado = 'corriendo'
      terminal.rename(fraseSegura(trabajo.nombre, 160))
      this.#guardar()
      this.#mirarTerminales()
    } catch (error) {
      // Solo la que se creó aquí: si `crear` falló, ya limpió lo suyo.
      if (creada !== undefined) await copias.borrar(intento.id).catch(() => undefined)
      Object.assign(intento, { rama: null, repo: null })
      this.#cerrar(encargo, intento, { fin: 'no-creado', nota: mensajeDe(error) })
    }
  }

  async #medida({ base, titulo }: Encargo, { id, rama }: IntentoVista, verificar: string | null): Promise<Medida> {
    const { copias } = this.#deps
    return { repo: await copias.repo(id), copia: await copias.carpeta(id), rama: rama!, base, titulo, verificar }
  }

  /** Deja en `intento` lo que hay en su copia. Si no se puede, sin cuentas: las de antes ya no valen. */
  async #medir(encargo: Encargo, intento: IntentoVista, delAgente: boolean): Promise<void> {
    const { copias, home } = this.#deps
    try {
      // Sin empezar, su copia pudo quedar a medio crear.
      const avance = leerAvance(home, intento.id)
      if (avance === null) throw new IntentoRechazado('no llegó a empezar')
      const medida = await this.#medida(encargo, intento, leerTrabajo(home, intento.id).verificar)
      await terminarDespegados(medida.copia, ventanaDe(avance, intento))
      const medidor = new Medidor(medida)
      await medidor.foto(delAgente)
      const cambios = await medidor.resumen()
      const unido = cambios.commit !== encargo.base && (await copias.unido(encargo.raiz, cambios.commit))
      Object.assign(intento, cambios, { unido })
    } catch (error) {
      Object.assign(intento, SIN_MEDIR)
      throw error
    }
  }

  /** Cambió alguna terminal, o pasó un segundo: se mira en qué van las de los intentos. */
  #mirarTerminales(): void {
    clearTimeout(this.#pulso)
    let cambio = false
    let quedan = false
    for (const encargo of this.#encargos) {
      for (const intento of encargo.intentos) {
        if (intento.estado !== 'corriendo' || intento.sesion === null) continue
        const { sesion } = intento
        const terminal = this.#deps.terminales.get(sesion)
        if (terminal?.viva !== true) {
          intento.sesion = terminal === undefined ? null : sesion
          void this.#terminar(encargo, intento)
          continue
        }
        const { state, source, reason } = terminal.atencion()
        if (state === 'busy') this.#empezaron.add(sesion)
        const avance = leerAvance(this.#deps.home, intento.id)
        const vuelta = avance?.vuelta ?? 0
        cambio ||= vuelta !== intento.vuelta
        intento.vuelta = vuelta
        // Lo deja escrito, lo dice por el socket (con el disco lleno solo eso), o vuelve el prompt: no llegó a arrancar.
        const dicho = reason === 'loop-ok' || reason === 'loop-failed'
        const enPrompt = this.#empezaron.has(sesion) && source === 'mark' && state !== 'busy'
        if (avance?.fin || dicho || enPrompt) void this.#terminar(encargo, intento)
        else quedan = true
      }
    }
    if (cambio) this.#avisar()
    this.#olvidarTerminales()
    if (quedan) this.#pulso = setTimeout(() => this.#mirarTerminales(), PULSO_MS).unref()
  }

  /** Una terminal ya cerrada de un intento terminado: su fila no puede llevar a ella. */
  #olvidarTerminales(): void {
    let cambio = false
    for (const intento of this.#encargos.flatMap(({ intentos }) => intentos)) {
      if (intento.estado !== 'terminado' || intento.sesion === null) continue
      if (this.#deps.terminales.get(intento.sesion) !== undefined) continue
      this.#empezaron.delete(intento.sesion)
      intento.sesion = null
      cambio = true
    }
    if (cambio) this.#apuntar()
  }

  /** Ya no trabaja nadie en él, o está a punto: se espera a que muera, se guarda lo que dejó y se cuenta. */
  #terminar(encargo: Encargo, intento: IntentoVista): Promise<void> {
    return this.#enCola(intento.id, async () => {
      if (!['corriendo', 'preparando', 'midiendo'].includes(intento.estado)) return
      const { home } = this.#deps
      await this.#esperarSuFin(intento.id)
      // `descartar` pudo cambiarlo mientras se esperaba.
      if ((intento.estado as string) === 'descartando') return
      intento.estado = 'midiendo'
      this.#avisar()
      const avance = leerAvance(home, intento.id)
      const { motivo, ms } = avance?.fin ?? { motivo: 'interrumpido' as const, ms: 0 }
      intento.vuelta = avance?.vuelta ?? 0
      intento.ms = ms
      let nota: string | null = null
      if (intento.rama === null) nota = 'no llegó a empezar'
      else {
        try {
          // Si `fi-bucle` murió a medias, lo que cambió su último paso puede no ser del agente.
          await this.#medir(encargo, intento, avance?.delAgente ?? false)
          nota = notaDe(intento, motivo, avance?.denegados ?? [])
        } catch (error) {
          nota = notaDeFallo(error)
        }
      }
      this.#cerrar(encargo, intento, { fin: motivo, nota: nota ?? intento.nota })
    }).catch((error: unknown) => this.#deps.avisarFallo(`intento ${intento.id}: ${mensajeDe(error)}`))
  }

  async #esperarSuFin(id: string): Promise<void> {
    const avance = leerAvance(this.#deps.home, id)
    if (avance === null || avance.fin !== null || avance.proceso === null) return
    const { proceso } = avance
    const limite = Date.now() + this.#deps.esperaFinMs
    // Con su final escrito ya no toca la copia. Antes, medirla a la vez que él estropearía la foto.
    while (Date.now() < limite) {
      if (await esperarFin(proceso, 200)) return
      if (leerAvance(this.#deps.home, id)?.fin) return
    }
    await terminarHuerfano(proceso, 3_000)
  }

  #cerrar(encargo: Encargo, intento: IntentoVista, { fin, nota }: { fin: FinDeIntento; nota: string | null }): void {
    // Lo descartaron mientras tanto: ya está en la cola para borrarse.
    if (intento.estado === 'descartando') return
    Object.assign(intento, { estado: 'terminado', fin, nota: nota && fraseSegura(nota, 300) })
    this.#cerrarEncargo(encargo)
    this.#apuntar()
  }

  #cerrarEncargo(encargo: Encargo): void {
    if (encargo.listo === null && encargo.intentos.every(({ estado }) => estado === 'terminado')) {
      encargo.listo = this.#deps.ahora()
    }
  }

  #borrar(encargo: Encargo, intento: IntentoVista): Promise<void> {
    if (intento.sesion !== null) this.#deps.terminales.kill(intento.sesion)
    return this.#enCola(intento.id, async () => {
      const { copias, home } = this.#deps
      await this.#esperarSuFin(intento.id)
      const avance = leerAvance(home, intento.id)
      if (avance !== null) await terminarDespegados(await copias.carpeta(intento.id), ventanaDe(avance, intento))
      await copias.borrar(intento.id)
      rmSync(carpetaDeRegistro(home, intento.id), { recursive: true, force: true })
      encargo.intentos = encargo.intentos.filter((otro) => otro !== intento)
      this.#encargos = this.#encargos.filter(({ intentos }) => intentos.length > 0)
      this.#cerrarEncargo(encargo)
      this.#apuntar()
    }).catch((error: unknown) => {
      intento.estado = 'terminado'
      intento.fin ??= 'interrumpido'
      intento.sesion = null
      intento.nota = fraseSegura(`no se pudo borrar: ${mensajeDe(error)}`, 300)
      this.#cerrarEncargo(encargo)
      this.#apuntar()
    })
  }

  /** Como `#guardar`, donde no hay a quién rechazarle nada: con el disco lleno sigue en memoria. */
  #apuntar(): void {
    try {
      this.#guardar()
    } catch (error) {
      this.#deps.avisarFallo(`intentos: ${mensajeDe(error)}`)
      this.#avisar()
    }
  }

  #guardar(): void {
    guardar(this.#ruta, { version: 2, encargos: this.#encargos })
    this.#avisar()
  }

  #avisar(): void {
    const ahora = JSON.stringify(this.#encargos)
    if (ahora === this.#emitido) return
    this.#emitido = ahora
    for (const oyente of this.#oyentes) oyente()
  }
}

const NO_SE_MIDE = 'no se pudo medir'
const NO_CON_ESTO = 'las pruebas pasaron, pero con una copia distinta de lo que hay en su rama'
const notaDeFallo = (error: unknown): string =>
  error instanceof IntentoRechazado ? error.message : `${NO_SE_MIDE}: ${mensajeDe(error)}`

/** Desde que empezó hasta su final; si no llegó a decirlo y aún se está recogiendo, hasta ahora. */
const ventanaDe = ({ desde, hasta, fin }: Avance, { estado }: IntentoVista): Ventana => ({
  desde,
  hasta: fin === null && estado !== 'terminado' ? Infinity : hasta,
})

/** Lo que las columnas no dicen, y hay que saber para elegir. */
function notaDe(intento: IntentoVista, fin: FinDeIntento, denegados: readonly string[]): string | null {
  const { archivos, ignorados, verificado, agente, aparte } = intento
  if (aparte === null) return 'no se pudo comprobar si hay más trabajo en su copia'
  if (aparte > 0) return 'guardó trabajo en otra rama o en stash de su copia; no está en la comparación'
  if (archivos > 0) {
    return fin === 'verde' && !verificado ? NO_CON_ESTO : null
  }
  if (ignorados > 0) {
    return `solo dejó ${ignorados === 1 ? '1 archivo' : `${ignorados} archivos`} que Git ignora; están en su copia`
  }
  // Suele ser que a la CLI no se le permite editar sin preguntar; un modelo también puede decir que cambió algo y no hacerlo.
  if (denegados.length > 0) {
    const pedidos = [...new Set(denegados)].slice(0, 5).map((pedido) => fraseSegura(pedido, 48))
    return `pidió permisos que no tiene: ${pedidos.join(', ')}`
  }
  if (!['verde', 'sin-verificar', 'vueltas', 'sin-cambios'].includes(fin)) return null
  return `no cambió nada; mira su terminal, y qué le permites a ${agente.nombre} sin preguntar`
}
