import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { ejecutar } from '../bucle/proceso.js'

const BATERIA_MINIMA = 20

/** Con batería y por debajo del mínimo, según `pmset -g batt`. Si no se sabe, no. */
export function esBateriaBaja(salida: string): boolean {
  const carga = /(\d+)%/.exec(salida)?.[1]
  return salida.includes("'Battery Power'") && carga !== undefined && Number(carga) < BATERIA_MINIMA
}

export function bateriaBaja(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('/usr/bin/pmset', ['-g', 'batt'], { timeout: 5_000 }, (_error, salida) => resolve(esBateriaBaja(salida)))
  })
}

/**
 * El `PATH` de una terminal del usuario. fi abierta desde el Finder no lo tiene,
 * y sin él no se encuentra ninguna CLI. `null` si el shell no lo dice a tiempo.
 */
export async function rutaDelShell(entorno: NodeJS.ProcessEnv, detener: AbortSignal): Promise<string | null> {
  let salida = ''
  await ejecutar([entorno.SHELL ?? '/bin/zsh', '-ilc', 'printf "\\n<fi>%s</fi>\\n" "$PATH"'], {
    carpeta: entorno.HOME ?? '/',
    entorno,
    limiteMs: 10_000,
    graciaMs: 1_000,
    detener,
    alRecibir: (trozo, canal) => {
      if (canal === 'stdout') salida += trozo.toString()
    },
  })
  return /<fi>([^\n]+)<\/fi>/.exec(salida)?.[1] ?? null
}

/** Sin `.`, vacías ni relativas: desde la carpeta de un proyecto, encontrarían lo que traiga ese proyecto. */
export function soloAbsolutas(ruta: string): string {
  return ruta
    .split(':')
    .filter((carpeta) => isAbsolute(carpeta))
    .join(':')
}

/** El primer ejecutable con ese nombre, como lo buscaría el shell; `null` si no hay. */
export function buscarEnRuta(comando: string, ruta: string): string | null {
  const candidatos = soloAbsolutas(ruta)
    .split(':')
    .filter(Boolean)
    .map((carpeta) => join(carpeta, comando))
  const encontrado = candidatos.find((archivo) => {
    try {
      accessSync(archivo, constants.X_OK)
      return statSync(archivo).isFile()
    } catch {
      return false
    }
  })
  return encontrado ?? null
}

/** Lo del daemon que no es asunto de un agente. */
export function entornoDelAgente(entorno: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(entorno).filter(([nombre]) => !/^(?:ESTACION_|FI_|ELECTRON_RUN_AS_NODE$)/.test(nombre)),
  )
}
