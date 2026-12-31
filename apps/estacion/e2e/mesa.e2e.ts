import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test, type Page } from '@playwright/test'
import { AGENTE_FALSO } from '../../../packages/daemon/test/helpers/agente-falso.js'
import {
  launchEstacion,
  menu,
  otroEnter,
  PANEL,
  type EstacionE2E,
  type LaunchEstacionOptions,
} from './helpers/launch-estacion.js'

const proceso = (id: string, nombre: string, comando: string, soloLectura = false) => ({
  id,
  nombre,
  comando,
  soloLectura,
})
const CONFIG = {
  agentes: [{ id: 'lento', nombre: 'Lento', comando: 'lento', bucle: [] }],
  proyectos: [
    {
      id: 'app',
      nombre: 'App',
      carpeta: '~',
      procesos: [
        proceso('uno', 'Uno', 'claude uno'),
        proceso('dos', 'Dos', 'claude dos'),
        proceso('mira', 'Mira', 'claude mira', true),
      ],
      bucles: [{ id: 'verde', nombre: 'verde', agente: 'lento', encargo: 'x', verificar: 'true' }],
    },
  ],
}

const mesa = (page: Page) => page.getByRole('dialog', { name: 'Mesa' })
const campo = (page: Page) => mesa(page).getByRole('textbox')
const filas = (page: Page) => mesa(page).getByRole('option')
const elegida = (page: Page) => mesa(page).getByRole('option', { selected: true })
const vistazo = (page: Page) => mesa(page).locator('.mesa-vistazo')
const pie = (page: Page) => mesa(page).locator('.franja-pie')
const teclado = (page: Page) => page.locator(`${PANEL} .xterm-helper-textarea`)
const titulo = (page: Page) => page.locator('.cabecera-panel')

async function abrir(opciones: LaunchEstacionOptions = {}): Promise<EstacionE2E> {
  const estacion = await launchEstacion({
    zshrc: `PS1='%% '\nexport PATH="$HOME/bin:/usr/bin:/bin"\n`,
    config: CONFIG,
    ...opciones,
  })
  const { electronApp, page, projectRoot } = estacion
  await mkdir(join(projectRoot, 'bin'), { recursive: true })
  await writeFile(join(projectRoot, 'bin/claude'), AGENTE_FALSO, { mode: 0o755 })
  await writeFile(join(projectRoot, 'bin/lento'), '#!/bin/sh\nsleep 30\n', { mode: 0o755 })
  await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))
  await expect(teclado(page)).toBeFocused()
  return estacion
}

const crear = ({ page, projectRoot }: EstacionE2E, command: string) =>
  page.evaluate(
    ([cwd, linea]) => {
      const { estacion } = window as unknown as { estacion: { create: (opciones: object) => void } }
      estacion.create({ cwd, command: linea, cols: 80, rows: 24 })
    },
    [projectRoot, command],
  )
const lanzar = async (estacion: EstacionE2E, command: string) => {
  const terminales = estacion.page.locator('.terminal-host')
  const antes = await terminales.count()
  await crear(estacion, command)
  await expect(terminales).toHaveCount(antes + 1)
}
/** Pide atención cuando existe `~/ya`: a la vista, un pitido se da por atendido. */
const PIDE = String.raw`until [ -e ~/ya ]; do sleep 0.1; done; printf '\e[?2004h\e]9;x\a❯ '; cat`
const ya = ({ projectRoot }: EstacionE2E) => writeFile(join(projectRoot, 'ya'), '')
/** Un agente falso ya en su campo; termina con un shell al frente. */
async function conAgentes(estacion: EstacionE2E, ...nombres: string[]): Promise<void> {
  for (const nombre of nombres) await lanzar(estacion, `claude ${nombre}`)
  await menu(estacion, 'sesion-1')
  for (const nombre of nombres) await pid(estacion, nombre)
}
const leer = async ({ projectRoot }: EstacionE2E, archivo: string) =>
  readFile(join(projectRoot, archivo), 'utf8').catch(() => '')
