import { execFile } from 'node:child_process'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, type Locator, type Page, test } from '@playwright/test'
import { CONFIG_POR_DEFECTO } from '../src/shared/config-tipos.js'
import {
  PROMPT_ERROR,
  PROMPT_HERRAMIENTAS,
  PROMPT_MARKDOWN,
  PROMPT_PREGUNTA,
  PROMPT_TRABAJANDO,
} from './helpers/escenas-capturas.js'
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
const execFileAsync = promisify(execFile)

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
  const estacion = await launchEstacion({ provider: 'fake', ...opciones })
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

/** Deja un invoke sin respuesta, para que la pantalla de carga no sea fugaz. */
async function congelar({ electronApp }: EstacionE2E, canal: string): Promise<void> {
  await electronApp.evaluate(({ ipcMain }, nombre) => {
    ipcMain.removeHandler(nombre)
    ipcMain.handle(nombre, () => new Promise(() => undefined))
  }, canal)
}

async function esperarDesconexion(page: Page): Promise<void> {
  await expect(page.getByRole('status', { name: 'Barra de estado' })).toContainText('sin conexión')
}

const sidebar = (page: Page) => page.getByRole('complementary', { name: 'Chats y terminales' })
const composer = (page: Page) => page.getByRole('textbox', { name: 'Mensaje al agente' })
const enviar = (page: Page) => page.getByRole('button', { name: 'Enviar' })
const transcript = (page: Page) => page.getByRole('log')

/** Las pantallas del chat propio, oculto por defecto, se ven con la barra lateral abierta. */
async function abrirBorrador(page: Page): Promise<void> {
  await expect(page.locator(`${PANEL} .terminal-host`)).toBeVisible()
  const mostrar = page.getByRole('button', { name: 'Mostrar barra lateral' })
  if (await mostrar.isVisible()) await mostrar.click()
  await page.getByRole('button', { name: /^Nuevo chat/ }).click()
  await expect(page.getByLabel('Nuevo chat de agente')).toBeVisible()
  await page.waitForTimeout(400)
}

async function crearChat(page: Page, prompt: string): Promise<void> {
  await page.getByRole('button', { name: /^Nuevo chat/ }).click()
  await expect(page.getByLabel('Nuevo chat de agente')).toBeVisible()
  await composer(page).fill(prompt)
  await expect(enviar(page)).toBeEnabled()
  await enviar(page).click()
  await expect(transcript(page).getByText(prompt, { exact: true })).toBeVisible()
}

async function esperarTurnoCompleto(page: Page): Promise<void> {
  await expect(transcript(page).getByText('Turno completado.')).toBeVisible()
}

test('capturas: borrador vacío, carga y error', async () => {
  const estacion = await abrir({ chatPropio: true })
  const { page, projectRoot, electronApp } = estacion
  try {
    await abrirBorrador(page)
    await expect(page.getByText(/No hay cambios tracked locales/)).toBeVisible()
    await capturar(page, '01-vacio')

    await composer(page).fill('Agrega una prueba para la búsqueda vacía\ny corre la suite completa')
    await expect(enviar(page)).toBeEnabled()
    await capturar(page, '02-composer-con-texto')
    await composer(page).fill('')

    await page.getByRole('button', { name: 'Ocultar barra lateral' }).click()
    await expect(page.getByRole('button', { name: 'Mostrar barra lateral' })).toBeFocused()
    // La sidebar se anima al ocultarse y la captura debe mostrar el final.
    await page.waitForTimeout(400)
    await capturar(page, '03-sidebar-oculta')
    await page.getByRole('button', { name: 'Mostrar barra lateral' }).click()

    // El selector de carpetas es nativo: se responde con un directorio sin Git.
    const sinGit = join(projectRoot, '..', 'sin-git')
    await mkdir(sinGit, { recursive: true })
    await electronApp.evaluate(({ dialog }, ruta) => {
      dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [ruta] })
    }, sinGit)
    await page.getByRole('button', { name: /Elegir proyecto/ }).click()
    await expect(page.getByRole('button', { name: 'Reintentar inspección' })).toBeVisible()
    await capturar(page, '04-error-proyecto-sin-git')

    await emitir(estacion, 'estacion:error', {
      message: 'El daemon rechazó la operación porque la sesión ya no existe.',
      code: null,
      retryable: true,
    })
    await expect(page.getByRole('alert').filter({ hasText: 'El daemon rechazó la operación' })).toBeVisible()
    await capturar(page, '05-error-operacion')

    await page.reload({ waitUntil: 'domcontentloaded' })
    await abrirBorrador(page)
    await expect(page.getByText(/No hay cambios tracked locales/)).toBeVisible()
    await emitir(estacion, 'estacion:status', 'disconnected')
    await esperarDesconexion(page)
    await capturar(page, '06-error-sin-conexion')

    await congelar(estacion, 'estacion:worktree-source-inspect')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await abrirBorrador(page)
    await expect(page.getByRole('status').filter({ hasText: 'Revisando el estado Git' })).toBeVisible()
    await capturar(page, '07-carga-inspeccion-git')

    await congelar(estacion, 'estacion:runtime-probe')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await abrirBorrador(page)
    await expect(page.getByRole('status').filter({ hasText: 'Comprobando disponibilidad' })).toBeVisible()
    await capturar(page, '08-carga-runtime')
  } finally {
    await estacion.close()
  }
})

