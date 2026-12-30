import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { esRamaGit } from '../shared/ipc-seguro.js'

const MAX_NIVELES = 64
/** `gitdir: ` y una ruta; `HEAD` cabe de sobra. */
const MAX_BYTES = 4_200

/** Contenido de un archivo corto; `null` si está pero no se puede leer. */
async function leerCorto(ruta: string): Promise<{ texto: string } | 'carpeta' | 'no existe' | null> {
  try {
    // `O_NONBLOCK`: abrir un FIFO sin escritor esperaría para siempre.
    const archivo = await open(ruta, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const datos = await archivo.stat()
      if (datos.isDirectory()) return 'carpeta'
      if (!datos.isFile() || datos.size > MAX_BYTES) return null
      const { buffer, bytesRead } = await archivo.read(Buffer.alloc(MAX_BYTES), 0, MAX_BYTES, 0)
      return { texto: buffer.toString('utf8', 0, bytesRead).trimEnd() }
    } finally {
      await archivo.close()
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'no existe' : null
  }
}

async function carpetaGit(carpeta: string): Promise<string | null> {
  let actual = carpeta
  for (let nivel = 0; nivel < MAX_NIVELES; nivel++) {
    const ruta = join(actual, '.git')
    const git = await leerCorto(ruta)
    if (git === 'carpeta') return ruta
    if (git === null) return null
    if (git !== 'no existe') {
      // En un worktree o un submódulo, `.git` es un archivo que dice dónde está.
      const destino = /^gitdir: ([^\n\0]+)$/.exec(git.texto)?.[1]
      return destino === undefined ? null : resolve(actual, destino)
    }
    if (dirname(actual) === actual) return null
    actual = dirname(actual)
  }
  return null
}

/**
 * La rama de la carpeta, o el commit corto si no está en ninguna; `null` si no
 * es un repositorio o no se entiende. Solo lee `HEAD`: ejecutar `git` en una
 * carpeta cualquiera correría lo que diga su configuración.
 */
export async function leerRama(carpeta: string): Promise<string | null> {
  const git = await carpetaGit(carpeta)
  if (git === null) return null
  const head = await leerCorto(join(git, 'HEAD'))
  if (head === null || typeof head === 'string') return null
  const commit = /^([0-9a-f]{7})(?:[0-9a-f]{33}|[0-9a-f]{57})$/.exec(head.texto)?.[1]
  const rama = commit ?? /^ref: refs\/heads\/(.+)$/.exec(head.texto)?.[1]
  return esRamaGit(rama) ? rama : null
}
