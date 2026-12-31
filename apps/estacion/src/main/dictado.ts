import { spawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import {
  corregirDictado,
  limpiarDictado,
  MAX_TEXTO_DICTADO,
  MAX_VOCABULARIO,
  MOTIVOS_DICTADO,
  type EventoDictado,
  type MotivoDictado,
} from '../shared/dictado.js'
import type { Config } from './config.js'
import { reconocerTerminos, TERMINOS_DE_FABRICA } from './terminos-dictado.js'

const TOPE_MS = 10 * 60_000
/** Manos libres: sin una palabra nueva en este tiempo, se da por terminado. */
const SILENCIO_MS = 60_000
/** Cargar el modelo por primera vez tarda unos segundos. */
const ESPERA_ARRANQUE_MS = 15_000
const ESPERA_FINAL_MS = 15_000
/** Una línea del auxiliar no puede ser más larga: es JSON con dos textos con tope y sus palabras raras. */
const MAX_LINEA = 4 * MAX_TEXTO_DICTADO
/** La franja solo enseña el final. */
const MAX_A_LA_VISTA = 2_000

/** Lo que el motor debe reconocer aunque no sea español, de lo más propio a lo más común. */
export function vocabularioDe({ dictado, proyectos, agentes }: Config, rama: string | null): string[] {
  const candidatos = [
    ...dictado.vocabulario,
    ...proyectos.map(({ nombre }) => nombre),
    ...proyectos.flatMap(({ procesos }) => procesos.map(({ nombre }) => nombre)),
    ...agentes.map(({ nombre }) => nombre),
    // `feat/ley-rescate` se dice «ley rescate».
    ...(rama === null
      ? []
      : [
          rama
            .split('/')
            .at(-1)!
            .replace(/[-_.]+/g, ' '),
        ]),
    ...TERMINOS_DE_FABRICA,
  ]
  const vistos = new Set<string>()
  return candidatos
    .map(limpiarDictado)
    .filter((termino) => {
      const clave = termino.toLowerCase()
      if (termino === '' || termino.split(' ').length > 2 || vistos.has(clave)) return false
      vistos.add(clave)
      return true
    })
    .slice(0, MAX_VOCABULARIO)
}

export interface Auxiliar {
  stdin: Writable
  stdout: Readable
  kill(senal: 'SIGKILL'): unknown
  on(evento: 'error' | 'close', alOcurrir: () => void): unknown
}

/** Sin argumentos ni credenciales en el entorno: solo lo que macOS necesita para encontrar el modelo. */
export function lanzarAuxiliar(ruta: string): Auxiliar {
  const env: NodeJS.ProcessEnv = {}
  for (const clave of ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG']) {
    if (process.env[clave] !== undefined) env[clave] = process.env[clave]
  }
  // stderr no se guarda: nada de lo dicho puede acabar en un registro.
  return spawn(ruta, [], { env, stdio: ['pipe', 'pipe', 'ignore'] })
}

type Mensaje =
  | { t: 'escuchando' }
  | { t: 'parcial'; firme: string; provisional: string; raras: string[] }
  | { t: 'final'; texto: string; raras: string[] }
  | { t: 'error'; codigo: MotivoDictado }

/** `null`: el auxiliar dijo algo que no se entiende. */
function leerMensaje(linea: string): Mensaje | null {
  let crudo: unknown
  try {
    crudo = JSON.parse(linea)
  } catch {
    return null
  }
  if (typeof crudo !== 'object' || crudo === null) return null
  const { t, firme, provisional, texto, raras = [], codigo } = crudo as Record<string, unknown>
  const esTexto = (valor: unknown): valor is string => typeof valor === 'string' && valor.length <= MAX_TEXTO_DICTADO
  if (t === 'escuchando') return { t }
  if (t === 'error') return { t, codigo: MOTIVOS_DICTADO.find((motivo) => motivo === codigo) ?? 'fallo' }
  if (!Array.isArray(raras) || !raras.every(esTexto)) return null
  if (t === 'parcial' && esTexto(firme) && esTexto(provisional)) return { t, firme, provisional, raras }
  if (t === 'final' && esTexto(texto)) return { t, texto, raras }
  return null
}

interface Opciones {
  lanzar: () => Auxiliar
  permiso: () => 'dado' | 'negado' | 'sin-pedir'
  pedirPermiso: () => Promise<boolean>
  config: () => Config
  enviar: (evento: EventoDictado) => void
}

interface EnCurso {
  id: number
  auxiliar: Auxiliar
  /** Lo último que dijo haber entendido. */
  oido: string
  /** De lo oído, lo que no está en los diccionarios de macOS. */
  raras: string[]
  vocabulario: string[]
  terminando: boolean
  tope: NodeJS.Timeout
  /** Arranque, silencio o final: solo se espera una cosa a la vez. */
  espera: NodeJS.Timeout
}

/** Un dictado a la vez, con un proceso auxiliar que vive lo que él. */
export function crearDictado({ lanzar, permiso, pedirPermiso, config, enviar }: Opciones) {
  let actual: EnCurso | null = null

  const presentar = (texto: string) => {
    const corregido = corregirDictado(limpiarDictado(texto), config().dictado.correcciones)
    return reconocerTerminos(corregido, actual!.vocabulario, actual!.raras).slice(0, MAX_TEXTO_DICTADO)
  }

  const soltar = (): void => {
    if (actual === null) return
    const { auxiliar, tope, espera } = actual
    actual = null
    clearTimeout(tope)
    clearTimeout(espera)
    auxiliar.kill('SIGKILL')
  }

  const fallar = (motivo: MotivoDictado): void => {
    if (actual === null) return
    const { id, oido } = actual
    let texto = limpiarDictado(oido).slice(0, MAX_TEXTO_DICTADO)
    try {
      texto = presentar(oido)
    } catch {
      // Sin corregir también sirve.
    }
    soltar()
    enviar({ id, t: 'error', motivo, texto })
  }

  const esperar = (ms: number, alVencer: () => void): void => {
    if (actual === null) return
    clearTimeout(actual.espera)
    actual.espera = setTimeout(alVencer, ms)
  }

  const terminar = (id: number): void => {
    if (actual?.id !== id || actual.terminando) return
    actual.terminando = true
    actual.auxiliar.stdin.write('{"orden":"terminar"}\n')
    esperar(ESPERA_FINAL_MS, () => fallar('fallo'))
  }

  const atender = (mensaje: Mensaje, manosLibres: boolean): void => {
    const { id, oido, terminando } = actual!
    const esperarVoz = () => {
      if (terminando) return
      if (manosLibres) esperar(SILENCIO_MS, () => terminar(id))
      else clearTimeout(actual!.espera)
    }
    if (mensaje.t === 'error') return fallar(mensaje.codigo)
    if (mensaje.t === 'final') {
      actual!.oido = mensaje.texto
      actual!.raras = mensaje.raras
      const texto = presentar(mensaje.texto)
      soltar()
      return enviar({ id, t: 'final', texto })
    }
    if (mensaje.t === 'escuchando') {
      esperarVoz()
      return enviar({ id, t: 'escuchando' })
    }
    const { firme, provisional } = mensaje
    actual!.oido = `${firme} ${provisional}`
    actual!.raras = mensaje.raras
    // El motor también repite lo que ya había dicho.
    if (actual!.oido !== oido) esperarVoz()
    enviar({
      id,
      t: 'parcial',
      firme: presentar(firme).slice(-MAX_A_LA_VISTA),
      provisional: presentar(provisional).slice(-MAX_A_LA_VISTA),
    })
  }

  const arrancar = (id: number, manosLibres: boolean, rama: string | null): void => {
    const vocabulario = vocabularioDe(config(), rama)
    const auxiliar = lanzar()
    actual = {
      id,
      auxiliar,
      oido: '',
      raras: [],
      vocabulario,
      terminando: false,
      tope: setTimeout(() => terminar(id), TOPE_MS),
      espera: setTimeout(() => fallar('fallo'), ESPERA_ARRANQUE_MS),
    }
    const esEste = () => actual?.auxiliar === auxiliar
    let pendiente = ''
    auxiliar.stdout.setEncoding('utf8')
    auxiliar.stdout.on('data', (trozo: string) => {
      const lineas = (pendiente + trozo).split('\n')
      pendiente = lineas.pop()!
      for (const linea of lineas) {
        if (!esEste()) return
        const mensaje = linea.length > MAX_LINEA ? null : leerMensaje(linea)
        if (mensaje === null) return fallar('fallo')
        try {
          atender(mensaje, manosLibres)
        } catch {
          // Desde aquí, una excepción dejaría el micrófono abierto y la franja esperando.
          fallar('fallo')
        }
      }
      if (esEste() && pendiente.length > MAX_LINEA) fallar('fallo')
    })
    // Escribirle a uno que ya murió: lo cuenta `close`.
    auxiliar.stdin.on('error', () => undefined)
    for (const evento of ['error', 'close'] as const) auxiliar.on(evento, () => esEste() && fallar('fallo'))
    const peticion = { idioma: config().dictado.idioma, vocabulario }
    auxiliar.stdin.write(`${JSON.stringify(peticion)}\n`)
  }

  return {
    empezar: (id: number, manosLibres: boolean, rama: string | null): void => {
      soltar()
      const estado = permiso()
      if (estado === 'dado') return arrancar(id, manosLibres, rama)
      if (estado === 'negado') return enviar({ id, t: 'error', motivo: 'sin-permiso', texto: '' })
      // Con el diálogo de macOS delante ya se soltó la tecla: se dicta a la siguiente.
      void pedirPermiso()
        .catch(() => false)
        .then((dado) => enviar({ id, t: 'error', motivo: dado ? 'permiso-dado' : 'sin-permiso', texto: '' }))
    },
    terminar,
    cancelar: (id: number): void => {
      if (actual?.id === id) soltar()
    },
    desmontar: soltar,
  }
}
