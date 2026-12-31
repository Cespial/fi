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
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { correrBucle, type Entorno } from '../src/bucle/bucle.js'

/** Las veces que fi terminó de mirar qué procesos hay. */
const miradas = vi.hoisted(() => ({ hechas: 0 }))
vi.mock('node:child_process', async (importar) => {
  const real = await importar<typeof import('node:child_process')>()
  const execFile = (archivo: string, argumentos: string[], opciones: object, listo: (...r: unknown[]) => void) =>
    real.execFile(archivo, argumentos, opciones, (...resultado) => {
      listo(...resultado)
      if (archivo === '/bin/ps') miradas.hechas++
    })
  return { ...real, execFile }
})

let raiz: string
let home: string
let repo: string

beforeEach(() => {
  raiz = realpathSync(mkdtempSync(join(tmpdir(), 'fi-bucle-')))
  home = join(raiz, 'casa')
  repo = join(home, 'repo')
  mkdirSync(join(home, '.fi'), { recursive: true })
  mkdirSync(repo)
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(raiz, { recursive: true, force: true })
})

function git(...argumentos: string[]): void {
  execFileSync('git', ['-C', repo, '-c', 'user.name=x', '-c', 'user.email=x@x', ...argumentos], { stdio: 'ignore' })
}

function conRepo(): void {
  git('init')
  git('commit', '--allow-empty', '-m', 'base')
}

/** Agente falso: un script de sh que recibe el encargo por stdin. */
function configurar(
  guion: string,
  verificar: string,
  bucle: Record<string, unknown> = {},
  agente: Record<string, unknown> = {},
): void {
  const comando = join(raiz, 'agente')
  writeFileSync(comando, `#!/bin/sh\n${guion}\n`, { mode: 0o755 })
  const config = {
    agentes: [{ id: 'falso', nombre: 'Falso', comando, bucle: [], ...agente }],
    proyectos: [
      {
        id: 'p',
        nombre: 'P',
        carpeta: '~/repo',
        bucles: [{ id: 'b', nombre: 'B', agente: 'falso', encargo: 'Arregla.', verificar, ...bucle }],
      },
    ],
  }
  writeFileSync(join(home, '.fi', 'config.json'), JSON.stringify(config), { mode: 0o600 })
}

async function correr(cambios: Partial<Entorno> = {}, argumentos = ['p/b']) {
  let salida = ''
  const codigo = await correrBucle(argumentos, {
    home,
    carpeta: repo,
    variables: { PATH: process.env.PATH, FI_SENAL_SOCK: join(raiz, 'nadie.sock') },
    detener: new AbortController().signal,
    escribir: (datos) => {
      salida += datos.toString()
    },
    graciaMs: 300,
    ...cambios,
  })
  const lineas = salida.trimEnd().split('\n')
  // La ruta del registro cierra toda corrida; el motivo va justo antes.
  if (lineas.at(-1)!.startsWith('registro: ')) lineas.pop()
  return { codigo, salida, ultima: lineas.at(-1) }
}

function corrida(): string {
  const base = join(home, '.fi/bucles/p/b')
  return join(base, readdirSync(base).sort().at(-1)!)
}