const recibido = async (estacion: EstacionE2E, nombre: string) =>
  (await leer(estacion, `recibido-${nombre}`)).split('\n').slice(0, -1)
const pid = async (estacion: EstacionE2E, nombre: string) => {
  await expect.poll(() => leer(estacion, `pid-${nombre}`)).not.toBe('')
  return Number(await leer(estacion, `pid-${nombre}`))
}
/** El Enter va aparte, cuando el texto ya se ve en su campo. */
const enviado = (texto: string) => [`<1b>[200~${texto}<1b>[201~`, '<0d>']
/** Con todas sus filas: las que aún no han dicho nada no entran con ella abierta. */
const abrirMesa = async (estacion: EstacionE2E, cuantas: number) => {
  const { page } = estacion
  await expect(async () => {
    await menu(estacion, 'mesa')
    await expect(campo(page)).toBeFocused()
    if ((await filas(page).count()) === cuantas) return
    await page.keyboard.press('Escape')
    await expect(mesa(page)).toHaveCount(0)
    throw new Error('faltan filas')
  }).toPass()
}
const elegir = async (page: Page, nombre: string) => {
  if (!(await elegida(page).innerText()).includes(nombre)) await page.keyboard.press('ArrowDown')
  await expect(elegida(page)).toContainText(nombre)
}
const nombres = (page: Page) => filas(page).locator('.paleta-item-titulo').allTextContents()

test('sin agentes lo dice, y con uno se le responde sin moverse de la terminal', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    await abrirMesa(estacion, 0)
    await expect(mesa(page)).toContainText('Ningún agente abierto · ⌘J abre uno')
    await page.keyboard.press('Escape')
    await expect(mesa(page)).toHaveCount(0)
    await expect(teclado(page)).toBeFocused()

    await conAgentes(estacion, 'uno')
    const antes = await titulo(page).innerText()
    await abrirMesa(estacion, 1)
    await expect(elegida(page)).toContainText(/App · Uno.*en reposo/)
    await expect(vistazo(page)).toHaveText('Hola, soy uno.')
    await expect(mesa(page).locator('.franja-prefijo')).toHaveText('responder a App · Uno')
    await page.keyboard.type('corre las pruebas')
    await page.keyboard.press('Shift+Enter')
    await page.keyboard.type('y dime')
    await page.keyboard.press('Enter')
    // No queda nadie que te necesite: se cierra, y el Enter no cae en el shell.
    await expect(mesa(page)).toHaveCount(0)
    await expect(teclado(page)).toBeFocused()
    await expect.poll(() => recibido(estacion, 'uno')).toEqual(enviado('corre las pruebas<0d>y dime'))
    expect(await titulo(page).innerText()).toBe(antes)

    // Terminó sin que lo miraras; ⌫ lo da por visto y no cierra.
    await abrirMesa(estacion, 1)
    await expect(elegida(page)).toContainText('terminó')
    await expect(vistazo(page)).toContainText('Dijiste: corre las pruebas')
    await page.keyboard.press('Backspace')
    await expect(elegida(page)).toContainText('en reposo')
    // ⌘↵ va a ella.
    await page.keyboard.press('Meta+Enter')
    await expect(titulo(page)).toContainText('App · Uno')
    expect(await recibido(estacion, 'uno')).toHaveLength(2)
  } finally {
    await estacion.close()
  }
})

