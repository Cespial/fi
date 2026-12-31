import { statfsSync } from 'node:fs'
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { ajusteDelUsuario, correr, ErrorDeGit, git, sinFiltros } from './git.js'
import { Medidor, type Medida } from './medidor.js'

const ID_SEGURO = /^[a-f0-9]{16}$/
const MAX_ARCHIVOS = 100_000
const MAX_BYTES = 2 * 1024 * 1024 * 1024
const MIN_LIBRES = 512 * 1024 * 1024
/** Lo único que se clona es una carpeta de este Mac. */
const DESDE_CARPETA = ['-c', 'protocol.file.allow=always']

/** De dónde partiría una copia. */
export interface Origen {
  raiz: string
  /** La carpeta pedida dentro del repositorio; `''` = su raíz. */
  sub: string
  commit: string
  /** `null`: sin rama (detached). */
  rama: string | null
  /** Hay cambios sin commit, que una copia no ve. */
  sinGuardar: boolean
  /** Lo que ocupará cada copia, en bytes. */
  pesa: number
}

/**
 * Las copias en las que trabajan los agentes: clones enteros, sin remoto y sin nada en común con
 * el repositorio del usuario, del que solo se lee. Junto a cada una, el repositorio con el que
 * fi la mide (`Medidor`).
 */
export class Copias {
  constructor(
    private readonly raiz: string,
    private readonly minLibres = MIN_LIBRES,
  ) {}

  carpeta = (id: string): Promise<string> => this.#ruta('copias', id)
  repo = async (id: string): Promise<string> => `${await this.#ruta('medidas', id)}.git`

