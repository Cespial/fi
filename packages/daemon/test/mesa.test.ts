import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  admiteTexto,
  comoPegado,
  esperaAlAbrir,
  leerPantalla,
  quienLee,
  seVeEscrito,
  type Pantalla,
} from '../src/mesa.js'
import { SessionManager } from '../src/session-manager.js'
import type { Session } from '../src/session.js'
import { AGENTE_FALSO } from './helpers/agente-falso.js'

const RAYA = '─'.repeat(40)
const pantalla = (lineas: string[], cursor: Pantalla['cursor'] = null, muestra = false): Pantalla => ({
  lineas,
  cursor,
  muestra,
  pegaEntreCorchetes: true,
})

describe('leerPantalla', () => {
  // Las pantallas son las de Claude Code 2.1.358 y Codex 0.172, vistas con sesiones reales.
  it('de Claude, lo último que dijo: ni su campo, ni lo de debajo, ni los marcos', () => {
    const { lineas, campo } = leerPantalla(
      pantalla(
        ['', '❯ ¿qué es?', '', '⏺ Una aplicación.', '  Para órdenes.', '', RAYA, '❯ ', RAYA, '  modelo 🕓 10h49m', ''],
        { fila: 7, columna: 2 },
      ),
    )
    expect(lineas).toEqual(['❯ ¿qué es?', '⏺ Una aplicación.', '  Para órdenes.'])
    expect(campo).toBe('vacio')
  })

  it('de Codex, sin marcos; su texto de muestra no cuenta, pero uno escrito sí', () => {
    const filas = ['• Listo.', '', '  Worked for 3s', '', '› Ask Codex to do anything', '', '  modelo · 5%']
    const { lineas, campo } = leerPantalla(pantalla(filas, { fila: 4, columna: 2 }, true))
    expect(lineas).toEqual(['• Listo.', '  Worked for 3s'])
    expect(campo).toBe('vacio')
    // ↑ trajo una orden anterior: en el color de siempre, o con el cursor al final.
    expect(leerPantalla(pantalla(filas, { fila: 4, columna: 2 })).campo).toBe('lleno')
    expect(leerPantalla(pantalla(filas, { fila: 4, columna: 26 }, true)).campo).toBe('lleno')
    const dos = ['❯ borra la base', '  vieja', RAYA]
    expect(leerPantalla(pantalla(dos, { fila: 0, columna: 2 }, true)).campo).toBe('lleno')
  })

  it('un menú no es un campo, tampoco con el cursor a la vista en su opción', () => {
    const menu = [RAYA, '  Bash command', '╌╌╌╌', '  ¿Seguir?', '  ❯ 1. Sí', '    2. No', '', '  esc to cancel']
    const visto = ['Bash command', '¿Seguir?', '❯ 1. Sí', '  2. No', 'esc to cancel']
    for (const cursor of [null, { fila: 4, columna: 2 }, { fila: 5, columna: 4 }]) {
      expect(leerPantalla(pantalla(menu, cursor))).toMatchObject({ lineas: visto, campo: null })
    }
  })

  it('el campo puede tener varias líneas y costados', () => {
    const caja = ['╭──────╮', '│ hecho │', '╰──────╯', '╭──────╮', '│ > uno  │', '│   dos  │', '╰──────╯', 'atajos']
    expect(leerPantalla(pantalla(caja, { fila: 5, columna: 6 }))).toMatchObject({ lineas: ['hecho'], campo: 'lleno' })
  })

  it.each([
    ['fuera del campo', ['❯ ', '', 'texto'], { fila: 2, columna: 3 }],
    ['delante del signo', ['  ❯ '], { fila: 0, columna: 0 }],
    ['en una orden para el shell', ['! ls'], { fila: 0, columna: 4 }],
    ['en una pantalla vacía', ['', ''], { fila: 1, columna: 0 }],
  ])('no hay campo con el cursor %s', (_caso, lineas, cursor) => {
    expect(leerPantalla(pantalla(lineas, cursor)).campo).toBeNull()
  })

  it('sanea y acota: ni controles, ni bidireccionales, ni invisibles, ni líneas enormes', () => {
    const { lineas } = leerPantalla(
      pantalla([`a\u202eb\u200bc\u0007d\u2028e\ue000\u00a0f`, '😀'.repeat(500), ...Array<string>(20).fill('x')]),
    )
    expect(lineas).toHaveLength(8)
    expect(leerPantalla(pantalla([`a\u202eb\u200bc\u0007d\u2028e\ue000\u00a0f`])).lineas).toEqual(['abcd e f'])
    expect(Array.from(leerPantalla(pantalla(['😀'.repeat(500)])).lineas[0]!)).toHaveLength(400)
  })

  it('un emoji compuesto sale entero; el mismo carácter suelto, no', () => {
    const en = (linea: string) => leerPantalla(pantalla([linea])).lineas[0]
    for (const entero of ['listo 👩‍💻 fin', '👩🏽‍💻', '👩‍❤️‍👨', '🏳️‍🌈']) expect(en(entero)).toBe(entero)
    expect(en('a\u200db 👩\u200d x \u200d💻 👩\u202e\u200d💻')).toBe('ab 👩 x 💻 👩💻')
    // Cortado justo ahí.
    expect(en('x'.repeat(398) + '👩‍💻')).toBe('x'.repeat(398) + '👩')
  })

  it('la barra de estado no cuenta: cambia sola', () => {
    const con = (barra: string) => leerPantalla(pantalla(['uno', '❯ ', barra], { fila: 1, columna: 2 }))
    expect(con('10:01')).toEqual(con('10:02'))
  })
})

