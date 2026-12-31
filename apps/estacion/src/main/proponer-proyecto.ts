import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { esListaDeProyectos, expandirCarpeta, type AgenteConfig, type ProyectoConfig } from '../shared/config-tipos.js'
import { INVISIBLE } from '@estacion/protocol/invisibles'
import type { MiradaCarpeta } from '../shared/proyecto-nuevo.js'
import { leerCorto, repositorioDe } from './rama-git.js'

export interface ContextoPropuesta {
  /** La carpeta personal. */
  casa: string
  /** El `PATH` de fi, que abierta desde el Finder no es el de una terminal. */
  ruta: string
  agentes: readonly AgenteConfig[]
  proyectos: readonly ProyectoConfig[]
  /** Los que ya están en el archivo, también los de proyectos que fi descarta. */
  ids: ReadonlySet<string>
}

const MAX_BYTES = 1024 * 1024
const CON_INVISIBLES = new RegExp(`[${INVISIBLE}]`, 'u')
/** Dónde se instalan las CLI cuando el `PATH` no lo dice. */
const DE_CASA = ['.local/bin', 'bin', '.claude/local', '.bun/bin', '.volta/bin', '.npm-global/bin', 'Library/pnpm']
const DEL_MAC = ['/opt/homebrew/bin', '/usr/local/bin']

const estaDentro = (carpeta: string, de: string) => carpeta === de || carpeta.startsWith(de === '/' ? '/' : `${de}/`)
const existe = (ruta: string) =>
  stat(ruta).then(
    (datos) => datos.isFile(),
    () => false,
  )

/** Ni la personal, ni nada por encima, ni lo de fi, ni la raíz de un disco. */
async function sePuedeOfrecer(real: string, casa: string): Promise<boolean> {
  if (estaDentro(casa, real) || estaDentro(real, join(casa, '.fi'))) return false
  const [suya, deArriba] = await Promise.all([stat(real), stat(dirname(real))])
  return suya.isDirectory() && suya.dev === deArriba.dev
}

async function estaInstalado(comando: string, { casa, ruta }: ContextoPropuesta): Promise<boolean> {
  const programa = /^[\w@%+:,./~-]+/.exec(comando)?.[0]
  if (programa === undefined) return false
  const esEjecutable = async (archivo: string) =>
    (await existe(archivo)) &&
    (await access(archivo, constants.X_OK).then(
      () => true,
      () => false,
    ))
  if (programa.startsWith('~/') || isAbsolute(programa)) return esEjecutable(expandirCarpeta(programa, casa))
  if (programa.includes('/')) return false
  const deNvm = join(casa, '.nvm/versions/node')
  const versiones = await readdir(deNvm).catch((): string[] => [])
  const carpetas = [
    ...ruta.split(':').filter((carpeta) => isAbsolute(carpeta)),
    ...DE_CASA.map((carpeta) => join(casa, carpeta)),
    ...DEL_MAC,
    ...versiones.map((version) => join(deNvm, version, 'bin')),
  ]
  return (await Promise.all(carpetas.map((carpeta) => esEjecutable(join(carpeta, programa))))).includes(true)
}

const textoDe = async (ruta: string): Promise<string | null> => {
  const leido = await leerCorto(ruta, MAX_BYTES)
  return leido !== null && typeof leido === 'object' ? leido.texto : null
}

interface Comandos {
  dev?: string
  verificar?: string
}

const CANDADOS: ReadonlyArray<[archivo: string, gestor: string]> = [
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
]

async function deNode(carpeta: string): Promise<Comandos | null> {
  const texto = await textoDe(join(carpeta, 'package.json'))
  if (texto === null) return null
  let paquete: { scripts?: Record<string, unknown> | null; packageManager?: unknown } | null
  try {
    paquete = JSON.parse(texto) as typeof paquete
  } catch {
    return {}
  }
  const presentes = await Promise.all(CANDADOS.map(([archivo]) => existe(join(carpeta, archivo))))
  const gestores = new Set(CANDADOS.filter((_, indice) => presentes[indice]).map(([, gestor]) => gestor))
  const declarado = /^(npm|pnpm|yarn|bun)@/.exec(String(paquete?.packageManager))?.[1]
  const gestor = gestores.size === 1 ? [...gestores][0] : declarado
  if (gestor === undefined) return {}
  const guion = (nombre: string) => {
    const scripts = paquete?.scripts
    const valor = scripts && Object.hasOwn(scripts, nombre) ? scripts[nombre] : undefined
    return typeof valor === 'string' && valor.trim() !== '' ? valor : null
  }
  const pruebas = guion('test')
  // Unas pruebas que se quedan mirando no acaban nunca: no verifican nada.
  const acaban = pruebas !== null && !/no test specified|--?watch(?!=false)|\bvitest\b(?!.*\brun\b)/.test(pruebas)
  return {
    ...(guion('dev') !== null && { dev: `${gestor} run dev` }),
    ...(acaban && { verificar: `${gestor} run test` }),
  }
}

async function dePython(carpeta: string): Promise<Comandos | null> {
  const hay = (archivo: string) => existe(join(carpeta, archivo))
  const [pyproject, setup] = await Promise.all(['pyproject.toml', 'setup.cfg'].map((a) => textoDe(join(carpeta, a))))
  const conPytest =
    (await hay('pytest.ini')) ||
    (await hay('conftest.py')) ||
    /^\[tool\.pytest[\].]/m.test(pyproject ?? '') ||
    /^\[tool:pytest\]/m.test(setup ?? '')
  if (!conPytest) return null
  if (await hay('uv.lock')) return { verificar: 'uv run pytest' }
  if (await hay('poetry.lock')) return { verificar: 'poetry run pytest' }
  return { verificar: (await hay('.venv/bin/pytest')) ? '.venv/bin/pytest' : 'pytest' }
}

