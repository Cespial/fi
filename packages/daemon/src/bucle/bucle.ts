import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  expandirCarpeta,
  modoBucle,
  type AgenteConfig,
  type BucleConfig,
  type ConfigEjecutable,
} from '@estacion/protocol/proyectos'
import { leerConfigEjecutable } from '../config-ejecutable.js'
import {
  banderasDePermisos,
  comandoVisible,
  encargoDeVuelta,
  LectorClaude,
  pareceCuota,
  type FalloAnterior,
} from './agente.js'
import { huella, raizGit } from './huella.js'
import { ejecutar, type ResultadoProceso } from './proceso.js'
import { Registro } from './registro.js'
import { enviarSenal } from './senal.js'
import { Cola, duracion, sanear } from './texto.js'

export interface Entorno {
  home: string
  /** Directorio actual: debe ser la carpeta del proyecto. */
  carpeta: string
  variables: NodeJS.ProcessEnv
  /** Se aborta con ⌃C o al cerrarse la terminal. */
  detener: AbortSignal
  escribir: (datos: string | Buffer) => void
  /** Si se resaltan la φ, `✓` y `✗`. */
  colores?: boolean
  /** Solo las pruebas la acortan. */
  graciaMs?: number
}

/** Uso o configuración inválidos: código 2, sin corrida. */
class ErrorDeUso extends Error {}

interface Fin {
  codigo: number
  motivo: 'verde' | 'vueltas' | 'sin-cambios' | 'agente' | 'cuota' | 'tiempo' | 'detenido'
  linea: string
}

function leerConfig(home: string): ConfigEjecutable {
  try {
    return leerConfigEjecutable(home)
  } catch (error) {
    if (error instanceof SyntaxError) throw new ErrorDeUso('~/.fi/config.json no es JSON válido')
    throw new ErrorDeUso(`no se pudo leer ~/.fi/config.json (${(error as NodeJS.ErrnoException).code})`)
  }
}

function rutaReal(ruta: string): string | null {
  try {
    return realpathSync(ruta)
  } catch {
    return null
  }
}

function elegir(argumentos: string[], { home, carpeta }: Entorno): { bucle: BucleConfig; agente: AgenteConfig } {
  const partes = argumentos.length === 1 ? argumentos[0]!.split('/') : []
  if (partes.length !== 2) throw new ErrorDeUso('uso: fi-bucle <proyecto>/<bucle>')
  const { agentes, proyectos, avisos } = leerConfig(home)
  const proyecto = proyectos.find(({ id }) => id === partes[0])
  const bucle = proyecto?.bucles.find(({ id }) => id === partes[1])
  if (proyecto === undefined || bucle === undefined) {
    const falta = proyecto === undefined ? `el proyecto «${partes[0]}»` : `el bucle «${partes[1]}» en «${partes[0]}»`
    throw new ErrorDeUso([`no hay ${falta} en ~/.fi/config.json`, ...avisos.map((aviso) => `  ${aviso}`)].join('\n'))
  }
  if (rutaReal(expandirCarpeta(proyecto.carpeta, home)) !== rutaReal(carpeta)) {
    throw new ErrorDeUso(`debe correr en la carpeta del proyecto, ${proyecto.carpeta}`)
  }
  // `fusionarEjecutables` ya descartó los bucles cuyo agente no existe.
  return { bucle, agente: agentes.find(({ id }) => id === bucle.agente)! }
}

/** Corre un bucle completo y devuelve el código de salida. */
export async function correrBucle(argumentos: string[], entorno: Entorno): Promise<number> {
  let codigo: number
  try {
    codigo = await new Corrida(argumentos, entorno).correr()
  } catch (error) {
    // Un fallo inesperado también debe avisar: nadie mira esta terminal.
    entorno.escribir(`fi-bucle: ${sanear((error as Error).message)}\n`)
    codigo = 2
  }
  await enviarSenal(entorno.variables, codigo === 0 ? 'bucle-ok' : 'bucle-fallo')
  if (!entorno.variables.FI_SENAL_SOCK) entorno.escribir('\x07')
  return codigo
}

class Corrida {
  readonly #entorno: Entorno
  readonly #variables: NodeJS.ProcessEnv
  readonly #bucle: BucleConfig
  readonly #agente: AgenteConfig
  readonly #modo: string[]
  readonly #registro: Registro
  readonly #nombre: string
  readonly #inicio = performance.now()
  /** Vueltas seguidas en que Git no vio ningún cambio. */
  #sinCambios = 0
  #lineaAbierta = false
  #conEstilo = false