test('a quien pide permiso no se le responde: ↵ lleva a su terminal; y nunca se responde a ciegas', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    await conAgentes(estacion, 'uno', 'dos')
    await abrirMesa(estacion, 2)
    await elegir(page, 'App · Uno')
    await expect(pie(page)).toContainText('↵ responder')
    await page.keyboard.type('permiso')
    await page.keyboard.press('Enter')
    await expect(mesa(page)).toHaveCount(0)
    await page.getByRole('button', { name: 'App · Uno te necesita' }).click()
    await expect(elegida(page)).toContainText(/App · Uno.*te necesita: permiso/)
    await expect(vistazo(page)).toContainText('❯ 1. Sí')
    await expect(pie(page)).toHaveText(/^↵ ir/)
    await page.keyboard.type('1')
    await expect(campo(page)).toHaveValue('')
    await page.keyboard.press('Enter')
    await expect(mesa(page)).toHaveCount(0)
    await expect(titulo(page)).toContainText('App · Uno')
    // Ni el Enter que cerró la mesa ni lo tecleado en ella llegan al diálogo.
    expect(await recibido(estacion, 'uno')).toEqual(enviado('permiso'))
    await page.waitForTimeout(400)
    await page.keyboard.type('2')
    await expect.poll(() => recibido(estacion, 'uno')).toEqual([...enviado('permiso'), '2'])

    // Terminó mientras se le escribía.
    await menu(estacion, 'terminal-anterior')
    await abrirMesa(estacion, 2)
    await elegir(page, 'App · Dos')
    await expect(pie(page)).toContainText('↵ responder')
    await page.keyboard.type('trabaja')
    await page.keyboard.press('Enter')
    await expect.poll(() => recibido(estacion, 'dos')).toHaveLength(2)
    if (await mesa(page).isVisible()) await page.keyboard.press('Escape')
    await expect(mesa(page)).toHaveCount(0)
    await abrirMesa(estacion, 2)
    await elegir(page, 'App · Dos')
    await expect(elegida(page)).toContainText('trabaja')
    await expect(pie(page)).toContainText('↵ responder')
    await page.keyboard.type('y otra cosa')
    process.kill(await pid(estacion, 'dos'), 'SIGUSR2')
    await expect(elegida(page)).toContainText('terminó')
    await page.keyboard.press('Enter')
    await expect(pie(page)).toContainText('cambió mientras escribías')
    await expect(campo(page)).toHaveValue('y otra cosa')
    await expect(vistazo(page)).toContainText('Listo.')
    // El segundo golpe de un doble Enter no lo manda.
    await page.keyboard.press('Enter')
    expect(await recibido(estacion, 'dos')).toHaveLength(2)
    await page.waitForTimeout(700)
    await page.keyboard.press('Enter')
    await expect.poll(() => recibido(estacion, 'dos')).toEqual([...enviado('trabaja'), ...enviado('y otra cosa')])
  } finally {
    await estacion.close()
  }
})

test('nunca a una shell: ni con un pitido, ni a un bucle, ni a uno de solo lectura; ↵ solo lleva a ella', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    await conAgentes(estacion, 'mira')
    await lanzar(estacion, 'fi-bucle app/verde')
    await lanzar(estacion, PIDE)
    await menu(estacion, 'sesion-1')
    // Con ella aún a la vista, el pitido se da por atendido.
    await expect(page.locator(`${PANEL} .xterm-accessibility-tree`)).not.toContainText('until')
    await ya(estacion)
    // Con la mesa ya abierta entraría al final: nada se mueve.
    await expect(page.locator('.barra-estado')).toContainText('te necesita')
    await abrirMesa(estacion, 3)
    await expect(filas(page).first()).toContainText('te necesita')
    for (const nombre of [/te necesita/, /verde.*corriendo/, /App · Mira/]) {
      await expect(elegida(page)).toContainText(nombre)
      await expect(vistazo(page)).not.toBeEmpty()
      await expect(pie(page)).toContainText(/^↵ ir/)
      await expect(mesa(page).locator('.franja-prefijo')).not.toContainText('responder')
      await page.keyboard.press('ArrowDown')
    }
    await expect(elegida(page)).toContainText('te necesita')
    await page.keyboard.type('touch mal')
    await page.keyboard.press('Enter')
    await expect(mesa(page)).toHaveCount(0)
    await expect(page.locator(`${PANEL} .xterm-accessibility-tree`)).toContainText('until')
    await expect(page.locator(`${PANEL} .xterm-accessibility-tree`)).not.toContainText('touch mal')
    expect(await recibido(estacion, 'mira')).toEqual([])
    expect(await leer(estacion, 'mal')).toBe('')
  } finally {
    await estacion.close()
  }
})

