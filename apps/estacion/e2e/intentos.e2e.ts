import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, test, type Page } from '@playwright/test'
import { launchEstacion, menu, otroEnter, PANEL, type EstacionE2E } from './helpers/launch-estacion.js'

// Daemon, fi-bucle, git y zsh de verdad; los agentes son dos guiones del HOME aislado.
const zshrc = `PROMPT='%~ ❯ '\nexport PATH="$HOME/bin:/usr/bin:/bin" GIT_PAGER=cat GIT_EDITOR=true\n`
const configuracion = {
  agentes: [
    { id: 'claude', nombre: 'Claude', comando: '~/bin/claude', integracion: 'claude', bucle: [] },
    { id: 'codex', nombre: 'Codex', comando: '~/bin/codex', integracion: 'codex', bucle: [] },
  ],
  proyectos: [
    {
      id: 'web',
      nombre: 'Sitio web',
      carpeta: '~/web/app',
      preparar: 'echo listo > preparado.log',
      verificar: 'sh prueba.sh',
      procesos: [
        { id: 'claude', nombre: 'Claude', agente: 'claude' },
        { id: 'codex', nombre: 'Codex', agente: 'codex' },
      ],
    },
  ],
}
// Falla la primera vuelta y lo arregla en la segunda; espera a que la prueba lo suelte.
const CLAUDE = `#!/bin/sh
cat > ~/encargo-claude
while [ ! -e ~/soltar ]; do sleep 0.1; done
if [ -e intento ]; then echo 'expr "$1" + "$2"' > suma.sh; rm intento; else echo casi > intento; fi
echo 'Corregí la suma.'
`
// Hace commit por su cuenta, se va a otra rama y no acierta.
const CODEX = `#!/bin/sh
cat > /dev/null
echo "$(date) $$" >> notas.md
git add -A && git commit -qm 'cosas mías'
git checkout -q -b otra 2>/dev/null
echo 'No sé.'
`

const barra = (page: Page) => page.getByRole('status', { name: 'Barra de estado' })
const paleta = (page: Page) => page.locator('dialog.paleta[open]')
const pantalla = (page: Page) => page.locator(`${PANEL} .xterm-accessibility-tree`)
const exec = promisify(execFile)

async function preparar(projectRoot: string): Promise<(...args: string[]) => Promise<string>> {
  const app = join(projectRoot, 'web/app')
  await mkdir(app, { recursive: true })
  await mkdir(join(projectRoot, 'bin'), { recursive: true })
  await writeFile(join(projectRoot, 'bin/claude'), CLAUDE, { mode: 0o755 })
  await writeFile(join(projectRoot, 'bin/codex'), CODEX, { mode: 0o755 })
  await writeFile(join(app, 'suma.sh'), 'expr "$1" - "$2"\n')
  await writeFile(join(app, 'prueba.sh'), 'test "$(sh suma.sh 2 3)" = 5 || { echo "2 + 3 debería dar 5"; exit 1; }\n')
  await writeFile(join(projectRoot, 'web/.gitignore'), '*.log\n')
  const git = async (...args: string[]) =>
    (await exec('/usr/bin/git', ['-C', join(projectRoot, 'web'), ...args])).stdout.trim()
  await git('init', '-q', '-b', 'main')
  await git('config', 'user.name', 'E2E')
  await git('config', 'user.email', 'e2e@fi.invalid')
  await git('add', '-A')
  await git('commit', '-qm', 'base')
  return git
}

async function encargar(estacion: EstacionE2E, texto: string): Promise<void> {
  const { page } = estacion
  await menu(estacion, 'proyectos')
  await expect(paleta(page).getByRole('combobox', { name: 'Proyectos' })).toBeFocused()
  await otroEnter(page)
  await paleta(page)
    .getByRole('option', { name: /^Encargar/ })
    .click()
  await expect(paleta(page)).toContainText('Escribe qué hay que hacer')
  await page.keyboard.type(texto)
  await otroEnter(page)
  await expect(paleta(page)).toContainText('Límite')
}

