import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { expect, type Locator, type Page, test } from '@playwright/test'
import { CONFIG_POR_DEFECTO } from '../src/shared/config-tipos.js'
import { launchEstacion, PANEL, type EstacionE2E, type LaunchEstacionOptions } from './helpers/launch-estacion.js'

/**
 * No es un gate: recorre las pantallas y guarda un PNG de cada una en
 * FI_CAPTURAS, para comparar el antes y el después de un cambio visual.
 *
 *   FI_CAPTURAS=$PWD//ruta/para/capturas npx playwright test \
 *     --config apps/estacion/e2e/playwright.config.ts capturas
 *
 * Los menús contextuales quedan fuera: son NSMenu nativos, no contenido web.
 */
const DESTINO = process.env.FI_CAPTURAS

test.skip(!DESTINO, 'define FI_CAPTURAS para generar capturas')
test.describe.configure({ mode: 'default' })

async function capturar(objetivo: Page | Locator, nombre: string): Promise<void> {
  await mkdir(resolve(DESTINO!), { recursive: true })
  // Reinicia el parpadeo: si no, el cursor sale o no según el instante.
  const pagina = 'goto' in objetivo ? objetivo : objetivo.page()
  await pagina.evaluate(() => {
    const activo = document.activeElement
    if (!(activo instanceof HTMLElement) || !activo.matches('.xterm-helper-textarea')) return
    activo.blur()
    activo.focus()
  })
  await pagina.waitForTimeout(100)
  await objetivo.screenshot({ path: join(resolve(DESTINO!), `${nombre}.png`), animations: 'disabled' })
}

async function abrir(opciones: LaunchEstacionOptions = {}): Promise<EstacionE2E> {
  const estacion = await launchEstacion({ ...opciones })
  await estacion.electronApp.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.setContentSize(1280, 800)
  })
  await expect.poll(() => estacion.page.evaluate(() => [innerWidth, innerHeight])).toEqual([1280, 800])
  return estacion
}

/** Main → renderer por el mismo canal que usan el menú y el puente reales. */
async function emitir({ electronApp }: EstacionE2E, canal: string, carga: unknown): Promise<void> {
  await electronApp.evaluate(
    ({ BrowserWindow }, mensaje) => BrowserWindow.getAllWindows()[0]!.webContents.send(mensaje.canal, mensaje.carga),
    { canal, carga },
  )
}

async function esperarDesconexion(page: Page): Promise<void> {
  await expect(page.getByRole('status', { name: 'Barra de estado' })).toContainText('sin conexión')
}

const sidebar = (page: Page) => page.getByRole('complementary', { name: 'Barra lateral' })

// Un prompt neutro evita que usuario y equipo salgan en las capturas, y un PATH
// cerrado garantiza que `claude` sea el guion del HOME aislado y no la CLI real.
const ZSHRC = `PROMPT='%F{blue}%~%f ❯ '
export CLICOLOR=1
PATH="$HOME/bin:/usr/bin:/bin"
sleep 0.5
`
const AGENTES = [
  { id: 'claude', nombre: 'Claude', comando: 'claude', flagModelo: '--model', modelos: ['sonnet', 'opus'] },
  { id: 'codex', nombre: 'Codex', comando: 'codex', flagModelo: '--model' },
  { id: 'gemini', nombre: 'Gemini', comando: 'gemini', flagModelo: '--model' },
]
const AGENTE_DE_PRUEBA = `#!/bin/sh
printf '\\n  \x1b[1mAgente de prueba\x1b[0m\\n  \x1b[3;90mguion local; no se conecta a nada\x1b[0m\\n\\n\x1b[90m❯\x1b[0m '
read linea
`

const pantalla = (page: Page) => page.locator(`${PANEL} .xterm-accessibility`)

async function ejecutar(page: Page, comando: string, esperado: string | RegExp): Promise<void> {
  await page.keyboard.type(comando)
  await page.keyboard.press('Enter')
  await expect(pantalla(page)).toContainText(esperado)
}

async function abrirPaleta(estacion: EstacionE2E, accion: 'paleta' | 'agentes'): Promise<void> {
  await emitir(estacion, 'estacion:menu', accion)
  await expect(estacion.page.locator('dialog.paleta').getByRole('combobox')).toBeFocused()
  await estacion.page.waitForTimeout(250)
}