test('el orden no se mueve: quien te necesita entra al final, cada fila guarda su texto y ⌘U ⌘U va a la primera', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    await conAgentes(estacion, 'uno', 'dos')
    await lanzar(estacion, PIDE)
    await menu(estacion, 'sesion-1')
    await abrirMesa(estacion, 2)
    const orden = await nombres(page)
    await page.keyboard.type('para la primera')
    await page.keyboard.press('ArrowDown')
    await expect(campo(page)).toHaveValue('')
    await page.keyboard.type('para la segunda')
    await page.keyboard.press('ArrowUp')
    await expect(campo(page)).toHaveValue('para la primera')

    // Llega otro que te necesita, y uno de los de antes cambia: la elegida sigue donde estaba.
    await ya(estacion)
    await expect(filas(page)).toHaveCount(3)
    await expect(filas(page).last()).toContainText('te necesita')
    expect((await nombres(page)).slice(0, 2)).toEqual(orden)
    await expect(campo(page)).toHaveValue('para la primera')
    await page.keyboard.press('Escape')
    await expect(mesa(page)).toHaveCount(0)

    await abrirMesa(estacion, 3)
    // Abierta otra vez, va la primera.
    await expect(filas(page).first()).toContainText('te necesita')
    await expect(campo(page)).toHaveValue('')
    await menu(estacion, 'mesa')
    await expect(mesa(page)).toHaveCount(0)
    await expect(titulo(page)).toContainText(/until|sleep|cat/)
    for (const nombre of ['uno', 'dos']) expect(await recibido(estacion, nombre)).toEqual([])
  } finally {
    await estacion.close()
  }
})

/** Hace de `fi-dictado`: dice lo que haya en `~/dictado-dice`, o siempre lo mismo. */
const AUXILIAR = `#!/usr/bin/perl
$| = 1;
<STDIN>;
my $dice = 'corre las pruebas';
if (open my $g, '<', "$ENV{HOME}/dictado-dice") { $dice = <$g> }
print qq({"t":"escuchando"}\\n{"t":"parcial","firme":"corre","provisional":"las prue"}\\n);
while (<STDIN>) { next unless /terminar/; print qq({"t":"final","texto":"$dice"}\\n); exit }
`

test('se dicta en su campo: lo dicho se ve ahí, no se envía solo y es de la fila donde se empezó', async () => {
  const estacion = await abrir({ dictado: AUXILIAR })
  const { page } = estacion
  const toque = async () => {
    await page.keyboard.down('MetaRight')
    await page.keyboard.up('MetaRight')
  }
  try {
    await conAgentes(estacion, 'uno', 'dos')
    await abrirMesa(estacion, 2)
    await expect(pie(page)).toContainText('↵ responder')
    await page.keyboard.type('por favor')
    await toque()
    await toque()
    await expect(campo(page)).toHaveValue('por favor corre las prue')
    // A medias no se envía.
    await page.keyboard.press('Enter')
    await expect(mesa(page)).toBeVisible()
    await page.keyboard.press('ArrowDown')
    await expect(campo(page)).toHaveValue('')
    await toque()
    await page.keyboard.press('ArrowUp')
    await expect(campo(page)).toHaveValue('por favor corre las pruebas ')
    // Esc deja de dictar sin cerrar la mesa.
    await toque()
    await toque()
    await expect(campo(page)).toHaveValue('por favor corre las pruebas corre las prue')
    await page.keyboard.press('Escape')
    await expect(campo(page)).toHaveValue('por favor corre las pruebas ')
    expect(await recibido(estacion, 'uno')).toEqual([])
    await page.keyboard.press('Enter')
    await expect(mesa(page)).toHaveCount(0)
    const todo = [...(await recibido(estacion, 'uno')), ...(await recibido(estacion, 'dos'))]
    expect(todo).toEqual(enviado('por favor corre las pruebas '))
  } finally {
    await estacion.close()
  }
})

