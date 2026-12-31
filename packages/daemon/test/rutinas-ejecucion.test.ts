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
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fusionarEjecutables } from '@estacion/protocol/proyectos'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { definiciones, encargoDeRutina } from '../src/rutinas/definicion.js'
import { correrRutina, leerVeredicto, MAX_REGISTROS, type OpcionesEjecucion } from '../src/rutinas/ejecucion.js'
import { Rutinas } from '../src/rutinas/rutinas.js'
import {
  bateriaBaja,
  buscarEnRuta,
  entornoDelAgente,
  esBateriaBaja,
  rutaDelShell,
  soloAbsolutas,
} from '../src/rutinas/sistema.js'

let raiz: string
let home: string

beforeEach(() => {
  raiz = realpathSync(mkdtempSync(join(tmpdir(), 'fi-rutina-')))
  home = join(raiz, 'casa')
  mkdirSync(join(home, 'repo'), { recursive: true })
})
afterEach(() => rmSync(raiz, { recursive: true, force: true }))

/** Agente falso: un guion de `sh` que anota sus argumentos, su encargo, su carpeta y su entorno. */
function definir(guion: string, integracion = 'claude', rutina: Record<string, unknown> = {}) {
  const anotar = `printf '%s\\n' "$@" > '${raiz}/argv'; cat > '${raiz}/encargo'; pwd > '${raiz}/pwd'; env > '${raiz}/env'`
  mkdirSync(join(raiz, 'bin'), { recursive: true })
  writeFileSync(join(raiz, 'bin', integracion), `#!/bin/sh\n${anotar}\n${guion}\n`, { mode: 0o755 })
  const { proyectos, agentes, ...resto } = fusionarEjecutables({
    agentes: [{ id: 'falso', nombre: 'Falso', comando: integracion, argumentos: ['--model', 'opus'], integracion }],
    proyectos: [
      {
        id: 'p',
        nombre: 'Gobia',
        carpeta: '~/repo',
        rutinas: [{ id: 'r', nombre: 'Runner', agente: 'falso', cada: '30m', encargo: '¿Frenado?', ...rutina }],
      },
    ],
  })
  return definiciones({ agentes, proyectos, ...resto }, home, { [integracion]: join(raiz, 'bin', integracion) })[0]!
}
const correr = (definicion: ReturnType<typeof definir>, opciones: Partial<OpcionesEjecucion> = {}) =>
  correrRutina(definicion, {
    home,
    // Solo el falso y el sistema: la CLI de verdad no está al alcance.
    entorno: { PATH: `${raiz}/bin:/usr/bin:/bin` },
    detener: new AbortController().signal,
    ahora: new Date(2026, 11, 30, 10, 0),
    ...opciones,
  })
const anotado = (nombre: string) => readFileSync(join(raiz, nombre), 'utf8')
/** Lo que dice Claude en `stream-json`. */
const dice = (texto: string, resultado: Record<string, unknown> = {}) =>
  [
    { type: 'assistant', message: { content: [{ type: 'text', text: texto }] } },
    { type: 'result', is_error: false, permission_denials: [], result: texto, ...resultado },
  ]
    .map((linea) => `cat <<'FIN'\n${JSON.stringify(linea)}\nFIN`)
    .join('\n')

describe('lo que recibe el agente', () => {
  it('el encargo por stdin, sus límites en los argumentos y la carpeta del proyecto', async () => {
    const definicion = definir(dice('Todo bien.\nFI: nada'))
    expect(await correr(definicion)).toMatchObject({ resultado: 'nada', frase: '' })
    expect(anotado('argv').split('\n')).toEqual([...definicion.argv.slice(1), ''])
    expect(anotado('argv')).toContain('--restricted\n--tools=Read,Grep,Glob\n')
    expect(anotado('encargo')).toBe(encargoDeRutina('Gobia', '¿Frenado?'))
    expect(anotado('encargo')).toMatch(/Solo lee e informa[\s\S]*¿Frenado\?[\s\S]*FI: atención — <una frase>/)
    expect(anotado('pwd').trim()).toBe(join(home, 'repo'))
  })
})

