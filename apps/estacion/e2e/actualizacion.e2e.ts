import { access, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, type Page, test } from '@playwright/test'
import { launchEstacion, menu, PANEL, type EstacionE2E } from './helpers/launch-estacion.js'

const AVISO = 'fi se actualizó · ⌘K, terminar la actualización'
const CONFIG = {
  proyectos: [
    {
      id: 'app',
      nombre: 'App',
      carpeta: '~',
      procesos: [{ id: 'dev', nombre: 'dev', comando: 'echo x >> ejecuciones; echo dev listo; sleep 300' }],
      bucles: [],
    },
  ],
}

const pantalla = (page: Page) => page.locator(`${PANEL} .xterm-accessibility-tree`)
const filas = (page: Page) => page.locator('.sidebar .sesion')
const paleta = (page: Page) => page.locator('dialog.paleta')
const datos = ({ projectRoot }: EstacionE2E) => join(projectRoot, '../user-data')
const pidDelDaemon = async (estacion: EstacionE2E) =>
  Number(await readFile(join(datos(estacion), 'e2e-daemon.pid'), 'utf8'))

function vive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
async function listo({ electronApp, page }: EstacionE2E): Promise<void> {
  await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))
  await expect(page.locator(`${PANEL} .xterm-helper-textarea`)).toBeFocused()
}
/** Sale fi y su daemon sigue; sin registro, es uno de antes. El siguiente que lance será siempre el de esta versión. */
async function actualizar(estacion: EstacionE2E): Promise<EstacionE2E> {
  const nueva = await estacion.reabrir(async () => {
    await rm(join(datos(estacion), 'daemon-v3.build'), { force: true })
    await rm(join(datos(estacion), 'e2e-termd'), { force: true })
  })
  await listo(nueva)
  return nueva
}
async function enPaleta(estacion: EstacionE2E) {
  const { page } = estacion
  await menu(estacion, 'paleta')
  await expect(paleta(page).getByRole('combobox')).toBeFocused()
  await page.keyboard.type('terminar la actualización')
  return paleta(page).getByRole('option', { name: 'Terminar la actualización…' })
}

test('un daemon del mismo build se conserva entre arranques', async () => {
  let estacion = await launchEstacion()
  try {
    await listo(estacion)
    const pid = await pidDelDaemon(estacion)
    estacion = await estacion.reabrir()
    await listo(estacion)
    expect(await pidDelDaemon(estacion)).toBe(pid)
  } finally {
    await estacion.close()
  }
})

test('un daemon anterior y libre se releva solo al abrir fi', async () => {
  let estacion = await launchEstacion()
  try {
    await listo(estacion)
    const anterior = await pidDelDaemon(estacion)
    await menu(estacion, 'matar')
    await estacion.page.getByRole('dialog').getByRole('button', { name: 'Terminar proceso' }).click()
    await expect(filas(estacion.page)).toHaveCount(0)

    estacion = await actualizar(estacion)
    expect(await pidDelDaemon(estacion)).not.toBe(anterior)
    expect(vive(anterior)).toBe(false)
    await access(join(datos(estacion), 'daemon-v3.build'))
    await expect(pantalla(estacion.page)).toContainText('%')
    await expect(estacion.page.getByText(AVISO)).toHaveCount(0)
  } finally {
    await estacion.close()
  }
})