async function abrirTerminal(config: Record<string, unknown> = {}): Promise<EstacionE2E> {
  const estacion = await abrir({ zshrc: ZSHRC, config: { agentes: AGENTES, ...config } })
  const { electronApp, page, projectRoot } = estacion
  await mkdir(join(projectRoot, 'bin'), { recursive: true })
  await writeFile(join(projectRoot, 'bin/claude'), AGENTE_DE_PRUEBA)
  await chmod(join(projectRoot, 'bin/claude'), 0o755)
  await mkdir(join(projectRoot, 'src'), { recursive: true })
  await writeFile(join(projectRoot, 'src/busqueda.ts'), 'export const vacia = (texto: string) => texto === ""\n')
  // WebGL pinta en un canvas; el árbol accesible permite esperar por texto.
  await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))
  await expect(pantalla(page)).toContainText('~ ❯')
  await expect(page.locator(`${PANEL} .xterm-helper-textarea`)).toBeFocused()
  return estacion
}

test('capturas: terminal, búsqueda y confirmación de terminar', async () => {
  const estacion = await abrirTerminal()
  const { page } = estacion
  try {
    await capturar(page, '00-arranque')
    await ejecutar(page, 'ls', 'README.md')
    await ejecutar(page, 'git status --short', '?? src/')
    await ejecutar(page, 'git log --oneline', 'baseline E2E')
    await ejecutar(page, 'cat src/busqueda.ts', 'export const vacia')
    await ejecutar(
      page,
      "printf '\\e[32mverde\\e[0m \\e[33mamarillo\\e[0m \\e[31mrojo\\e[0m\\n'; echo codigo $?",
      'codigo 0',
    )
    await capturar(page, '30-terminal')
    await ejecutar(page, 'sleep 2.1; echo listo', /listo.*❯ $/s)
    await ejecutar(page, 'cat no-existe.txt', /No such file or directory.*❯ $/s)
    // Dos fallos seguidos: sus barras no deben leerse como una.
    await ejecutar(page, 'cat tampoco.txt', /cat: tampoco.txt.*❯ $/s)
    await expect(page.locator(`${PANEL} .bloque-barra-fallo`)).toHaveCount(2)
    await expect(page.getByRole('status', { name: 'Barra de estado' })).toContainText('código 1')
    await page.waitForTimeout(300)
    await capturar(page, '35-bloque-con-fallo')

    await emitir(estacion, 'estacion:menu', 'buscar')
    await page.getByRole('textbox', { name: 'Buscar en terminal' }).fill('busqueda')
    await expect(page.locator('.barra-busqueda-contador')).toHaveText(/\d/)
    await capturar(page, '31-terminal-busqueda')
    await page.keyboard.press('Escape')

    await emitir(estacion, 'estacion:menu', 'alternar-sidebar')
    await emitir(estacion, 'estacion:menu', 'nueva-terminal')
    await expect(sidebar(page).getByRole('button', { name: /Estado: activa/ })).toHaveCount(2)
    await expect(pantalla(page)).toContainText('~ ❯')
    await page.waitForTimeout(400)
    await capturar(page, '36-con-barra-lateral')

    await capturar(sidebar(page), '32-sidebar-terminales')
    await emitir(estacion, 'estacion:menu', 'matar')
    const dialogo = page.getByRole('dialog', { name: 'Terminar proceso' })
    await expect(dialogo).toBeVisible()
    await capturar(page, '33-dialogo-terminar-terminal')
    await dialogo.getByRole('button', { name: 'Cancelar' }).click()

    await page.locator(`${PANEL} .xterm-helper-textarea`).focus()
    await page.keyboard.type('exit 3')
    await page.keyboard.press('Enter')
    await expect(sidebar(page).getByRole('button', { name: /Estado: finalizada/ })).toBeVisible()
    await capturar(page, '34-terminal-finalizada')
  } finally {
    await estacion.close()
  }
})

test('capturas: paleta, agentes y estados de la terminal', async () => {
  const estacion = await abrirTerminal()
  const { page } = estacion
  const barra = page.getByRole('status', { name: 'Barra de estado' })
  try {
    await ejecutar(page, 'ls', 'README.md')
    await abrirPaleta(estacion, 'paleta')
    await capturar(page, '40-paleta')
    await page.keyboard.type('agente')
    await capturar(page, '41-paleta-con-consulta')
    await page.locator('dialog.paleta').getByRole('combobox').fill('xyz')
    await capturar(page, '42-paleta-sin-resultados')
    await page.keyboard.press('Escape')

    await abrirPaleta(estacion, 'agentes')
    await capturar(page, '43-selector-de-agente')
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowDown')
    await page.waitForTimeout(250)
    await capturar(page, '44-paso-de-modelo')
    await page.keyboard.press('Enter')
    await expect(pantalla(page)).toContainText('guion local')
    await expect(barra).toContainText(/^claude·sonnet·/)
    await page.waitForTimeout(250)
    await capturar(page, '45-barra-de-estado-con-agente')

    await abrirPaleta(estacion, 'agentes')
    await page.keyboard.type('codex')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('alert')).toContainText('no instalado')
    await page.waitForTimeout(300)
    await capturar(page, '46-agente-no-instalado')
    await page.keyboard.press('Enter')

    await emitir(estacion, 'estacion:status', 'disconnected')
    await esperarDesconexion(page)
    await capturar(page, '47-sin-conexion')
    await emitir(estacion, 'estacion:status', 'connected')

    for (let quedan = 3; quedan > 0; quedan--) {
      await emitir(estacion, 'estacion:menu', 'matar')
      const dialogo = page.getByRole('dialog', { name: 'Terminar proceso' })
      await dialogo.getByRole('button', { name: 'Terminar proceso' }).click()
      await expect(dialogo).toHaveCount(0)
      if (quedan > 1) await expect(page.locator('.sidebar .sesion')).toHaveCount(quedan - 1)
    }
    await expect(page.locator('.vacio-fi')).toBeVisible()
    await capturar(page, '48-sin-terminales')
  } finally {
    await estacion.close()
  }
})