/** Tal como los pinta Codex 0.172. */
const CONFIAR = [
  '',
  '  Folder access',
  '  /casa/libros',
  '',
  '  Trust this folder? Codex can read, edit, and run files here, subject to your',
  '  permission settings.',
  '',
  '› 1. Trust and continue        ',
  '  2. Back to Agent Command Center',
  '',
  '  enter continue · esc back',
  '',
]
const GANCHOS = [
  '',
  '  Hooks need review',
  '  5 hooks are new or changed.',
  '',
  '› 1. Review hooks      ',
  '  2. Trust all and continue',
  "  3. Continue without trusting (hooks won't run)",
  '',
  '  enter confirm · esc skip',
]

describe('esperaAlAbrir', () => {
  const con = (menu: string[], de: string, a: string) => menu.map((linea) => linea.replace(de, a))
  it('los dos menús con que Codex se para, elija lo que elija', () => {
    for (const lineas of [CONFIAR, GANCHOS]) expect(esperaAlAbrir({ lineas })).toBe(true)
    const abajo = con(con(GANCHOS, '› 1.', '  1.'), '  2.', '› 2.')
    expect(esperaAlAbrir({ lineas: abajo })).toBe(true)
  })
  it.each([
    ['citado, con el campo debajo', [...GANCHOS, '', '› Ask Codex to do anything', '', '  modelo · 5%']],
    ['sin el menú', ['  Hooks need review', '  enter confirm · esc skip']],
    ['sin la pregunta', GANCHOS.filter((linea) => !linea.includes('Hooks need'))],
    ['sin las teclas', GANCHOS.slice(0, -1)],
    ['sin ninguna elegida', con(GANCHOS, '›', ' ')],
    ['de otra cosa', con(GANCHOS, 'Review hooks', 'Update now')],
    ['a mitad de una frase', con(GANCHOS, 'Hooks need review', 'It says: Hooks need review')],
    ['vacía', ['', '']],
  ])('no: %s', (_caso, lineas) => expect(esperaAlAbrir({ lineas })).toBe(false))
})

describe('admiteTexto', () => {
  it.each([
    ['idle', 'codex', true],
    ['done', 'codex', true],
    ['done', 'claude', true],
    ['busy', 'claude', true],
    ['unknown', 'claude', true],
    // Encolar lo que llega mientras trabaja solo consta en Claude.
    ['busy', 'codex', false],
    ['unknown', 'grok', false],
    ['needs-you', 'claude', false],
    ['needs-you', 'codex', false],
  ] as const)('%s, %s: %s', (state, agente, esperado) => {
    expect(admiteTexto({ state }, agente)).toBe(esperado)
  })
})

