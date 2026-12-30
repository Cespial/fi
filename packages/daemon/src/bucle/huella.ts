import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const MAX_CONTENIDO = 8 * 1024 * 1024
const MAX_ENTRADAS = 50_000

/** Salida de git por trozos (un diff puede ser enorme); `false` si falla o no hay git. */
function git(
  carpeta: string,
  argumentos: string[],
  detener: AbortSignal | undefined,
  alRecibir: (trozo: Buffer) => void,
): Promise<boolean> {
  return new Promise((resolve) => {
    const hijo = spawn('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', carpeta, ...argumentos], {
      stdio: ['ignore', 'pipe', 'ignore'],
      signal: detener,
    })
    hijo.stdout.on('data', alRecibir)
    hijo.once('error', () => resolve(false))
    hijo.once('close', (codigo) => resolve(codigo === 0))
  })
}

async function leerGit(carpeta: string, argumentos: string[], detener?: AbortSignal): Promise<string | null> {
  const trozos: Buffer[] = []
  const bien = await git(carpeta, argumentos, detener, (trozo) => trozos.push(trozo))
  return bien ? Buffer.concat(trozos).toString('utf8') : null
}

/** Raíz del repo que contiene la carpeta; `null` fuera de Git. */
export async function raizGit(carpeta: string, detener?: AbortSignal): Promise<string | null> {
  return (await leerGit(carpeta, ['rev-parse', '--show-toplevel'], detener))?.replace(/\n$/, '') ?? null
}

/**
 * Cambia si el agente tocó algo: commits, índice, archivos seguidos y también el
 * contenido de los que git aún no sigue, que `status` y `diff` no muestran.
 * No ve los archivos ignorados. En los submódulos y repos anidados nunca corre
 * git: su configuración pudo escribirla el agente, y `core.fsmonitor` o un filtro
 * ejecutan lo que diga. Por eso `--ignore-submodules=dirty` y el recorrido a mano.
 * Los filtros del repo principal sí corren: son del usuario (Git LFS), y la
 * verificación ya ejecuta por diseño el código que dejó el agente.
 * `null` si git falla o se detiene: sin huella no se puede afirmar que nada cambió.
 */
export async function huella(raiz: string, detener?: AbortSignal): Promise<string | null> {
  const suma = createHash('sha256')
  const cabeza = await leerGit(raiz, ['rev-parse', '--verify', 'HEAD'], detener)
  const estado = await leerGit(
    raiz,
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty'],
    detener,
  )
  const seguidos = await leerGit(raiz, ['ls-files', '--stage', '-z'], detener)
  if (estado === null || seguidos === null) return null
  suma.update(`${cabeza}\0${estado}\0`)
  if (cabeza !== null) {
    const bien = await git(
      raiz,
      ['diff', '--no-ext-diff', '--no-textconv', '--submodule=short', '--ignore-submodules=dirty', 'HEAD'],
      detener,
      (trozo) => suma.update(trozo),
    )
    if (!bien) return null
  }
  const submodulos = seguidos.split('\0').filter((entrada) => entrada.startsWith('160000 '))
  for (const entrada of submodulos) {
    const interior = await recorrer(join(raiz, entrada.slice(entrada.indexOf('\t') + 1)), detener)
    if (interior === null) return null
    suma.update(interior)
  }
  for (const entrada of estado.split('\0')) {
    if (detener?.aborted) return null
    // Antes del primer commit no hay contra qué comparar: se mira todo por contenido.
    if (cabeza !== null && !entrada.startsWith('?? ')) continue
    const ruta = join(raiz, entrada.slice(3))
    // De un repo anidado, `status` solo da la carpeta.
    const interior = await (entrada.endsWith('/') ? recorrer(ruta, detener) : contenido(ruta))
    if (interior === null) return null
    suma.update(interior)
  }
  return suma.digest('hex')
}

/**
 * Nombre, tamaño y fecha de cada archivo, sin seguir enlaces. De `.git` solo
 * cuenta dónde está HEAD: lo demás cambia sin que nadie haya trabajado.
 * `null` si se detiene o hay demasiado que mirar.
 */
async function recorrer(repo: string, detener?: AbortSignal): Promise<string | null> {
  const lineas: string[] = []
  const pendientes = [repo]
  for (let carpeta = pendientes.pop(); carpeta !== undefined; carpeta = pendientes.pop()) {
    const entradas = await readdir(carpeta, { withFileTypes: true }).catch(() => [])
    for (const { name } of entradas.filter((entrada) => entrada.isDirectory())) {
      const ruta = join(carpeta, name)
      if (name === '.git') lineas.push(await marca(join(ruta, 'HEAD')), await marca(join(ruta, 'logs', 'HEAD')))
      else if (name !== 'node_modules') pendientes.push(ruta)
    }
    for (const entrada of entradas) if (!entrada.isDirectory()) lineas.push(await marca(join(carpeta, entrada.name)))
    if (detener?.aborted || lineas.length + pendientes.length > MAX_ENTRADAS) return null
  }
  return lineas.sort().join('\n')
}

async function marca(ruta: string): Promise<string> {
  const datos = await lstat(ruta).catch(() => null)
  return `${ruta}\0${datos?.size}\0${datos?.mtimeMs}`
}

async function contenido(ruta: string): Promise<Buffer | string> {
  try {
    const datos = await lstat(ruta)
    if (datos.isFile() && datos.size <= MAX_CONTENIDO) return await readFile(ruta)
    return `${datos.size} ${datos.mtimeMs}`
  } catch {
    return 'ilegible'
  }
}
