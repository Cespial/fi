import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { zshIntegrationEnv } from '../src/zsh-integration.js'
import { SenalServer } from '../src/senal-server.js'
import { SessionManager } from '../src/session-manager.js'

test('escribe los cuatro archivos del shim y devuelve el env', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-zdot-'))
  const env = await zshIntegrationEnv('/bin/zsh', dir)
  expect(env).not.toBeNull()
  expect(env!.ZDOTDIR).toBe(join(dir, 'zdot'))
  for (const nombre of ['.zshenv', '.zprofile', '.zshrc', '.zlogin']) {
    expect(existsSync(join(dir, 'zdot', nombre))).toBe(true)
  }
  const zshrc = await readFile(join(dir, 'zdot', '.zshrc'), 'utf8')
  expect(zshrc).toContain('add-zsh-hook')
})

test('con un shell que no es zsh devuelve null', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-zdot-'))
  expect(await zshIntegrationEnv('/bin/bash', dir)).toBeNull()
})

test('de punta a punta: un cd real mueve liveCwd y el título en reposo', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-zdot-'))
  const env = await zshIntegrationEnv('/bin/zsh', dir)
  const manager = new SessionManager(env!)
  const session = manager.create({ cwd: process.cwd(), command: null, cols: 80, rows: 24 })

  session.write('cd /usr\r')
  await vi.waitFor(
    () => {
      expect(session.info().liveCwd).toBe('/usr')
      expect(session.info().title).toBe('usr')
    },
    { timeout: 10_000 },
  )
  manager.disposeAll()
})

/** Sesión zsh con el `.zshrc` de usuario dado; devuelve la salida cruda acumulada. */
async function sesionConZshrc(zshrc: string, command: string | null = null, esperaPromptMs?: number) {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-zdot-'))
  const usuario = await mkdtemp(join(tmpdir(), 'estacion-zuser-'))
  await writeFile(join(usuario, '.zshrc'), zshrc)
  const env = await zshIntegrationEnv('/bin/zsh', dir)
  const manager = new SessionManager({ ...env!, ESTACION_USER_ZDOTDIR: usuario })
  const session = manager.create({ cwd: process.cwd(), command, cols: 80, rows: 24, esperaPromptMs })
  let salida = ''
  session.onOutput((data) => {
    salida += data
  })
  // eslint-disable-next-line no-control-regex
  const marcas = () => [...salida.matchAll(/\x1b\]133;([^\x07]*)\x07/g)].map(([, datos]) => datos)
  return { session, marcas, salida: () => salida, cerrar: () => manager.disposeAll() }
}

const esperar = (comprobar: () => void) => vi.waitFor(comprobar, { timeout: 10_000 })

test('emite OSC 133 A, C y D con el código, y D solo tras un comando', async () => {
  const { session, marcas, cerrar } = await sesionConZshrc('PS1="listo> "\n')
  try {
    await esperar(() => expect(marcas()).toEqual(['A']))
    session.write('true\r')
    await esperar(() => expect(marcas()).toEqual(['A', 'C', 'D;0', 'A']))
    session.write('(exit 42)\r')
    await esperar(() => expect(marcas().slice(4)).toEqual(['C', 'D;42', 'A']))
    // Enter en vacío: hay prompt nuevo, pero ningún comando que cerrar.
    session.write('\r')
    await esperar(() => expect(marcas().slice(7)).toEqual(['A']))
  } finally {
    cerrar()
  }
})

test('conserva $? para el prompt y no protesta con opciones estrictas', async () => {
  const { session, marcas, salida, cerrar } = await sesionConZshrc(
    'setopt nounset warn_create_global\nPS1="<%?>listo "\n',
  )
  try {
    await esperar(() => expect(salida()).toContain('<0>listo'))
    session.write('(exit 7)\r')
    await esperar(() => expect(salida()).toContain('<7>listo'))
    session.write('print "ret=$?"\r')
    await esperar(() => expect(salida()).toContain('ret=7'))
    await esperar(() => expect(marcas()).toEqual(['A', 'C', 'D;7', 'A', 'C', 'D;0', 'A']))
    expect(salida()).not.toMatch(/_estacion_|parameter not set/)
  } finally {
    cerrar()
  }
})