async function deMake(carpeta: string): Promise<Comandos> {
  // El orden en que los busca `make`.
  for (const archivo of ['GNUmakefile', 'makefile', 'Makefile']) {
    const texto = await textoDe(join(carpeta, archivo))
    if (texto === null) continue
    const tiene = (objetivo: string) => new RegExp(`^${objetivo}[ \\t]*:(?![:=])`, 'm').test(texto)
    return {
      ...(tiene('dev') && { dev: 'make dev' }),
      ...(tiene('test') && { verificar: 'make test' }),
    }
  }
  return {}
}

/** Lo que se ve en la carpeta, sin ejecutar nada. Ante la duda, nada. */
async function deducir(carpeta: string): Promise<Comandos> {
  const [node, python, make, cargo, go] = await Promise.all([
    deNode(carpeta),
    dePython(carpeta),
    deMake(carpeta),
    existe(join(carpeta, 'Cargo.toml')),
    existe(join(carpeta, 'go.mod')),
  ])
  const lenguajes = [
    node,
    python,
    cargo ? { verificar: 'cargo test' } : null,
    go ? { verificar: 'go test ./...' } : null,
  ]
  const verifican = lenguajes.flatMap((uno) => uno?.verificar ?? [])
  // Con dos lenguajes no se sabe cuál manda, salvo que un Makefile los junte.
  const verificar =
    lenguajes.filter((uno) => uno !== null).length > 1 ? make.verificar : (verifican[0] ?? make.verificar)
  return { dev: node?.dev ?? make.dev, verificar }
}

function idDe(nombre: string, ids: ReadonlySet<string>): string {
  const base =
    nombre
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-/, '')
      .slice(0, 32)
      .replace(/-$/, '') || 'proyecto'
  for (let n = 1; ; n++) {
    const sufijo = n === 1 ? '' : `-${n}`
    const id = base.slice(0, 32 - sufijo.length) + sufijo
    if (!ids.has(id)) return id
  }
}

function recortar(nombre: string, maximo: number): string {
  let corto = ''
  for (const letra of nombre) {
    if (corto.length + letra.length > maximo) break
    corto += letra
  }
  return corto.trim()
}

/**
 * Lo que se añadiría para la carpeta de una terminal, o para la raíz de su
 * repositorio. Solo lee: lo propuesto se corre si el usuario lo abre.
 */
export async function proponerProyecto(
  pedida: string,
  contexto: ContextoPropuesta,
): Promise<Exclude<MiradaCarpeta, { impedimento: unknown }> | { proyecto: ProyectoConfig; huella: string }> {
  const carpeta = resolve(pedida)
  const real = await realpath(carpeta).catch(() => null)
  const casa = await realpath(contexto.casa).catch(() => contexto.casa)
  if (real === null) return null
  const repositorio = await repositorioDe(carpeta)
  const raizReal = repositorio && (await realpath(repositorio.raiz))
  // Con la carpeta personal en Git, cada carpeta es la suya.
  const conRaiz = raizReal !== null && (await sePuedeOfrecer(raizReal, casa))
  const elegida = conRaiz ? repositorio!.raiz : carpeta
  const elegidaReal = conRaiz ? raizReal : real
  if (!conRaiz && !(await sePuedeOfrecer(real, casa))) return null

  // Un repositorio propio dentro de una carpeta de repositorios es otro proyecto; un worktree o un submódulo, no.
  const esPropio = conRaiz && repositorio!.git === join(repositorio!.raiz, '.git')
  for (const { carpeta: suya } of contexto.proyectos) {
    const expandida = expandirCarpeta(suya, contexto.casa)
    const deEste = await realpath(expandida).catch(() => expandida)
    if (deEste === elegidaReal || deEste === real) return null
    // Un proyecto en la carpeta personal no se queda con todo lo que hay debajo.
    if (estaDentro(casa, deEste)) continue
    if (estaDentro(real, deEste) && !(esPropio && estaDentro(elegidaReal, deEste))) return null
  }

  const deCasa = [contexto.casa, casa].find((una) => elegida.startsWith(`${una}/`))
  const nombre = recortar(basename(elegida), 64) || 'Proyecto'
  if (CON_INVISIBLES.test(elegida)) {
    const visible = nombre.replace(new RegExp(CON_INVISIBLES, 'gu'), '').trim() || 'esta carpeta'
    return { nombre: visible, motivo: 'su ruta lleva caracteres que no se ven' }
  }
  const { dev, verificar } = await deducir(elegida)
  const agentes = ['claude', 'codex'].flatMap((cual) => {
    const suyos = contexto.agentes.filter(({ integracion }) => integracion === cual)
    return suyos.find(({ id }) => id === cual) ?? suyos[0] ?? []
  })
  const instalados = await Promise.all(agentes.map(({ comando }) => estaInstalado(comando, contexto)))
  const proyecto: ProyectoConfig = {
    id: idDe(nombre, contexto.ids),
    nombre,
    carpeta: deCasa === undefined ? elegida : `~${elegida.slice(deCasa.length)}`,
    procesos: [
      ...agentes
        .filter((_, indice) => instalados[indice])
        .map(({ id, nombre }) => ({ id, nombre, comando: null, agente: id, soloLectura: false })),
      ...(dev === undefined ? [] : [{ id: 'dev', nombre: 'dev', comando: dev, agente: null, soloLectura: false }]),
    ],
    bucles: [],
    ...(verificar !== undefined && { verificar }),
  }
  if (!esListaDeProyectos([proyecto])) return { nombre, motivo: 'su ruta no cabe en config.json' }
  return { proyecto, huella: createHash('sha256').update(JSON.stringify(proyecto)).digest('hex') }
}