function eventos(): Array<Record<string, unknown>> {
  return readFileSync(join(corrida(), 'registro.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((linea) => JSON.parse(linea) as Record<string, unknown>)
}

function vive(pid: string): boolean {
  try {
    process.kill(Number(pid), 0)
    return true
  } catch {
    return false
  }
}

async function hasta(condicion: () => boolean): Promise<void> {
  while (!condicion()) await new Promise((resolve) => setTimeout(resolve, 10))
}

const anotado = (archivo: string) => existsSync(archivo) && readFileSync(archivo, 'utf8') !== ''

/**
 * El minuto de plazo se cumple al darse `condicion`, no por reloj: con uno corto de
 * verdad y el Mac cargado se agotaba antes de que el guion llegara a lo que se prueba.
 */
function agotarElMinutoCuando(condicion: () => boolean): void {
  const real = globalThis.setTimeout
  const falso = (accion: () => void, ms?: number) => {
    if (ms !== 60_000) return real(accion, ms)
    const reloj = setInterval(() => {
      if (!condicion()) return
      clearInterval(reloj)
      accion()
    }, 10)
    return reloj
  }
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(falso as typeof setTimeout)
}

describe('fi-bucle: ciclo y paradas', () => {
  it('queda en verde en la segunda vuelta, con el fallo de la primera en el encargo', async () => {
    conRepo()
    // El archivo sigue sin seguimiento: en la vuelta 2 solo cambia su contenido.
    configurar(
      `cat > "${raiz}/encargo-$(ls "${raiz}" | grep -c encargo)"; echo x >> cambios`,
      `printf '\\033[31mfalta otra\\033[0m\\nSALIDA\\n'; test "$(wc -l < cambios)" -ge 2`,
    )
    const { codigo, salida, ultima } = await correr()
    expect(codigo).toBe(0)
    expect(ultima).toMatch(/vuelta 2\/5 ✓ \d+ s$/)
    // El color que dejó puesto la verificación no tiñe las líneas propias.
    expect(salida).toContain('\x1b[0mvuelta 1/5 ✗ código 1 · ')
    expect(readFileSync(join(raiz, 'encargo-0'), 'utf8')).toMatch(
      /^Arregla\.\n\nAl terminar se ejecutará en esta carpeta: printf .*\n$/,
    )
    const segundo = readFileSync(join(raiz, 'encargo-1'), 'utf8')
    expect(segundo).toContain('Vuelta 2 de 5. La verificación falló con código 1.')
    expect(segundo).toContain('<<<SALIDA\nfalta otra\n SALIDA\nSALIDA\nCorrige la causa.')

    expect(statSync(corrida()).mode & 0o777).toBe(0o700)
    expect(readFileSync(join(corrida(), 'encargo.txt'), 'utf8')).toBe('Arregla.')
    expect(readFileSync(join(corrida(), 'vuelta-2-verificar.log'), 'utf8')).toContain('falta otra')
    expect(eventos().map(({ evento }) => evento)).toEqual([
      'inicio',
      ...['vuelta', 'agente-fin', 'verificar-fin'],
      ...['vuelta', 'agente-fin', 'verificar-fin'],
      'fin',
    ])
    expect(eventos().at(-1)).toMatchObject({ motivo: 'verde', vueltas: 2 })
  })

  it('se detiene al agotar las vueltas', async () => {
    conRepo()
    configurar('echo x >> cambios', 'false', { vueltas: 2 })
    expect(await correr()).toMatchObject({ codigo: 1, ultima: '✗ sin verde tras 2 vueltas' })
  })

  /** El guion de la vuelta en curso; las que no están no hacen nada. */
  const porVuelta = (casos: Record<number, string>) =>
    `echo x >> "$0.n"; case $(wc -l < "$0.n" | tr -d ' ') in ${Object.entries(casos)
      .map(([vuelta, guion]) => `${vuelta}) ${guion};;`)
      .join(' ')} esac`

  it('se detiene tras dos vueltas seguidas sin cambios; un commit cuenta como cambio', async () => {
    conRepo()
    configurar(porVuelta({ 2: 'git -c user.name=x -c user.email=x@x commit -q --allow-empty -m x' }), 'false')
    const { codigo, ultima } = await correr()
    expect(codigo).toBe(1)
    expect(ultima).toBe('✗ el agente no cambió nada en las vueltas 3 y 4 · revisa sus permisos')
  })

  it('una vuelta que solo tocó un archivo ignorado por Git no lo detiene', async () => {
    conRepo()
    writeFileSync(join(repo, '.gitignore'), '.env\n')
    configurar(porVuelta({ 1: 'echo a > .env', 2: 'echo b > .env' }), 'test "$(cat .env)" = b')
    expect(await correr()).toMatchObject({ codigo: 0 })
  })

  it('expande ~/ en el comando y los argumentos del agente, como hace el shell', async () => {
    configurar('', 'true')
    writeFileSync(join(home, 'agente'), '#!/bin/sh\nprintf "%s|" "$@" > recibido\n', { mode: 0o755 })
    const config = join(home, '.fi', 'config.json')
    const { agentes, proyectos } = JSON.parse(readFileSync(config, 'utf8')) as { agentes: object[]; proyectos: unknown }
    const agente = { ...agentes[0], comando: '~/agente', argumentos: ['~/a b', 'x/~/y'] }
    writeFileSync(config, JSON.stringify({ agentes: [agente], proyectos }), { mode: 0o600 })
    expect((await correr()).codigo).toBe(0)
    expect(readFileSync(join(repo, 'recibido'), 'utf8')).toBe(`${home}/a b|x/~/y|`)
  })

  it('sin Git lo avisa y no aplica la parada por falta de cambios', async () => {
    configurar('exit 0', 'false', { vueltas: 2 })
    const { salida, ultima } = await correr()
    expect(salida).toContain('Sin Git: no se detectará si el agente no cambia nada.')
    expect(ultima).toBe('✗ sin verde tras 2 vueltas')
  })

  it('muestra las últimas líneas de un agente que falla', async () => {
    configurar('seq 1 30; exit 7', 'true')
    const { codigo, salida, ultima } = await correr()
    expect(codigo).toBe(3)
    expect(ultima).toBe('✗ el agente falló (código 7)')
    expect(salida).toContain('Últimas líneas del agente:\n  11\n')
  })

  it('un comando que no existe es un fallo del agente', async () => {
    configurar('', 'true', {}, { comando: 'no-existe-este-agente' })
    const { codigo, salida, ultima } = await correr()
    expect([codigo, ultima]).toEqual([3, '✗ el agente falló (código 127)'])
    expect(salida).toContain('No se pudo ejecutar «no-existe-este-agente»')
  })

  it('reconoce el límite de cuota por el texto', async () => {
    configurar('echo "Claude usage limit reached" >&2; exit 1', 'true')
    expect(await correr()).toMatchObject({ codigo: 3, ultima: '✗ el agente se detuvo; parece límite de cuota' })
  })

  it('lo que cuente el agente sobre límites no es una cuota', async () => {
    configurar('echo "Usage limit reached"; echo "sube el límite a 429" >&2; exit 1', 'true')
    expect((await correr()).ultima).toBe('✗ el agente falló (código 1)')
  })

  it.each([
    ['agente', 'sleep 60 & echo $! > "$0.pid"; wait', 'true', '✗ se agotó el tiempo del agente (1 min)'],
    [
      'verificación',
      'exit 0',
      'trap "" TERM; sleep 60 & echo $! > "$AGENTE.pid"; wait; sleep 60',
      '✗ se agotó el tiempo de la verificación (1 min)',
    ],
  ])('agota el tiempo (%s) y no deja huérfanos', async (_caso, guion, verificar, esperada) => {
    configurar(guion, verificar, { minutosAgente: 1, minutosVerificar: 1 })
    const variables = { PATH: process.env.PATH, FI_SENAL_SOCK: 'x', AGENTE: join(raiz, 'agente') }
    const pid = join(raiz, 'agente.pid')
    agotarElMinutoCuando(() => anotado(pid))
    expect(await correr({ variables })).toMatchObject({ codigo: 124, ultima: esperada })
    expect(vive(readFileSync(pid, 'utf8'))).toBe(false)
  })

  it.each([
    ['agente', 'sleep 60 & echo $! > "$0.pid"; wait', 'true'],
    ['verificación', 'exit 0', 'sleep 60 & echo $! > "$AGENTE.pid"; wait'],
  ])('⌃C durante %s detiene al grupo entero', async (_caso, guion, verificar) => {
    configurar(guion, verificar)
    const detener = new AbortController()
    const pid = join(raiz, 'agente.pid')
    const variables = { PATH: process.env.PATH, FI_SENAL_SOCK: 'x', AGENTE: join(raiz, 'agente') }
    const corriendo = correr({ variables, detener: detener.signal })
    await hasta(() => anotado(pid))
    detener.abort()
    expect(await corriendo).toMatchObject({ codigo: 130, ultima: '■ detenido por ti en la vuelta 1' })
    expect(vive(readFileSync(pid, 'utf8'))).toBe(false)
    expect(eventos().at(-1)).toMatchObject({ evento: 'fin', motivo: 'detenido' })
  })

  // Con sesión propia no los alcanza la señal al grupo.
  const SUELTO = `perl -MPOSIX -e 'POSIX::setsid(); open(F, ">", "$ENV{AGENTE}.pid"); print F $$; close F; sleep 60'`
  it('cierra también a los hijos con sesión propia, al terminar el agente', async () => {
    configurar(`${SUELTO} & until [ -e "$AGENTE.sigue" ]; do sleep 0.05; done`, 'true')
    const agente = join(raiz, 'agente')
    const corriendo = correr({ variables: { PATH: process.env.PATH, FI_SENAL_SOCK: 'x', AGENTE: agente } })
    await hasta(() => anotado(`${agente}.pid`))
    // Muerto su padre ya no hay rastro del hijo: fi solo cierra a los que vio antes. La mirada en curso pudo empezar sin él.
    const { hechas } = miradas
    await hasta(() => miradas.hechas >= hechas + 2)
    writeFileSync(`${agente}.sigue`, '')
    expect((await corriendo).codigo).toBe(0)
    expect(vive(readFileSync(`${agente}.pid`, 'utf8'))).toBe(false)
  })

  it('cierra también a los hijos con sesión propia, por tiempo', async () => {
    configurar(`${SUELTO} & sleep 60`, 'true', { minutosAgente: 1 })
    const agente = join(raiz, 'agente')
    agotarElMinutoCuando(() => anotado(`${agente}.pid`))
    const variables = { PATH: process.env.PATH, FI_SENAL_SOCK: 'x', AGENTE: agente }
    expect((await correr({ variables })).codigo).toBe(124)
    expect(vive(readFileSync(`${agente}.pid`, 'utf8'))).toBe(false)
  })

  it('⌃C mientras se calcula la huella no espera a git', async () => {
    const falso = join(raiz, 'bin')
    mkdirSync(falso)
    writeFileSync(
      join(falso, 'git'),
      `#!/bin/sh\ncase "$*" in *show-toplevel*) echo '${repo}' ;; *) touch '${raiz}/en-git'; exec sleep 60 ;; esac\n`,
      { mode: 0o755 },
    )
    vi.stubEnv('PATH', `${falso}:${process.env.PATH}`)
    try {
      configurar('true', 'true')
      const detener = new AbortController()
      const corriendo = correr({ detener: detener.signal })
      await hasta(() => existsSync(join(raiz, 'en-git')))
      detener.abort()
      expect(await corriendo).toMatchObject({ codigo: 130, ultima: '■ detenido por ti en la vuelta 1' })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('detenido antes de empezar no lanza al agente', async () => {
    configurar('touch corrio', 'true')
    expect(await correr({ detener: AbortSignal.abort() })).toMatchObject({ codigo: 130 })
    expect(existsSync(join(repo, 'corrio'))).toBe(false)
  })

  it('recoge lo que el agente dejó en segundo plano antes de verificar', async () => {
    configurar('sleep 60 & echo $! > "$0.pid"', '! kill -0 "$(cat "$AGENTE.pid")"')
    const variables = { PATH: process.env.PATH, FI_SENAL_SOCK: 'x', AGENTE: join(raiz, 'agente') }
    expect((await correr({ variables })).codigo).toBe(0)
  })

  it('no hereda ELECTRON_RUN_AS_NODE a los hijos', async () => {
    configurar('exit 0', 'test -z "$ELECTRON_RUN_AS_NODE"')
    const variables = { PATH: process.env.PATH, FI_SENAL_SOCK: 'x', ELECTRON_RUN_AS_NODE: '1' }
    expect((await correr({ variables })).codigo).toBe(0)
  })
})

it('un agente grok recibe el encargo entero como archivo, no en sus argumentos', async () => {
  // Falsa: solo entiende `--prompt-file RUTA`, y como el de verdad lee el archivo de una vez.
  configurar(
    '[ "$1" = --prompt-file ] && [ $# -eq 2 ] || exit 9; cat "$2" > recibido',
    'grep -q "Al terminar" recibido',
    {},
    {
      integracion: 'grok',
      bucle: null,
    },
  )
  expect((await correr()).codigo).toBe(0)
})

describe('fi-bucle: salida estructurada de Claude', () => {
  const claude = { integracion: 'claude', bucle: null }
  const emitir = (...mensajes: unknown[]) =>
    `cat > /dev/null\ncat <<'FIN'\n${mensajes.map((mensaje) => JSON.stringify(mensaje)).join('\n')}\nFIN`

  it('is_error falla aunque el código sea 0 y el subtipo diga success', async () => {
    configurar(
      emitir({ type: 'result', subtype: 'success', is_error: true, result: 'Algo salió mal' }),
      'true',
      {},
      claude,
    )
    const { codigo, salida, ultima } = await correr()
    expect([codigo, ultima]).toEqual([3, '✗ el agente falló (informó un error)'])
    expect(salida).toContain('  Algo salió mal\n')
  })

  it('un subtipo de error sin is_error no es fallo', async () => {
    configurar(emitir({ type: 'result', subtype: 'error_max_turns', is_error: false }), 'true', {}, claude)
    expect((await correr()).codigo).toBe(0)
  })

  it('api_retry por cuota se nombra como cuota', async () => {
    const reintento = { type: 'system', subtype: 'api_retry', error: 'rate_limit' }
    configurar(emitir(reintento, { type: 'result', is_error: true, result: 'Falló' }), 'true', {}, claude)
    expect((await correr()).ultima).toBe('✗ el agente se detuvo; parece límite de cuota')
  })

  it('un límite dicho por el error final es cuota; dicho por el agente, no', async () => {
    const limite = "You've hit your session limit · resets 3:45pm"
    configurar(emitir({ type: 'result', is_error: true, result: limite }), 'true', {}, claude)
    expect((await correr()).ultima).toBe('✗ el agente se detuvo; parece límite de cuota')
    const prosa = { type: 'assistant', message: { content: [{ type: 'text', text: limite }] } }
    configurar(emitir(prosa, { type: 'result', is_error: true, result: 'Falló' }), 'true', {}, claude)
    expect((await correr()).ultima).toBe('✗ el agente falló (informó un error)')
  })

  it('explica los permisos negados, sin repetir y hasta diez', async () => {
    const permission_denials = Array.from({ length: 12 }, (_, i) => ({
      tool_name: 'Bash',
      tool_use_id: `t${i}`,
      tool_input: { command: `c${Math.max(i, 1)}` },
    }))
    configurar(emitir({ type: 'result', is_error: false, permission_denials }), 'true', {}, claude)
    const { salida } = await correr()
    expect(salida).toContain(
      'no concede sin interacción: Bash(c1), Bash(c2), Bash(c3), Bash(c4), Bash(c5), Bash(c6), Bash(c7), Bash(c8), Bash(c9), Bash(c10)…. Concédelos',
    )
    expect(eventos().find(({ evento }) => evento === 'agente-fin')!.denegados).toHaveLength(11)
  })
})

describe('fi-bucle: presentación', () => {
  it('una línea de cabecera, dos por vuelta y la ruta del registro al final; la salida ajena, entera', async () => {
    conRepo()
    configurar('echo x >> cambios; echo del agente', 'echo de la verificación; test "$(wc -l < cambios)" -ge 2')
    const { salida } = await correr()
    expect(salida.replace(/\d+ s\n/g, 'N s\n').replace(/[^/]+\n$/, 'FECHA\n')).toBe(
      [
        'φ bucle p/b · máx. 5 vueltas',
        'vuelta 1/5 · agente',
        'del agente',
        'de la verificación',
        'vuelta 1/5 ✗ código 1 · N s',
        'vuelta 2/5 · agente',
        'del agente',
        'de la verificación',
        'vuelta 2/5 ✓ N s',
        'registro: ~/.fi/bucles/p/b/FECHA\n',
      ].join('\n'),
    )
  })

  it('tiñe solo sus propias marcas, y solo si se le pide', async () => {
    conRepo()
    configurar('echo x >> cambios', `echo '✓ ajena'; test "$(wc -l < cambios)" -ge 2`)
    const { salida } = await correr({ colores: true })
    expect(salida.startsWith('\x1b[1mφ\x1b[22m bucle p/b')).toBe(true)
    expect(salida).toContain('\n✓ ajena\n')
    expect(salida).toContain('\nvuelta 1/5 \x1b[31m✗\x1b[39m código 1')
    expect(salida).toContain('\nvuelta 2/5 \x1b[32m✓\x1b[39m ')
    rmSync(join(repo, 'cambios'))
    expect((await correr()).salida).not.toContain('\x1b')
  })
})

describe('fi-bucle: configuración y uso', () => {
  it.each([[[]], [['p']], [['p/b/c']], [['p/b', 'otro']]])(
    'exige un solo argumento proyecto/bucle: %j',
    async (args) => {
      configurar('', 'true')
      expect(await correr({}, args)).toMatchObject({ codigo: 2, ultima: 'fi-bucle: uso: fi-bucle <proyecto>/<bucle>' })
    },
  )

  it('dice qué falta y por qué se descartó', async () => {
    configurar('', 'true', { vueltas: 21 })
    const { codigo, salida } = await correr()
    expect(codigo).toBe(2)
    expect(salida).toContain(
      'fi-bucle: no hay el bucle «b» en «p» en ~/.fi/config.json\n  P, bucle 1: «vueltas» no es válido.',
    )
    expect((await correr({}, ['otro/b'])).salida).toContain('fi-bucle: no hay el proyecto «otro» en ~/.fi/config.json')
  })

  it.each<[string, string, (config: string) => void]>([
    ['otros pueden escribir', 'otros usuarios pueden escribirlo', (config) => chmodSync(config, 0o620)],
    ['está en una carpeta ajena', 'pueden cambiar su carpeta', (config) => chmodSync(dirname(config), 0o777)],
    ['es de otro', 'es de otro usuario', () => vi.spyOn(process, 'getuid').mockReturnValue(4_000_000)],
    [
      'es un FIFO',
      'no es un archivo normal',
      (config) => {
        rmSync(config)
        execFileSync('mkfifo', [config])
      },
    ],
  ])('ignora una configuración que %s', async (_caso, aviso, estropear) => {
    configurar('touch corrio', 'true')
    estropear(join(home, '.fi/config.json'))
    const { codigo, salida } = await correr()
    vi.restoreAllMocks()
    expect(codigo).toBe(2)
    expect(salida).toContain(aviso)
    expect(existsSync(join(repo, 'corrio'))).toBe(false)
  })

  it('config ausente o ilegible', async () => {
    expect((await correr()).ultima).toBe('fi-bucle: no se pudo leer ~/.fi/config.json (ENOENT)')
    writeFileSync(join(home, '.fi/config.json'), '{')
    expect((await correr()).ultima).toBe('fi-bucle: ~/.fi/config.json no es JSON válido')
  })

  it('se niega fuera de la carpeta del proyecto, o si ya no existe', async () => {
    configurar('', 'true')
    const esperada = { codigo: 2, ultima: 'fi-bucle: debe correr en la carpeta del proyecto, ~/repo' }
    expect(await correr({ carpeta: home })).toMatchObject(esperada)
    rmSync(repo, { recursive: true })
    expect(await correr({ carpeta: home })).toMatchObject(esperada)
  })

  it('no empieza si no puede llevar registro', async () => {
    configurar('touch corrio', 'true')
    writeFileSync(join(home, '.fi/bucles'), '')
    const { codigo, ultima } = await correr()
    expect(codigo).toBe(2)
    expect(ultima).toContain('fi-bucle: no se pudo crear el registro')
    expect(existsSync(join(repo, 'corrio'))).toBe(false)
  })

  it('dice qué banderas de permisos puso el usuario', async () => {
    configurar('exit 0', 'true', {}, { argumentos: ['--permission-mode=plan', '--full-auto'] })
    expect((await correr()).salida).toContain(
      'Aviso: tu configuración del agente incluye `--permission-mode`, `--full-auto`; la pusiste tú, no fi.',
    )
  })
})

describe('fi-bucle: aviso a fi', () => {
  it('manda cada vuelta y el resultado por el socket', async () => {
    configurar('exit 0', 'true')
    const ruta = join('/tmp', `fi-bucle-${process.pid}.sock`)
    rmSync(ruta, { force: true })
    let recibido = ''
    const servidor = createServer((socket) => socket.on('data', (trozo) => (recibido += trozo.toString())))
    await new Promise<void>((resolve) => servidor.listen(ruta, resolve))
    const variables = {
      PATH: process.env.PATH,
      FI_SENAL_SOCK: ruta,
      FI_SENAL_TOKEN: 'ab'.repeat(16),
      ESTACION_SESSION: '0123456789abcdef',
    }
    const { salida } = await correr({ variables })
    await new Promise((resolve) => servidor.close(resolve))
    const linea = (evento: string) => `1 0123456789abcdef ${'ab'.repeat(16)} ${evento} - -\n`
    expect(recibido).toBe(linea('bucle-vuelta') + linea('bucle-ok'))
    expect(salida).not.toContain('\x07')
  })

  it('fuera de fi termina con un pitido', async () => {
    configurar('exit 0', 'true')
    expect((await correr({ variables: { PATH: process.env.PATH } })).salida.endsWith('\n\x07')).toBe(true)
  })
})