test('capturas: tema claro', async () => {
  const estacion = await abrirTerminal({ tema: 'claro' })
  const { page } = estacion
  try {
    await emitir(estacion, 'estacion:menu', 'alternar-sidebar')
    await emitir(estacion, 'estacion:menu', 'nueva-terminal')
    await expect(sidebar(page).getByRole('button', { name: /Estado: activa/ })).toHaveCount(2)
    await expect(pantalla(page)).toContainText('~ ❯')
    await ejecutar(page, 'ls', 'README.md')
    await ejecutar(page, 'cat no-existe.txt', 'No such file or directory')
    await expect(page.locator(`${PANEL} .bloque-barra-fallo`)).toHaveCount(1)
    await page.waitForTimeout(400)
    // Sin el hover del botón que se acaba de pulsar.
    await page.mouse.move(900, 600)
    await page.waitForTimeout(200)
    await capturar(page, '50-claro-terminal')
    await abrirPaleta(estacion, 'paleta')
    await capturar(page, '51-claro-paleta')
  } finally {
    await estacion.close()
  }
})

const PROYECTOS = [
  {
    id: 'web',
    nombre: 'Sitio web',
    carpeta: '~/src',
    procesos: [
      { id: 'agente', nombre: 'Claude', agente: 'claude' },
      { id: 'dev', nombre: 'Servidor', comando: 'echo "listo en http://localhost:3000"; sleep 600' },
      { id: 'log', nombre: 'Registro remoto', comando: 'echo "lote 131 · ok"; cat', soloLectura: true },
    ],
    bucles: [
      {
        id: 'verde',
        nombre: 'Pruebas en verde',
        agente: 'obrero',
        encargo: 'Deja en verde la suite de búsqueda sin tocar los datos de prueba.',
        verificar: 'sleep 1; test "$(wc -l < cambios)" -ge 2',
      },
    ],
  },
  { id: 'api', nombre: 'API', carpeta: '~/api' },
]
const OBRERO = { id: 'obrero', nombre: 'Obrero', comando: 'sh', bucle: ['-c', 'cat >/dev/null; echo x >> cambios'] }