  constructor(argumentos: string[], entorno: Entorno) {
    this.#entorno = entorno
    const { bucle, agente } = elegir(argumentos, entorno)
    this.#nombre = argumentos[0]!
    this.#bucle = bucle
    this.#agente = agente
    this.#modo = modoBucle(agente)!
    // El lanzador corre Electron como Node; heredarlo rompería cualquier app Electron del proyecto.
    this.#variables = { ...entorno.variables }
    delete this.#variables.ELECTRON_RUN_AS_NODE
    const base = join(entorno.home, '.fi', 'bucles', ...this.#nombre.split('/'))
    try {
      this.#registro = new Registro(base, new Date(), bucle.encargo, (motivo) =>
        this.#decir(`Aviso: el registro queda incompleto (${motivo}).`),
      )
    } catch (error) {
      throw new ErrorDeUso(`no se pudo crear el registro (${(error as Error).message})`)
    }
  }

  async correr(): Promise<number> {
    const { verificar, vueltas } = this.#bucle
    const comando = comandoVisible(this.#agente, this.#modo)
    this.#decir(`φ bucle ${this.#nombre} · máx. ${vueltas} ${vueltas === 1 ? 'vuelta' : 'vueltas'}`)
    const banderas = banderasDePermisos([...this.#agente.argumentos, ...this.#modo])
    if (banderas.length > 0) {
      const lista = banderas.map((bandera) => `\`${bandera}\``).join(', ')
      this.#decir(`Aviso: tu configuración del agente incluye ${lista}; la pusiste tú, no fi.`)
    }
    const { carpeta, detener } = this.#entorno
    const raiz = await raizGit(carpeta, detener)
    if (raiz === null && !detener.aborted) this.#decir('Sin Git: no se detectará si el agente no cambia nada.')
    this.#registro.evento('inicio', { bucle: this.#nombre, agente: comando, verificar, vueltas })

    let vuelta = 0
    let fin: Fin | null = null
    let fallo: FalloAnterior | null = null
    while (fin === null) {
      vuelta++
      await enviarSenal(this.#entorno.variables, 'bucle-vuelta')
      const resultado = await this.#vuelta(vuelta, raiz, fallo)
      if ('motivo' in resultado) fin = resultado
      else if (vuelta < vueltas) fallo = resultado
      else {
        const linea = `✗ sin verde tras ${vueltas} ${vueltas === 1 ? 'vuelta' : 'vueltas'}`
        fin = { codigo: 1, motivo: 'vueltas', linea }
      }
    }
    this.#registro.evento('fin', { motivo: fin.motivo, vueltas: vuelta, ms: this.#transcurrido() })
    this.#decir(fin.linea)
    this.#decir(`registro: ${this.#registro.carpeta.replace(this.#entorno.home, '~')}`)
    return fin.codigo
  }

  async #vuelta(vuelta: number, raiz: string | null, anterior: FalloAnterior | null): Promise<Fin | FalloAnterior> {
    const { minutosAgente, minutosVerificar } = this.#bucle
    this.#registro.evento('vuelta', { vuelta })
    const rotulo = `vuelta ${vuelta}/${this.#bucle.vueltas}`
    const desde = performance.now()
    this.#decir(`${rotulo} · agente`)
    const { detener } = this.#entorno
    const antes = raiz === null ? null : await huella(raiz, detener)
    const agente = await this.#correrAgente(vuelta, anterior)
    if (agente.fin === 'detenido') return this.#detenido(vuelta)
    if (agente.fin === 'tiempo') return tiempoAgotado('del agente', minutosAgente)
    if (agente.fallo !== null) return agente.fallo
    const despues = antes === null ? null : await huella(raiz!, detener)

    const cola = new Cola()
    const verificacion = await this.#ejecutar(
      ['/bin/sh', '-c', this.#bucle.verificar],
      `vuelta-${vuelta}-verificar.log`,
      minutosVerificar,
      (trozo) => {
        cola.agregar(trozo)
        this.#mostrar(trozo)
      },
    )
    const { codigo, ms } = verificacion
    this.#registro.evento('verificar-fin', { codigo, ms })
    if (verificacion.fin === 'detenido') return this.#detenido(vuelta)
    if (verificacion.fin === 'tiempo') return tiempoAgotado('de la verificación', minutosVerificar)
    if (codigo === 0) {
      return { codigo: 0, motivo: 'verde', linea: `${rotulo} ✓ ${duracion(performance.now() - desde)}` }
    }
    this.#decir(`${rotulo} ✗ código ${codigo} · ${duracion(performance.now() - desde)}`)
    this.#sinCambios = antes !== null && antes === despues ? this.#sinCambios + 1 : 0
    // Una sola vuelta no basta: pudo tocar algo que Git ignora.
    if (this.#sinCambios === 2) {
      const linea = `✗ el agente no cambió nada en las vueltas ${vuelta - 1} y ${vuelta} · revisa sus permisos`
      return { codigo: 1, motivo: 'sin-cambios', linea }
    }
    return { codigo, salida: cola.ultimas(200, 16 * 1024) }
  }

  async #correrAgente(
    vuelta: number,
    anterior: FalloAnterior | null,
  ): Promise<{ fin: ResultadoProceso['fin']; fallo: Fin | null }> {
    const cola = new Cola()
    const errores = new Cola()
    const mostrar = (datos: Buffer) => {
      cola.agregar(datos)
      this.#mostrar(datos)
    }
    // Con `bucle` propio el usuario elige el formato: solo se lee como stream-json si lo pide.
    const estructurado = this.#agente.integracion === 'claude' && this.#modo.join(' ').includes('stream-json')
    const lector = new LectorClaude(this.#entorno.carpeta, (texto) => mostrar(Buffer.from(texto)))
    const utf8 = new StringDecoder('utf8')
    const { fin, codigo, ms } = await this.#ejecutar(
      // Aquí no hay shell que expanda `~/`.
      [this.#agente.comando, ...this.#agente.argumentos, ...this.#modo].map((parte) =>
        parte.replace(/^~(?=\/)/, () => this.#entorno.home),
      ),
      `vuelta-${vuelta}-agente.log`,
      this.#bucle.minutosAgente,
      (trozo, canal) => {
        if (canal === 'stderr') errores.agregar(trozo)
        if (estructurado && canal === 'stdout') lector.recibir(utf8.write(trozo))
        else mostrar(trozo)
      },
      encargoDeVuelta(this.#bucle, vuelta, anterior),
    )
    lector.terminar()
    const { denegados } = lector
    this.#registro.evento('agente-fin', { codigo, denegados, ms })
    if (denegados.length > 0) {
      const pedidos = denegados.slice(0, 10).join(', ') + (denegados.length > 10 ? '…' : '')
      this.#decir(
        `El agente pidió permisos que tu configuración de Claude no concede sin interacción: ${pedidos}. Concédelos en tus ajustes de Claude o haz el encargo a mano.`,
      )
    }
    if (fin !== 'salio' || (codigo === 0 && !lector.esError)) return { fin, fallo: null }

    const ultimas = cola.ultimas(20, 16 * 1024)
    if (ultimas !== '') this.#decir(`Últimas líneas del agente:\n${ultimas.replace(/^/gm, '  ')}`)
    if (estructurado ? lector.cuota : pareceCuota(errores.ultimas(20, 16 * 1024))) {
      const linea = '✗ el agente se detuvo; parece límite de cuota'
      return { fin, fallo: { codigo: 3, motivo: 'cuota', linea } }
    }
    const razon = codigo === 0 ? 'informó un error' : `código ${codigo}`
    return { fin, fallo: { codigo: 3, motivo: 'agente', linea: `✗ el agente falló (${razon})` } }
  }

  async #ejecutar(
    argv: string[],
    nombreDelLog: string,
    minutos: number,
    alRecibir: (trozo: Buffer, canal: 'stdout' | 'stderr') => void,
    entrada?: string,
  ): Promise<ResultadoProceso> {
    const { carpeta, detener, graciaMs = 5_000 } = this.#entorno
    const log = this.#registro.log(nombreDelLog)
    try {
      return await ejecutar(argv, {
        carpeta,
        entorno: this.#variables,
        ...(entrada === undefined ? {} : { entrada }),
        limiteMs: minutos * 60_000,
        graciaMs,
        detener,
        alRecibir: (trozo, canal) => {
          log.escribir(trozo)
          alRecibir(trozo, canal)
        },
      })
    } finally {
      log.cerrar()
    }
  }

  #detenido(vuelta: number): Fin {
    // La terminal ya escribió «^C» en esta línea.
    this.#lineaAbierta = true
    return { codigo: 130, motivo: 'detenido', linea: `■ detenido por ti en la vuelta ${vuelta}` }
  }

  #transcurrido(): number {
    return Math.round(performance.now() - this.#inicio)
  }

  /** Salida ajena, tal cual. */
  #mostrar(datos: Buffer): void {
    if (datos.length === 0) return
    this.#lineaAbierta = datos.at(-1) !== 0x0a
    this.#conEstilo ||= datos.includes(0x1b)
    this.#entorno.escribir(datos)
  }

  /** Texto propio: en línea nueva, saneado y sin el color que la salida ajena dejara puesto. */
  #decir(texto: string): void {
    const antes = (this.#conEstilo ? '\x1b[0m' : '') + (this.#lineaAbierta ? '\n' : '')
    const limpio = sanear(texto)
    const linea = this.#entorno.colores
      ? // La φ en negrita, como en el encabezado: la normal se lee como ψ.
        limpio
          .replace(/^φ/, '\x1b[1mφ\x1b[22m')
          .replace(
            /^(vuelta \d+\/\d+ )?([✓✗])/,
            (_, antes: string = '', marca: string) => `${antes}\x1b[${marca === '✓' ? 32 : 31}m${marca}\x1b[39m`,
          )
      : limpio
    this.#entorno.escribir(`${antes}${linea}\n`)
    this.#lineaAbierta = false
    this.#conEstilo = false
  }
}

function tiempoAgotado(deQuien: string, minutos: number): Fin {
  return { codigo: 124, motivo: 'tiempo', linea: `✗ se agotó el tiempo ${deQuien} (${minutos} min)` }
}