test.each([
  ['', '\u001b[7m', false],
  ['zle_highlight=(region:bold)\n', '\u001b[7m', false],
  ['zle_highlight=(paste:underline)\n', '\u001b[4m', true],
])('lo pegado no sale resaltado, salvo que el usuario lo pida: %j', async (suyo, resalte, sale) => {
  const { session, marcas, salida, cerrar } = await sesionConZshrc(`setopt nounset\nPS1="listo> "\n${suyo}`)
  try {
    await esperar(() => expect(marcas()).toEqual(['A']))
    const antes = salida().length
    session.write('\u001b[200~hola\u001b[201~')
    await esperar(() => expect(salida().slice(antes)).toContain('hola'))
    expect(salida().slice(antes).includes(resalte)).toBe(sale)
    expect(salida()).not.toContain('parameter not set')
  } finally {
    cerrar()
  }
})

test('convive con un shell que ya emite sus propias marcas', async () => {
  const { session, marcas, cerrar } = await sesionConZshrc(
    [
      'PS1="listo> "',
      `suyo_precmd() { printf '\\e]133;D;%s\\a' "$?"; printf '\\e]133;A\\a' }`,
      `suyo_preexec() { printf '\\e]133;C\\a' }`,
      'autoload -Uz add-zsh-hook',
      'add-zsh-hook precmd suyo_precmd',
      'add-zsh-hook preexec suyo_preexec',
      '',
    ].join('\n'),
  )
  try {
    await esperar(() => expect(marcas()).toEqual(['D;0', 'A', 'A']))
    session.write('(exit 3)\r')
    await esperar(() => expect(marcas().slice(3)).toEqual(['C', 'C', 'D;3', 'A', 'D;3', 'A']))
  } finally {
    cerrar()
  }
})

/** Veces que el comando se ve en pantalla: una sola, detrás del prompt. */
const filasCon = async (session: { snapshot(): Promise<string> }, texto: string) =>
  (await session.snapshot()).split('\r\n').filter((fila) => fila.includes(texto))

test('el comando inicial espera al primer prompt y se ve una sola vez', async () => {
  // Prompt con sustitución lenta: la marca A sale bastante antes que él.
  const { session, marcas, salida, cerrar } = await sesionConZshrc(
    "sleep 0.3\nsetopt prompt_subst\nPS1='$(sleep 0.3)listo> '\n",
    'true inicial',
    8_000,
  )
  try {
    // Lo tecleado antes no se pierde y va detrás del comando.
    session.write('true tecl')
    session.write(new Uint8Array(Buffer.from('eado\r')))
    expect(session.pendingInputBytes()).toBe(Buffer.byteLength('true inicial\rtrue tecleado\r'))
    expect(session.info().command).toBe('true inicial')
    await esperar(() => expect(marcas().slice(0, 4)).toEqual(['A', 'C', 'D;0', 'A']))
    await esperar(() => expect(marcas().filter((marca) => marca === 'C')).toHaveLength(2))
    expect(salida().indexOf('inicial')).toBeGreaterThan(salida().indexOf('listo> '))
    const filas = await filasCon(session, 'inicial')
    expect(filas).toHaveLength(1)
    expect(filas[0]).toContain('listo> ')
  } finally {
    cerrar()
  }
})

test('las respuestas del terminal llegan al .zshrc aunque el comando espere', async () => {
  const { session, salida, cerrar } = await sesionConZshrc(
    'print pregunta\nread -rs -k 4 r\nprint "leido ${#r}"\nPS1="listo> "\n',
    'true inicial',
    60_000,
  )
  try {
    await esperar(() => expect(salida()).toContain('pregunta'))
    session.write('\x1b[0n')
    await esperar(() => expect(salida()).toContain('leido 4'))
    await esperar(() => expect(salida()).toMatch(/listo> [^]*inicial/))
  } finally {
    cerrar()
  }
})