describe('el resultado', () => {
  it('atención, con su frase, y el informe legible junto a la salida completa', async () => {
    const { resultado, frase, registro } = await correr(
      definir(dice('Lleva dos horas igual.\n\nFI: atención — Está frenado.')),
    )
    expect({ resultado, frase }).toEqual({ resultado: 'atencion', frase: 'Está frenado.' })
    const informe = readFileSync(registro!, 'utf8')
    expect(informe).toMatch(/^Gobia · Runner\natención — Está frenado\.\n/)
    expect(informe).toContain('Lleva dos horas igual.')
    expect(informe).not.toContain('"type"')
    const carpeta = dirname(registro!)
    expect(carpeta).toBe(join(home, '.fi/rutinas/p/r/2026-12-30T10-00-00'))
    expect(readFileSync(join(carpeta, 'salida.log'), 'utf8')).toContain('"type":"result"')
    expect(JSON.parse(readFileSync(join(carpeta, 'resultado.json'), 'utf8'))).toMatchObject({
      resultado: 'atencion',
      codigo: 0,
    })
    expect(statSync(carpeta).mode & 0o777).toBe(0o700)
    expect(statSync(join(home, '.fi/rutinas')).mode & 0o777).toBe(0o700)
    for (const archivo of readdirSync(carpeta)) expect(statSync(join(carpeta, archivo)).mode & 0o777).toBe(0o600)
  })

  it('con codex se lee la salida normal, no la de errores', async () => {
    const definicion = definir("echo 'FI: atención — ruido' >&2; echo listo; echo 'FI: nada'", 'codex')
    expect(await correr(definicion)).toMatchObject({ resultado: 'nada' })
  })

  it('error: la CLI ya no está o no se deja ejecutar, también tras apuntar su pid', async () => {
    const definicion = definir('exit 0')
    const cli = join(raiz, 'bin/claude')
    const esperado = { resultado: 'error', frase: `no se pudo ejecutar «${cli}»` }
    chmodSync(cli, 0o644)
    expect(await correr(definicion, { alEmpezar: async () => {} })).toMatchObject(esperado)
    rmSync(cli)
    expect(await correr(definicion, { alEmpezar: async () => {} })).toMatchObject(esperado)
  })

  it('con alguien que apunte su pid, el encargo le llega igual', async () => {
    const definicion = definir(dice('FI: nada'))
    expect(await correr(definicion, { alEmpezar: async () => {} })).toMatchObject({ resultado: 'nada' })
    expect(anotado('encargo')).toBe(encargoDeRutina('Gobia', '¿Frenado?'))
    expect(anotado('argv').split('\n')).toEqual([...definicion.argv.slice(1), ''])
  })

  it.each<[string, string, Record<string, unknown>]>([
    ['sin veredicto', dice('Todo bien.'), { frase: 'no terminó con su veredicto' }],
    ['el veredicto no es lo último', dice('FI: nada\nY otra cosa.'), { frase: 'no terminó con su veredicto' }],
    ['sale mal', 'echo roto >&2; exit 3', { frase: 'el agente falló (código 3)' }],
    ['no existe', 'no-existe-nada', { frase: expect.stringContaining('no se pudo ejecutar') }],
    ['dice que falló', dice('FI: nada', { is_error: true }), { frase: 'el agente informó un error' }],
    [
      'pidió permisos y se quedó sin veredicto',
      dice('No pude.', {
        permission_denials: [{ tool_use_id: '1', tool_name: 'Bash', tool_input: { command: 'rm x' } }],
      }),
      { frase: 'pidió permisos que no tiene: Bash(rm x)' },
    ],
  ])('error: %s', async (_caso, guion, esperado) => {
    expect(await correr(definir(guion))).toMatchObject({ resultado: 'error', ...esperado })
  })

  it('un veredicto vale aunque se le negara algo: queda en el informe', async () => {
    const permission_denials = [
      { tool_use_id: '1', tool_name: 'Read', tool_input: { file_path: '/fuera/contexto.md' } },
    ]
    const { resultado, frase, registro } = await correr(
      definir(dice('FI: atención — Hay algo a medias.', { permission_denials })),
    )
    expect({ resultado, frase }).toEqual({ resultado: 'atencion', frase: 'Hay algo a medias.' })
    expect(readFileSync(registro!, 'utf8')).toContain('\nNo se le permitió: Read(/fuera/contexto.md)\n')
    expect(JSON.parse(readFileSync(join(dirname(registro!), 'resultado.json'), 'utf8'))).toMatchObject({
      denegados: ['Read(/fuera/contexto.md)'],
    })
  })

  it('error: agota el tiempo, y no deja procesos', async () => {
    const definicion = definir(`(sleep 60 & echo $! > '${raiz}/hijo'; wait)`, 'claude', { minutos: 2 })
    expect(await correr(definicion, { minutoMs: 200 })).toMatchObject({
      resultado: 'error',
      frase: 'agotó el tiempo (2 min)',
    })
    expect(() => process.kill(Number(anotado('hijo')), 0)).toThrow()
  })

  it.each([
    ['por el error de Codex', 'codex', "echo 'ERROR: You’ve hit your usage limit.' >&2; exit 1"],
    ['por el error final de Claude', 'claude', dice("You've hit your weekly limit", { is_error: true })],
    [
      'por el evento de Claude',
      'claude',
      `echo '{"type":"system","subtype":"api_retry","error":"rate_limit"}'; ${dice('x', { is_error: true })}`,
    ],
  ])('cuota %s', async (_caso, integracion, guion) => {
    expect(await correr(definir(guion, integracion))).toMatchObject({ resultado: 'cuota' })
  })

  it.each([
    ['claude', `${dice("You've hit your weekly limit", { is_error: true, result: 'Falló' })}; exit 1`],
    ['codex', "echo 'ERROR: You’ve hit your usage limit.'; echo 'el límite es 429' >&2; exit 1"],
  ])('si falla por otra cosa, lo que contó sobre límites no es cuota (%s)', async (integracion, guion) => {
    expect(await correr(definir(guion, integracion))).toMatchObject({ resultado: 'error' })
  })

  it('un encargo que habla de cuotas no es un límite de uso', async () => {
    expect(await correr(definir(dice('El límite de la API es 429.\nFI: nada')))).toMatchObject({ resultado: 'nada' })
  })

  it('detenida al cerrarse el daemon', async () => {
    const detener = new AbortController()
    setTimeout(() => detener.abort(), 100)
    expect(await correr(definir('sleep 60'), { detener: detener.signal })).toMatchObject({ resultado: 'detenida' })
  })

  it('sin poder escribir el registro no corre', async () => {
    writeFileSync(join(home, '.fi'), '')
    expect(await correr(definir(dice('FI: nada')))).toMatchObject({ resultado: 'error', registro: null })
    expect(existsSync(join(raiz, 'argv'))).toBe(false)
  })

  it('quedan los 50 registros más recientes', async () => {
    const base = join(home, '.fi/rutinas/p/r')
    for (let i = 0; i < MAX_REGISTROS + 2; i++) {
      mkdirSync(join(base, `2026-01-01T00-00-${String(i % 60).padStart(2, '0')}`), { recursive: true })
    }
    await correr(definir(dice('FI: nada')))
    expect(readdirSync(base)).toHaveLength(MAX_REGISTROS)
    expect(readdirSync(base)).toContain('2026-12-30T10-00-00')
  })
})