/** Se para en el menú de los hooks, como Codex 0.172; al contestarlo sigue como el agente falso. */
const CODEX = AGENTE_FALSO.replace(
  "system 'stty raw -echo';",
  String.raw`system 'stty raw -echo';
print "\e[?25l\e[H\e[2J\r\n  Hooks need review\r\n  5 hooks are new or changed.\r\n\r\n› 1. Review hooks\r\n  2. Trust all and continue\r\n\r\n  enter confirm · esc skip"; sysread STDIN, my $x, 9;
@dicho = ('Listo 👩‍💻 fin.');`,
)

test('Codex parado al abrir te necesita; sin campo se dice por qué, y un texto que no cabe se nota', async () => {
  const estacion = await abrir()
  const { page, projectRoot } = estacion
  const capturar = async (nombre: string) => {
    if (process.env.FI_CAPTURAS_DIR) await page.screenshot({ path: join(resolve(process.env.FI_CAPTURAS_DIR), nombre) })
  }
  try {
    await writeFile(join(projectRoot, 'bin/codex'), CODEX, { mode: 0o755 })
    await lanzar(estacion, 'codex cod')
    await menu(estacion, 'sesion-1')
    const barra = page.getByRole('status', { name: 'Barra de estado' })
    await expect(barra).toContainText('te necesita')
    await abrirMesa(estacion, 1)
    await expect(elegida(page)).toContainText('te necesita')
    await expect(vistazo(page)).toContainText('Review hooks')
    await expect(pie(page)).toContainText(/^↵ ir/)
    await page.keyboard.press('Enter')
    await page.keyboard.press('2')
    await expect(page.locator(`${PANEL} .xterm-accessibility-tree`)).toContainText('fin.')
    await menu(estacion, 'sesion-1')
    await expect(barra).not.toContainText('te necesita')

    await abrirMesa(estacion, 1)
    await expect(vistazo(page)).toHaveText('Listo 👩‍💻 fin.')
    const barraDeDesplazar = () => campo(page).evaluate((el: HTMLElement) => el.offsetWidth - el.clientWidth)
    for (let i = 0; i < 5; i++) await page.keyboard.insertText(i === 0 ? 'uno' : `\nrenglón ${i}`)
    expect(await barraDeDesplazar()).toBe(0)
    await page.keyboard.insertText('\nno cabe')
    await expect.poll(barraDeDesplazar).toBeGreaterThan(0)
    await capturar('mesa-no-cabe.png')
    await campo(page).fill('trabaja')
    await page.keyboard.press('Enter')
    await expect(mesa(page)).toHaveCount(0)
    await abrirMesa(estacion, 1)
    await expect(campo(page)).toHaveAttribute('placeholder', 'está trabajando')
    await capturar('mesa-trabajando.png')
  } finally {
    await estacion.close()
  }
})

test('con un daemon anterior, ⌘U va a la siguiente que te necesita', async () => {
  const dist = fileURLToPath(new URL('../../../packages/daemon/dist/', import.meta.url))
  const anterior = join(dist, 'termd-e2e-3.15.mjs')
  const actual = await readFile(resolve(dist, 'termd.mjs'), 'utf8')
  expect(actual).toMatch(/PROTOCOL_MINOR=\d+/)
  await writeFile(anterior, actual.replace(/PROTOCOL_MINOR=\d+/, 'PROTOCOL_MINOR=15'))
  const estacion = await abrir({ daemonAnterior: anterior })
  const { page } = estacion
  try {
    await lanzar(estacion, PIDE)
    await menu(estacion, 'sesion-1')
    await ya(estacion)
    await expect(page.getByRole('button', { name: /te necesita$/ })).toBeVisible()
    await menu(estacion, 'mesa')
    await expect(page.locator(`${PANEL} .xterm-accessibility-tree`)).toContainText('cat')
    await expect(mesa(page)).toHaveCount(0)
    await menu(estacion, 'paleta')
    await expect(page.getByRole('combobox')).toBeFocused()
    await page.keyboard.type('mesa')
    await expect(page.getByRole('option', { name: 'Mesa' })).toHaveCount(0)
  } finally {
    await estacion.close()
    await rm(anterior, { force: true })
  }
})

