import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { MAX_LARGO_FRASE, type ResultadoRutina } from '@estacion/protocol/rutinas'
import { LectorClaude, pareceCuota } from '../bucle/agente.js'
import { ejecutar } from '../bucle/proceso.js'
import { Registro } from '../bucle/registro.js'
import { Cola, enUnaLinea } from '../bucle/texto.js'
import { encargoDeRutina, type Definicion } from './definicion.js'

export const MAX_REGISTROS = 50
/** Menos que el plazo de cierre del daemon: al salir, el agente se va con él. */
export const GRACIA_MS = 3_000

export interface Ejecucion {
  resultado: ResultadoRutina
  /** Con `atencion`, la del agente, ya saneada; con `error`, la razón. */
  frase: string
  /** El informe legible; `null` si no se pudo escribir. */
  registro: string | null
}

export interface OpcionesEjecucion {
  home: string
  entorno: NodeJS.ProcessEnv
  detener: AbortSignal
  ahora: Date
  alEmpezar?: (pid: number) => Promise<void>
  /** Solo las pruebas lo acortan. */
  minutoMs?: number
}

/** Texto de un modelo en una línea: sin controles ni caracteres de formato, que cambian lo que se lee. */
function fraseSegura(texto: string): string {
  return enUnaLinea(texto.replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, ' '), MAX_LARGO_FRASE)
}

/** Lo que dice la última línea, aunque venga en negrita, entre comillas invertidas o en un bloque; `null` si no es un veredicto. */
export function leerVeredicto(texto: string): Pick<Ejecucion, 'resultado' | 'frase'> | null {
  const lineas = texto.normalize('NFC').split('\n')
  const ultima = lineas.findLast((linea) => !/^\s*(?:```\s*)?$/.test(linea))?.trim() ?? ''
  if (/^[*_`]*FI:[*_`]*\s*[*_`]*nada[*_`]*\.?[*_`]*$/i.test(ultima)) return { resultado: 'nada', frase: '' }
  const [, marca, resto] = /^([*_`]*)FI:[*_`]*\s*[*_`]*atenci[oó]n[*_`]*\s*[—–:-]+\s*(.+)$/is.exec(ultima) ?? []
  if (marca === undefined || resto === undefined) return null
  // Lo que envolvía la línea entera no es de la frase.
  const frase = marca !== '' && resto.endsWith(marca) ? resto.slice(0, -marca.length) : resto
  return { resultado: 'atencion', frase: fraseSegura(frase) || 'Hay algo que revisar.' }
}

/** Corre una rutina hasta el final. No rechaza: lo que falle es un `error` con su razón. */
export async function correrRutina(definicion: Definicion, opciones: OpcionesEjecucion): Promise<Ejecucion> {
  try {
    return await correr(definicion, opciones)
  } catch (error) {
    return { resultado: 'error', frase: fraseSegura((error as Error).message), registro: null }
  }
}

async function correr(definicion: Definicion, opciones: OpcionesEjecucion): Promise<Ejecucion> {
  const { proyecto, rutina, argv, carpeta, estructurado, clave } = definicion
  const { home, entorno, detener, ahora, alEmpezar, minutoMs = 60_000 } = opciones
  const encargo = encargoDeRutina(proyecto.nombre, rutina.encargo)
  const base = join(home, '.fi', 'rutinas', ...clave.split('/'))
  const registro = new Registro(base, ahora, encargo, () => {}, MAX_REGISTROS)
  const log = registro.log('salida.log')
  const visible = new Cola()
  const respuesta = new Cola()
  const errores = new Cola()
  const lector = new LectorClaude(carpeta, (texto) => visible.agregar(Buffer.from(texto)))
  const utf8 = new StringDecoder('utf8')
  const { fin, codigo, ms } = await ejecutar(argv, {
    carpeta,
    entorno,
    entrada: encargo,
    limiteMs: rutina.minutos * minutoMs,
    graciaMs: GRACIA_MS,
    detener,
    alEmpezar,
    alRecibir: (trozo, canal) => {
      log.escribir(trozo)
      ;(canal === 'stdout' ? respuesta : errores).agregar(trozo)
      if (estructurado && canal === 'stdout') lector.recibir(utf8.write(trozo))
      else visible.agregar(trozo)
    },
  }).finally(() => log.cerrar())
  lector.terminar()

  const { denegados } = lector
  const negado = denegados.join(', ')
  const legible = visible.ultimas(Infinity, 64 * 1024)
  const juzgar = (): Pick<Ejecucion, 'resultado' | 'frase'> => {
    const error = (frase: string) => ({ resultado: 'error' as const, frase: fraseSegura(frase) })
    if (fin === 'detenido') return { resultado: 'detenida', frase: '' }
    if (fin === 'tiempo') return error(`agotó el tiempo (${rutina.minutos} min)`)
    if (codigo !== 0 || lector.esError) {
      const cuota = estructurado ? lector.cuota : pareceCuota(errores.ultimas(20, 16 * 1024))
      if (cuota) return { resultado: 'cuota', frase: 'límite de uso' }
      // 126: está, pero no se deja ejecutar.
      if (codigo === 127 || codigo === 126) return error(`no se pudo ejecutar «${argv[0]}»`)
      return error(codigo === 0 ? 'el agente informó un error' : `el agente falló (código ${codigo})`)
    }
    // Con veredicto manda el agente, que sabe si lo que no pudo leer importaba: su CLAUDE.md suele pedir archivos de fuera.
    const veredicto = leerVeredicto(estructurado ? lector.ultimoTexto : respuesta.ultimas(20, 16 * 1024))
    if (veredicto !== null) return veredicto
    return error(denegados.length > 0 ? `pidió permisos que no tiene: ${negado}` : 'no terminó con su veredicto')
  }
  const juicio = juzgar()

  const informe = join(registro.carpeta, 'informe.txt')
  const titulo = `${proyecto.nombre} · ${rutina.nombre}`
  const palabra = juicio.resultado === 'atencion' ? 'atención' : juicio.resultado
  const partes = [
    titulo,
    `${palabra}${juicio.frase && ` — ${juicio.frase}`}`,
    ...(negado === '' ? [] : [`No se le permitió: ${negado}`]),
    '',
    legible,
    '',
  ]
  writeFileSync(informe, partes.join('\n'), { mode: 0o600 })
  const datos = { ...juicio, denegados, codigo, ms, cuando: ahora.toISOString(), comando: argv }
  writeFileSync(join(registro.carpeta, 'resultado.json'), `${JSON.stringify(datos, null, 2)}\n`, { mode: 0o600 })
  return { ...juicio, registro: informe }
}
