import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { entornoDeTerminal, lineaSinEnvoltorios } from '../src/agentes-terminal.js'
import { iniciarSenalizacion, type Senalizacion } from '../src/senal-server.js'
import { SessionManager } from '../src/session-manager.js'
import type { Session, SessionOptions } from '../src/session.js'
import { zshIntegrationEnv } from '../src/zsh-integration.js'

const CODEX = '-c tui.notifications=true -c tui.notification_method=osc9 -c tui.notification_condition=always'
const CCA = { id: 'cca', nombre: 'Claude', comando: 'cca', argumentos: ['auto'], integracion: 'claude' }

let home: string
let cerrar: Array<() => void | Promise<void>>

beforeEach(() => {
  // Corto: la ruta de un socket no pasa de 104 bytes.
  home = realpathSync(mkdtempSync('/tmp/fi-ag-'))
  cerrar = []
  vi.stubEnv('HOME', home)
})
afterEach(async () => {
  for (const accion of cerrar) await accion()
  vi.unstubAllEnvs()
  // Un zsh que aún está saliendo puede escribir su historial mientras se borra.
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

function configurar(agentes: unknown, modo = 0o600): void {
  mkdirSync(join(home, '.fi'), { recursive: true, mode: 0o700 })
  writeFileSync(join(home, '.fi/config.json'), JSON.stringify({ agentes }))
  chmodSync(join(home, '.fi/config.json'), modo)
}

describe('entornoDeTerminal', () => {
  const lineas = () => entornoDeTerminal(home, false).FI_AGENTES!.split('\n')

  it('claude y codex siempre; de la configuración, los que declaran integración, el más específico primero', () => {
    expect(lineas()).toEqual(['claude\tclaude', 'codex\tcodex', 'grok\tgrok'])
    configurar([
      { id: 'x', nombre: 'X', comando: 'x' },
      { ...CCA, argumentos: [] },
      { ...CCA, id: 'cca2' },
    ])
    expect(lineas()).toEqual(['claude\tcca\tauto', 'claude\tcca', 'claude\tclaude', 'codex\tcodex'])
  })

  it('el agente propio con `ninguna` deja su CLI sin envolver', () => {
    configurar([{ id: 'codex', nombre: 'Codex', comando: 'codex', integracion: 'ninguna' }])
    expect(lineas()).toEqual(['claude\tclaude'])
  })

  it('uno remoto se reconoce como lo abre fi y como se teclea a mano', () => {
    configurar([{ ...CCA, remoto: true }])
    expect(lineas().slice(0, 2)).toEqual(['claude\tcca\tauto\t--remote-control', 'claude\tcca\tauto'])
  })

  it('una configuración ajena o ilegible no aporta agentes', () => {
    configurar([CCA], 0o666)
    expect(lineas()).toEqual(['claude\tclaude', 'codex\tcodex', 'grok\tgrok'])
    writeFileSync(join(home, '.fi/config.json'), '{')
    expect(lineas()).toEqual(['claude\tclaude', 'codex\tcodex', 'grok\tgrok'])
  })

  it('con un error de sintaxis valen los de la última lectura válida; sin archivo o si es ajeno, no', () => {
    const archivo = join(home, '.fi/config.json')
    const conCca = ['claude\tcca\tauto', 'claude\tclaude', 'codex\tcodex']
    const porDefecto = ['claude\tclaude', 'codex\tcodex', 'grok\tgrok']
    configurar([CCA])
    expect(lineas()).toEqual(conCca)
    writeFileSync(archivo, `{ "agentes": [${JSON.stringify(CCA)},] }`)
    expect(lineas()).toEqual(conCca)
    chmodSync(archivo, 0o666)
    configurar([CCA], 0o666)
    expect(lineas()).toEqual(porDefecto)
    // Ni siquiera con el error de sintaxis vuelve lo de antes: ya no es de fiar.
    configurar([CCA])
    expect(lineas()).toEqual(conCca)
    writeFileSync(archivo, '{,')
    chmodSync(archivo, 0o666)
    expect(lineas()).toEqual(porDefecto)
    configurar([CCA])
    expect(lineas()).toEqual(conCca)
    rmSync(archivo)
    expect(lineas()).toEqual(porDefecto)
  })
})

describe('lineaSinEnvoltorios', () => {
  const entorno = {
    FI_AGENTES: 'claude\tcca\tauto\nclaude\t~/mi cca\nclaude\tclaude\ncodex\tcodex\ngrok\tgrok',
    FI_CLAUDE_SETTINGS: '/a.json',
    FI_BUCLE: '/b/fi-bucle',
  }
  const AJUSTES = '--settings "$FI_CLAUDE_SETTINGS"'

  it.each([
    ['cca auto', `cca auto ${AJUSTES}`],
    ['cca auto --resume 0b9c', `cca auto ${AJUSTES} --resume 0b9c`],
    ["~/'mi cca' --model 'opus[1m]'", `~/'mi cca' ${AJUSTES} --model 'opus[1m]'`],
    [
      "CLAUDE_CONFIG_DIR='/c/mi cuenta'\\''s' claude --resume 0b9c",
      `CLAUDE_CONFIG_DIR='/c/mi cuenta'\\''s' claude ${AJUSTES} --resume 0b9c`,
    ],
    ['codex resume --last', `codex ${CODEX} resume --last`],
    ['grok --model grok-4.6', 'grok --model grok-4.6'],
    ['fi-bucle web/verde', '"$FI_BUCLE" web/verde'],
  ])('añade lo suyo a %s', (linea, larga) => {
    expect(lineaSinEnvoltorios(linea, entorno)).toBe(larga)
  })

  it.each([
    'cca lista',
    'claude mcp list',
    'codex login',
    'claude --settings otro.json',
    'claude --settings=otro.json',
    'claude; rm x',
    'claude $(id)',
    'pnpm dev',
    'A=1',
  ])('deja igual %s', (linea) => {
    expect(lineaSinEnvoltorios(linea, entorno)).toBe(linea)
  })

  it.each([
    ['cca auto', `cca auto ${AJUSTES} "$FI_ARRANQUE"`],
    ['codex', `codex ${CODEX} "$FI_ARRANQUE"`],
    ['grok', 'grok "$FI_ARRANQUE"'],
    ['grok login', 'grok login'],
    ['cca auto --resume 0b9c', `cca auto ${AJUSTES} --resume 0b9c`],
    ['codex resume --last', `codex ${CODEX} resume --last`],
    ['claude mcp', 'claude mcp'],
    ['pnpm dev', 'pnpm dev'],
  ])('con encargo de arranque, %s', (linea, larga) => {
    expect(lineaSinEnvoltorios(linea, { ...entorno, FI_ARRANQUE: 'Lee.' })).toBe(larga)
  })

  it('el encargo no pasa por nombre de la sesión remota', () => {
    const con = (FI_AGENTES: string, linea: string) =>
      lineaSinEnvoltorios(linea, { ...entorno, FI_AGENTES, FI_ARRANQUE: 'Lee.' })
    expect(con('claude\tcca\tauto\t--remote-control', 'cca auto --remote-control')).toBe(
      `cca auto --remote-control ${AJUSTES} "$FI_ARRANQUE"`,
    )
    expect(con('claude\tcca\t--settings\tx\t--remote-control', 'cca --settings x --remote-control')).toBe(
      'cca --settings x --remote-control -- "$FI_ARRANQUE"',
    )
  })

  it('sin las variables del daemon no escribe referencias vacías', () => {
    expect(lineaSinEnvoltorios('claude', { FI_AGENTES: 'claude\tclaude' })).toBe('claude')
    expect(lineaSinEnvoltorios('fi-bucle a/b', {})).toBe('fi-bucle a/b')
  })
})

describe('terminales reales', () => {
  /** CLI falsa: apunta con qué la llamaron y termina con código 7. */
  const FALSA = `#!/bin/sh
{ printf '%s' "\${0##*/}"; for a in "$@"; do printf ' [%s]' "$a"; done; printf ' ccd=%s\\n' "$CLAUDE_CONFIG_DIR"; } >> "$HOME/llamadas"
exit 7
`
  let senales: Senalizacion
  let manager: SessionManager
  let ajustes: string

  function instalar(nombre: string, guion = FALSA): void {
    mkdirSync(join(home, 'mis bin'), { recursive: true })
    writeFileSync(join(home, 'mis bin', nombre), guion, { mode: 0o755 })
  }

  async function arrancar(shell = '/bin/zsh'): Promise<void> {
    vi.stubEnv('SHELL', shell)
    vi.stubEnv('ZDOTDIR', undefined)
    const datos = join(home, '.termd')
    mkdirSync(datos)
    const zsh = await zshIntegrationEnv(shell, datos)
    senales = await iniciarSenalizacion(datos, join(datos, 'd.sock'), (id) => manager.get(id))
    manager = new SessionManager({ ...zsh, ...senales.entorno })
    cerrar.push(
      () => manager.disposeAll(),
      () => senales.close(),
    )
    ajustes = senales.entorno.FI_CLAUDE_SETTINGS!
  }

  function abrir(cambios: Partial<SessionOptions> = {}): { sesion: Session; salida: () => string } {
    const sesion = manager.create({ cwd: home, command: null, cols: 200, rows: 24, ...cambios })
    let salida = ''
    sesion.onOutput((datos) => (salida += datos))
    return { sesion, salida: () => salida }
  }

  const esperar = (comprobar: () => void) => vi.waitFor(comprobar, { timeout: 15_000 })
  const llamadas = () =>
    existsSync(join(home, 'llamadas'))
      ? readFileSync(join(home, 'llamadas'), 'utf8').replaceAll(ajustes, 'AJUSTES').trimEnd()
      : ''
  /** Escribe la línea y devuelve lo que recibió la CLI. */
  async function teclear(sesion: Session, linea: string): Promise<string> {
    rmSync(join(home, 'llamadas'), { force: true })
    sesion.write(`${linea}; print -r -- hecho >> llamadas\r`)
    await esperar(() => expect(llamadas()).toMatch(/(^|\n)hecho$/))
    return llamadas().replace(/\n?hecho$/, '')
  }

  // Un .zshrc hostil: opciones raras, alias, funciones propias y un PATH que reemplaza al heredado.
  const ZSHRC = `
export PATH="$HOME/mis bin:/usr/bin:/bin"
setopt ksh_arrays sh_word_split nounset warn_create_global extended_glob
alias c='claude --verbose' claude='claude --alias'
alias -g cli=pisado linea=pisado
miagente() { command miagente DEL-USUARIO "$@" }
PS1="listo> "
`
  const C = CODEX.split(' ')
    .map((parte) => `[${parte}]`)
    .join(' ')

  it('en zsh, lo tecleado a mano lleva la integración y nada más cambia', { timeout: 60_000 }, async () => {
    for (const cli of ['claude', 'codex', 'cca', 'miagente', 'con espacio']) instalar(cli)
    writeFileSync(join(home, '.zshrc'), ZSHRC)
    // Se lee después de .zshrc: también cuenta como del usuario.
    writeFileSync(join(home, '.zlogin'), 'codex-propio() { print -r -- suya >> llamadas }\n')
    configurar([
      CCA,
      { ...CCA, id: 'm', comando: 'miagente', argumentos: [] },
      { ...CCA, id: 'p', comando: 'codex-propio', argumentos: [] },
      { ...CCA, id: 'e', comando: '~/mis bin/con espacio', argumentos: ['a b'] },
      { ...CCA, id: 'n', comando: 'no-instalado', argumentos: [] },
    ])
    instalar('codex-propio')
    await arrancar()
    const { sesion, salida } = abrir()

    const casos: Array<[string, string]> = [
      ['\\claude', 'claude [--settings] [AJUSTES] ccd='],
      ['claude', 'claude [--settings] [AJUSTES] [--alias] ccd='],
      ['c', 'claude [--settings] [AJUSTES] [--alias] [--verbose] ccd='],
      [`\\claude 'arregla  "esto"' '' '*' \\$x`, `claude [--settings] [AJUSTES] [arregla  "esto"] [] [*] [$x] ccd=`],
      [`\\claude -p $'a\\nb'`, 'claude [--settings] [AJUSTES] [-p] [a\nb] ccd='],
      ['\\claude mcp list', 'claude [mcp] [list] ccd='],
      ['\\claude doctor', 'claude [doctor] ccd='],
      ['\\claude -p --settings mio.json', 'claude [-p] [--settings] [mio.json] ccd='],
      ['\\claude --settings=mio.json', 'claude [--settings=mio.json] ccd='],
      ['CLAUDE_CONFIG_DIR=/c/2 \\claude --resume 0b9c', 'claude [--settings] [AJUSTES] [--resume] [0b9c] ccd=/c/2'],
      ['cca auto', 'cca [auto] [--settings] [AJUSTES] ccd='],
      ['cca auto --resume 0b9c', 'cca [auto] [--settings] [AJUSTES] [--resume] [0b9c] ccd='],
      ['cca lista', 'cca [lista] ccd='],
      ['cca', 'cca ccd='],
      ['cca auto-no', 'cca [auto-no] ccd='],
      ['codex', `codex ${C} ccd=`],
      ['codex resume --last', `codex ${C} [resume] [--last] ccd=`],
      ['codex login', 'codex [login] ccd='],
      ["~/'mis bin/con espacio' 'a b' x-", `con espacio [a b] [x-] ccd=`],
      ["~/'mis bin/con espacio' 'a b' -x", `con espacio [a b] [--settings] [AJUSTES] [-x] ccd=`],
      ['miagente uno', 'miagente [DEL-USUARIO] [uno] ccd='],
      ['codex-propio', 'suya'],
      ['command claude', 'claude ccd='],
      // Un guion no ve las funciones.
      [`sh -c 'claude a'`, 'claude [a] ccd='],
      [`zsh -c 'claude a'`, 'claude [a] ccd='],
    ]
    for (const [linea, esperada] of casos) expect([linea, await teclear(sesion, linea)]).toEqual([linea, esperada])

    sesion.write('\\claude x-; print "codigo=$?"\r')
    await esperar(() => expect(salida()).toContain('codigo=7'))
    sesion.write('no-instalado\r')
    await esperar(() => expect(salida()).toContain('zsh: command not found: no-instalado'))
    expect(salida()).not.toMatch(/_fi_|pisado|parameter not set|created globally/)
  })

  it('la línea que escribe fi se ve corta, y el agente informa su estado', { timeout: 30_000 }, async () => {
    instalar(
      'cca',
      `#!/bin/sh
printf '{"session_id":"0b9c1c1e-3c1f-4b7e-9d55-1a2b3c4d5e6f"}' | "$(dirname "$3")/fi-senal" inicio
read linea
`,
    )
    writeFileSync(join(home, '.zshrc'), ZSHRC)
    configurar([CCA])
    await arrancar()
    for (const abierta of [abrir({ command: 'cca auto' }), abrir()]) {
      const { sesion } = abierta
      if (sesion.info().command === null) sesion.write('cca auto\r')
      await esperar(() => expect(sesion.atencion()).toMatchObject({ state: 'idle', source: 'hook' }))
      expect(await sesion.snapshot()).toMatch(/listo> cca auto(?! )/)
    }
  })

  // Lo que un shell podría interpretar, o una CLI tomar por una opción suya.
  const ENCARGO = `--bandera 'simple' "doble" $(touch X) \`touch X\` $HOME \\ *\n\tsegunda línea; touch X`
  /** Guarda cada argumento terminado en NUL, y lo que quede del encargo en su entorno. */
  const GUARDA = `#!/bin/sh
n=$(ls "$HOME"/args.* 2>/dev/null | wc -l | tr -d ' ')
{ printf '%s\\0' "$@"; printf 'entorno=%s' "\${FI_ARRANQUE-nada}"; } > "$HOME/tmp-args"
mv "$HOME/tmp-args" "$HOME/args.$n"
`
  /** Lo que recibió la ejecución `n`, sin las banderas de la integración. */
  async function argumentos(n: number): Promise<string[]> {
    const archivo = join(home, `args.${n}`)
    await esperar(() => expect(existsSync(archivo)).toBe(true))
    const quitar = new Set(['--settings', ajustes, ...CODEX.split(' ')])
    return readFileSync(archivo, 'utf8')
      .split('\0')
      .filter((argumento) => !quitar.has(argumento))
  }

  it.each([
    ['cca auto', ['auto']],
    ['codex', []],
  ])('%s recibe el encargo entero, en un argumento y una sola vez', { timeout: 60_000 }, async (command, fijos) => {
    for (const cli of ['cca', 'codex', 'claude']) instalar(cli, GUARDA)
    writeFileSync(join(home, '.zshrc'), ZSHRC)
    configurar([CCA])
    await arrancar()
    const { sesion } = abrir({ command, arranque: ENCARGO })
    // El espacio es lo que impide que `--bandera` sea una opción.
    expect(await argumentos(0)).toEqual([...fijos, ` ${ENCARGO}`, 'entorno=nada'])
    expect(sesion.info().command).toBe(command)
    expect(await sesion.snapshot()).not.toMatch(/bandera|FI_ARRANQUE|settings/)
    sesion.write(`${command}\r`)
    expect(await argumentos(1)).toEqual([...fijos, 'entorno=nada'])
    // Ni otro agente ni un shell dentro de este.
    sesion.write('\\claude\r')
    expect(await argumentos(2)).toEqual(['entorno=nada'])
    expect(existsSync(join(home, 'X'))).toBe(false)
  })

  it('el encargo no pasa por nombre de la sesión remota', { timeout: 60_000 }, async () => {
    instalar('cca', GUARDA)
    writeFileSync(join(home, '.zshrc'), ZSHRC)
    configurar([
      { ...CCA, remoto: true },
      { ...CCA, id: 'b', argumentos: ['--settings', 'x'], remoto: true },
    ])
    await arrancar()
    abrir({ command: 'cca auto --remote-control', arranque: 'Lee y dime.' })
    expect(await argumentos(0)).toEqual(['auto', '--remote-control', 'Lee y dime.', 'entorno=nada'])
    const crudo = readFileSync(join(home, 'args.0'), 'utf8').split('\0')
    expect(crudo.slice(1, 3)).toEqual(['--remote-control', '--settings'])
    abrir({ command: 'cca --settings x --remote-control', arranque: 'Lee y dime.' })
    expect(await argumentos(1)).toEqual(['x', '--remote-control', '--', 'Lee y dime.', 'entorno=nada'])
  })

  it('ni un subcomando ni reanudar lo reciben, y no queda para el siguiente', { timeout: 60_000 }, async () => {
    for (const cli of ['claude', 'codex']) instalar(cli, GUARDA)
    writeFileSync(join(home, '.zshrc'), ZSHRC)
    await arrancar()
    let n = 0
    for (const command of ['\\claude mcp', '\\claude --resume 0b9c', '\\claude --continue', 'codex resume --last']) {
      const { sesion } = abrir({ command, arranque: 'Lee y dime.' })
      const pedidos = command.split(' ').slice(1)
      expect(await argumentos(n++)).toEqual([...pedidos, 'entorno=nada'])
      sesion.write('codex\r')
      expect(await argumentos(n++)).toEqual(['entorno=nada'])
    }
  })

  it('no lo hereda lo que lancen los archivos del usuario', { timeout: 30_000 }, async () => {
    for (const cli of ['claude', 'espia']) instalar(cli, GUARDA)
    writeFileSync(join(home, '.zshenv'), 'path=("$HOME/mis bin" $path)\nespia zshenv\n')
    writeFileSync(join(home, '.zshrc'), `${ZSHRC}\nespia zshrc\n`)
    await arrancar()
    abrir({ command: '\\claude', arranque: 'Lee y dime.' })
    expect(await argumentos(0)).toEqual(['zshenv', 'entorno=nada'])
    expect(await argumentos(1)).toEqual(['zshrc', 'entorno=nada'])
    expect(await argumentos(2)).toEqual(['Lee y dime.', 'entorno=nada'])
  })

  it('si su agente no está instalado, no se lo lleva el siguiente que se teclee', { timeout: 30_000 }, async () => {
    instalar('claude', GUARDA)
    writeFileSync(join(home, '.zshrc'), ZSHRC)
    await arrancar()
    const { sesion, salida } = abrir({ command: 'codex', arranque: 'Lee y dime.' })
    await esperar(() => expect(salida()).toContain('not found: codex'))
    sesion.write('\\claude\r')
    expect(await argumentos(0)).toEqual(['entorno=nada'])
  })

  it('una palabra suelta no se confunde con un subcomando, y el encargo no pasa a otras terminales', async () => {
    expect(entornoDeTerminal(home, false, 'doctor').FI_ARRANQUE).toBe(' doctor')
    expect(entornoDeTerminal(home, false, '/informe').FI_ARRANQUE).toBe('/informe')
    expect(entornoDeTerminal(home, false)).not.toHaveProperty('FI_ARRANQUE')
    // Un daemon lanzado a mano desde una terminal con encargo lo tendría en su entorno.
    vi.stubEnv('FI_ARRANQUE', 'ajeno')
    await arrancar('/bin/bash')
    const { salida } = abrir({ command: 'echo "queda=[${FI_ARRANQUE-nada}]"', esperaPromptMs: 500 })
    await esperar(() => expect(salida()).toContain('queda=[nada]'))
  })

  it('⌃C y ⌃Z llegan al agente como sin envoltorio', { timeout: 30_000 }, async () => {
    instalar('claude', '#!/bin/sh\necho "listo $$" >> "$HOME/llamadas"\nexec sleep 60\n')
    writeFileSync(join(home, '.zshrc'), 'export PATH="$HOME/mis bin:$PATH"\nPS1="<%?>"\n')
    await arrancar()
    const { sesion, salida } = abrir({ command: 'claude' })
    await esperar(() => expect(llamadas()).toContain('listo'))
    sesion.write('\x1a')
    await esperar(() => expect(salida()).toContain('suspended'))
    sesion.write('jobs; print "hay ${#jobstates}"\r')
    await esperar(() => expect(salida()).toContain('hay 1'))
    sesion.write('fg\r')
    await esperar(() => expect(salida()).toContain('continued'))
    sesion.write('\x03')
    await esperar(() => expect(salida()).toContain('<130>'))
    expect(sesion.viva).toBe(true)
  })

  it('fi-bucle existe aunque el .zshrc reemplace el PATH, y no pisa el del usuario', { timeout: 30_000 }, async () => {
    writeFileSync(join(home, '.zshrc'), 'PATH=/usr/bin:/bin\n')
    await arrancar()
    writeFileSync(senales.entorno.FI_BUCLE!, FALSA)
    const { sesion } = abrir({ command: 'fi-bucle web/verde' })
    await esperar(() => expect(llamadas()).toBe('fi-bucle [web/verde] ccd='))
    expect(sesion.info().command).toBe('fi-bucle web/verde')
  })

  it('con el tema claro de fi, Claude recibe los ajustes claros; si no, los oscuros', async () => {
    await arrancar()
    const ajustes = async () => {
      const { sesion, salida } = abrir({ command: 'print -r -- "[${FI_CLAUDE_SETTINGS:t}]"' })
      void sesion
      await vi.waitFor(() => expect(salida()).toMatch(/\[claude-settings[a-z-]*\.json\]/), { timeout: 15_000 })
      return /\[(claude-settings[a-z-]*\.json)\]/.exec(salida())![1]
    }
    expect(await ajustes()).toBe('claude-settings.json')
    mkdirSync(join(home, '.fi'), { recursive: true })
    writeFileSync(join(home, '.fi/config.json'), '{ "tema": "claro" }')
    expect(await ajustes()).toBe('claude-settings-claro.json')
  })

  describe('encabezado', () => {
    const LINEA = 'φ v0.0.1 · ⌘K comandos'
    const marcas = (texto: string) =>
      // eslint-disable-next-line no-control-regex
      [...texto.matchAll(/\x1b\]133;([^\x07]*)\x07/g)].map(([, datos]) => datos)
    beforeEach(() => {
      vi.stubEnv('FI_VERSION', '0.0.1')
      writeFileSync(join(home, '.zshrc'), 'setopt nounset ksh_arrays warn_create_global\nPS1="<%?>listo> "\n')
    })

    it('es la primera línea de la terminal de arranque, una sola vez y sin color', { timeout: 30_000 }, async () => {
      await arrancar()
      const { sesion, salida } = abrir({ encabezado: true })
      await esperar(() => expect(salida()).toContain('<0>listo> '))
      const filas = (await sesion.snapshot()).split('\r\n')
      // eslint-disable-next-line no-control-regex
      expect(filas[0]!.replace(/\x1b\[[\d;]*m/g, '')).toBe(LINEA)
      expect(filas[1]).toBe('')
      expect(filas[2]).toContain('<0>listo> ')
      expect(salida()).toContain('\x1b[1mφ\x1b[0m\x1b[2m v0.0.1 · ⌘K comandos\x1b[0m\r\n\r\n')
      expect(marcas(salida())).toEqual(['A'])
      expect(salida().indexOf('comandos')).toBeLessThan(salida().indexOf('\x1b]133;A'))

      // Ni en el siguiente prompt ni en un zsh dentro de este.
      sesion.write('(exit 3)\r')
      await esperar(() => expect(salida()).toContain('<3>listo> '))
      sesion.write('zsh -i\r')
      await esperar(() => expect(marcas(salida()).slice(-2)).toEqual(['C', 'A']))
      sesion.write('print "queda=[${FI_ENCABEZADO-nada}]"\r')
      await esperar(() => expect(salida()).toContain('queda=[nada]'))
      expect(salida().split('⌘K comandos')).toHaveLength(2)
    })

    it('sin versión no la inventa, y un .zshrc que imprime va antes', { timeout: 30_000 }, async () => {
      vi.stubEnv('FI_VERSION', undefined)
      writeFileSync(join(home, '.zshrc'), 'print hola\nPS1="listo> "\n')
      await arrancar()
      const { salida } = abrir({ encabezado: true })
      await esperar(() => expect(salida()).toContain('listo> '))
      // eslint-disable-next-line no-control-regex
      expect(salida().replace(/\x1b\[[\d;]*m/g, '')).toMatch(/hola\r\n[^\n]*φ · ⌘K comandos\r\n\r\n/)
    })

    it('no sale en las demás terminales ni si la configuración lo apaga', { timeout: 60_000 }, async () => {
      await arrancar()
      const conComando = abrir({ command: 'print fin-comando' })
      const conPrefill = abrir({ prefill: 'print x' })
      const nueva = abrir()
      await esperar(() => expect(conComando.salida()).toMatch(/fin-comando[^]*fin-comando[^]*listo> /))
      await esperar(() => expect(conPrefill.salida()).toMatch(/listo> [^]*print x/))
      await esperar(() => expect(nueva.salida()).toContain('listo> '))
      mkdirSync(join(home, '.fi'), { mode: 0o700 })
      writeFileSync(join(home, '.fi/config.json'), '{ "encabezado": false }')
      const apagado = abrir({ encabezado: true })
      await esperar(() => expect(apagado.salida()).toContain('listo> '))
      for (const { salida } of [conComando, conPrefill, nueva, apagado]) expect(salida()).not.toContain('⌘K')
      expect(entornoDeTerminal(home, true)).not.toHaveProperty('FI_ENCABEZADO')
      // Otro valor, un error de sintaxis tras uno bueno o un archivo borrado.
      writeFileSync(join(home, '.fi/config.json'), '{,')
      expect(entornoDeTerminal(home, true)).not.toHaveProperty('FI_ENCABEZADO')
      writeFileSync(join(home, '.fi/config.json'), '{ "encabezado": "no" }')
      expect(entornoDeTerminal(home, true)).toHaveProperty('FI_ENCABEZADO')
    })
  })

  it.each([
    ['bash', '/bin/bash', '.bash_profile'],
    ['un zsh que movió ZDOTDIR', '/bin/zsh', '.zshenv'],
  ])('en %s la línea de fi lleva la integración a la vista', { timeout: 30_000 }, async (_caso, shell, archivo) => {
    instalar('cca')
    configurar([CCA])
    mkdirSync(join(home, 'z'))
    writeFileSync(join(home, archivo), 'export PATH="$HOME/mis bin:$PATH" ZDOTDIR="$HOME/z"\n')
    writeFileSync(join(home, 'z/.zshrc'), '')
    await arrancar(shell)
    const { sesion } = abrir({ command: 'cca auto', esperaPromptMs: 1_000 })
    await esperar(() => expect(llamadas()).toBe('cca [auto] [--settings] [AJUSTES] ccd='))
    expect(sesion.info().command).toBe('cca auto')

    instalar('cca', GUARDA)
    abrir({ command: 'cca auto', arranque: ENCARGO, esperaPromptMs: 1_000 })
    expect((await argumentos(0)).slice(0, 2)).toEqual(['auto', ` ${ENCARGO}`])
    expect(existsSync(join(home, 'X'))).toBe(false)
  })
})