describe('el veredicto es texto de un modelo', () => {
  it.each([
    ['FI: nada', { resultado: 'nada', frase: '' }],
    ['x\n  fi: Nada. \n\n', { resultado: 'nada', frase: '' }],
    ['FI: atencion - sin tilde', { resultado: 'atencion', frase: 'sin tilde' }],
    ['FI: atención — a\u202eb\u001b[31mc\u2028d', { resultado: 'atencion', frase: 'a bc d' }],
    ['FI: atención — \u200b', { resultado: 'atencion', frase: 'Hay algo que revisar.' }],
    ['**FI: nada**', { resultado: 'nada', frase: '' }],
    ['`FI: nada`.', { resultado: 'nada', frase: '' }],
    ['Listo.\n```\nFI: nada\n```\n', { resultado: 'nada', frase: '' }],
    ['**FI:** atención — mira `a.ts`', { resultado: 'atencion', frase: 'mira `a.ts`' }],
    ['**FI: atención** — algo', { resultado: 'atencion', frase: 'algo' }],
    ['`FI: atención — algo`', { resultado: 'atencion', frase: 'algo' }],
    ['**FI: atención — algo.**\n```', { resultado: 'atencion', frase: 'algo.' }],
    ['FI: nada\n```\notra cosa', null],
    ['```', null],
    ['FI: atención', null],
    ['no FI: nada', null],
    ['', null],
  ])('%j', (texto, esperado) => expect(leerVeredicto(texto)).toEqual(esperado))

  it('se recorta a 200', () => {
    expect(leerVeredicto(`FI: atención — ${'x'.repeat(500)}`)!.frase).toHaveLength(200)
  })
})