  /** Todo lo que impediría crear una copia de esa carpeta se dice aquí, antes de crear nada. */
  async mirar(cwd: string): Promise<Origen> {
    await git(['--version'])
    const raiz = await git(['-C', cwd, 'rev-parse', '--show-toplevel']).then(
      (ruta) => realpath(ruta.replace(/\n$/, '')),
      (error: unknown) => {
        throw new ErrorDeGit('la carpeta no está en un repositorio de Git', 'UNSUPPORTED', error)
      },
    )
    const en = (args: string[], input?: string) => git(['-C', raiz, ...args], { input })
    const commit = await en(['rev-parse', '--verify', 'HEAD']).then(
      (salida) => salida.trim(),
      (error: unknown) => {
        throw new ErrorDeGit('el repositorio no tiene ningún commit', 'UNSUPPORTED', error)
      },
    )
    await mkdir(this.raiz, { recursive: true, mode: 0o700 })
    if (`${await realpath(this.raiz)}/`.startsWith(`${raiz}/`)) {
      throw new ErrorDeGit('ese repositorio contiene la carpeta de datos de fi', 'UNSUPPORTED')
    }
    if ((await ajusteDelUsuario(raiz, '--get-regexp', '^(extensions\\.partialclone|remote\\..*\\.promisor)$')) !== '') {
      throw new ErrorDeGit('es un clon parcial: le faltan archivos que Git bajaría sobre la marcha', 'UNSUPPORTED')
    }
    const pesa = await this.#pesar(raiz, commit)
    this.caber(pesa)
    const rutas = await en(['ls-tree', '-r', '-z', '--name-only', commit])
    const atributos = await en(['check-attr', `--source=${commit}`, '-z', '--stdin', 'filter'], rutas)
    const campos = atributos.split('\0')
    for (let i = 0; i + 2 < campos.length; i += 3) {
      if (campos[i + 2] === 'unspecified' || campos[i + 2] === 'unset') continue
      throw new ErrorDeGit(
        `${campos[i]} pasa por un filtro de Git (¿LFS?), y los intentos no los admiten`,
        'UNSUPPORTED',
      )
    }
    const sub = relative(raiz, await realpath(cwd))
    if (sub !== '' && (await en(['ls-tree', '-d', commit, '--', sub])) === '') {
      throw new ErrorDeGit('la carpeta del proyecto no está en el último commit', 'UNSUPPORTED')
    }
    // `status` entraría en él y obedecería su configuración: `submodule.*.ignore` manda sobre `diff.ignoreSubmodules`.
    if (/(?:^|\0)160000 /.test(await en(['ls-files', '--stage', '-z']))) throw conSubmodulos()
    const estado = await git(
      [...(await ignoradosDe(raiz)), '-C', raiz, 'status', '--porcelain=v1', '--ignore-submodules=all'],
      {
        // Los atributos del commit, que ya se miraron; y sin filtros, porque `.git/info/attributes` manda igual.
        env: { GIT_ATTR_SOURCE: commit, ...(await sinFiltros(raiz)) },
      },
    )
    const rama = await git(['-C', raiz, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { allowExitCodes: [1] })
    return { raiz, sub, commit, rama: rama.trim() || null, sinGuardar: estado !== '', pesa }
  }

  /** La copia, en su rama y en `base`, y el repositorio que la mide. Si algo falla no queda nada. */
  async crear(id: string, origen: string, { rama, base }: Pick<Medida, 'rama' | 'base'>): Promise<string> {
    const [copia, repo] = [await this.carpeta(id), await this.repo(id)]
    for (const ruta of [copia, repo]) {
      if ((await lstat(ruta).catch(() => null)) !== null) throw new ErrorDeGit('esa copia ya existe', 'GIT_FAILED')
    }
    // Desde que se aprobó pudo llenarse el disco.
    this.caber(await this.#pesar(origen, base))
    const { otroVolumen, prestados } = await this.#objetosDe(origen)
    try {
      const clonar = ['clone', '--quiet', '--local', '--no-tags', '--template=']
      const comoSea = [...(otroVolumen ? ['--no-hardlinks'] : []), ...(prestados.length > 0 ? ['--dissociate'] : [])]
      const deFi = ['--bare', '--', origen, repo]
      await git([...DESDE_CARPETA, ...clonar, ...comoSea, ...deFi]).catch(async () => {
        // Un `gc` del usuario a la vez mueve los objetos mientras se copian. Pedidos a Git, tarda más y no le afecta.
        await rm(repo, { recursive: true, force: true })
        await git([...DESDE_CARPETA, ...clonar, '--no-local', ...deFi])
      })
      await separar(repo)
      // De la de fi, que ya está en este volumen y no pide nada prestado.
      await git([...DESDE_CARPETA, ...clonar, '--no-checkout', '--', repo, copia])
      await separar(join(copia, '.git'))
      for (const suyo of [repo, copia]) await git(['-C', suyo, 'remote', 'remove', 'origin'])

      const [nombre, correo] = [
        await ajusteDelUsuario(origen, 'user.name'),
        await ajusteDelUsuario(origen, 'user.email'),
      ]
      // Un repositorio puede firmar distinto que el resto.
      for (const suyo of [repo, copia]) {
        await git(['-C', suyo, 'config', 'user.name', nombre || 'fi'])
        await git(['-C', suyo, 'config', 'user.email', correo || 'fi@localhost'])
      }
      const [, globales] = await ignoradosDe(origen)
      if (globales) {
        const [clave, valor] = globales.split(/=(.*)/s)
        await git(['-C', repo, 'config', clave!, valor!])
      }
      const comun = (await git(['-C', origen, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).trim()
      const excluidos = await readFile(join(comun, 'info/exclude'), 'utf8').catch(() => '')
      for (const suyo of [repo, join(copia, '.git')]) {
        await mkdir(join(suyo, 'info'), { recursive: true })
        await writeFile(join(suyo, 'info/exclude'), excluidos)
      }
      await git(['-C', copia, 'checkout', '--quiet', '-b', rama, base])
      await Medidor.preparar({ repo, copia, rama, base, titulo: '', verificar: null })
      return copia
    } catch (error) {
      await this.borrar(id).catch(() => undefined)
      throw error
    }
  }

  /** Borra la copia y su repositorio. Vale también si quedaron a medias o ya no están. */
  async borrar(id: string): Promise<void> {
    for (const ruta of [await this.carpeta(id), await this.repo(id)]) {
      await abrirCarpetas(ruta)
      // Si la cambiaron por un enlace, se borra el enlace.
      await rm(ruta, { recursive: true, force: true, maxRetries: 3 })
    }
  }

  /** `unido`: el usuario ya tiene ese commit en su historia. */
  async unido(raiz: string, commit: string): Promise<boolean> {
    return git(['-C', raiz, 'merge-base', '--is-ancestor', commit, 'HEAD']).then(
      () => true,
      () => false,
    )
  }

  async #ruta(cual: string, id: string): Promise<string> {
    if (!ID_SEGURO.test(id)) throw new ErrorDeGit('ese id no es de una copia', 'UNSUPPORTED')
    const carpeta = join(this.raiz, cual)
    await mkdir(carpeta, { recursive: true, mode: 0o700 })
    if ((await lstat(carpeta)).isSymbolicLink())
      throw new ErrorDeGit('la carpeta de copias es un enlace', 'UNSUPPORTED')
    return join(await realpath(carpeta), id)
  }

  /** Rechaza lo que no quepa. Sin esperas: quien pregunta por varias copias las aparta en el mismo paso. */
  caber(bytes: number): void {
    const { bavail, bsize } = statfsSync(this.raiz)
    const hacenFalta = bytes + this.minLibres
    if (bavail * bsize >= hacenFalta) return
    const quedan = enMegas(bavail * bsize)
    throw new ErrorDeGit(
      `falta espacio en disco: hacen falta ${enMegas(hacenFalta)} y quedan ${quedan}`,
      'RESOURCE_LIMIT',
    )
  }

  /** Las copias y medidas que hay en el disco, por id. */
  async ids(): Promise<string[]> {
    const nombres = await Promise.all(
      ['copias', 'medidas'].map((cual) => readdir(join(this.raiz, cual)).catch((): string[] => [])),
    )
    const ids = nombres.flat().map((nombre) => nombre.replace(/\.git$/, ''))
    return [...new Set(ids)].filter((id) => ID_SEGURO.test(id)).sort()
  }

  async #pesar(raiz: string, commit: string): Promise<number> {
    const entradas = (await git(['-C', raiz, 'ls-tree', '-r', '-l', '-z', commit])).split('\0').filter(Boolean)
    if (entradas.some((entrada) => entrada.startsWith('160000 '))) {
      throw conSubmodulos()
    }
    const bytes = entradas.reduce((total, entrada) => total + (Number(/ +(\d+)\t/.exec(entrada)?.[1]) || 0), 0)
    if (entradas.length > MAX_ARCHIVOS || bytes > MAX_BYTES) {
      throw new ErrorDeGit(`el repositorio pasa de ${MAX_ARCHIVOS} archivos o de ${enMegas(MAX_BYTES)}`, 'UNSUPPORTED')
    }
    // Los objetos no ocupan (son clones de APFS), salvo que vengan de otro volumen o de otro repositorio.
    const { objetos, otroVolumen, prestados } = await this.#objetosDe(raiz)
    let kib = 0
    if (otroVolumen || prestados.length > 0) {
      const salida = await correr('/usr/bin/du', 'du', ['-sk', '--', objetos, ...prestados])
      kib = salida.split('\n').reduce((total, linea) => total + (Number.parseInt(linea, 10) || 0), 0)
    }
    return bytes + entradas.length * 4096 + kib * 1024
  }

  /** Dónde están los objetos de un repositorio, y los que toma de otros (`clone --shared`). */
  async #objetosDe(raiz: string): Promise<{ objetos: string; otroVolumen: boolean; prestados: string[] }> {
    const comun = await git(['-C', raiz, 'rev-parse', '--path-format=absolute', '--git-common-dir'])
    const objetos = join(comun.replace(/\n$/, ''), 'objects')
    const lista = await readFile(join(objetos, 'info/alternates'), 'utf8').catch(() => '')
    const prestados = lista
      .split('\n')
      .filter((linea) => linea !== '' && !linea.startsWith('#'))
      .map((linea) => resolve(objetos, linea))
    return { objetos, otroVolumen: (await stat(objetos)).dev !== (await stat(this.raiz)).dev, prestados }
  }
}

const conSubmodulos = () =>
  new ErrorDeGit('el repositorio tiene submódulos, y los intentos no los admiten', 'UNSUPPORTED')
const enMegas = (bytes: number): string => `${Math.ceil(bytes / 1024 / 1024)} MB`

/** Los archivos que el usuario ignora en todos sus repositorios, como argumento de Git. */
async function ignoradosDe(repo: string): Promise<string[]> {
  const archivo = await ajusteDelUsuario(repo, '--type=path', '--get', 'core.excludesFile')
  return archivo === '' ? [] : ['-c', `core.excludesFile=${archivo}`]
}

/**
 * `git clone --local` enlaza los objetos: son el mismo archivo que en el repositorio del usuario, y
 * escribir en uno lo estropearía allí. Se cambian por clones de APFS, que ni ocupan ni tardan.
 */
async function separar(gitDir: string): Promise<void> {
  const [objetos, propios] = [join(gitDir, 'objects'), join(gitDir, 'objects.propios')]
  await correr('/bin/cp', 'cp', ['-cR', objetos, propios])
  await rm(objetos, { recursive: true })
  await rename(propios, objetos)
}

/** Una carpeta sin permiso de escritura (la caché de Go) no deja borrar lo que contiene. No sigue enlaces. */
async function abrirCarpetas(ruta: string): Promise<void> {
  const datos = await lstat(ruta).catch(() => null)
  if (datos === null || !datos.isDirectory()) return
  if ((datos.mode & 0o700) !== 0o700) await chmod(ruta, 0o700)
  for (const entrada of await readdir(ruta, { withFileTypes: true })) {
    if (entrada.isDirectory()) await abrirCarpetas(join(ruta, entrada.name))
  }
}
