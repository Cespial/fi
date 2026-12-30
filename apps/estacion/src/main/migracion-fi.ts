import { constants } from 'node:fs'
import { chmod, copyFile, link, lstat, mkdir, readdir, realpath, rename, rm, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isSocketLive } from '@estacion/protocol'

/** Carpeta de datos de Estación, en desarrollo y empaquetada: Electron la nombraba por el paquete. */
const DATOS_VIEJOS = join('@estacion', 'app')
const DATOS_NUEVOS = 'fi'

export function carpetaDeEstacion(appData: string): string {
  return join(appData, DATOS_VIEJOS)
}

/**
 * Lo único que se conserva de la carpeta vieja. Es una lista cerrada: cachés,
 * bloqueos de Chromium, sockets y token del daemon se regeneran solos.
 */
const CONSERVAR = [
  'Local Storage',
  'chats',
  join('runtimes', 'claude'),
  join('runtimes', 'codex'),
  join('zdot', '.zsh_history'),
]

function esBloqueo(nombre: string): boolean {
  return nombre === 'LOCK' || nombre === 'lockfile' || nombre.startsWith('Singleton')
}

/**
 * Copias privadas del login de Codex y Claude, y sus temporales. El daemon las
 * rehace desde `~/.codex` y `~/.claude` antes de usar cada runtime.
 */
function esCredencial(nombre: string): boolean {
  return nombre === 'auth.json' || nombre === '.credentials.json' || /^\.(?:auth|credentials)-.*\.tmp$/.test(nombre)
}

function codigo(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code
}

async function existe(ruta: string): Promise<boolean> {
  try {
    await lstat(ruta)
    return true
  } catch (error) {
    if (codigo(error) === 'ENOENT') return false
    throw error
  }
}

/** `false` si no está. Lanza si algún tramo por debajo de `base` es un enlace. */
async function estaSinEnlaces(base: string, relativa: string): Promise<boolean> {
  const ruta = join(base, relativa)
  if (!(await existe(ruta))) return false
  if ((await realpath(ruta)) !== join(await realpath(base), relativa)) {
    throw new Error(`la ruta pasa por un enlace simbólico: ${ruta}`)
  }
  return true
}

async function copiarArchivo(origen: string, destino: string): Promise<void> {
  await copyFile(origen, destino, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  await chmod(destino, 0o600)
}

/** Copia archivos y carpetas; enlaces, sockets, bloqueos y credenciales se quedan atrás. */
async function copiarArbol(origen: string, destino: string): Promise<void> {
  const tipo = await lstat(origen)
  if (tipo.isFile()) return copiarArchivo(origen, destino)
  if (!tipo.isDirectory()) return
  await mkdir(destino, { mode: 0o700 })
  for (const nombre of await readdir(origen)) {
    if (esBloqueo(nombre) || esCredencial(nombre)) continue
    await copiarArbol(join(origen, nombre), join(destino, nombre))
  }
}

async function hayDaemonVivo(carpeta: string): Promise<boolean> {
  for (const nombre of await readdir(carpeta)) {
    if (/^daemon-v[0-9]+\.sock$/.test(nombre) && (await isSocketLive(join(carpeta, nombre)))) return true
  }
  return false
}

/**
 * Carpeta `userData` con la que debe arrancar fi. La primera vez copia en ella
 * lo de Estación; lo viejo no se toca. Con el daemon de Estación vivo devuelve
 * todavía la vieja: ahí están sus terminales, y copiar una base SQLite en uso
 * podría dejarla a medias. La copia se hace en el siguiente arranque.
 *
 * Nunca lanza: sin migración, fi abre con datos nuevos.
 */
export async function prepararDatosDeUsuario(appData: string): Promise<string> {
  const vieja = carpetaDeEstacion(appData)
  const nueva = join(appData, DATOS_NUEVOS)
  // Se copia al lado y se renombra al final: `nueva` solo existe completa, y una
  // copia interrumpida se repite entera.
  const temporal = `${nueva}.migrando-${process.pid}`
  try {
    if (await existe(nueva)) return nueva
    if (!(await estaSinEnlaces(appData, DATOS_VIEJOS))) return nueva
    if (await hayDaemonVivo(vieja)) return vieja

    await rm(temporal, { recursive: true, force: true })
    await mkdir(temporal, { mode: 0o700 })
    for (const relativa of CONSERVAR) {
      if (!(await estaSinEnlaces(vieja, relativa))) continue
      await mkdir(dirname(join(temporal, relativa)), { recursive: true, mode: 0o700 })
      await copiarArbol(join(vieja, relativa), join(temporal, relativa))
    }
    await rename(temporal, nueva)
  } catch (error) {
    console.warn('no se migraron los datos de Estación a fi:', error)
    await rm(temporal, { recursive: true, force: true }).catch(() => undefined)
  }
  return nueva
}

/** `~/.estacion/config.json` → `~/.fi/config.json`, una sola vez. Nunca lanza. */
export async function migrarConfig(home: string): Promise<void> {
  const relativaVieja = join('.estacion', 'config.json')
  const nueva = join(home, '.fi', 'config.json')
  const temporal = `${nueva}.migrando-${process.pid}`
  try {
    if (await existe(nueva)) return
    if (!(await estaSinEnlaces(home, relativaVieja))) return
    if (!(await lstat(join(home, relativaVieja))).isFile()) throw new Error('config.json no es un archivo')
    await mkdir(dirname(nueva), { recursive: true, mode: 0o700 })
    await rm(temporal, { force: true })
    await copiarArchivo(join(home, relativaVieja), temporal)
    // `link` y no `rename`: si alguien creó el archivo entretanto, gana el suyo.
    await link(temporal, nueva)
    await unlink(temporal)
  } catch (error) {
    console.warn('no se migró la configuración de Estación a fi:', error)
    await rm(temporal, { force: true }).catch(() => undefined)
  }
}