test('un daemon anterior y ocupado no se toca: fi lo dice, y ⌘K termina la actualización', async () => {
  let estacion = await launchEstacion({ config: CONFIG })
  const ejecuciones = async () => (await readFile(join(estacion.projectRoot, 'ejecuciones'), 'utf8')).trim().split('\n')
  try {
    await listo(estacion)
    await menu(estacion, 'proyectos')
    await expect(paleta(estacion.page).getByRole('combobox', { name: 'Proyectos' })).toBeFocused()
    await estacion.page.keyboard.press('Enter')
    await expect(paleta(estacion.page).getByRole('option', { name: /^dev/ })).toBeVisible()
    await estacion.page.keyboard.press('Enter')
    await expect(pantalla(estacion.page)).toContainText('dev listo')
    await expect(filas(estacion.page)).toHaveCount(2)
    const anterior = await pidDelDaemon(estacion)

    estacion = await actualizar(estacion)
    const { page } = estacion
    await expect(page.locator('.barra-estado-aviso')).toHaveText(AVISO)
    expect(await pidDelDaemon(estacion)).toBe(anterior)
    await expect(filas(page)).toHaveCount(2)

    // El pie lo dice mientras dure, también con la búsqueda abierta.
    const pendiente = page.getByRole('button', { name: 'actualización pendiente' })
    await menu(estacion, 'buscar')
    await expect(page.getByRole('textbox', { name: 'Buscar en terminal' })).toBeFocused()
    const [busqueda, segmento] = [await page.locator('.barra-busqueda').boundingBox(), await pendiente.boundingBox()]
    expect(busqueda!.x + busqueda!.width).toBeCloseTo(segmento!.x, 0)
    await pendiente.click()
    await expect(page.getByRole('dialog', { name: 'Terminar la actualización' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog', { name: 'Terminar la actualización' })).toHaveCount(0)

    await expect(await enPaleta(estacion)).toBeVisible()
    // Una acción de fi ya retiró el aviso; ⌘K lo sigue ofreciendo.
    await expect(page.locator('.barra-estado-aviso')).toHaveText('')
    await page.keyboard.press('Enter')
    const dialogo = page.getByRole('dialog', { name: 'Terminar la actualización' })
    await expect(dialogo).toContainText(
      'Se cerrarán 2 terminales y 1 proceso en marcha. Vuelven en su carpeta, sin el historial en pantalla; 1 con su línea escrita, sin ejecutar.',
    )
    await dialogo.getByRole('button', { name: 'Cancelar' }).click()
    expect(vive(anterior)).toBe(true)

    await enPaleta(estacion)
    await page.keyboard.press('Enter')
    await dialogo.getByRole('button', { name: 'Cerrar y terminar' }).click()
    await expect(page.getByText(/^2 reabiertas/)).toBeVisible()
    await expect(dialogo).toHaveCount(0)
    expect(vive(anterior)).toBe(false)
    expect(await pidDelDaemon(estacion)).not.toBe(anterior)
    await expect(filas(page)).toHaveCount(2)

    // La línea está escrita y nadie la ejecutó.
    await menu(estacion, 'sesion-2')
    await expect(page.locator('.cabecera-titulo')).toHaveText('App · dev')
    await expect(pantalla(page)).toContainText('sleep 300')
    await page.waitForTimeout(1_000)
    expect(await ejecuciones()).toHaveLength(1)
    await expect(await enPaleta(estacion)).toHaveCount(0)
  } finally {
    await estacion.close()
  }
})

test('si el daemon nuevo muere al nacer, lo dice y ↵ reintentar termina la actualización', async () => {
  let estacion = await launchEstacion()
  try {
    await listo(estacion)
    estacion = await actualizar(estacion)
    const { page } = estacion
    const roto = join(datos(estacion), 'roto.mjs')
    await writeFile(roto, "process.kill(process.pid, 'SIGKILL')\n")
    await writeFile(join(datos(estacion), 'e2e-termd'), roto)
    await page.getByRole('button', { name: 'actualización pendiente' }).click()
    const dialogo = page.getByRole('dialog', { name: 'Terminar la actualización' })
    await dialogo.getByRole('button', { name: 'Cerrar y terminar' }).click()
    await expect(dialogo.getByRole('alert')).toHaveText(
      'No arrancó el proceso de las terminales. Lo guardado sigue ahí: reintenta.',
    )
    await rm(join(datos(estacion), 'e2e-termd'))
    await page.keyboard.press('Enter')
    await expect(page.getByText(/^1 reabierta/)).toBeVisible()
    await expect(dialogo).toHaveCount(0)
    await expect(filas(page)).toHaveCount(1)
  } finally {
    await estacion.close()
  }
})

/**
 * Con el `termd.mjs` de verdad de otra versión: compilarlo desde su commit y dar su ruta.
 *
 *   FI_E2E_DAEMON_ANTERIOR=/ruta/packages/daemon/dist/termd.mjs
 */
const ANTERIOR = process.env.FI_E2E_DAEMON_ANTERIOR

test('el daemon de la versión anterior: se usa hasta el relevo, y no se pierde ninguna terminal', async () => {
  test.skip(!ANTERIOR, 'define FI_E2E_DAEMON_ANTERIOR con el termd.mjs de la versión anterior')
  let estacion = await launchEstacion({ zshrc: "PS1='%% '\n", daemonAnterior: ANTERIOR })
  const escribir = async (linea: string) => {
    await estacion.page.keyboard.type(linea)
    await estacion.page.keyboard.press('Enter')
  }
  try {
    await listo(estacion)
    await escribir('echo antes-$((40 + 2))')
    await expect(pantalla(estacion.page)).toContainText('antes-42')
    await menu(estacion, 'nueva-terminal')
    await expect(filas(estacion.page)).toHaveCount(2)
    await expect(estacion.page.getByRole('alert')).toHaveCount(0)
    const anterior = await pidDelDaemon(estacion)

    estacion = await actualizar(estacion)
    await expect(estacion.page.locator('.barra-estado-aviso')).toHaveText(AVISO)
    expect(await pidDelDaemon(estacion)).toBe(anterior)
    await expect(filas(estacion.page)).toHaveCount(2)
    await menu(estacion, 'sesion-1')
    await expect(pantalla(estacion.page)).toContainText('antes-42')
    await escribir('echo despues-$((40 + 3))')
    await expect(pantalla(estacion.page)).toContainText('despues-43')
    // Terminar una también es cosa suya.
    await menu(estacion, 'matar')
    await estacion.page.getByRole('dialog').getByRole('button', { name: 'Terminar proceso' }).click()
    await expect(filas(estacion.page)).toHaveCount(1)

    await enPaleta(estacion)
    await estacion.page.keyboard.press('Enter')
    await estacion.page
      .getByRole('dialog', { name: 'Terminar la actualización' })
      .getByRole('button', { name: 'Cerrar y terminar' })
      .click()
    await expect(estacion.page.getByText(/^1 reabierta/)).toBeVisible()
    expect(await pidDelDaemon(estacion)).not.toBe(anterior)
    expect(vive(anterior)).toBe(false)
    await expect(filas(estacion.page)).toHaveCount(1)
    await listo(estacion)
    await expect(pantalla(estacion.page)).toContainText('%')
    await escribir('echo nuevo-$((40 + 4))')
    await expect(pantalla(estacion.page)).toContainText('nuevo-44')
  } finally {
    await estacion.close()
  }
})

test('el daemon de la versión anterior, libre, se releva solo', async () => {
  test.skip(!ANTERIOR, 'define FI_E2E_DAEMON_ANTERIOR con el termd.mjs de la versión anterior')
  let estacion = await launchEstacion({ daemonAnterior: ANTERIOR })
  try {
    await listo(estacion)
    const anterior = await pidDelDaemon(estacion)
    await menu(estacion, 'matar')
    await estacion.page.getByRole('dialog').getByRole('button', { name: 'Terminar proceso' }).click()
    await expect(filas(estacion.page)).toHaveCount(0)
    estacion = await actualizar(estacion)
    expect(await pidDelDaemon(estacion)).not.toBe(anterior)
    expect(vive(anterior)).toBe(false)
    await expect(estacion.page.getByText(AVISO)).toHaveCount(0)
  } finally {
    await estacion.close()
  }
})
