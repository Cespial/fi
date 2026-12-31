import { createHash } from 'node:crypto'
import { constants, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { copyFile, lstat, open, readdir, realpath, rename, rm, stat, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { ErrorDeGit, git, type OpcionesDeGit } from './git.js'

/** Más archivos nuevos o cambiados que esto no es el trabajo de un agente: es algo que el proyecto no ignora. */
const MAX_CAMBIADOS = 10_000
const MAX_IGNORADOS = 100_000
const MAX_PUNTAS = 50
const MAX_REFS = 20_000
const MAX_BYTES_DE_REFS = 16 * 1024 * 1024
/** Un objeto de la copia puede ser una tubería: Git esperaría para siempre. */
const PLAZO_DE_PUNTA_MS = 15_000
const MAX_BYTES_CAMBIADOS = 256 * 1024 * 1024
const ARBOL_VACIO = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const ULTIMA = 'refs/fi/ultima'
const PREPARADO = 'refs/fi/preparado'
const VERIFICADO = 'refs/fi/verificado'

export interface Medida {
  /** El repositorio de fi. El agente no lo conoce, y fi no lee ningún otro. */
  repo: string
  /** Donde trabaja el agente. */
  copia: string
  rama: string
  base: string
  titulo: string
  /** El comando que comprueba: sirve para saber si el agente tocó lo que lo juzga. */
  verificar: string | null
}

export interface Cambios {
  commit: string
  archivos: number
  binarios: number
  mas: number
  menos: number
  /** Archivos nuevos que Git ignora: no van en la rama, y descartar los pierde. */
  ignorados: number
  /** Las pruebas pasaron con justo este commit. */
  verificado: boolean
  tocoPruebas: boolean
  /** Cambió algo que Git ignora y ya estaba (`.env`, `node_modules`): la rama no lo lleva, y las pruebas lo usaron. */
  tocoDependencias: boolean
  /** Ramas y stash de su copia con trabajo que no está en su carpeta: no se comparan, y descartar los pierde. `null`: no se pudo comprobar. */
  aparte: number | null
  /** De todo lo que se perdería: si es otra, la copia cambió. */
  marca: string
}

/**
 * Mide una copia desde fuera, con un repositorio que es de fi. De la copia solo se leen sus
 * archivos: su `.git` lo escribe el agente, y Git obedece lo que encuentra ahí (filtros, hooks,
 * remotos, otra rama).
 *
 * Cada foto se compara con la anterior. La que `cuenta` suma esa diferencia al trabajo del agente,
 * archivo por archivo; lo que cambiaron `preparar` o `verificar` queda fuera.
 */
export class Medidor {
  readonly #medida: Medida
  /** El índice que usa Git: el bueno, o el de la foto que se está armando. */
  #indice = INDICE

  constructor(medida: Medida) {
    this.#medida = medida
  }

  /** Antes del agente: lo que haya es el punto de partida, también lo que Git ignora. */
  async empezar(): Promise<string> {
    const arbol = await this.foto(false)
    await this.#aqui(['update-ref', PREPARADO, arbol])
    writeFileSync(this.#archivo('ignorados'), (await this.#ignorados()).join('\0'))
    return arbol
  }

  /** El árbol de la última foto. */
  ultima = async (): Promise<string> => (await this.#leer(ULTIMA))!

  /** Devuelve el árbol de la copia tal como está. */
  async foto(cuenta: boolean): Promise<string> {
    const { copia, rama, titulo } = this.#medida
    if ((await realpath(copia)) !== copia || !(await lstat(copia)).isDirectory()) {
      throw new ErrorDeGit('la copia ya no es una carpeta', 'UNSUPPORTED')
    }
    // Quien tuviera el índice murió: nadie más usa este repositorio.
    await quitarCandados(this.#medida.repo)
    const ahora = await this.#fotografiar()
    const antes = await this.ultima()
    if (cuenta && ahora !== antes) {
      const env = { GIT_INDEX_FILE: this.#archivo('trabajo') }
      const cambiados = await this.#aqui(['diff-tree', '-r', '-z', '--no-renames', antes, ahora])
      await this.#aqui(['update-index', '-z', '--index-info'], { env, input: comoIndice(cambiados) })
      const arbol = (await this.#aqui(['write-tree'], { env })).trim()
      const cabeza = (await this.#leer(`refs/heads/${rama}`))!
      if ((await this.#aqui(['rev-parse', `${cabeza}^{tree}`])).trim() !== arbol) {
        const commit = await this.#aqui(['commit-tree', '-p', cabeza, '-m', titulo, arbol])
        await this.#aqui(['update-ref', `refs/heads/${rama}`, commit.trim()])
      }
    }
    await this.#aqui(['update-ref', ULTIMA, ahora])
    await this.#mirarIgnorados(cuenta)
    return ahora
  }

  /**
   * Las pruebas pasaron. `false` si no fue con lo que hay en la rama: la copia que probaron tenía algo más
   * que lo de `preparar` (lo que dejó una verificación anterior), o `verificar` cambió el trabajo del agente.
   */
  async darPorVerificado(): Promise<boolean> {
    const antes = await this.ultima()
    const ahora = await this.foto(false)
    const suyos = new Set(await this.#rutas(this.#medida.base, await this.#cabeza()))
    if (ahora !== antes && (await this.#rutas(antes, ahora)).some((ruta) => suyos.has(ruta))) return false
    const cabeza = await this.#cabeza()
    const desdePreparar = new Set(await this.#rutas(PREPARADO, antes))
    if ((await this.#rutas(cabeza, antes)).some((ruta) => desdePreparar.has(ruta))) return false
    await this.#aqui(['update-ref', VERIFICADO, cabeza])
    return true
  }

  async resumen(): Promise<Cambios> {
    const { base, verificar } = this.#medida
    const commit = await this.#cabeza()
    const crudo = await this.#aqui(['diff', '--numstat', '-z', '--no-renames', ...SIN_AYUDAS, base, commit, '--'])
    // De un binario Git da `-`.
    const lineas = [...crudo.matchAll(/(\d+|-)\t(\d+|-)\t([^\0]+)\0/g)]
    const sumar = (columna: 1 | 2) => lineas.reduce((total, linea) => total + (Number(linea[columna]) || 0), 0)
    const antes = new Set(this.#anotados())
    const nuevos = (await this.#ignorados()).filter((ruta) => !antes.has(ruta))
    const huella = createHash('sha256').update(commit)
    const aparte = await this.#aparte().catch(() => null)
    for (const punta of aparte ?? ['?']) huella.update(`\0${punta}`)
    for (const ruta of nuevos) {
      const datos = await lstat(join(this.#medida.copia, ruta)).catch(() => null)
      huella.update(`\0${ruta}\0${datos?.size}\0${datos?.mtimeMs}`)
    }
    return {
      commit,
      archivos: lineas.length,
      binarios: lineas.filter(([, mas]) => mas === '-').length,
      mas: sumar(1),
      menos: sumar(2),
      ignorados: nuevos.length,
      verificado: (await this.#leer(VERIFICADO)) === commit,
      tocoPruebas: await this.#tocoPruebas(
        lineas.map((linea) => linea[3]!),
        commit,
        verificar ?? '',
      ),
      tocoDependencias: existsSync(this.#archivo(TOCO_IGNORADOS)),
      aparte: aparte?.length ?? null,
      marca: huella.digest('hex'),
    }
  }

  /**
   * Las ramas, etiquetas y stash de su copia que guardan algo que no está en su carpeta. Sus refs se leen
   * como texto y sus objetos, desde el repositorio de fi: la configuración de la copia no interviene.
   */
  async #aparte(): Promise<string[]> {
    const { copia, base } = this.#medida
    const gitDir = join(copia, '.git')
    const iniciales = new Set(readFileSync(this.#archivo(REFS_INICIALES), 'utf8').split('\n'))
    const puntas = (await leerPuntas(gitDir)).filter((punta) => !iniciales.has(punta))
    if (puntas.length === 0) return []
    const deLaCopia = {
      env: { GIT_ALTERNATE_OBJECT_DIRECTORIES: join(gitDir, 'objects') },
      timeoutMs: PLAZO_DE_PUNTA_MS,
    }
    const archivosDe = async (arbol: string): Promise<Map<string, string>> => {
      const salida = await this.#aqui(['ls-tree', '-r', '-z', arbol], { ...deLaCopia, allowExitCodes: [128] })
      return new Map(
        [...salida.matchAll(/\d+ \w+ ([0-9a-f]+)\t([^\0]+)\0/g)].map(([, objeto, ruta]) => [ruta!, objeto!]),
      )
    }
    const ahora = await archivosDe(await this.ultima())
    const tieneAlgo = async (punta: string): Promise<boolean> => {
      const campos = (await this.#aqui(['diff-tree', '-r', '-z', '--no-renames', base, punta], deLaCopia)).split('\0')
      for (let i = 0; i + 1 < campos.length; i += 2) {
        const [, modo, , objeto] = campos[i]!.slice(1).split(' ')
        if (ahora.get(campos[i + 1]!) !== (modo === '000000' ? undefined : objeto)) return true
      }
      // `git stash -u` guarda lo que no se seguía en un tercer padre; sin él, la lista sale vacía.
      return [...(await archivosDe(`${punta}^3`))].some(([ruta, objeto]) => ahora.get(ruta) !== objeto)
    }
    const conAlgo: string[] = []
    const seAvisa = (error: unknown): true => {
      if (error instanceof ErrorDeGit && error.code === 'RESOURCE_LIMIT') throw error
      return true
    }
    for (const [indice, punta] of puntas.entries()) {
      // Sin poder leerla, o con demasiadas, se avisa: callarlo sería perderla sin decirlo.
      if (indice >= MAX_PUNTAS || (await tieneAlgo(punta).catch(seAvisa))) conAlgo.push(punta)
    }
    return conAlgo
  }

  async #tocoPruebas(rutas: string[], commit: string, verificar: string): Promise<boolean> {
    const nombradas = verificar.split(/[\s'"=;&|()<>]+/).map((palabra) => palabra.replace(/^\.\//, ''))
    const nombrada = (ruta: string) =>
      nombradas.some((palabra) => palabra.length > 1 && (ruta === palabra || ruta.endsWith(`/${palabra}`)))
    if (rutas.some((ruta) => DE_PRUEBAS.test(ruta) || nombrada(ruta))) return true
    if (/\bmake\b/.test(verificar) && rutas.some((ruta) => /(?:^|\/)(?:GNU)?makefile$/i.test(ruta))) return true
    // `npm test` lo define package.json; una dependencia nueva no es tocar las pruebas.
    for (const ruta of rutas.filter((una) => /(?:^|\/)package\.json$/.test(una))) {
      if ((await this.#guiones(this.#medida.base, ruta)) !== (await this.#guiones(commit, ruta))) return true
    }
    return false
  }

  async #guiones(commit: string, ruta: string): Promise<string> {
    try {
      const { scripts } = JSON.parse(await this.#aqui(['cat-file', 'blob', `${commit}:${ruta}`])) as {
        scripts?: unknown
      }
      return JSON.stringify(scripts) ?? ''
    } catch {
      return ''
    }
  }

  /**
   * Arma la foto en un índice aparte, que solo sustituye al bueno si salió bien: con un enlace a otro
   * repositorio dentro, la foto siguiente haría que Git entrara en él y obedeciera su configuración.
   */
  async #fotografiar(): Promise<string> {
    await copiarIndice(this.#archivo(INDICE), this.#archivo('nuevo'))
    this.#indice = 'nuevo'
    try {
      await this.#agregar()
      const arbol = (await this.#enCopia(['write-tree'])).trim()
      await rename(this.#archivo('nuevo'), this.#archivo(INDICE))
      return arbol
    } finally {
      this.#indice = INDICE
    }
  }

  async #agregar(): Promise<void> {
    await this.#soltarReemplazados()
    const bytes = await this.#rechazarDemasiados()
    // `git add` guardaría un repositorio anidado como un enlace vacío: sus archivos se añaden uno a uno, y
    // desde entonces su carpeta es como las demás.
    const anidados = (await this.#listar(['--others'])).filter((ruta) => ruta.endsWith('/'))
    const suyos: string[] = []
    for (const carpeta of anidados) await this.#recorrer(carpeta, suyos)
    if (suyos.length > 0) {
      const input = `${suyos.join('\0')}\0`
      const ignorados = await this.#enCopia(['check-ignore', '-z', '--stdin'], { input, allowExitCodes: [1] })
      const fuera = new Set(ignorados.split('\0'))
      const caben = suyos.filter((ruta) => !fuera.has(ruta))
      if (bytes + (await this.#pesar(caben)) > MAX_BYTES_CAMBIADOS) throw demasiados()
      const lista = caben.map((ruta) => `${ruta}\0`).join('')
      await this.#enCopia(['update-index', '--add', '-z', '--stdin'], { input: lista })
    }
    const vacios = (await this.#listar(['--others'])).filter((ruta) => ruta.endsWith('/'))
    const excluidos = vacios.map((ruta) => `:(exclude,top,literal)${ruta.slice(0, -1)}`)
    await this.#enCopia(['add', '-A', '--', ':/', ...excluidos])
    if (/^160000 /m.test(await this.#enCopia(['ls-files', '--stage']))) {
      throw new ErrorDeGit('hay un repositorio dentro de la copia que no se puede medir', 'UNSUPPORTED')
    }
  }

  /** Un archivo seguido que ahora es otro repositorio: `git add` lo cambiaría por un enlace a él. */
  async #soltarReemplazados(): Promise<void> {
    const reemplazados: string[] = []
    for (const ruta of new Set(await this.#listar(['--modified', '--deleted']))) {
      const enDisco = join(this.#medida.copia, ruta)
      const esCarpeta = (await lstat(enDisco).catch(() => null))?.isDirectory() === true
      if (esCarpeta && (await lstat(join(enDisco, '.git')).catch(() => null)) !== null) reemplazados.push(`${ruta}\0`)
    }
    if (reemplazados.length === 0) return
    await this.#enCopia(['update-index', '--force-remove', '-z', '--stdin'], { input: reemplazados.join('') })
  }

  /** Sin seguir enlaces ni entrar en ningún `.git`. */
  async #recorrer(carpeta: string, rutas: string[], maximo = MAX_CAMBIADOS): Promise<void> {
    for (const entrada of await readdir(join(this.#medida.copia, carpeta), { withFileTypes: true })) {
      if (/^(?:\.git|node_modules)$/i.test(entrada.name)) continue
      const ruta = `${carpeta}${entrada.name}`
      if (entrada.isDirectory()) await this.#recorrer(`${ruta}/`, rutas, maximo)
      else if (entrada.isFile() || entrada.isSymbolicLink()) rutas.push(ruta)
      if (rutas.length > maximo) throw demasiados()
    }
  }

  async #rechazarDemasiados(): Promise<number> {
    const rutas = await this.#listar(['--modified', '--others'])
    if (rutas.length > MAX_CAMBIADOS) throw demasiados()
    const bytes = await this.#pesar(rutas)
    if (bytes > MAX_BYTES_CAMBIADOS) throw demasiados()
    return bytes
  }

  async #pesar(rutas: string[]): Promise<number> {
    let bytes = 0
    for (const ruta of rutas) bytes += (await lstat(join(this.#medida.copia, ruta)).catch(() => null))?.size ?? 0
    return bytes
  }

  /** Compara lo ignorado con cómo estaba en la foto anterior; lo que cambie mientras trabaja el agente se anota. */
  async #mirarIgnorados(delAgente: boolean): Promise<void> {
    const estado: Record<string, string> = {}
    const anotar = async (ruta: string) => {
      const datos = await lstat(join(this.#medida.copia, ruta)).catch(() => null)
      if (datos !== null) estado[ruta] = `${datos.size} ${datos.mtimeMs}`
    }
    for (const ruta of await this.#ignorados()) await anotar(ruta)
    for (const carpeta of await this.#listar(['--others', '--ignored', '--directory'])) {
      if (!/(?:^|\/)node_modules\/$/.test(carpeta)) continue
      // Mirar cada archivo tardaría más que el agente: bastan los paquetes y lo que npm apunta de ellos.
      for (const nombre of await readdir(join(this.#medida.copia, carpeta)).catch(() => [])) {
        if (!nombre.startsWith('.') || nombre === '.package-lock.json') await anotar(`${carpeta}${nombre}`)
      }
    }
    const archivo = this.#archivo('estado-ignorados.json')
    if (delAgente) {
      const antes = JSON.parse(readFileSync(archivo, 'utf8')) as Record<string, string>
      const cambio = Object.keys(antes).some((ruta) => estado[ruta] !== antes[ruta])
      const instalo = Object.keys(estado).some((ruta) => ruta.includes('node_modules/') && !(ruta in antes))
      if (cambio || instalo) writeFileSync(this.#archivo(TOCO_IGNORADOS), '')
    }
    writeFileSync(archivo, JSON.stringify(estado))
  }

  async #listar(cuales: string[]): Promise<string[]> {
    const salida = await this.#enCopia(['ls-files', '-z', '--exclude-standard', ...cuales])
    return salida.split('\0').filter(Boolean)
  }

  /** Los que Git ignora, sin las dependencias. */
  async #ignorados(): Promise<string[]> {
    const listadas = await this.#listar(['--others', '--ignored', '--', ':/', ':(exclude,top,glob)**/node_modules/**'])
    const rutas = listadas.filter((ruta) => !ruta.endsWith('/'))
    // De un repositorio anidado, Git solo da la carpeta.
    for (const carpeta of listadas.filter((ruta) => ruta.endsWith('/'))) {
      await this.#recorrer(carpeta, rutas, MAX_IGNORADOS)
    }
    return rutas.filter((ruta) => !/(?:^|\/)\.DS_Store$/.test(ruta))
  }

  #anotados(): string[] {
    const archivo = this.#archivo('ignorados')
    return existsSync(archivo) ? readFileSync(archivo, 'utf8').split('\0') : []
  }

  async #rutas(desde: string, hasta: string): Promise<string[]> {
    const salida = await this.#aqui(['diff-tree', '-r', '-z', '--no-renames', '--name-only', desde, hasta])
    return salida.split('\0').filter(Boolean)
  }

  #cabeza = async (): Promise<string> => (await this.#leer(`refs/heads/${this.#medida.rama}`))!

  async #leer(ref: string): Promise<string | null> {
    return (await this.#aqui(['rev-parse', '--verify', '--quiet', ref], { allowExitCodes: [1] })).trim() || null
  }

  #archivo = (nombre: string): string => join(this.#medida.repo, nombre)
  #aqui = (args: string[], opciones?: OpcionesDeGit) => git([`--git-dir=${this.#medida.repo}`, ...args], opciones)
  #enCopia = (args: string[], opciones?: OpcionesDeGit) =>
    this.#aqui([`--work-tree=${this.#medida.copia}`, '-C', this.#medida.copia, ...args], {
      ...opciones,
      // Los atributos del commit base, no los que haya puesto el agente: con otros finales de línea u otra
      // codificación, todo parecería cambiado y se guardaría mal.
      env: { GIT_INDEX_FILE: this.#archivo(this.#indice), GIT_ATTR_SOURCE: this.#medida.base },
    })

  /** Un repositorio de fi listo para medir desde `base`. */
  static async preparar({ repo, copia, rama, base }: Medida): Promise<void> {
    const aqui = (args: string[], env?: NodeJS.ProcessEnv) => git([`--git-dir=${repo}`, ...args], { env })
    // Un `.gitattributes` del agente no puede hacer pasar un texto por binario ni nombrar un programa de diff.
    await aqui(['config', 'attr.tree', ARBOL_VACIO])
    // El índice de la copia recién creada ya sabe la fecha y el tamaño de cada archivo; uno nuevo tendría que leerlos todos.
    await copiarIndice(join(copia, '.git/index'), join(repo, INDICE))
    writeFileSync(join(repo, REFS_INICIALES), (await leerPuntas(join(copia, '.git'))).join('\n'))
    await aqui(['read-tree', base], { GIT_INDEX_FILE: join(repo, 'trabajo') })
    await aqui(['update-ref', `refs/heads/${rama}`, base])
    await aqui(['update-ref', ULTIMA, (await aqui(['rev-parse', `${base}^{tree}`])).trim()])
  }
}

const INDICE = 'index'
const REFS_INICIALES = 'refs-iniciales'
const TOCO_IGNORADOS = 'toco-ignorados'
const SIN_AYUDAS = ['--no-ext-diff', '--no-textconv']
const DE_PRUEBAS = /(?:^|[/._-])(?:tests?|specs?|pruebas?|__tests__|__snapshots__|e2e)(?:[/._-]|$)/i

const demasiados = () =>
  new ErrorDeGit(
    `dejó más de ${MAX_CAMBIADOS} archivos o ${MAX_BYTES_CAMBIADOS / 1024 / 1024} MB que Git no ignora`,
    'RESOURCE_LIMIT',
  )

/** Con su fecha: por ella sabe Git qué archivos pudieron cambiar en el mismo segundo en que los miró. */
async function copiarIndice(desde: string, hasta: string): Promise<void> {
  await copyFile(desde, hasta)
  const { atime, mtimeMs } = await stat(desde)
  await utimes(hasta, atime, Math.floor(mtimeMs / 1_000))
}

/** Los que dejara un Git que murió a medias: nadie más usa este repositorio. */
async function quitarCandados(repo: string): Promise<void> {
  const sueltos = await readdir(repo)
  const deRefs = await readdir(join(repo, 'refs'), { recursive: true })
  for (const ruta of [...sueltos, ...deRefs.map((ruta) => join('refs', ruta))]) {
    if (ruta.endsWith('.lock')) await rm(join(repo, ruta), { force: true })
  }
}

/**
 * Un archivo del `.git` de la copia. Ahí escribe el agente: ni enlaces, tampoco en sus carpetas, ni tuberías
 * que no acaben, ni tamaños sin tope. `''` si no está; lanza si no es de fiar.
 */
async function leerDeLaCopia(gitDir: string, ruta: string): Promise<string> {
  const partes = ruta.split('/')
  try {
    for (let i = 0; i < partes.length; i++) {
      const carpeta = await lstat(join(gitDir, ...partes.slice(0, i)))
      if (!carpeta.isDirectory()) throw new Error('una carpeta es un enlace')
    }
    const archivo = await open(join(gitDir, ruta), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const datos = await archivo.stat()
      if (!datos.isFile() || datos.size > MAX_BYTES_DE_REFS) throw new Error('no es un archivo normal')
      return await archivo.readFile('utf8')
    } finally {
      await archivo.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

/**
 * A dónde apuntan las ramas, etiquetas y stash de un repositorio, sin preguntarle a Git. Sin la rama en la
 * que está: lo suyo es la carpeta. Vacío si no hay repositorio; lanza si algo no cuadra.
 */
async function leerPuntas(gitDir: string): Promise<string[]> {
  const raiz = await lstat(gitDir).catch(() => null)
  if (raiz === null) return []
  if (!raiz.isDirectory()) throw new Error('.git no es una carpeta')
  if ((await lstat(join(gitDir, 'reftable')).catch(() => null)) !== null) throw new Error('refs en otro formato')
  const actual = /^ref: (.*)$/m.exec(await leerDeLaCopia(gitDir, 'HEAD'))?.[1]
  const puntas = new Map<string, string>()
  const empaquetadas = await leerDeLaCopia(gitDir, 'packed-refs')
  for (const [, punta, ref] of empaquetadas.matchAll(/^([0-9a-f]{40,64}) (.+)$/gm)) puntas.set(ref!, punta!)
  const pendientes = ['refs']
  let vistas = 0
  for (let carpeta = pendientes.pop(); carpeta !== undefined; carpeta = pendientes.pop()) {
    if (!(await lstat(join(gitDir, carpeta))).isDirectory()) throw new Error('una carpeta de refs es un enlace')
    for (const entrada of await readdir(join(gitDir, carpeta), { withFileTypes: true })) {
      if (++vistas > MAX_REFS) throw new Error('demasiadas refs')
      const ref = `${carpeta}/${entrada.name}`
      if (entrada.isDirectory()) pendientes.push(ref)
      else {
        const punta = /^[0-9a-f]{40,64}$/m.exec(await leerDeLaCopia(gitDir, ref))?.[0]
        if (punta !== undefined) puntas.set(ref, punta)
      }
    }
  }
  if (actual !== undefined) puntas.delete(actual)
  // Solo el último stash es una ref; los demás están en su registro.
  const registro = puntas.has('refs/stash') ? await leerDeLaCopia(gitDir, 'logs/refs/stash') : ''
  const stash = [...registro.matchAll(/^[0-9a-f]{40,64} ([0-9a-f]{40,64}) /gm)].map(([, punta]) => punta!)
  return [...new Set([...puntas.values(), ...stash])].sort()
}

/** De la salida de `diff-tree` a la entrada de `update-index`. Primero lo borrado: un archivo pudo pasar a carpeta. */
function comoIndice(diferencia: string): string {
  const campos = diferencia.split('\0')
  const borrados: string[] = []
  const puestos: string[] = []
  for (let i = 0; i + 1 < campos.length; i += 2) {
    const [, modo, , objeto] = campos[i]!.slice(1).split(' ')
    const linea = `${modo} ${objeto}\t${campos[i + 1]}\0`
    if (modo === '000000') borrados.push(linea)
    else puestos.push(linea)
  }
  return [...borrados, ...puestos].join('')
}