test('capturas: paneles, proyectos, atención, bucle y reapertura', async () => {
  let estacion = await abrirTerminal({ agentes: [...AGENTES, OBRERO], proyectos: PROYECTOS })
  const accion = (nombre: string) => emitir(estacion, 'estacion:menu', nombre)
  const paleta = () => estacion.page.locator('dialog.paleta')
  /** ⌘P y, dentro del primer proyecto, la fila pedida queda marcada. */
  const enProyecto = async (fila: string) => {
    await accion('proyectos')
    await expect(paleta().getByRole('combobox')).toBeFocused()
    await estacion.page.keyboard.press('Enter')
    await estacion.page.keyboard.type(fila)
    await estacion.page.waitForTimeout(250)
  }
  try {
    const { page, electronApp } = estacion
    await electronApp.evaluate(({ Notification }) => {
      Notification.prototype.show = () => undefined
    })
    await ejecutar(page, 'ls', 'README.md')
    await accion('proyectos')
    await page.waitForTimeout(250)
    await capturar(page, '60-proyectos')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(250)
    await capturar(page, '61-procesos-de-un-proyecto')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')

    await enProyecto('Servidor')
    await page.keyboard.press('Meta+Enter')
    await expect(pantalla(page)).toContainText('listo en')
    await accion('dividir-abajo')
    await expect(page.locator('.panel-caja:not([hidden])')).toHaveCount(3)
    await expect(pantalla(page)).toContainText('~/src ❯')
    await ejecutar(page, 'cat no-existe.txt', 'No such file')
    await page.waitForTimeout(300)
    await capturar(page, '62-paneles')
    await accion('buscar')
    await page.getByRole('textbox', { name: 'Buscar en terminal' }).fill('existe')
    await capturar(page, '63-paneles-busqueda')
    await page.keyboard.press('Escape')

    await enProyecto('Registro')
    await page.keyboard.press('Enter')
    await expect(pantalla(page)).toContainText('lote 131')
    await page.waitForTimeout(300)
    await capturar(page, '64-solo-lectura')

    await enProyecto('Bucle')
    await page.keyboard.press('Enter')
    await expect(paleta().getByRole('option', { name: 'Iniciar bucle' })).toBeVisible()
    await page.waitForTimeout(250)
    await capturar(page, '65-confirmar-bucle')
    await page.keyboard.press('Enter')
    await expect(pantalla(page)).toContainText('vuelta 2/5 ✓')
    await page.waitForTimeout(300)
    await capturar(page, '66-bucle-en-verde')

    await accion('nueva-terminal')
    await expect(page.locator('.sidebar .sesion')).toHaveCount(6)
    await expect(page.locator(`${PANEL} .xterm-accessibility-tree`)).toContainText(/~\/src ❯\s*$/)
    await page.keyboard.type("sleep 1; printf '\\e]9;x\\a'; sleep 60")
    await page.keyboard.press('Enter')
    // Otra ocupa su panel: lo que está a la vista no se cuenta.
    await accion('nueva-terminal')
    await expect(page.locator('[data-segmento="atencion"]')).toContainText('sleep te necesita')
    await capturar(page, '67-te-necesitan')
    await accion('alternar-sidebar')
    await page.waitForTimeout(400)
    await capturar(page, '68-te-necesitan-barra-lateral')
    await accion('alternar-sidebar')

    const avisos = ['Proyecto 3 («api»): el id ya existe.', 'API, proceso 1: falta el comando o el agente.']
    await emitir(estacion, 'estacion:config', { ...CONFIG_POR_DEFECTO, avisos })
    // La barra lateral acaba de plegarse: las terminales se están ajustando.
    await page.waitForTimeout(400)
    await capturar(page, '69-aviso-de-configuracion')
    await page.getByRole('button', { name: '2 avisos' }).click()
    await page.waitForTimeout(300)
    await capturar(page, '71-avisos-de-configuracion-abiertos')
    await page.keyboard.press('Enter')

    await page.waitForTimeout(1_000)
    estacion = await estacion.reiniciar()
    await expect(estacion.page.getByText(/reabiertas/)).toBeVisible()
    await estacion.page.waitForTimeout(1_500)
    await capturar(estacion.page, '70-reabiertas')
  } finally {
    await estacion.close()
  }
})

test('capturas: tema claro con paneles, bucle y atención', async () => {
  const estacion = await abrirTerminal({ tema: 'claro', agentes: [...AGENTES, OBRERO], proyectos: PROYECTOS })
  const { page, electronApp } = estacion
  const accion = (nombre: string) => emitir(estacion, 'estacion:menu', nombre)
  try {
    await electronApp.evaluate(({ Notification }) => {
      Notification.prototype.show = () => undefined
    })
    await ejecutar(page, 'ls', 'README.md')
    await accion('dividir-derecha')
    await expect(page.locator('.panel-caja:not([hidden])')).toHaveCount(2)
    await expect(page.locator(`${PANEL} .xterm-accessibility-tree`)).toContainText(/~ ❯\s*$/)
    await ejecutar(page, 'cat no-existe.txt', 'No such file')
    await page.waitForTimeout(300)
    await capturar(page, '52-claro-paneles')

    await accion('proyectos')
    await expect(page.locator('dialog.paleta').getByRole('combobox')).toBeFocused()
    await page.keyboard.press('Enter')
    await page.keyboard.type('Bucle')
    await page.keyboard.press('Enter')
    await expect(page.locator('dialog.paleta').getByRole('option', { name: 'Iniciar bucle' })).toBeVisible()
    await page.waitForTimeout(250)
    await capturar(page, '53-claro-confirmar-bucle')
    await accion('nueva-terminal')

    await expect(page.locator('.sidebar .sesion')).toHaveCount(3)
    await expect(page.locator(`${PANEL} .xterm-accessibility-tree`)).toContainText(/~ ❯\s*$/)
    await page.keyboard.type("sleep 1; printf '\\e]9;x\\a'; sleep 60")
    await page.keyboard.press('Enter')
    await accion('nueva-terminal')
    await expect(page.locator('[data-segmento="atencion"]')).toContainText('sleep te necesita')
    await accion('alternar-sidebar')
    await page.waitForTimeout(400)
    await capturar(page, '54-claro-te-necesita')
  } finally {
    await estacion.close()
  }
})
