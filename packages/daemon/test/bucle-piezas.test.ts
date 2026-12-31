import { execFileSync } from 'node:child_process'
import {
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
import { basename, join } from 'node:path'
import { modoBucle, type AgenteConfig, type IntegracionAgente } from '@estacion/protocol/proyectos'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  BANDERAS_DE_PERMISOS,
  banderasDePermisos,
  comandoVisible,
  LectorClaude,
  pareceCuota,
} from '../src/bucle/agente.js'
import { huella, raizGit } from '../src/bucle/huella.js'
import { MAX_LOG, Registro } from '../src/bucle/registro.js'
import { Cola, duracion, sanear } from '../src/bucle/texto.js'

let carpeta: string
beforeEach(() => {
  carpeta = realpathSync(mkdtempSync(join(tmpdir(), 'fi-piezas-')))
})
afterEach(() => rmSync(carpeta, { recursive: true, force: true }))

describe('permisos', () => {
  const agente = (integracion: IntegracionAgente): AgenteConfig => ({
    id: 'x',
    nombre: 'X',
    comando: 'x',
    argumentos: ['auto'],
    flagModelo: null,
    modelos: [],
    integracion,
    bucle: integracion === 'ninguna' ? ['-c', 'cat'] : null,
  })

  it.each(['claude', 'codex', 'grok', 'ninguna'] as const)(
    'fi no añade ninguna bandera de permisos: %s',
    (integracion) => {
      const elegido = agente(integracion)
      expect(banderasDePermisos([...elegido.argumentos, ...modoBucle(elegido)!])).toEqual([])
    },
  )

  it('reconoce cada bandera, sola o con valor', () => {
    expect(banderasDePermisos(BANDERAS_DE_PERMISOS)).toEqual(BANDERAS_DE_PERMISOS)
    // Las de Grok Build, con sus alias.
    const deGrok = ['--always-approve', '--allow', '--allowedTools', '--trust', '--trust-folder']
    expect(banderasDePermisos(['-p', ...deGrok, '--deny'])).toEqual(expect.arrayContaining(deGrok))
    expect(banderasDePermisos(['--allow=Bash', '--deny=Bash'])).toEqual(['--allow'])
    expect(banderasDePermisos(['--sandbox=read-only', '--sandboxed'])).toEqual(['--sandbox'])
  })

  it('el comando visible omite el formato, no lo demás', () => {
    expect(comandoVisible(agente('claude'), modoBucle(agente('claude'))!)).toBe('x auto -p')
    expect(comandoVisible(agente('codex'), modoBucle(agente('codex'))!)).toBe('x auto exec -')
  })
})

describe('LectorClaude', () => {
  function leer(...trozos: string[]) {
    let visto = ''
    const lector = new LectorClaude('/repo', (texto) => (visto += texto))
    for (const trozo of trozos) lector.recibir(trozo)
    lector.terminar()
    return { lector, visto }
  }
  const asistente = (...content: unknown[]) => JSON.stringify({ type: 'assistant', message: { content } })

  it('muestra texto y una línea por herramienta, aunque el JSON llegue partido', () => {
    const entrada = `${asistente(
      { type: 'thinking', thinking: 'oculto' },
      { type: 'text', text: 'Reviso.\nLuego sigo.' },
      { type: 'tool_use', id: 'a', name: 'Edit', input: { file_path: '/repo/src/a.ts' } },
      { type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'pnpm test\n  --run', description: 'x' } },
      { type: 'tool_use', id: 'c', name: 'TodoWrite', input: { todos: [] } },
    )}\n${JSON.stringify({ type: 'user', message: { content: 'resultado' } })}`
    const esperado = '  Reviso.\n  Luego sigo.\n  · Edit: src/a.ts\n  · Bash: pnpm test --run\n  · TodoWrite\n'
    expect(leer(...entrada.match(/[^]{1,7}/g)!).visto).toBe(esperado)
  })

  it('quita secuencias de escape de textos y nombres', () => {
    const { visto } = leer(
      asistente(
        { type: 'text', text: '\x1b]0;título\x07hola\x1b[2J\x9b1m' },
        { type: 'tool_use', id: 'a', name: 'Ba\x1b[31msh', input: { command: 'x\x1b]52;c;eA==\x07y' } },
      ),
    )
    expect(visto).not.toMatch(/(?!\n)\p{Cc}/u)
    expect(visto).toContain('hola')
    expect(visto).toContain('· Bash: xy')
  })

  it('un permission_denied suelto toma los argumentos de su llamada y no se repite con el result', () => {
    const denegado = { tool_use_id: 'a', tool_name: 'Bash' }
    const { lector } = leer(
      `${asistente({ type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'pnpm test' } })}\n`,
      `${JSON.stringify({ type: 'system', subtype: 'permission_denied', ...denegado })}\n`,
      `${JSON.stringify({ type: 'system', subtype: 'permission_denied', tool_use_id: 'z', tool_name: 'WebFetch' })}\n`,
      JSON.stringify({
        type: 'result',
        permission_denials: [{ ...denegado, tool_input: { command: 'pnpm test' } }],
      }),
    )
    expect(lector.denegados).toEqual(['Bash(pnpm test)', 'WebFetch'])
  })

  it('manda el último result: el lanzador pudo cambiar de cuenta', () => {
    const { lector, visto } = leer(
      '[cca auto] cuenta: 2\n',
      `${asistente({ type: 'text', text: 'Límite' })}\n`,
      `${JSON.stringify({ type: 'result', is_error: true, result: 'Límite', errors: ['otro'] })}\n`,
      JSON.stringify({ type: 'result', is_error: false }),
    )
    expect(lector.esError).toBe(false)
    expect(visto).toBe('  [cca auto] cuenta: 2\n  Límite\n  otro\n')
  })

  it('tolera JSON que no es un objeto', () => {
    expect(leer('null\n42\n', '{"type":"assistant"}').visto).toBe('')
  })
})

