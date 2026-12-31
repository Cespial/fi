import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { launchEstacion, menu, otroEnter, PANEL, type EstacionE2E } from './helpers/launch-estacion.js'

// Daemon de producción y ninguna CLI real: el `claude` que encuentra es un guion del HOME aislado, el primero de su PATH.
const configuracion = (encargo: string) => ({
  agentes: [{ id: 'falso', nombre: 'Falso', comando: 'claude', integracion: 'claude' }],
  proyectos: [
    {
      id: 'app',
      nombre: 'App',
      carpeta: '~',
      rutinas: [{ id: 'vigia', nombre: 'Vigía', agente: 'falso', cada: '15m', encargo }],
    },
  ],
})
const LARGO = `¿Está frenado?\n${'Mira también esto.\n'.repeat(80)}Fin del encargo.`
const zshrc = 'export PATH="$HOME/bin:/usr/bin:/bin"\n'
const RESPUESTA = 'El runner lleva dos horas igual.\nFI: atención — Está frenado.'
const FALSO = `#!/bin/sh
printf '%s\\n' "$@" > ~/argv
cat > ~/encargo
echo x >> ~/corridas
cat <<'FIN'
${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: RESPUESTA }] } })}
${JSON.stringify({ type: 'result', is_error: false, permission_denials: [], result: RESPUESTA })}
FIN
`

const barra = (page: Page) => page.getByRole('status', { name: 'Barra de estado' })
const paleta = (page: Page) => page.locator('dialog.paleta[open]')

async function instalarFalso(projectRoot: string): Promise<void> {
  await mkdir(join(projectRoot, 'bin'), { recursive: true })
  await writeFile(join(projectRoot, 'bin/claude'), FALSO)
  await chmod(join(projectRoot, 'bin/claude'), 0o755)
  // fi arrancó antes de que existiera: al recargar la configuración la vuelve a buscar, y queda en su estado.
  const config = join(projectRoot, '.fi/config.json')
  await writeFile(config, await readFile(config))
  const estado = join(projectRoot, '../user-data/rutinas.json')
  await expect.poll(() => readFile(estado, 'utf8').catch(() => ''), { timeout: 20_000 }).toContain('/bin/claude')
}

/** ⌘K → Rutinas… → la única que hay. */
async function enRutina(estacion: EstacionE2E): Promise<void> {
  const { page } = estacion
  await menu(estacion, 'paleta')
  await expect(paleta(page).getByRole('combobox')).toBeFocused()
  await page.keyboard.type('rutinas')
  await expect(paleta(page).getByRole('option', { selected: true })).toContainText('Rutinas…')
  await otroEnter(page)
  await expect(paleta(page).getByRole('combobox', { name: 'Rutinas' })).toBeFocused()
}

test('rutina: se activa, corre, avisa en el pie, abre su informe, y se apaga si cambia su definición', async () => {
  const estacion = await launchEstacion({ zshrc, config: configuracion(LARGO) })
  const { electronApp, page, projectRoot } = estacion
  const corridas = async () => (await readFile(join(projectRoot, 'corridas'), 'utf8').catch(() => '')).length / 2
  try {
    await instalarFalso(projectRoot)
    await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))
    await expect(page.locator(`${PANEL} .xterm-helper-textarea`)).toBeFocused()
    await expect(barra(page)).not.toContainText('pendiente')

    await enRutina(estacion)
    await expect(paleta(page).getByRole('option')).toContainText('apagada')
    await otroEnter(page)
    await expect(paleta(page)).toContainText('¿Está frenado?')
    await expect(paleta(page)).toContainText('ni comandos ni red')
    // El encargo es largo: se llega al final sin salir de la franja, y el comando está ahí.
    const datos = paleta(page).locator('.paleta-datos')
    const fin = async () => datos.evaluate((caja) => caja.scrollTop + caja.clientHeight >= caja.scrollHeight - 1)
    expect(await fin()).toBe(false)
    await expect(paleta(page).getByRole('button', { name: 'fn↓ leer más' })).toBeVisible()
    await expect(async () => {
      await page.keyboard.press('PageDown')
      expect(await fin()).toBe(true)
    }).toPass()
    await expect(datos).toContainText('/bin/claude -p --output-format')
    // Leerla no la activa.
    expect(await corridas()).toBe(0)
    await otroEnter(page)
    await expect(paleta(page)).toHaveCount(0)

    await expect(barra(page)).toContainText('1 pendiente', { timeout: 20_000 })
    expect(await corridas()).toBe(1)
    expect(await readFile(join(projectRoot, 'argv'), 'utf8')).toContain('--restricted\n--tools=Read,Grep,Glob\n')
    expect(await readFile(join(projectRoot, 'encargo'), 'utf8')).toMatch(/Solo lee e informa[\s\S]*¿Está frenado\?/)

    await page.getByRole('button', { name: '1 pendiente' }).click()
    await expect(paleta(page).getByRole('option')).toContainText('Está frenado.')
    await otroEnter(page)
    const pantalla = page.locator(`${PANEL} .xterm-accessibility-tree`)
    await expect(pantalla).toContainText('El runner lleva dos horas igual.')
    await expect(pantalla).toContainText('App · Vigía')
    await expect(barra(page)).not.toContainText('pendiente')
    await page.keyboard.type('q')

    await enRutina(estacion)
    await expect(paleta(page).getByRole('option')).toContainText(/activa · ahora · atención|activa · hace/)
    await page.keyboard.press('Escape')
    await writeFile(join(projectRoot, '.fi/config.json'), JSON.stringify(configuracion('Otra cosa.')))
    await expect(barra(page)).toContainText('1 pendiente')
    await page.getByRole('button', { name: '1 pendiente' }).click()
    await expect(paleta(page).getByRole('option')).toContainText('Su definición cambió')
    await otroEnter(page)
    // La mesa puede seguir ahí mientras se desvanece.
    await expect(page.locator('dialog.paleta:not(.mesa)').getByRole('option')).toContainText('apagada')
    expect(await corridas()).toBe(1)
  } finally {
    await estacion.close()
  }
})

test('rutina: al salir de fi sigue activa en el daemon, y al relevarlo no se repite', async () => {
  let estacion = await launchEstacion({ zshrc, config: configuracion('Mira.') })
  try {
    const { projectRoot } = estacion
    await instalarFalso(projectRoot)
    await expect(estacion.page.locator(`${PANEL} .xterm-helper-textarea`)).toBeFocused()
    await enRutina(estacion)
    await otroEnter(estacion.page)
    await expect(paleta(estacion.page)).toContainText('Límite')
    await otroEnter(estacion.page)
    await expect(barra(estacion.page)).toContainText('1 pendiente', { timeout: 20_000 })

    estacion = await estacion.reiniciar()
    await expect(barra(estacion.page)).toContainText('1 pendiente', { timeout: 20_000 })
    await enRutina(estacion)
    await expect(paleta(estacion.page).getByRole('option')).toContainText('activa')
    expect(await readFile(join(projectRoot, 'corridas'), 'utf8')).toBe('x\n')
  } finally {
    await estacion.close()
  }
})