test('un encargo, dos intentos: se confirma, corren sin molestar, se comparan, y uno queda listo para unir', async () => {
  test.setTimeout(150_000)
  const estacion = await launchEstacion({ zshrc, config: configuracion })
  const { electronApp, page, projectRoot } = estacion
  const FOTOS = process.env.FI_FOTOS_INTENTOS
  const foto = async (nombre: string) => {
    if (FOTOS === undefined) return
    await page.waitForTimeout(400)
    await page.screenshot({ path: join(FOTOS, `${nombre}.png`), animations: 'disabled' })
  }
  try {
    const git = await preparar(projectRoot)
    const base = await git('rev-parse', 'main')
    if (FOTOS !== undefined) {
      await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(940, 560))
    }
    await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))
    await expect(page.locator(`${PANEL} .xterm-helper-textarea`)).toBeFocused()
    await writeFile(join(projectRoot, 'web/app/a-medias.txt'), 'sin commit\n')

    await encargar(estacion, 'Arregla la suma')
    await expect(paleta(page)).toContainText('tus cambios sin commit no entran')
    await expect(paleta(page)).toContainText('echo listo > preparado.log')
    await expect(paleta(page).getByRole('option').first()).toContainText('Empezar 2 intentos')
    await foto('1-confirmacion')
    // Leerlo no empieza nada.
    expect(await git('branch', '--list', 'fi/*')).toBe('')
    await otroEnter(page)
    await expect(paleta(page)).toHaveCount(0)
    await expect(barra(page)).toContainText('2 intentos en marcha')

    // Codex acaba solo; Claude espera. Nadie les ha cedido el panel ni el foco.
    await menu(estacion, 'abrir-mesa')
    const filas = paleta(page).getByRole('option')
    await expect(filas.filter({ hasText: 'intento Claude' })).toContainText('vuelta 1/5', { timeout: 30_000 })
    await expect(filas.filter({ hasText: 'intento Codex' })).toContainText('pruebas ✗', { timeout: 60_000 })
    await foto('2-corriendo')
    await page.keyboard.press('Escape')
    await expect(page.locator(PANEL)).toHaveCount(1)
    await expect(pantalla(page)).not.toContainText('intento')
    await expect(page.locator(`${PANEL} .xterm-helper-textarea`)).toBeFocused()
    const copias = join(projectRoot, '.fi/intentos/copias')
    expect(await readdir(copias)).toHaveLength(2)
    expect(await readFile(join(projectRoot, 'encargo-claude'), 'utf8')).toContain('Arregla la suma\n\nTrabajas en una')

    await writeFile(join(projectRoot, 'soltar'), '')
    await expect(barra(page)).toContainText('1 pendiente', { timeout: 30_000 })
    await page.getByRole('button', { name: '1 pendiente' }).click()
    await expect(filas).toContainText('2 intentos listos')
    await otroEnter(page)
    await expect(filas.first()).toContainText(/pruebas ✓\s+1 archivo\s+\+1 −1\s+2 vueltas/)
    await expect(filas.last()).toContainText(/pruebas ✗\s+1 archivo/)
    await foto('3-comparacion')
    await expect(barra(page)).not.toContainText('pendiente')

    await otroEnter(page)
    await expect(pantalla(page)).toContainText('+expr "$1" + "$2"', { timeout: 15_000 })
    await foto('4-cambios')

    const comparar = async () => {
      await menu(estacion, 'proyectos')
      await otroEnter(page)
      await paleta(page)
        .getByRole('option', { name: /^Intentos: Arregla la suma/ })
        .click()
      await expect(filas.first()).toContainText('Claude')
    }
    await comparar()
    await page.waitForTimeout(350)
    await page.keyboard.press('Meta+Enter')
    await expect(pantalla(page)).toContainText(/git fetch -q \S*\/\.fi\/intentos\/medidas\//)
    await expect(pantalla(page)).toContainText(/&& git merge --no-ff -m 'Merge fi\/.*' [0-9a-f]{40}/)
    await foto('5-quedarme')
    // Escrito y sin enviar: la rama del usuario sigue donde estaba, y su trabajo a medias también.
    expect(await git('for-each-ref', '--format=%(refname) %(objectname)')).toBe(`refs/heads/main ${base}`)
    expect(await git('status', '--porcelain')).toBe('?? app/a-medias.txt')
    await page.keyboard.press('Enter')
    await expect
      .poll(() => git('log', '-1', '--format=%s', 'main'))
      .toMatch(/^Merge fi\/\d{4}-\d\d-\d\d-arregla-la-suma-claude$/)
    expect(await readFile(join(projectRoot, 'web/app/suma.sh'), 'utf8')).toContain('+')

    await comparar()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Backspace')
    await expect(paleta(page)).toContainText('Se pierde')
    await foto('6-descartar')
    await otroEnter(page)
    await expect(filas).toHaveCount(1, { timeout: 15_000 })
    await page.keyboard.press('Backspace')
    await expect(paleta(page)).toContainText('nada: ya lo uniste')
    await otroEnter(page)
    await expect(paleta(page)).toContainText('Ya no queda ningún intento', { timeout: 15_000 })
    expect(await readdir(copias)).toEqual([])
    expect(await git('branch', '--format=%(refname:short)')).toBe('main')
    expect(await readdir(join(copias, '../medidas'))).toEqual([])
  } finally {
    await estacion.close()
  }
})

test('si el daemon muere a mitad, lo que llevaban queda para comparar; y sus terminales no vuelven', async () => {
  test.setTimeout(120_000)
  let estacion = await launchEstacion({ zshrc, config: configuracion })
  try {
    const { projectRoot } = estacion
    await preparar(projectRoot)
    // Este deja algo hecho y se queda trabajando.
    await writeFile(join(projectRoot, 'bin/claude'), '#!/bin/sh\necho medio > medio.txt; touch ~/ya; sleep 300\n')
    await expect(estacion.page.locator(`${PANEL} .xterm-helper-textarea`)).toBeFocused()
    await encargar(estacion, 'Arregla la suma')
    await paleta(estacion.page)
      .getByRole('option', { name: /^Solo Claude/ })
      .click()
    await expect.poll(() => readdir(projectRoot), { timeout: 30_000 }).toContain('ya')

    estacion = await estacion.reiniciar()
    const { page, electronApp } = estacion
    await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))
    await expect(barra(page)).toContainText('1 pendiente', { timeout: 40_000 })
    await page.getByRole('button', { name: '1 pendiente' }).click()
    await otroEnter(page)
    await expect(paleta(page).getByRole('option')).toContainText(/(detenido|interrumpido)\s+1 archivo/)
    await page.keyboard.press('Escape')
    // Solo la que había antes; la del intento no se reabre.
    await expect(page.locator('.sesion')).toHaveCount(1)
  } finally {
    await estacion.close()
  }
})
