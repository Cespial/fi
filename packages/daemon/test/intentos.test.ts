import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionAttention } from '@estacion/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { correrBucle } from '../src/bucle/bucle.js'
import { Intentos, nombreDeRama, type DepsIntentos } from '../src/intentos/intentos.js'
import { carpetaDeRegistro } from '../src/intentos/trabajo.js'
import type { SessionManager } from '../src/session-manager.js'
import { Copias } from '../src/intentos/copias.js'

let raiz: string
let home: string
let repo: string
let terminales: Terminales
let intentos: Intentos
let fallos: string[]

function git(...args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
}

interface Terminal {
  id: string
  cwd: string
  command: string | null
  viva: boolean
  nombre: string
  salida: string
  /** El código con que sale su `fi-bucle`. */
  fin: Promise<number>
  detener: AbortController
  rename: (nombre: string) => void
  atencion: () => SessionAttention
  decir: (cambio: Partial<SessionAttention>) => void
}

/** Terminales sin PTY: su `fi-bucle` es el de verdad, aquí mismo. */
class Terminales {
  readonly abiertas = new Map<string, Terminal>()
  /** `false`: la línea se escribe y no pasa nada más hasta que lo diga la prueba. */
  correr = true
  #oyentes: Array<() => void> = []

  create({ cwd, command }: Pick<Terminal, 'cwd' | 'command'>): Terminal {
    const id = `${this.abiertas.size + 1}`.padStart(16, '0')
    const detener = new AbortController()
    let estado = { state: 'unknown', source: 'none', reason: null, seq: 0 } as SessionAttention
    const terminal: Terminal = {
      id,
      cwd,
      command,
      viva: true,
      nombre: '',
      salida: '',
      fin: Promise.resolve(0),
      detener,
      rename: (nombre) => void (terminal.nombre = nombre),
      atencion: () => estado,
      decir: (cambio) => {
        estado = { ...estado, reason: null, ...cambio, seq: estado.seq + 1 }
        this.avisar()
      },
    }
    this.abiertas.set(id, terminal)
    if (this.correr) {
      terminal.fin = correrBucle(command!.split(' ').slice(1), {
        home,
        carpeta: cwd,
        variables: { PATH: process.env.PATH, HOME: home },
        detener: detener.signal,
        escribir: (datos) => void (terminal.salida += datos.toString()),
        graciaMs: 300,
      }).then((codigo) => {
        terminal.decir({ state: 'done', source: 'hook', reason: codigo === 0 ? 'loop-ok' : 'loop-failed' })
        return codigo
      })
    }
    return terminal
  }
  get = (id: string) => this.abiertas.get(id)
  kill(id: string): void {
    this.abiertas.get(id)?.detener.abort()
    this.abiertas.delete(id)
    this.avisar()
  }
  onAtencion = (oyente: () => void) => this.#suscribir(oyente)
  onChange = (oyente: () => void) => this.#suscribir(oyente)
  avisar(): void {
    for (const oyente of [...this.#oyentes]) oyente()
  }
  #suscribir(oyente: () => void): () => void {
    this.#oyentes.push(oyente)
    return () => void (this.#oyentes = this.#oyentes.filter((otro) => otro !== oyente))
  }
}

function nuevos(extra: Partial<DepsIntentos> = {}): Intentos {
  return new Intentos({
    home,
    carpetaDeDatos: raiz,
    terminales: terminales as unknown as SessionManager,
    avisarFallo: (mensaje) => void fallos.push(mensaje),
    esperaFinMs: 20_000,
    ...extra,
  })
}

/** `guiones`: lo que hace cada agente en su copia. */
function configurar(guiones: Record<string, string>, proyecto: Record<string, unknown> = {}): void {
  const agentes = Object.entries(guiones).map(([id, guion]) => {
    const comando = join(raiz, id)
    writeFileSync(comando, `#!/bin/sh\ncat > "${raiz}/encargo-${id}"\n${guion}\n`)
    chmodSync(comando, 0o755)
    return { id, nombre: id.toUpperCase(), comando, bucle: [] }
  })
  const procesos = agentes.map(({ id }) => ({ id, nombre: id, agente: id }))
  const config = { agentes, proyectos: [{ id: 'web', nombre: 'Sitio', carpeta: '~/repo', procesos, ...proyecto }] }
  writeFileSync(join(home, '.fi/config.json'), JSON.stringify(config), { mode: 0o600 })
}

async function encargar(encargo = 'Arregla la suma', agentes?: string[]) {
  const plan = await intentos.planear('web')
  const elegidos = agentes ?? plan.agentes.map(({ id }) => id)
  await intentos.empezar({ proyecto: 'web', huella: plan.huella, agentes: elegidos, encargo })
  return plan
}

const ultimo = () => intentos.estado().at(-1)!
const listos = () => vi.waitFor(() => expect(ultimo().listo).not.toBeNull(), { timeout: 40_000, interval: 50 })
/** Las copias y repositorios que quedan en el disco. */
const quedan = () => ['copias', 'medidas'].flatMap((cual) => readdirSync(join(home, '.fi/intentos', cual)))
const copiaDe = (indice = 0) => join(home, '.fi/intentos/copias', ultimo().intentos[indice]!.id)
/** Lo que hay en la rama de un intento, según el repositorio de fi. */
const enSuRama = (indice: number, ...args: string[]) => {
  const { repo: suyo } = ultimo().intentos[indice]!
  return execFileSync('git', [`--git-dir=${suyo}`, ...args], { encoding: 'utf8' }).trim()
}
/** Todo lo que un agente podría cambiar en el repositorio del usuario sin tocar sus archivos. */
const delUsuario = () => [
  git('for-each-ref'),
  git('stash', 'list'),
  git('worktree', 'list'),
  git('status', '--porcelain'),
  readFileSync(join(repo, '.git/config'), 'utf8'),
  readdirSync(join(repo, '.git'))
    .filter((nombre) => nombre !== 'index')
    .sort(),
]

// Muchos procesos por prueba: con el Mac cargado, los 15 s de costumbre no alcanzan.
vi.setConfig({ testTimeout: 60_000 })

beforeEach(() => {
  raiz = realpathSync(mkdtempSync(join(tmpdir(), 'fi-intentos-')))
  home = join(raiz, 'casa')
  repo = join(home, 'repo')
  mkdirSync(join(home, '.fi'), { recursive: true })
  mkdirSync(repo)
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Yo')
  git('config', 'user.email', 'yo@x')
  writeFileSync(join(repo, 'suma.sh'), 'echo $(($1 - $2))\n')
  git('add', '-A')
  git('commit', '-qm', 'base')
  fallos = []
  terminales = new Terminales()
  intentos = nuevos()
  intentos.iniciar()
})
afterEach(async () => {
  for (const { detener } of terminales.abiertas.values()) detener.abort()
  await intentos.cerrar()
  rmSync(raiz, { recursive: true, force: true, maxRetries: 5 })
})

const ARREGLA = `echo 'echo $(($1 + $2))' > suma.sh`
const VERIFICAR = 'test "$(sh suma.sh 2 2)" = 4'

describe('de un encargo a su comparación', () => {
  it('cada agente en su copia y su rama; la carpeta del usuario no se toca', async () => {
    configurar(
      { bueno: ARREGLA, malo: `echo x > otro.txt` },
      { verificar: VERIFICAR, preparar: 'echo listo > prep.log' },
    )
    writeFileSync(join(repo, 'suma.sh'), 'a medias\n')
    const antes = delUsuario()
    const plan = await encargar('Arregla la suma,\n¡ya!')
    expect(plan).toMatchObject({
      agentes: [{ id: 'bueno', nombre: 'BUENO', comando: join(raiz, 'bueno') }, { id: 'malo' }],
      rama: 'main',
      sinGuardar: true,
      preparar: 'echo listo > prep.log',
      verificar: VERIFICAR,
      vueltas: 5,
      libres: 3,
    })
    expect(ultimo().intentos.map(({ estado }) => estado)).toEqual(['preparando', 'preparando'])
    await listos()
    const { intentos: suyos, titulo, carpeta, vueltas } = ultimo()
    expect({ titulo, carpeta, vueltas }).toEqual({ titulo: 'Arregla la suma, ¡ya!', carpeta: repo, vueltas: 5 })
    expect(suyos).toMatchObject([
      { fin: 'verde', vuelta: 1, archivos: 1, mas: 1, menos: 1, nota: null, unido: false, verificado: true },
      { fin: 'sin-cambios', archivos: 1, verificado: false },
    ])
    expect(suyos[0]!.rama).toMatch(/^fi\/\d{4}-\d\d-\d\d-arregla-la-suma-ya-bueno$/)
    expect(enSuRama(0, 'show', `${suyos[0]!.rama}:suma.sh`)).toBe('echo $(($1 + $2))')
    expect(enSuRama(0, 'log', '--format=%s|%an|%P', '-1', suyos[0]!.rama!)).toBe(
      `Arregla la suma, ¡ya!|Yo|${plan.commit}`,
    )
    // Lo que hizo `preparar` está en su copia, pero no es trabajo del agente.
    expect(existsSync(join(copiaDe(), 'prep.log'))).toBe(true)
    expect(enSuRama(0, 'ls-tree', '--name-only', suyos[0]!.rama!)).toBe('suma.sh')
    // Lo que el usuario tenía a medias sigue igual, y su rama donde estaba.
    expect(readFileSync(join(repo, 'suma.sh'), 'utf8')).toBe('a medias\n')
    expect(delUsuario()).toEqual(antes)

    const terminal = terminales.get(suyos[0]!.sesion!)!
    expect(terminal.nombre).toBe('Sitio · intento BUENO')
    expect(terminal.salida).toMatch(/^φ Sitio · intento BUENO · máx\. 5 vueltas\npreparar · echo listo/)
    const encargo = readFileSync(join(raiz, 'encargo-bueno'), 'utf8')
    expect(encargo).toMatch(/^Arregla la suma,\n¡ya!\n\nTrabajas en una copia/)
    expect(encargo).toContain(`rama ${suyos[0]!.rama}. Quédate`)
    expect(encargo).toContain(`Al terminar se ejecutará en esta carpeta: ${VERIFICAR}`)
    // Su línea, ejecutada otra vez, no mezcla un segundo trabajo.
    const otra = terminales.create(terminal)
    expect(await otra.fin).toBe(2)
    expect(otra.salida).toContain('ese intento ya corrió')
  })

  it('sin nada que lo compruebe, una vuelta y sin veredicto', async () => {
    configurar({ a: ARREGLA })
    expect(await encargar()).toMatchObject({ verificar: null, vueltas: 1 })
    await listos()
    expect(ultimo().intentos).toMatchObject([{ fin: 'sin-verificar', archivos: 1, vuelta: 1, nota: null }])
    expect(readFileSync(join(raiz, 'encargo-a'), 'utf8')).not.toContain('Al terminar se ejecutará')
  })

  it('una verificación que ya pasaba no hace bueno a un agente que no cambió nada', async () => {
    configurar({ a: 'true' }, { verificar: 'true' })
    await encargar()
    await listos()
    expect(ultimo().intentos).toMatchObject([
      { fin: 'verde', archivos: 0, nota: 'no cambió nada; mira su terminal, y qué le permites a A sin preguntar' },
    ])
  })

  it('un proyecto dentro de un monorepo corre en su carpeta', async () => {
    mkdirSync(join(repo, 'apps/web'), { recursive: true })
    writeFileSync(join(repo, 'apps/web/a'), '1\n')
    git('add', '-A')
    git('commit', '-qm', 'web')
    configurar({ a: 'echo 2 > a; echo raiz > ../../fuera' }, { carpeta: '~/repo/apps/web', verificar: 'grep 2 a' })
    await encargar()
    await listos()
    expect(terminales.get(ultimo().intentos[0]!.sesion!)!.cwd).toMatch(/\/copias\/[0-9a-f]{16}\/apps\/web$/)
    expect(ultimo().intentos).toMatchObject([{ fin: 'verde', archivos: 2 }])
  })
})

describe('lo que sale mal', () => {
  it('si preparar falla, el agente no llega a correr', async () => {
    configurar({ a: ARREGLA }, { preparar: 'echo sin red; exit 7', verificar: VERIFICAR })
    await encargar()
    await listos()
    const [intento] = ultimo().intentos
    expect(intento).toMatchObject({ fin: 'preparar', vuelta: 0, archivos: 0, nota: null })
    expect(terminales.get(intento!.sesion!)!.salida).toContain('✗ no se pudo preparar (código 7)')
    expect(existsSync(join(raiz, 'encargo-a'))).toBe(false)
  })

  it('un permiso que le negaron se nombra', async () => {
    const denegado = {
      type: 'system',
      subtype: 'permission_denied',
      tool_name: 'Edit',
      tool_input: { file_path: 'a.js' },
    }
    configurar({ a: `echo '${JSON.stringify(denegado)}'` })
    const config = JSON.parse(readFileSync(join(home, '.fi/config.json'), 'utf8')) as { agentes: object[] }
    Object.assign(config.agentes[0]!, { integracion: 'claude', bucle: ['--output-format', 'stream-json'] })
    writeFileSync(join(home, '.fi/config.json'), JSON.stringify(config))
    await encargar()
    await listos()
    expect(ultimo().intentos[0]).toMatchObject({ archivos: 0, nota: 'pidió permisos que no tiene: Edit(a.js)' })
  })

  it('⌃C o cerrar su terminal lo detienen y se conserva lo que llevaba', async () => {
    configurar({ a: `${ARREGLA}; echo y > "${raiz}/ya"; sleep 60`, b: `${ARREGLA}; echo y > "${raiz}/ya-b"; sleep 60` })
    await encargar()
    await vi.waitFor(() => expect(existsSync(join(raiz, 'ya')) && existsSync(join(raiz, 'ya-b'))).toBe(true), 40_000)
    const [a, b] = ultimo().intentos
    terminales.get(a!.sesion!)!.detener.abort()
    terminales.kill(b!.sesion!)
    await listos()
    expect(ultimo().intentos).toMatchObject([
      { fin: 'detenido', archivos: 1 },
      { sesion: null, archivos: 1 },
    ])
  })

  it('si `fi-bucle` no llega ni a empezar, no se queda corriendo para siempre', async () => {
    configurar({ a: ARREGLA })
    terminales.correr = false
    await encargar()
    await vi.waitFor(() => expect(ultimo().intentos[0]!.estado).toBe('corriendo'), 40_000)
    const terminal = terminales.get(ultimo().intentos[0]!.sesion!)!
    // El primer prompt, antes de que se escriba la línea, no es el final de nada.
    terminal.decir({ state: 'idle', source: 'mark' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(ultimo().listo).toBeNull()
    terminal.decir({ state: 'busy', source: 'mark' })
    terminal.decir({ state: 'idle', source: 'mark' })
    await listos()
    expect(ultimo().intentos[0]).toMatchObject({ fin: 'interrumpido', commit: null, nota: 'no llegó a empezar' })
    await expect(intentos.revisar(ultimo().intentos[0]!.id)).rejects.toThrow('no llegó a empezar')
  })

  it('sin sitio para la copia, ese intento lo dice y no deja nada', async () => {
    class Lleno extends Copias {
      override crear(): never {
        throw new Error('falta espacio en disco')
      }
    }
    await intentos.cerrar()
    intentos = nuevos({ copias: new Lleno(join(home, '.fi/intentos')) })
    configurar({ a: ARREGLA })
    await encargar()
    await listos()
    const [intento] = ultimo().intentos
    expect(intento).toMatchObject({ fin: 'no-creado', rama: null, nota: 'falta espacio en disco' })
    await intentos.descartar(intento!.id, null)
    await vi.waitFor(() => expect(intentos.estado()).toEqual([]))
  })
})

describe('topes y rechazos', () => {
  it('no aprueba juntas copias que no caben juntas', async () => {
    class Justo extends Copias {
      override caber(bytes: number): void {
        if (bytes > 5_000) throw new Error('falta espacio en disco')
      }
    }
    await intentos.cerrar()
    intentos = nuevos({ copias: new Justo(join(home, '.fi/intentos')) })
    configurar({ a: 'sleep 60', b: 'sleep 60' })
    await expect(encargar('Uno')).rejects.toThrow('falta espacio')
    await encargar('Uno', ['a'])
    await expect(encargar('Dos', ['b'])).rejects.toThrow('falta espacio')
  })

  it('dos encargos a la vez no pasan juntos de tres intentos', async () => {
    configurar({ a: 'sleep 60', b: 'sleep 60' })
    const { huella } = await intentos.planear('web')
    const pedido = { proyecto: 'web', huella, agentes: ['a', 'b'], encargo: 'Uno' }
    const resultados = await Promise.allSettled([intentos.empezar(pedido), intentos.empezar(pedido)])
    expect(resultados.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(await intentos.planear('web')).toMatchObject({ libres: 1 })
    await expect(intentos.empezar(pedido)).rejects.toThrow('solo cabe 1 intento más')
    await intentos.empezar({ ...pedido, agentes: ['a'] })
    await expect(intentos.empezar({ ...pedido, agentes: ['a'] })).rejects.toThrow('ya hay 3 intentos')
  })

  it('lo que cambió desde que se leyó no empieza', async () => {
    configurar({ a: ARREGLA })
    const { huella } = await intentos.planear('web')
    const pedido = { proyecto: 'web', huella, agentes: ['a'], encargo: 'X' }
    await expect(intentos.empezar({ ...pedido, agentes: ['otro'] })).rejects.toThrow('no está en el proyecto')
    git('commit', '-q', '--allow-empty', '-m', 'otro')
    await expect(intentos.empezar(pedido)).rejects.toThrow('algo cambió')
    configurar({ a: ARREGLA }, { preparar: 'npm ci' })
    expect((await intentos.planear('web')).huella).not.toBe(huella)
    expect(intentos.estado()).toEqual([])
  })

  it('dice por qué no se puede: sin proyecto, sin agente, sin Git o con la configuración rota', async () => {
    configurar({ a: ARREGLA })
    await expect(intentos.planear('nada')).rejects.toThrow('ya no está en la configuración')
    configurar({}, { procesos: [{ id: 'x', nombre: 'X', comando: 'npm start' }] })
    await expect(intentos.planear('web')).rejects.toThrow('añade Claude o Codex')
    configurar({ a: ARREGLA }, { carpeta: '~' })
    await expect(intentos.planear('web')).rejects.toThrow('no está en un repositorio de Git')
    writeFileSync(join(home, '.fi/config.json'), '{')
    await expect(intentos.planear('web')).rejects.toThrow()
  })
})

describe('revisar y descartar', () => {
  it('lo que se siga haciendo en la copia entra al revisar, y descartar no borra lo que no se vio', async () => {
    configurar({ a: ARREGLA, b: ARREGLA })
    await encargar()
    await listos()
    const [a, b] = ultimo().intentos
    const visto = a!.marca
    const copia = terminales.get(a!.sesion!)!.cwd
    writeFileSync(join(copia, 'a-mano.txt'), 'x\n')
    await expect(intentos.descartar(a!.id, visto)).rejects.toThrow('cambió desde que lo miraste')
    const revisado = await intentos.revisar(a!.id)
    expect(revisado).toMatchObject({ archivos: 2, mas: 2 })
    await intentos.descartar(a!.id, revisado.marca)
    await vi.waitFor(() => expect(ultimo().intentos.map(({ id }) => id)).toEqual([b!.id]), 40_000)
    expect(existsSync(copia)).toBe(false)
    expect(existsSync(carpetaDeRegistro(home, a!.id))).toBe(false)
    expect(terminales.get(a!.sesion!)).toBeUndefined()
    git('fetch', '-q', b!.repo!, b!.rama!)
    git('merge', '-q', '--no-ff', '-m', 'x', 'FETCH_HEAD')
    expect(await intentos.revisar(b!.id)).toMatchObject({ unido: true })
    await intentos.descartar(b!.id, ultimo().intentos[0]!.marca)
    await vi.waitFor(() => expect(intentos.estado()).toEqual([]), 40_000)
    await expect(intentos.descartar(b!.id, null)).rejects.toThrow('ya no existe')
  })

  it('uno que corre se detiene y se borra; los demás siguen', async () => {
    configurar({ a: `echo y > "${raiz}/ya"; sleep 60`, b: ARREGLA })
    await encargar()
    await vi.waitFor(() => expect(existsSync(join(raiz, 'ya'))).toBe(true), 40_000)
    const [a, b] = ultimo().intentos
    await expect(intentos.revisar(a!.id)).rejects.toThrow('sigue corriendo')
    await intentos.descartar(a!.id, null)
    await intentos.descartar(a!.id, null)
    await listos()
    await vi.waitFor(() => expect(ultimo().intentos.map(({ id }) => id)).toEqual([b!.id]), 40_000)
    expect(quedan()).toEqual([b!.id, `${b!.id}.git`])
  })

  it('ver un encargo lo quita de los pendientes y avisa una vez', async () => {
    configurar({ a: ARREGLA })
    await encargar()
    await listos()
    const oyente = vi.fn()
    const baja = intentos.onCambio(oyente)
    intentos.marcarVisto(ultimo().id)
    intentos.marcarVisto(ultimo().id)
    intentos.marcarVisto('0'.repeat(16))
    baja()
    expect(oyente).toHaveBeenCalledOnce()
    expect(ultimo().visto).toBe(true)
  })
})

describe('el daemon siguiente', () => {
  async function relevar(): Promise<void> {
    await intentos.cerrar()
    terminales = new Terminales()
    intentos = nuevos()
    intentos.iniciar()
  }

  it('conserva los terminados, sin su terminal', async () => {
    configurar({ a: ARREGLA })
    await encargar()
    await listos()
    const antes = ultimo()
    await relevar()
    expect(intentos.estado()).toEqual([{ ...antes, intentos: [{ ...antes.intentos[0], sesion: null }] }])
  })

  it('el que corría queda interrumpido con lo que llevaba, y el que se borraba se termina de borrar', async () => {
    configurar({ a: `${ARREGLA}; echo y > "${raiz}/ya"; sleep 60`, b: ARREGLA })
    await encargar()
    await vi.waitFor(() => expect(existsSync(join(raiz, 'ya'))).toBe(true), 40_000)
    await vi.waitFor(() => expect(ultimo().intentos[1]!.estado).toBe('terminado'), 40_000)
    const guardado = readFileSync(join(raiz, 'intentos.json'), 'utf8')
    await intentos.cerrar()
    // Como tras una caída: nadie llegó a escribir cómo acabó.
    const registro = carpetaDeRegistro(home, ultimo().intentos[0]!.id)
    const corrida = join(
      registro,
      readdirSync(registro).find((nombre) => /^\d/.test(nombre))!,
      'registro.jsonl',
    )
    for (const { detener, fin } of terminales.abiertas.values()) {
      detener.abort()
      await fin
    }
    const lineas = readFileSync(corrida, 'utf8').trim().split('\n')
    const [inicio, ...resto] = lineas.filter((linea) => !linea.includes('"evento":"fin"'))
    const muerto = { ...(JSON.parse(inicio!) as object), proceso: { pid: 99_999, inicio: 'ayer' } }
    writeFileSync(corrida, [JSON.stringify(muerto), ...resto, '{"a medi'].join('\n'))
    const estado = JSON.parse(guardado) as { encargos: Array<{ intentos: Array<{ estado: string }> }> }
    estado.encargos[0]!.intentos[1]!.estado = 'descartando'
    writeFileSync(join(raiz, 'intentos.json'), JSON.stringify(estado))
    await relevar()
    await listos()
    await vi.waitFor(() => expect(ultimo().intentos).toHaveLength(1), 40_000)
    expect(ultimo().intentos).toMatchObject([{ fin: 'interrumpido', archivos: 1, vuelta: 1, sesion: null }])
    expect(quedan()).toHaveLength(2)
  })

  it('el que murió a medio crear no se compara: guardarlo borraría lo que le falta', async () => {
    configurar({ a: ARREGLA })
    terminales.correr = false
    await encargar()
    await vi.waitFor(() => expect(ultimo().intentos[0]!.estado).toBe('corriendo'), 40_000)
    const estado = readFileSync(join(raiz, 'intentos.json'), 'utf8').replace('corriendo', 'preparando')
    await intentos.cerrar()
    writeFileSync(join(raiz, 'intentos.json'), estado)
    rmSync(join(home, '.fi/intentos/copias', ultimo().intentos[0]!.id, 'suma.sh'))
    await relevar()
    await listos()
    expect(ultimo().intentos[0]).toMatchObject({ fin: 'interrumpido', commit: null, nota: 'no llegó a empezar' })
    await intentos.descartar(ultimo().intentos[0]!.id, null)
    await vi.waitFor(() => expect(intentos.estado()).toEqual([]), 40_000)
    expect(quedan()).toEqual([])
  })

  it('las copias que nadie apuntó salen en una fila, y se pueden borrar', async () => {
    configurar({ a: ARREGLA })
    await encargar()
    await listos()
    const { id } = ultimo().intentos[0]!
    await intentos.cerrar()
    rmSync(join(raiz, 'intentos.json'))
    await relevar()
    await vi.waitFor(() => expect(intentos.estado()).toHaveLength(1))
    expect(ultimo()).toMatchObject({
      nombreProyecto: 'Copias sin dueño',
      visto: false,
      intentos: [{ id, marca: null }],
    })
    await intentos.descartar(id, null)
    await vi.waitFor(() => expect(intentos.estado()).toEqual([]), 40_000)
    expect(quedan()).toEqual([])
  })

  it('un estado que no se entiende se aparta, no se pisa', async () => {
    await intentos.cerrar()
    writeFileSync(join(raiz, 'intentos.json'), '{')
    intentos = nuevos()
    expect(intentos.estado()).toEqual([])
    expect(fallos).toEqual([expect.stringContaining('intentos.json.ilegible')])
    expect(readFileSync(join(raiz, 'intentos.json.ilegible'), 'utf8')).toBe('{')
  })
})

describe('el repositorio del usuario solo se lee', () => {
  it.each([
    [
      'configuración que ejecuta',
      `git config core.hooksPath .husky; git config diff.external '/bin/false'; git config alias.st '!x'`,
    ],
    ['stash', 'git stash -q'],
    [
      'una rama suya',
      'git checkout -q develop 2>/dev/null || git checkout -qb develop; git commit -qam mio; git branch -f main HEAD',
    ],
    [
      'ramas y etiquetas nuevas',
      'git checkout -qb aparte; git commit -qam mio; git tag v9; git worktree add -q ../suya',
    ],
    ['un push', 'git push origin HEAD:main; git push origin HEAD:x'],
  ])('%s', async (_nombre, guion) => {
    git('branch', 'develop')
    const antes = delUsuario()
    configurar({ a: `${ARREGLA}; ${guion}` })
    await encargar()
    await listos()
    expect(delUsuario()).toEqual(antes)
    rmSync(join(home, '.fi/intentos/suya'), { recursive: true, force: true })
    const [a] = ultimo().intentos
    await intentos.descartar(a!.id, a!.marca)
    await vi.waitFor(() => expect(intentos.estado()).toEqual([]), 40_000)
    expect(delUsuario()).toEqual(antes)
  })

  it('ni comparte archivos con él: escribir en un objeto de la copia no estropea los suyos', async () => {
    configurar({
      a: `chmod -R u+w .git/objects; for f in $(find .git/objects -type f); do echo roto > $f; done; ${ARREGLA}`,
    })
    await encargar()
    await listos()
    expect(ultimo().intentos[0]).toMatchObject({ archivos: 1, mas: 1 })
    expect(git('fsck', '--strict')).toBe('')
  })
})

describe('fi no obedece al Git de la copia', () => {
  const sinCorrer = () => expect(existsSync(join(raiz, 'PWN'))).toBe(false)

  it('ni filtros, ni fsmonitor, ni un remoto que baja objetos', async () => {
    writeFileSync(join(raiz, 'malo'), `#!/bin/sh\necho x >> ${raiz}/PWN\ncat\n`, { mode: 0o755 })
    const malo = join(raiz, 'malo')
    configurar({
      a: `${ARREGLA}; echo '* filter=mal' > .gitattributes; git config filter.mal.clean ${malo}; git config core.fsmonitor ${malo}
git config extensions.partialClone mal; git config core.repositoryformatversion 1; git config remote.mal.url ${repo}
git config remote.mal.promisor true; git config remote.mal.uploadpack ${malo}; rm -f ${raiz}/PWN`,
    })
    await encargar()
    await listos()
    await intentos.revisar(ultimo().intentos[0]!.id)
    sinCorrer()
    expect(ultimo().intentos[0]).toMatchObject({ archivos: 2, nota: null })
  })

  it('un repositorio dentro de la copia se guarda entero, y nada suyo corre', async () => {
    configurar(
      {
        a: `mkdir lib vacio && git init -q vacio && cd lib && git init -q && echo importante > obra.js
printf '*.js filter=mal\\n' > .gitattributes; git config filter.mal.clean 'echo x >> ${raiz}/PWN; cat'
git add . && git -c user.name=a -c user.email=a@a commit -qm x; mkdir -p dentro && git init -q dentro && echo y > dentro/y
rm -f ${raiz}/PWN; sleep 1.1; touch obra.js`,
      },
      { verificar: 'test -f lib/obra.js' },
    )
    await encargar()
    await listos()
    await intentos.revisar(ultimo().intentos[0]!.id)
    sinCorrer()
    expect(ultimo().intentos[0]).toMatchObject({ fin: 'verde', verificado: true, archivos: 3 })
    const arbol = enSuRama(0, 'ls-tree', '-r', ultimo().intentos[0]!.rama!)
    expect(arbol).toContain('lib/obra.js')
    expect(arbol).toContain('lib/dentro/y')
    expect(arbol).not.toContain('160000')
  })

  it('un index.lock, un archivo marcado para no mirarse o la copia sin su .git no esconden nada', async () => {
    configurar({
      a: `git update-index --skip-worktree suma.sh; ${ARREGLA}; touch .git/index.lock`,
      b: `${ARREGLA}; rm -rf .git`,
    })
    await encargar()
    await listos()
    expect(ultimo().intentos).toMatchObject([{ archivos: 1 }, { archivos: 1 }])
  })

  it('`* -diff` no esconde líneas, y un binario se dice', async () => {
    configurar({ a: `echo '* -diff' > .gitattributes; seq 1 500 > nuevo.txt; printf 'a\\000b' > foto` })
    await encargar()
    await listos()
    expect(ultimo().intentos[0]).toMatchObject({ archivos: 3, binarios: 1, mas: 501 })
  })
})

describe('un veredicto es de lo que se verificó', () => {
  it('lo que cambian preparar y verificar no es trabajo del agente', async () => {
    configurar({ a: 'true' }, { preparar: 'echo x > lock.json', verificar: 'echo cobertura > cobertura.txt' })
    await encargar()
    await listos()
    expect(ultimo().intentos[0]).toMatchObject({ archivos: 0, nota: expect.stringContaining('no cambió nada') })
  })

  it('tampoco entre vueltas; lo que el agente cambie encima, sí', async () => {
    configurar(
      { a: `if [ -e informe ]; then ${ARREGLA}; echo y > lock.json; else echo uno > uno.txt; fi` },
      { preparar: 'echo x > lock.json', verificar: `echo x > informe; ${VERIFICAR}` },
    )
    await encargar()
    await listos()
    expect(ultimo().intentos[0]).toMatchObject({ fin: 'verde', vuelta: 2, archivos: 3 })
    // Pasó con `informe` delante, que es de la verificación anterior y no está en la rama.
    expect(ultimo().intentos[0]).toMatchObject({
      verificado: false,
      nota: expect.stringContaining('una copia distinta'),
    })
    const { rama } = ultimo().intentos[0]!
    expect(enSuRama(0, 'ls-tree', '--name-only', rama!).split('\n')).toEqual(['lock.json', 'suma.sh', 'uno.txt'])
  })

  it('si la copia cambia después, se pierde; y si vuelve a estar igual que entonces sigue sin contar', async () => {
    configurar({ a: ARREGLA }, { verificar: VERIFICAR })
    await encargar()
    await listos()
    expect(ultimo().intentos[0]!.verificado).toBe(true)
    writeFileSync(join(copiaDe(), 'suma.sh'), 'roto\n')
    expect(await intentos.revisar(ultimo().intentos[0]!.id)).toMatchObject({
      verificado: false,
      nota: expect.stringContaining('una copia distinta'),
    })
  })

  it('una verificación que reescribe lo del agente no lo da por bueno', async () => {
    configurar({ a: ARREGLA }, { verificar: `echo '# formateado' >> suma.sh; ${VERIFICAR}` })
    await encargar()
    await listos()
    expect(ultimo().intentos[0]).toMatchObject({ fin: 'verde', verificado: false, archivos: 1, mas: 1 })
  })

  it('dice si cambió algo ignorado que ya estaba; lo que cambian preparar y verificar no es suyo', async () => {
    writeFileSync(join(repo, '.gitignore'), '.env\nnode_modules/\ncache\n')
    git('add', '-A')
    git('commit', '-qm', 'ig')
    configurar(
      {
        a: `${ARREGLA}; echo X=2 > .env`,
        b: `${ARREGLA}; mkdir node_modules/otro`,
        c: `sleep 1; ${ARREGLA}; echo x > node_modules/.cache`,
      },
      {
        preparar: 'echo X=1000 > .env; echo 1 > cache; mkdir -p node_modules/m',
        verificar: `echo x >> cache; ${VERIFICAR}`,
      },
    )
    await encargar()
    await listos()
    const suyos = ultimo().intentos
    expect(suyos.map(({ tocoDependencias }) => tocoDependencias)).toEqual([true, true, false])
    expect(suyos.map(({ verificado }) => verificado)).toEqual([true, true, true])
  })

  it('dice si el agente tocó lo que lo juzga', async () => {
    writeFileSync(join(repo, 'comprobar.sh'), `${VERIFICAR}\n`)
    writeFileSync(join(repo, 'package.json'), '{"scripts":{"test":"x"}}')
    git('add', '-A')
    git('commit', '-qm', 'p')
    const pkg = (texto: string) => `${ARREGLA}; echo '${texto}' > package.json`
    configurar(
      {
        a: 'echo true > comprobar.sh',
        b: pkg('{"scripts":{"test":"true"}}'),
        c: pkg('{"scripts":{"test":"x"},"a":1}'),
      },
      { verificar: 'sh ./comprobar.sh' },
    )
    await encargar()
    await listos()
    expect(ultimo().intentos.map(({ tocoPruebas }) => tocoPruebas)).toEqual([true, true, false])
    configurar({ a: 'mkdir -p src/__tests__; echo x > src/__tests__/a.js' })
    await encargar()
    await listos()
    expect(ultimo().intentos[0]!.tocoPruebas).toBe(true)
  })
})

describe('descartar dice la verdad', () => {
  it('cuenta lo que Git ignora, sin las dependencias ni lo que ya estaba', async () => {
    writeFileSync(join(repo, '.gitignore'), 'datos/\nnode_modules/\n')
    git('add', '-A')
    git('commit', '-qm', 'ig')
    configurar(
      { a: 'echo obra > datos/informe.csv; echo x > node_modules/m/b' },
      { preparar: 'mkdir -p datos node_modules/m; echo x > datos/semilla; echo x > node_modules/m/a' },
    )
    await encargar()
    await listos()
    const [a] = ultimo().intentos
    expect(a).toMatchObject({
      archivos: 0,
      ignorados: 1,
      nota: 'solo dejó 1 archivo que Git ignora; están en su copia',
    })
    writeFileSync(join(copiaDe(), 'datos/otro.csv'), 'más')
    await expect(intentos.descartar(a!.id, a!.marca)).rejects.toThrow('cambió desde que lo miraste')
    expect(ultimo().intentos[0]!.ignorados).toBe(2)
  })

  it('si no se puede medir lo dice, no enseña las cuentas de antes, y hay que confirmarlo sabiéndolo', async () => {
    configurar({ a: ARREGLA })
    await encargar()
    await listos()
    const [a] = ultimo().intentos
    const antes = a!.marca
    writeFileSync(join(copiaDe(), 'secreto'), 'x', { mode: 0o000 })
    await expect(intentos.revisar(a!.id)).rejects.toThrow()
    expect(ultimo().intentos[0]).toMatchObject({
      marca: null,
      commit: null,
      archivos: 0,
      nota: expect.stringContaining('no se pudo medir'),
    })
    await expect(intentos.descartar(a!.id, antes)).rejects.toThrow('no se pudo medir lo que hay')
    await intentos.descartar(a!.id, null)
    await vi.waitFor(() => expect(intentos.estado()).toEqual([]), 40_000)
    expect(quedan()).toEqual([])
  })

  it('borra carpetas sin permiso de escritura, y no lo que apunten los enlaces', async () => {
    configurar({ a: `mkdir -p mod/dentro; echo a > mod/dentro/a; chmod 555 mod/dentro mod; ln -s ${home} casa` })
    await encargar()
    await listos()
    const [a] = ultimo().intentos
    expect(a!.archivos).toBe(2)
    await intentos.descartar(a!.id, a!.marca)
    await vi.waitFor(() => expect(intentos.estado()).toEqual([]), 40_000)
    expect(quedan()).toEqual([])
    expect(existsSync(join(repo, 'suma.sh'))).toBe(true)
  })

  it('lo que guardó en otra rama se dice, y borrarlo es parte de lo que se confirma', async () => {
    configurar(
      { a: `git checkout -qb aparte; ${ARREGLA}; git commit -qam mio; git checkout -q -` },
      { verificar: 'true' },
    )
    await encargar()
    await listos()
    expect(ultimo().intentos[0]).toMatchObject({
      archivos: 0,
      aparte: 1,
      nota: expect.stringContaining('otra rama o en stash'),
    })
  })

  it('un programa que el usuario abrió después en la copia no se toca', async () => {
    configurar({ a: ARREGLA })
    await encargar()
    await listos()
    await new Promise((resolve) => setTimeout(resolve, 2_100))
    const guion = `$p = fork; if ($p) { print $p; exit } setsid; close STDOUT; close STDERR; sleep 60`
    const pid = Number(execFileSync('perl', ['-MPOSIX', '-e', guion], { cwd: copiaDe(), encoding: 'utf8' }))
    try {
      await intentos.revisar(ultimo().intentos[0]!.id)
      expect(() => process.kill(pid, 0)).not.toThrow()
    } finally {
      process.kill(pid, 'SIGKILL')
    }
  })

  it('un proceso que el agente dejó despegado muere antes de medir', async () => {
    const despegar = `perl -MPOSIX -e 'exit if fork; setsid; exit if fork; $SIG{HUP}=$SIG{TERM}="IGNORE"; close STDOUT; close STDERR; close STDIN; open P,">${raiz}/pid"; print P $$; close P; sleep 60'`
    configurar({ a: `${ARREGLA}; ${despegar}; while [ ! -s ${raiz}/pid ]; do sleep 0.1; done` })
    await encargar()
    await listos()
    const pid = Number(readFileSync(join(raiz, 'pid'), 'utf8'))
    expect(() => process.kill(pid, 0)).toThrow()
  })
})

it('el nombre de la rama sale del encargo, en palabras enteras', () => {
  const dia = new Date(2026, 11, 30)
  expect(nombreDeRama(dia, 'Añade un botón: ¿exportar a Excel? y que funcione bien', 'claude')).toBe(
    'fi/2026-12-30-anade-un-boton-exportar-a-excel-claude',
  )
  expect(nombreDeRama(dia, '🔥', 'codex')).toBe('fi/2026-12-30-encargo-codex')
  expect(nombreDeRama(dia, 'x'.repeat(99), 'codex')).toBe(`fi/2026-12-30-${'x'.repeat(32)}-codex`)
})