test('la abre también ⌘K', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    await conAgentes(estacion, 'uno')
    await menu(estacion, 'paleta')
    await expect(page.getByRole('combobox')).toBeFocused()
    await page.keyboard.type('mesa')
    await expect(page.getByRole('option', { selected: true })).toContainText('Mesa')
    await otroEnter(page)
    await expect(campo(page)).toBeFocused()
    await expect(vistazo(page)).toHaveText('Hola, soy uno.')
    // Lo que se teclee mientras tanto no llega al shell de debajo.
    await page.keyboard.type('hola')
    await page.keyboard.press('Escape')
    await expect(page.locator(`${PANEL} .xterm-accessibility-tree`)).not.toContainText('hola')
  } finally {
    await estacion.close()
  }
})

test('de viva voz a otro agente: sin ratón ni cambiar de panel; esc lo devuelve, ↵ lo envía o lo abre', async () => {
  const agente = [{ id: 'claude', nombre: 'Claude', agente: 'claude' }]
  const estacion = await abrir({
    dictado: AUXILIAR,
    config: {
      proyectos: [
        { id: 'gobia', nombre: 'Gobia', carpeta: '~/gobia', procesos: agente },
        { id: 'kelsen', nombre: 'Kelsen', carpeta: '~/kelsen', procesos: agente },
      ],
    },
  })
  const { page, projectRoot } = estacion
  const pantalla = page.locator(`${PANEL} .xterm-accessibility-tree`)
  const dictar = async (texto: string) => {
    await writeFile(join(projectRoot, 'dictado-dice'), texto)
    for (let i = 0; i < 2; i++) await page.keyboard.press('MetaRight', { delay: 40 })
    await expect(page.locator('[data-segmento="dictado"]')).toHaveText('dictando')
    await page.keyboard.press('MetaRight', { delay: 40 })
  }
  try {
    for (const carpeta of ['gobia', 'kelsen']) await mkdir(join(projectRoot, carpeta))
    await crear({ ...estacion, projectRoot: join(projectRoot, 'gobia') }, 'claude')
    await pid(estacion, 'gobia')
    await menu(estacion, 'terminal-anterior')
    await expect(pantalla).not.toContainText('soy gobia')
    await abrirMesa(estacion, 1)
    await page.keyboard.press('Escape')
    const antes = await titulo(page).innerText()

    // Uno normal se escribe donde se está, aunque nombre a Gobia.
    await dictar('el informe de Gobia')
    await expect(pantalla).toContainText('el informe de Gobia')
    await page.keyboard.press('Control+u')

    await dictar('Dile a Gobia que corra las pruebas')
    await expect(mesa(page).locator('.franja-prefijo')).toHaveText('responder a Gobia · Claude')
    await expect(campo(page)).toHaveValue('Corra las pruebas')
    await page.keyboard.press('Escape')
    await expect(pantalla).toContainText('Dile a Gobia que corra las pruebas')
    await expect(pantalla).not.toContainText('command not found')
    expect(await recibido(estacion, 'gobia')).toEqual([])
    await page.keyboard.press('Control+u')

    await dictar('Dile a Gobia que corra las pruebas')
    await expect(pie(page)).toContainText('↵ responder')
    await page.waitForTimeout(700)
    await page.keyboard.press('Enter')
    await expect(mesa(page)).toHaveCount(0)
    await expect.poll(() => recibido(estacion, 'gobia')).toEqual(enviado('Corra las pruebas'))
    expect(await titulo(page).innerText()).toBe(antes)
    await expect(teclado(page)).toBeFocused()

    await dictar('Pídele a Kelsen que revise la cita')
    await expect(mesa(page).locator('.franja-prefijo')).toHaveText('abrir Claude en Kelsen')
    await page.waitForTimeout(700)
    await page.keyboard.press('Enter')
    await expect(titulo(page)).toContainText('Kelsen · Claude')
    await expect(pantalla).toContainText('Encargo: Revise la cita')
  } finally {
    await estacion.close()
  }
})
