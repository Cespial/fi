import { lstat, mkdir, open, readdir, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Encargo } from '../../shared/encargos.js'
import { huellaDe } from './huella.js'

const MAX_COPIAS = 50
const COPIA = /^\d{4}-\d{2}-\d{2}-[a-z0-9-]+-[a-f0-9]{16}\.md$/

/** Sin espacios ni nada que el agente o un shell pudieran leer de otra forma. */
function nombreDeCopia(nombre: string, huella: string, ahora: Date): string {
  const dos = (n: number) => String(n).padStart(2, '0')
  const fecha = `${ahora.getFullYear()}-${dos(ahora.getMonth() + 1)}-${dos(ahora.getDate())}`
  const corto = nombre
    .replace(/\.md$/i, '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-|-$/g, '')
  return `${fecha}-${corto || 'encargo'}-${huella}.md`
}

/**
 * Guarda el texto que se enseñó y devuelve su ruta: es lo que leerá el agente,
 * cambie o no después el archivo de Drive. Una copia no se reescribe nunca: la
 * huella de su texto va en el nombre, y si lo que hay no coincide se sustituye.
 */
export async function copiarEncargo({ nombre, texto, huella }: Encargo, ahora = new Date()): Promise<string> {
  const carpeta = join(homedir(), '.fi', 'encargos')
  await mkdir(carpeta, { recursive: true, mode: 0o700 })
  const datos = await lstat(carpeta)
  if (!datos.isDirectory() || datos.uid !== process.getuid!() || (datos.mode & 0o022) !== 0) {
    throw new Error('~/.fi/encargos no es una carpeta solo tuya')
  }
  const suya = nombreDeCopia(nombre, huella, ahora)
  const ruta = join(carpeta, suya)
  if (!(await sigueIgual(ruta, huella))) {
    // `rm` quita el enlace, no aquello a lo que lleva; `wx` no sigue ninguno.
    await rm(ruta, { force: true })
    const archivo = await open(ruta, 'wx', 0o600)
    try {
      await archivo.writeFile(texto)
    } finally {
      await archivo.close()
    }
  }
  await podar(carpeta, suya).catch((error: unknown) => console.error('no se pudieron podar los encargos:', error))
  return ruta
}

async function sigueIgual(ruta: string, huella: string): Promise<boolean> {
  try {
    const datos = await lstat(ruta)
    return datos.isFile() && (datos.mode & 0o777) === 0o600 && huellaDe(await readFile(ruta, 'utf8')) === huella
  } catch {
    return false
  }
}

async function podar(carpeta: string, recien: string): Promise<void> {
  const copias = (await readdir(carpeta)).filter((nombre) => COPIA.test(nombre) && nombre !== recien)
  const fechadas = await Promise.all(
    copias.map(async (nombre) => ({ nombre, mtimeMs: (await lstat(join(carpeta, nombre))).mtimeMs })),
  )
  const sobran = fechadas.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(MAX_COPIAS - 1)
  await Promise.all(sobran.map(({ nombre }) => rm(join(carpeta, nombre), { force: true })))
}