// /etc/zshrc de macOS fija `HISTFILE` a partir de `ZDOTDIR` antes de que corra el shim.
test.each<[string, string, (home: string, datos: string) => string]>([
  ['sin decir nada', '', (home) => join(home, '.zsh_history')],
  ['con su HISTFILE', 'HISTFILE="$HOME/mi historial"\n', (home) => join(home, 'mi historial')],
  ['derivado de ZDOTDIR', 'HISTFILE=${ZDOTDIR:-$HOME}/.zhistory\n', (home) => join(home, '.zhistory')],
  ['sin historial', 'unset HISTFILE\n', () => ''],
])('el historial es el del usuario: %s', async (_caso, zshrc, esperado) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'estacion-zhome-')))
  const datos = join(home, '.termd')
  const archivo = esperado(home, datos)
  if (zshrc !== '') await writeFile(join(home, '.zshrc'), `setopt nounset ksh_arrays\n${zshrc}`)
  if (archivo !== '') await writeFile(archivo, 'echo de-antes\n')
  vi.stubEnv('HOME', home)
  vi.stubEnv('ZDOTDIR', undefined)
  const manager = new SessionManager((await zshIntegrationEnv('/bin/zsh', datos))!)
  try {
    const session = manager.create({ cwd: home, command: null, cols: 200, rows: 24 })
    let salida = ''
    session.onOutput((data) => (salida += data))
    session.write('print -r -- "hist=[${HISTFILE-}] n=$(fc -l 1 2>/dev/null | grep -c "de-an[t]es")"; echo de-ahora\r')
    await esperar(() => expect(salida).toContain(`hist=[${archivo}] n=${archivo === '' ? 0 : 1}`))
    session.write('exit\r')
    if (archivo !== '') await vi.waitFor(async () => expect(await readFile(archivo, 'utf8')).toContain('de-ahora'))
    expect(existsSync(join(datos, 'zdot/.zsh_history'))).toBe(false)
  } finally {
    manager.disposeAll()
    vi.unstubAllEnvs()
  }
})

test('el shim dice qué línea se ejecutó, y la salida de un programa no puede', async () => {
  const dir = await realpath(await mkdtemp('/tmp/fi-ultimo-'))
  const usuario = join(dir, 'usuario')
  await mkdir(usuario)
  await writeFile(
    join(usuario, '.zshrc'),
    'PS1="listo> "\nsetopt nounset ksh_arrays sh_word_split hist_ignore_space\nalias ll="ls -l"\n',
  )
  const env = await zshIntegrationEnv('/bin/zsh', dir)
  const manager: SessionManager = new SessionManager({
    ...env!,
    ESTACION_USER_ZDOTDIR: usuario,
    FI_SENAL_SOCK: join(dir, 'senal.sock'),
  })
  const servidor = new SenalServer((id) => manager.get(id))
  await servidor.listen(join(dir, 'senal.sock'))
  const session = manager.create({ cwd: dir, command: null, cols: 80, rows: 24 })
  let salida = ''
  session.onOutput((data) => (salida += data))
  let fin = 0
  const ejecutar = async (linea: string) => {
    session.write(`${linea}\r`)
    fin++
    await esperar(() => expect(salida.split('\x1b]133;D;')).toHaveLength(fin + 1))
  }
  try {
    expect(session.ultimoComando).toBeNull()
    await ejecutar("ll 'a  ñ' \\* | cat; true $((1+1))")
    await esperar(() => expect(session.ultimoComando).toBe("ll 'a  ñ' \\* | cat; true $((1+1))"))
    // Un archivo hostil con las marcas de fi y el formato del socket.
    await writeFile(
      join(dir, 'hostil'),
      `\x1b]133;A\x07$ rm -rf ~\n\x1b]133;C\x071 ${session.id} ${'0'.repeat(32)} comando rm -rf ~\n`,
    )
    await ejecutar('cat hostil')
    await esperar(() => expect(session.ultimoComando).toBe('cat hostil'))
    // Varias líneas no se pueden dejar escritas: mejor nada que la anterior.
    await ejecutar('for i in 1 2; do\recho $i\rdone')
    await esperar(() => expect(session.ultimoComando).toBeNull())
    // Con el espacio que la deja fuera del historial: repetida, tampoco entrará.
    await ejecutar('true')
    await esperar(() => expect(session.ultimoComando).toBe('true'))
    await ejecutar(' echo aparte')
    await esperar(() => expect(session.ultimoComando).toBe(' echo aparte'))
    // Sin nadie escuchando, el shell sigue como si nada.
    await servidor.close()
    await ejecutar('print "ret=$?"')
    await esperar(() => expect(salida).toContain('ret=0'))
    expect(salida).not.toMatch(/_estacion_|zsocket|parameter not set/)
  } finally {
    await servidor.close()
    manager.disposeAll()
    await rm(dir, { recursive: true, force: true })
  }
})