test('capturas: chats, herramientas, aprobación y diff', async () => {
  test.setTimeout(120_000)
  const estacion = await abrir({ chatPropio: true })
  const { page, projectRoot } = estacion
  try {
    await abrirBorrador(page)
    await crearChat(page, PROMPT_MARKDOWN)
    await esperarTurnoCompleto(page)
    // Con el transcript anclado al final, el inicio queda fuera de la vista.
    await transcript(page).evaluate((nodo) => nodo.scrollTo({ top: 0 }))
    await capturar(page, '10-chat-markdown-inicio')
    await transcript(page).evaluate((nodo) => nodo.scrollTo({ top: nodo.scrollHeight }))
    await capturar(page, '11-chat-markdown-final')

    await crearChat(page, PROMPT_ERROR)
    await expect(transcript(page).getByRole('alert').filter({ hasText: 'Error del runtime.' })).toBeVisible()
    await capturar(page, '12-chat-error-runtime')

    await crearChat(page, PROMPT_PREGUNTA)
    await expect(page.getByRole('group', { name: /Pregunta del agente/ })).toBeVisible()
    await capturar(page, '13-chat-pregunta')

    await crearChat(page, PROMPT_TRABAJANDO)
    await expect(page.getByRole('button', { name: 'Detener' })).toBeVisible()
    await expect(transcript(page).getByText(/agrupo los cambios por área/)).toBeVisible()
    await capturar(page, '14-chat-trabajando')

    await crearChat(page, PROMPT_HERRAMIENTAS)
    const aprobacion = page.getByRole('group', { name: 'Solicitud de aprobación: Volver a correr las pruebas' })
    await expect(aprobacion).toBeVisible()
    await capturar(page, '15-chat-aprobacion')
    await transcript(page).evaluate((nodo) => nodo.scrollTo({ top: 0 }))
    await capturar(page, '16-chat-herramientas')
    await transcript(page).getByText('Ver detalle del resultado').first().click()
    await capturar(page, '17-chat-herramienta-detalle')

    // Reúne en la lista chats en espera, trabajando y con aprobación pendiente.
    await capturar(sidebar(page), '18-sidebar-chats')

    await page.getByRole('button', { name: 'Permitir una vez' }).click()
    await esperarTurnoCompleto(page)
    await expect(page.getByRole('region', { name: 'Bash: Completada' })).toBeVisible()
    await transcript(page).evaluate((nodo) => nodo.scrollTo({ top: nodo.scrollHeight }))
    await capturar(page, '19-chat-aprobado')

    // El provider falso no toca disco: el cambio que revisa el diff se escribe aquí.
    const { stdout } = await execFileAsync('/usr/bin/git', ['-C', projectRoot, 'worktree', 'list', '--porcelain'])
    const worktrees = [...stdout.matchAll(/^worktree (.+)$/gm)].map(([, ruta]) => ruta!).slice(1)
    expect(worktrees.length).toBeGreaterThan(0)
    for (const ruta of worktrees) {
      await writeFile(
        join(ruta, 'README.md'),
        '# Proyecto con búsqueda\n\nLa barra de búsqueda no muestra un contador sin texto.\n\n- `npx vitest run` corre la suite.\n',
      )
    }
    await page.getByRole('button', { name: 'Revisar cambios del worktree' }).click()
    const dialogo = page.getByRole('dialog', { name: 'Cambios del worktree' })
    await expect(dialogo.getByRole('region', { name: 'Patch del worktree' })).toBeVisible()
    await capturar(page, '20-dialogo-diff')
    await dialogo.getByRole('button', { name: 'Cerrar revisión de cambios' }).click()
    await expect(dialogo).toHaveCount(0)

    await congelar(estacion, 'estacion:worktree-diff')
    await page.getByRole('button', { name: 'Revisar cambios del worktree' }).click()
    await expect(dialogo.getByRole('status')).toBeVisible()
    await capturar(page, '21-dialogo-diff-cargando')
  } finally {
    await estacion.close()
  }
})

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
