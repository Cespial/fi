import { execFile } from 'node:child_process'
import { readlink, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

const IDENTIFICAR_MS = 5_000
const ejecutar = promisify(execFile)

/** `/x/fi-1034.app/Contents/MacOS/fi` → `/x/fi-1034.app` */
function paquete(ejecutable: string): string {
  return /^(.+?\.app)\/Contents\//.exec(ejecutable)?.[1] ?? ejecutable
}

export function nombreDeApp(ruta: string): string {
  return basename(ruta, '.app')
}

/**
 * La app que tiene el bloqueo de instancia de `userData`, si no es la de
 * `ejecutable`; `null` si es la misma o no se sabe. Se compara el archivo y no la
 * ruta: el `.app` pudo moverse o reemplazarse con la otra abierta. Nunca rechaza.
 */
export async function otraFiAbierta(userData: string, ejecutable: string): Promise<string | null> {
  try {
    // Chromium lo apunta a «equipo-pid».
    const pid = /-(\d+)$/.exec(await readlink(join(userData, 'SingletonLock')))?.[1]
    if (pid === undefined) return null
    const { stdout } = await ejecutar('/usr/sbin/lsof', ['-a', '-p', pid, '-d', 'txt', '-Fin'], {
      timeout: IDENTIFICAR_MS,
    })
    // El primero de los `txt` es el ejecutable.
    const [, inodo, ruta] = /^i(\d+)\nn(.+)$/m.exec(stdout) ?? []
    if (inodo === undefined || ruta === undefined) return null
    return (await stat(ejecutable)).ino === Number(inodo) ? null : paquete(ruta)
  } catch (error) {
    console.warn('no se supo qué fi está abierta:', error)
    return null
  }
}