describe('el sistema', () => {
  it('la batería: por debajo del 20 % y sin corriente', async () => {
    const con = (fuente: string, carga: number) =>
      esBateriaBaja(`Now drawing from '${fuente}'\n -InternalBattery-0 (id=1)\t${carga}%; discharging; 1:00 remaining`)
    expect([con('Battery Power', 19), con('Battery Power', 20), con('AC Power', 5)]).toEqual([true, false, false])
    expect(esBateriaBaja("Now drawing from 'AC Power'")).toBe(false)
    expect(typeof (await bateriaBaja())).toBe('boolean')
  })

  it('el PATH sale del shell del usuario, aunque su arranque hable', async () => {
    const shell = join(raiz, 'shell')
    writeFileSync(shell, '#!/bin/sh\necho "<fi>hola"\nPATH=/del/usuario:/bin\neval "$2"\n', { mode: 0o755 })
    const { signal } = new AbortController()
    expect(await rutaDelShell({ SHELL: shell, PATH: '/bin' }, signal)).toBe('/del/usuario:/bin')
    writeFileSync(shell, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    expect(await rutaDelShell({ SHELL: shell, PATH: '/bin' }, signal)).toBeNull()
  })

  it('una entrada no absoluta del PATH, como la carpeta actual, no cuenta', () => {
    expect(soloAbsolutas('.:/usr/bin::bin:~/bin:./node_modules/.bin:/bin:')).toBe('/usr/bin:/bin')
  })

  it('encuentra la CLI por donde se la invoca, sin seguir su enlace', () => {
    const [a, b, versiones] = ['a', 'b', 'versiones'].map((nombre) => join(raiz, nombre)) as [string, string, string]
    for (const carpeta of [join(a, 'claude'), b, versiones]) mkdirSync(carpeta, { recursive: true })
    writeFileSync(join(versiones, '1.0'), '', { mode: 0o755 })
    symlinkSync(join(versiones, '1.0'), join(b, 'claude'))
    writeFileSync(join(b, 'codex'), '', { mode: 0o644 })
    // En `a` es una carpeta, y `codex` no es ejecutable.
    expect(buscarEnRuta('claude', `${a}:${b}`)).toBe(join(b, 'claude'))
    expect(buscarEnRuta('codex', `${a}:${b}`)).toBeNull()
  })

  it('el agente no hereda lo del daemon', () => {
    const entorno = { HOME: '/h', ESTACION_USER_DATA_DIR: 'x', FI_VERSION: '1', ELECTRON_RUN_AS_NODE: '1', LANG: 'es' }
    expect(entornoDelAgente(entorno)).toEqual({ HOME: '/h', LANG: 'es' })
  })
})

it('de punta a punta: encuentra la CLI en el PATH del shell, corre y deja la atención', async () => {
  const bin = join(raiz, 'bin')
  mkdirSync(bin)
  mkdirSync(join(home, '.fi'))
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\ncat >/dev/null\n${dice('FI: atención — Mira esto.')}\n`, {
    mode: 0o755,
  })
  // Lo que un repositorio ajeno puede traer: con `.` en el PATH del usuario ganaría al suyo.
  writeFileSync(join(home, 'repo/claude'), `#!/bin/sh\ntouch '${raiz}/colado'\n`, { mode: 0o755 })
  const shell = join(raiz, 'shell')
  writeFileSync(shell, `#!/bin/sh\nPATH=.:'${bin}':/usr/bin:/bin\neval "$2"\n`, { mode: 0o755 })
  writeFileSync(
    join(home, '.fi/config.json'),
    JSON.stringify({
      agentes: [{ id: 'c', nombre: 'C', comando: 'claude', integracion: 'claude' }],
      proyectos: [
        {
          id: 'p',
          nombre: 'P',
          carpeta: '~/repo',
          rutinas: [{ id: 'r', nombre: 'R', agente: 'c', cada: '15m', encargo: 'Mira.' }],
        },
      ],
    }),
    { mode: 0o600 },
  )
  const rutinas = new Rutinas({
    home,
    carpetaDeDatos: raiz,
    entorno: { SHELL: shell, PATH: '/usr/bin:/bin' },
    avisarFallo: () => {},
    bateriaBaja: async () => false,
  })
  rutinas.iniciar()
  await expect
    .poll(() => rutinas.estado().rutinas[0]!.comando, { timeout: 10_000 })
    .toMatch(new RegExp(`^${join(bin, 'claude')} -p `))
  rutinas.activar('p', 'r', rutinas.estado().rutinas[0]!.huella)
  await expect
    .poll(() => rutinas.estado().bandeja, { timeout: 10_000 })
    .toMatchObject([{ tipo: 'atencion', frase: 'Mira esto.' }])
  expect(existsSync(join(raiz, 'colado'))).toBe(false)
  await rutinas.cerrar()
})