describe('huella', () => {
  const git = (...argumentos: string[]) =>
    execFileSync('git', ['-C', carpeta, '-c', 'user.name=x', '-c', 'user.email=x@x', ...argumentos], {
      stdio: 'ignore',
    })
  const escribir = (nombre: string, texto: string) => writeFileSync(join(carpeta, nombre), texto)

  it('fuera de Git no hay raíz ni huella', async () => {
    expect(await raizGit(carpeta)).toBeNull()
    expect(await huella(carpeta)).toBeNull()
  })

  it('cambia con cada clase de cambio y solo entonces, también antes del primer commit', async () => {
    git('init')
    mkdirSync(join(carpeta, 'sub'))
    expect(await raizGit(join(carpeta, 'sub'))).toBe(carpeta)
    const pasos: Array<() => void> = [
      () => {},
      () => escribir('a', '1'),
      () => escribir('a', '2'),
      () => git('add', 'a'),
      () => escribir('a', '3'),
      () => git('commit', '-am', 'x'),
      () => escribir('a', '4'),
      () => escribir('a', '5'),
      () => escribir('nuevo', '1'),
      () => escribir('nuevo', '2'),
      () => git('commit', '--allow-empty', '-m', 'y'),
    ]
    const vistas = new Set<string | null>()
    for (const paso of pasos) {
      paso()
      const actual = await huella(carpeta)
      expect(await huella(carpeta)).toBe(actual)
      vistas.add(actual)
    }
    expect(vistas.has(null)).toBe(false)
    expect(vistas.size).toBe(pasos.length)
  })

  it('ve lo que cambia dentro de un submódulo y de un repo anidado', async () => {
    git('init')
    for (const nombre of ['anidado', 'modulo']) {
      execFileSync('git', ['init', join(carpeta, nombre)], { stdio: 'ignore' })
      git('-C', nombre, 'commit', '--allow-empty', '-m', 'x')
    }
    git('add', 'modulo')
    git('commit', '-m', 'x')
    // Un submódulo sin inicializar es una carpeta vacía: no hay repo en el que entrar.
    git('update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},vacio`)
    mkdirSync(join(carpeta, 'vacio'))
    const vistas = new Set([await huella(carpeta)])
    for (const nombre of ['anidado/a', 'modulo/a']) {
      for (const texto of ['1', '2']) {
        escribir(nombre, texto)
        vistas.add(await huella(carpeta))
      }
    }
    git('-C', 'anidado', 'commit', '--allow-empty', '-m', 'y')
    vistas.add(await huella(carpeta))
    expect(vistas.has(null)).toBe(false)
    expect(vistas.size).toBe(6)
  })

  it('no ejecuta lo que diga la configuración de un submódulo o un repo anidado', async () => {
    git('init')
    for (const nombre of ['anidado', 'modulo']) {
      execFileSync('git', ['init', join(carpeta, nombre)], { stdio: 'ignore' })
      git('-C', nombre, 'commit', '--allow-empty', '-m', 'x')
    }
    git('add', 'modulo')
    git('commit', '-m', 'x')
    const testigo = join(carpeta, '..', `${basename(carpeta)}-testigo`)
    for (const nombre of ['anidado', 'modulo']) {
      git('-C', nombre, 'config', 'core.fsmonitor', `touch '${testigo}'; false`)
      git('-C', nombre, 'config', 'filter.x.clean', `touch '${testigo}'; cat`)
      escribir(`${nombre}/.gitattributes`, '* filter=x')
      escribir(`${nombre}/a`, '1')
    }
    expect(await huella(carpeta)).not.toBeNull()
    expect(existsSync(testigo)).toBe(false)
  })

  it('reescribir un archivo sin seguimiento con lo mismo no es un cambio', async () => {
    git('init')
    git('commit', '--allow-empty', '-m', 'x')
    escribir('informe', 'igual')
    const antes = await huella(carpeta)
    await new Promise((resolve) => setTimeout(resolve, 15))
    escribir('informe', 'igual')
    expect(await huella(carpeta)).toBe(antes)
  })
})

describe('Registro', () => {
  const nunca = (motivo: string) => {
    throw new Error(motivo)
  }

  it('conserva las 20 corridas más recientes y no toca nada más', () => {
    mkdirSync(join(carpeta, 'mis-notas'))
    for (let dia = 1; dia <= 25; dia++) {
      mkdirSync(join(carpeta, `2026-01-${String(dia).padStart(2, '0')}T10-00-00`))
    }
    new Registro(carpeta, new Date(2026, 1, 3, 4, 5, 6), 'x', nunca)
    const quedan = readdirSync(carpeta).sort()
    expect(quedan).toHaveLength(21)
    expect(quedan[0]).toBe('2026-01-07T10-00-00')
    expect(quedan.slice(-2)).toEqual(['2026-02-03T04-05-06', 'mis-notas'])
  })

  it('dos corridas en el mismo segundo no comparten carpeta', () => {
    const ahora = new Date()
    const [a, b] = [1, 2].map(() => new Registro(carpeta, ahora, 'x', nunca).carpeta)
    expect(b).toBe(`${a}-2`)
  })

  it('corta un log al pasar de 5 MiB y lo dice una vez', () => {
    const registro = new Registro(carpeta, new Date(), 'x', nunca)
    const log = registro.log('l')
    for (let i = 0; i < 7; i++) log.escribir(Buffer.alloc(1024 * 1024, 'a'))
    log.cerrar()
    const escrito = readFileSync(join(registro.carpeta, 'l'), 'utf8')
    expect(escrito.slice(MAX_LOG)).toBe('\n[registro cortado: la salida pasó de 5 MiB]\n')
  })

  it('si deja de poder escribir, avisa una vez y sigue', () => {
    const avisos: string[] = []
    const registro = new Registro(carpeta, new Date(), 'x', (motivo) => avisos.push(motivo))
    rmSync(registro.carpeta, { recursive: true })
    registro.evento('vuelta')
    const log = registro.log('l')
    log.escribir(Buffer.from('x'))
    log.cerrar()
    expect(avisos).toHaveLength(1)
  })
})

describe('texto', () => {
  it('Cola guarda solo el final: líneas, bytes y barras de progreso', () => {
    const cola = new Cola()
    for (let i = 0; i < 40_000; i++) cola.agregar(Buffer.from(`línea ${i}\r\n`))
    cola.agregar(Buffer.from('10%\r50%\r\x1b[32m100%\x1b[0m\n\n'))
    expect(cola.ultimas(3, 1_000)).toBe('línea 39998\nlínea 39999\n100%')
    // El corte por bytes cae en mitad de la «í» y no deja un carácter roto.
    expect(cola.ultimas(2, Buffer.byteLength('ínea 39999\n100%') - 1)).toBe('nea 39999\n100%')
  })

  it('sanear conserva saltos, tabuladores y emoji compuestos', () => {
    expect(sanear('a\tb\nc\x00\u202e👩‍💻')).toBe('a\tb\nc👩‍💻')
  })

  it.each([
    [42_000, '42 s'],
    [372_000, '6 min 12 s'],
    [3_900_000, '1 h 5 min'],
  ])('duración de %i ms', (ms, esperada) => expect(duracion(ms)).toBe(esperada))

  // Los de Claude, de code.claude.com/docs/en/errors; los de Codex, de codex-rs/protocol/src/error.rs.
  it.each([
    "You've hit your session limit · resets 3:45pm",
    "You've hit your team's shared budget · ask your admin",
    'API Error: Request rejected (429) · this may be a temporary capacity issue.',
    'Credit balance is too low',
    'Claude usage limit reached',
    'algo antes\nERROR: You’ve hit your usage limit. Try again later.',
    'ERROR: You hit your spend cap set in your workspace.',
    'ERROR: Your workspace is out of credits. Add credits to continue.',
    'ERROR: Quota exceeded. Check your plan and billing details.',
    'ERROR: Your API key has reached its spend limit.',
    'ERROR: exceeded retry limit, last status: 429 Too Many Requests',
    'ERROR: rate limit exceeded: espera',
  ])('cuota: %s', (texto) => expect(pareceCuota(texto)).toBe(true))

  it.each([
    'llegó al límite de memoria',
    'El rate limit de la API devuelve 429 y hay una quota por usuario',
    'La prueba «You have hit your limit» falla',
    'API Error: Server is temporarily limiting requests (not your usage limit)',
    'ERROR: exceeded retry limit, last status: 500 Internal Server Error',
  ])('no es cuota: %s', (texto) => expect(pareceCuota(texto)).toBe(false))
})