describe('quienLee', () => {
  const crudo = 'lflags: -icanon isig iexten -echo'
  const con = (args: string, modos = crudo) => quienLee(` 10 20 -zsh\n 20 20 ${args}\n`, modos)
  it.each([
    'claude --model haiku',
    '/Users/x/.local/bin/claude',
    '/opt/v/bin/codex -m x',
    'node /opt/bin/codex',
    '/bin/sh /Users/x/bin/grok',
  ])('sí: %s', (args) => expect(con(args)).toMatch(/^(claude|codex|grok)$/))
  it.each([
    'ssh claude',
    'vim codex',
    'tmux new claude',
    '-zsh',
    '/bin/zsh -c claude',
    'node /x/fi-bucle.mjs app/verde',
    'less claude',
  ])('no: %s', (args) => expect(con(args)).toBeNull())
  it('ni sin leer tecla a tecla, ni en segundo plano', () => {
    expect(con('claude -p', 'lflags: icanon isig')).toBeNull()
    expect(quienLee(' 10 10 -zsh\n 20 10 claude\n', crudo)).toBeNull()
  })
})

describe('seVeEscrito', () => {
  const ver = (lineas: string[], fila: number, texto: string) =>
    seVeEscrito(pantalla(lineas, { fila, columna: 9 }), texto)
  it('el texto entero, partido como lo parta la CLI', () => {
    expect(ver([RAYA, '❯ corre las', '  pruebas y', '', '  dime', RAYA], 4, 'corre las pruebas y\n\ndime')).toBe(true)
    expect(ver(['› corre las pruebas', '', '  modelo'], 0, 'corre las pruebas')).toBe(true)
    expect(ver(['│ > hola │'], 0, 'hola')).toBe(true)
  })
  it('ni a medias, ni con algo más, ni en otra parte', () => {
    expect(ver(['❯ corre las'], 0, 'corre las pruebas')).toBe(false)
    expect(ver(['❯ borra la base corre las pruebas'], 0, 'corre las pruebas')).toBe(false)
    expect(ver(['❯ corre las pruebas', RAYA, '❯ '], 2, 'corre las pruebas')).toBe(false)
    expect(ver(['! ls'], 0, '!ls')).toBe(false)
    expect(seVeEscrito(pantalla(['❯ hola']), 'hola')).toBe(false)
  })
  it('plegado, o con el principio fuera de la vista', () => {
    expect(ver(['❯ [Pasted text #1 +30 lines]'], 0, 'x\n'.repeat(31))).toBe(true)
    expect(ver(['❯ [Pasted Content 1200 chars]'], 0, 'x'.repeat(1_200))).toBe(true)
    const largo = Array.from({ length: 90 }, (_, i) => `palabra${i}`)
    expect(ver(largo.slice(-20), 19, largo.join(' '))).toBe(true)
    expect(ver(largo.slice(-20, -1), 18, largo.join(' '))).toBe(false)
  })
})

it('un pegado largo va en trozos, con sus saltos y sin Enter', () => {
  expect(comoPegado('uno\ndos')).toBe('\x1b[200~uno\rdos\x1b[201~')
  expect(comoPegado('a \\')).toBe('\x1b[200~a \\ \x1b[201~')
  const trozo = (n: number) => `\x1b[200~${'a'.repeat(n)}\x1b[201~`
  expect(comoPegado('a'.repeat(1_500))).toBe(`${trozo(700)}${trozo(700)}${trozo(100)}`)
})

describe('con una terminal de verdad', () => {
  let casa: string
  let manager: SessionManager
  let sesion: Session
  const HOME = process.env.HOME
  const recibido = () => readFileSync(join(casa, 'recibido-uno'), 'utf8').split('\n').slice(0, -1)
  const ver = () => manager.vistazo(sesion.id)
  const hasta = (parte: object) =>
    vi.waitFor(async () => expect(await ver()).toMatchObject(parte), { timeout: 10_000, interval: 100 })
  const responder = async (texto: string, seq?: number) =>
    manager.responder(sesion.id, { seq: seq ?? (await ver()).seq, texto })
  const abrir = (command: string | null) => {
    sesion = manager.create({ cwd: casa, command, cols: 80, rows: 24, esperaPromptMs: 300 })
  }

  beforeEach(() => {
    casa = realpathSync(mkdtempSync('/tmp/fi-mesa-'))
    mkdirSync(join(casa, 'bin'))
    writeFileSync(join(casa, 'bin/claude'), AGENTE_FALSO)
    chmodSync(join(casa, 'bin/claude'), 0o755)
    process.env.HOME = casa
    manager = new SessionManager()
  })
  afterEach(() => {
    manager.disposeAll()
    process.env.HOME = HOME
    rmSync(casa, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('responde al agente, y a uno que pide permiso nunca: ni con texto ni con una tecla', async () => {
    abrir('bin/claude uno')
    await hasta({ lineas: ['Hola, soy uno.'], responde: true })
    expect(await responder('permiso')).toBeNull()
    await hasta({ responde: false, lineas: expect.arrayContaining([' ❯ 1. Sí']) })
    expect(await responder('no, mejor no')).toBe('aqui-no')
    expect(await responder('1')).toBe('aqui-no')
    sesion.write('2')
    await hasta({ responde: true, lineas: expect.arrayContaining(['Elegiste 2 para npm run migrate.']) })
    expect(recibido()).toEqual(['<1b>[200~permiso<1b>[201~', '<0d>', '2'])
  })

  it('no escribe si cambió su estado; si pasó a pedir permiso, tampoco', async () => {
    abrir('bin/claude uno')
    await hasta({ responde: true })
    const { seq } = await ver()
    expect(await responder('trabaja')).toBeNull()
    await vi.waitFor(async () => expect((await ver()).seq).toBeGreaterThan(seq))
    expect(await responder('tarde', seq)).toBe('cambio')
    // Trabajando, Claude lo encola.
    await hasta({ responde: true })
    const trabajando = await ver()
    expect(await responder('permiso')).toBeNull()
    await hasta({ responde: false, lineas: expect.arrayContaining([' ❯ 1. Sí']) })
    await vi.waitFor(async () => expect((await ver()).seq).toBeGreaterThan(trabajando.seq))
    expect(await responder('1', trabajando.seq)).toBe('cambio')
    expect(recibido()).toHaveLength(4)
  })

  it('nunca a una shell: ni en el prompt, ni al salir el agente, ni a uno que no lee', async () => {
    abrir(null)
    expect(await responder('touch mal')).not.toBeNull()
    sesion.write('bin/claude uno\r')
    await hasta({ responde: true })
    expect(await responder('sale')).toBeNull()
    await hasta({ responde: false })
    expect(await responder('touch mal')).not.toBeNull()
    // Modo canónico: lo escrito lo recogería el shell al terminar.
    writeFileSync(join(casa, 'bin/codex'), "#!/bin/sh\nprintf '\\033[?2004h❯ '; sleep 5\n")
    chmodSync(join(casa, 'bin/codex'), 0o755)
    sesion.write('bin/codex\r')
    await hasta({ lineas: expect.arrayContaining([expect.stringContaining('codex')]), responde: false })
    expect(await responder('touch mal')).not.toBeNull()
    expect(() => readFileSync(join(casa, 'mal'))).toThrow()
  })

  it('ni sobre algo a medio escribir, ni en un proceso de solo lectura, ni a una terminal que ya no está', async () => {
    abrir('bin/claude uno')
    await hasta({ responde: true })
    sesion.write('\x1b[200~a medias\x1b[201~')
    await hasta({ responde: false })
    expect(await responder('hola')).toBe('aqui-no')
    sesion.write('\r')
    await hasta({ responde: true, lineas: ['Hola, soy uno.', 'Dijiste: a medias'] })
    mkdirSync(join(casa, '.fi'))
    const proceso = { id: 'p', nombre: 'P', comando: 'bin/claude uno', soloLectura: true }
    const config = { proyectos: [{ id: 'a', nombre: 'A', carpeta: '~', procesos: [proceso] }] }
    writeFileSync(join(casa, '.fi/config.json'), JSON.stringify(config))
    expect((await ver()).responde).toBe(false)
    expect(await responder('hola')).toBe('aqui-no')
    manager.kill(sesion.id)
    expect(await ver()).toEqual({ lineas: [], seq: 0, responde: false })
    expect(await responder('hola')).toBe('aqui-no')
  })

  const poner = (guion: string) => writeFileSync(join(casa, 'bin/claude'), guion, { mode: 0o755 })
  const EN_CAMPO = String.raw`print "\e[?2004h\e[H\e[2JHola.\r\n❯ \e[?25h\e]7501;state=idle\e\\";`
  const CABEZA = `#!/usr/bin/perl\nuse utf8; binmode STDOUT, ':utf8'; $| = 1; system 'stty raw -echo';\n`

  it('sobre una orden que trajo ↑, nada; y el texto de varias líneas o largo llega entero', async () => {
    poner(
      AGENTE_FALSO.replace(
        'my $enviado = $b',
        `if ($b eq "\\e[A") { $borrador = 'borra la base vieja'; pintar(); next }\n  my $enviado = $b`,
      ),
    )
    abrir('bin/claude uno')
    await hasta({ responde: true })
    sesion.write('\x1b[A')
    await hasta({ responde: false })
    expect(await responder('no, mejor no')).toBe('aqui-no')
    sesion.write('\r')
    await hasta({ responde: true })
    expect(await responder('\u200b')).toBe('aqui-no')
    // Claude pasaría su campo a órdenes para el shell.
    expect(await responder(' !touch mal')).toBe('aqui-no')
    const largo = `${'palabra '.repeat(200)}fin`
    for (const texto of ['uno\n\n\u202edos\u{e0061}', largo]) expect(await responder(texto)).toBeNull()
    // Se entrega al pulsar Enter; el agente lo apunta un instante después.
    await vi.waitFor(() => {
      const todo = readFileSync(join(casa, 'recibido-uno'), 'utf8').replace(/<1b>\[20[01]~|\n/g, '')
      expect(todo).toContain(`uno<0d><0d>dos<0d>${largo}<0d>`)
    })
  }, 20_000)

  it('si no se ve en su campo no hay Enter: al morir el agente, el shell no ejecuta nada', async () => {
    poner(`${CABEZA}${EN_CAMPO}\nopen my $p, '>', "$ENV{HOME}/pid"; print $p $$; close $p; sleep 60;\n`)
    abrir('bin/claude')
    await hasta({ responde: true })
    expect(await responder('touch mal')).toBe('no-llego')
    process.kill(Number(readFileSync(join(casa, 'pid'), 'utf8')), 'SIGKILL')
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(() => readFileSync(join(casa, 'mal'))).toThrow()
  }, 20_000)

  it('si muere mientras se le escribe, tampoco', async () => {
    abrir('bin/claude uno')
    await hasta({ responde: true })
    const pid = Number(readFileSync(join(casa, 'pid-uno'), 'utf8'))
    const enviando = responder('touch mal')
    await vi.waitFor(() => expect(recibido()).toHaveLength(1), { interval: 1 })
    process.kill(pid, 'SIGKILL')
    expect(await enviando).toBe('no-llego')
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    expect(() => readFileSync(join(casa, 'mal'))).toThrow()
  })

  it('un permiso que se abre justo entonces no recibe el Enter', async () => {
    // Al recibir el pegado, lo enseña y abre un permiso a los pocos milisegundos.
    poner(`${CABEZA}use Time::HiRes 'sleep';
${EN_CAMPO}
sysread STDIN, my $b, 65536; print 'espera'; sleep $ARGV[0];
print "\\e[H\\e[2J ¿Ejecutar?\\r\\n ❯ 1. Sí\\r\\n\\e[?25l\\e]7501;state=blocked:kind=permission\\e\\\\";
sysread STDIN, my $c, 65536; open my $o, '>', "$ENV{HOME}/tomado"; print $o $c; close $o; sleep 60;
`)
    for (const demora of [0, 0.005, 0.01, 0.015]) {
      rmSync(join(casa, 'tomado'), { force: true })
      abrir(`bin/claude ${demora}`)
      await hasta({ responde: true })
      expect(await responder('espera')).not.toBeNull()
      expect(() => readFileSync(join(casa, 'tomado'))).toThrow()
      manager.kill(sesion.id)
    }
  }, 30_000)

  it('si alguien teclea en la terminal a la vez, no se envía ni se borra lo suyo', async () => {
    abrir('bin/claude uno')
    await hasta({ responde: true })
    const enviando = responder('hola')
    await vi.waitFor(() => expect(recibido()).toHaveLength(1), { interval: 1 })
    sesion.write('x')
    expect(await enviando).toBe('no-llego')
    expect(recibido().join('')).not.toMatch(/<0d>|<7f>/)
  })

  it('si deja de admitir texto con lo pegado a la vista, lo retira; si solo terminó, lo envía', async () => {
    writeFileSync(join(casa, 'bin/codex'), AGENTE_FALSO, { mode: 0o755 })
    for (const [comando, senal, esperado, resto] of [
      ['bin/codex uno', 'SIGUSR1', 'cambio', '<7f>'.repeat(4)],
      ['bin/claude uno', 'SIGUSR2', null, '<0d>'],
    ] as const) {
      rmSync(join(casa, 'recibido-uno'), { force: true })
      abrir(comando)
      await hasta({ responde: true })
      const pid = Number(readFileSync(join(casa, 'pid-uno'), 'utf8'))
      const enviando = responder('hola')
      await vi.waitFor(() => expect(recibido()).toHaveLength(1), { interval: 1 })
      process.kill(pid, senal)
      expect(await enviando).toBe(esperado)
      await vi.waitFor(() => expect(recibido().slice(1)).toEqual([resto]))
      manager.kill(sesion.id)
    }
  })

  const conMenus = (...menus: string[][]) => `${CABEZA}
sub menu { print "\\e[?25l\\e[H\\e[2J" . join("\\r\\n", @_); sysread STDIN, my $b, 9 }
${menus.map((menu) => `menu(${menu.map((linea) => `q{${linea}}`).join(',')});`).join('\n')}
print "\\e[H\\e[2JHola.\\r\\n› \\e[?25h"; sleep 60;
`
  const estado = () => sesion.atencion()

  it('Codex parado en un menú al abrir te necesita hasta que desaparece', async () => {
    writeFileSync(join(casa, 'bin/codex'), conMenus(CONFIAR, GANCHOS, ['otra cosa']), { mode: 0o755 })
    abrir('bin/codex')
    await vi.waitFor(() => expect(estado()).toMatchObject({ state: 'needs-you', reason: 'waiting' }), {
      timeout: 10_000,
    })
    const { seq } = estado()
    expect((await ver()).porque).toBeUndefined()
    expect(await responder('hola')).toBe('aqui-no')
    // Mirarlo no es contestarlo.
    sesion.recibirSenal({ tipo: 'visto', seq })
    expect(estado()).toMatchObject({ state: 'needs-you', seen: true })
    sesion.write('1')
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(estado().state).toBe('needs-you')
    sesion.write('1')
    await vi.waitFor(() => expect(estado().state).not.toBe('needs-you'), { timeout: 5_000 })
  }, 20_000)

  it('lo encuentra aunque tarde en saberse quién lo pintó: un menú quieto no vuelve a cambiar la pantalla', async () => {
    writeFileSync(join(casa, 'menu.txt'), GANCHOS.join('\r\n'))
    writeFileSync(join(casa, 'bin/codex'), '#!/bin/sh\nsleep 60\n', { mode: 0o755 })
    writeFileSync(
      join(casa, 'bin/lanza'),
      '#!/bin/sh\nstty raw -echo\nclear; cat menu.txt\nsleep 4\nexec bin/codex\n',
      { mode: 0o755 },
    )
    abrir('bin/lanza')
    await vi.waitFor(() => expect(estado()).toMatchObject({ state: 'needs-you' }), { timeout: 15_000 })
  }, 20_000)

  it('el mismo menú pintado por otro, no', async () => {
    poner(conMenus(CONFIAR))
    writeFileSync(join(casa, 'menu.txt'), GANCHOS.join('\n'))
    for (const comando of ['bin/claude', 'cat menu.txt; sleep 60']) {
      abrir(comando)
      await vi.waitFor(async () => expect((await ver()).lineas.join()).toMatch(/enter con/), { timeout: 10_000 })
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      expect(estado().state).not.toBe('needs-you')
      manager.kill(sesion.id)
    }
  }, 20_000)

  it('si no se le puede escribir, dice por qué: trabaja, o hay algo escrito en su campo', async () => {
    writeFileSync(join(casa, 'bin/codex'), AGENTE_FALSO, { mode: 0o755 })
    abrir('bin/codex uno')
    await hasta({ responde: true })
    expect((await ver()).porque).toBeUndefined()
    sesion.write('a medias')
    await hasta({ responde: false, porque: 'escrito' })
    sesion.write('\x7f'.repeat(8))
    await hasta({ responde: true })
    expect(await responder('trabaja')).toBeNull()
    await hasta({ responde: false, porque: 'trabaja' })
  })
})
