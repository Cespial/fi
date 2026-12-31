import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { launchEstacion, menu, PANEL, type EstacionE2E } from './helpers/launch-estacion.js'

/** Hace de agente: terminal en crudo, y enseña en hexadecimal cada lectura. Sale con `q`. */
const LECTOR = `#!/usr/bin/perl
$| = 1;
system 'stty raw -echo';
print "listo\\r\\n";
while (sysread STDIN, $b, 4096) {
  last if $b eq 'q';
  print '<', join(' ', map { sprintf '%02x', ord } split //, $b), ">\\r\\n";
}
system 'stty sane';
`
const CONFIG = {
  proyectos: [
    {
      id: 'app',
      nombre: 'App',
      carpeta: '~',
      procesos: [
        { id: 'uno', nombre: 'uno', comando: './lector' },
        { id: 'dos', nombre: 'dos', comando: './lector dos' },
      ],
      bucles: [],
    },
  ],
}

const pantalla = (page: Page) => page.locator(`${PANEL} .xterm-accessibility-tree`)
const teclado = (page: Page) => page.locator(`${PANEL} .xterm-helper-textarea`)
const paneles = (page: Page) => page.locator('.panel-caja:not([hidden])')

/** Como una tecla mantenida: un keydown y sus repeticiones, sin soltarla. */
async function mantener(page: Page, tecla: string, veces = 15): Promise<void> {
  for (let i = 0; i < veces; i++) {
    await page.keyboard.down(tecla)
    await page.waitForTimeout(40)
  }
}
async function abrir(): Promise<EstacionE2E> {
  const estacion = await launchEstacion({ zshrc: "PS1='%% '\n", config: CONFIG })
  const { electronApp, page, projectRoot } = estacion
  await writeFile(join(projectRoot, 'lector'), LECTOR, { mode: 0o755 })
  await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))
  await expect(pantalla(page)).toContainText('%')
  await expect(teclado(page)).toBeFocused()
  return estacion
}
async function elegir(estacion: EstacionE2E, menuDe: string, texto: string): Promise<void> {
  const { page } = estacion
  await menu(estacion, menuDe)
  await expect(page.locator('dialog.paleta').getByRole('combobox')).toBeFocused()
  await page.keyboard.type(texto)
  await expect(page.locator('dialog.paleta .paleta-item[aria-selected=true]')).toContainText(new RegExp(texto, 'i'))
}
const existe = (estacion: EstacionE2E, nombre: string) =>
  access(join(estacion.projectRoot, nombre)).then(
    () => true,
    () => false,
  )

test('«Repetir al lado» desde ⌘K deja el comando escrito aunque el Enter se repita o vaya doble', async () => {
  const estacion = await abrir()
  const { page, projectRoot } = estacion
  const veces = async () => (await readFile(join(projectRoot, 'veces'), 'utf8').catch(() => '')).length
  try {
    await page.keyboard.type('printf x >> veces')
    await page.keyboard.press('Enter')
    await expect.poll(veces).toBe(1)
    for (const [cuantos, aceptar] of [
      [2, () => mantener(page, 'Enter', 40)],
      [
        3,
        async () => {
          await page.keyboard.press('Enter')
          await page.waitForTimeout(120)
          await page.keyboard.press('Enter')
        },
      ],
    ] as const) {
      await menu(estacion, 'foco-izquierda')
      await elegir(estacion, 'paleta', 'repetir')
      await aceptar()
      await expect(page.locator('.sidebar .sesion')).toHaveCount(cuantos)
      await expect(pantalla(page)).toContainText('% printf x >> veces')
      await page.waitForTimeout(500)
      await page.keyboard.up('Enter')
      expect(await veces()).toBe(1)
    }
    // El de verdad, después, sí la ejecuta: solo es la segunda vez.
    await page.waitForTimeout(400)
    await page.keyboard.press('Enter')
    await expect.poll(veces).toBe(2)
  } finally {
    await estacion.close()
  }
})

test('⌘W con doble Enter o con el Enter mantenido no envía el borrador de la terminal que queda', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    await page.keyboard.type('touch enviado')
    for (const aceptar of [
      async () => {
        await page.keyboard.press('Enter')
        await page.waitForTimeout(80)
        await page.keyboard.press('Enter')
      },
      () => mantener(page, 'Enter'),
    ]) {
      await menu(estacion, 'dividir-derecha')
      await expect(paneles(page)).toHaveCount(2)
      await expect(pantalla(page)).not.toContainText('touch')
      // En un prompt vacío no preguntaría.
      await expect(teclado(page)).toBeFocused()
      await page.keyboard.type('algo')
      await menu(estacion, 'matar')
      await expect(page.getByRole('dialog', { name: 'Terminar proceso' })).toBeFocused()
      await page.waitForTimeout(350)
      await aceptar()
      await expect(paneles(page)).toHaveCount(1)
      await expect(teclado(page)).toBeFocused()
      await page.waitForTimeout(500)
      await page.keyboard.up('Enter')
      expect(await existe(estacion, 'enviado')).toBe(false)
    }
    await page.waitForTimeout(400)
    await page.keyboard.press('Enter')
    await expect.poll(() => existe(estacion, 'enviado')).toBe(true)
  } finally {
    await estacion.close()
  }
})

test('⌘P no manda sus Enter al agente que abre ni a la terminal de la que se viene', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    await page.keyboard.type('touch enviado')
    const enProyecto = async (proceso: string) => {
      await menu(estacion, 'proyectos')
      await expect(page.locator('dialog.paleta').getByRole('combobox', { name: 'Proyectos' })).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(page.locator('dialog.paleta').getByRole('option', { name: new RegExp(`^${proceso}`) })).toBeVisible()
      await page.keyboard.type(proceso)
    }
    await enProyecto('uno')
    await mantener(page, 'Enter', 50)
    await expect(pantalla(page)).toContainText('listo')
    await mantener(page, 'Enter', 5)
    await page.keyboard.up('Enter')
    // Lo siguiente que se teclea sí llega, y es lo primero.
    await page.keyboard.press('a')
    await expect(pantalla(page)).toContainText('<61>')
    await expect(pantalla(page)).not.toContainText('0d')
    await page.keyboard.press('Enter')
    await expect(pantalla(page)).toContainText('<0d>')

    await menu(estacion, 'terminal-anterior')
    await expect(pantalla(page)).toContainText('touch enviado')
    await expect(teclado(page)).toBeFocused()
    await enProyecto('dos')
    for (let i = 0; i < 3; i++) await page.keyboard.press('Enter')
    await expect(pantalla(page)).toContainText('listo')
    await page.keyboard.press('b')
    await expect(pantalla(page)).toContainText('<62>')
    await expect(pantalla(page)).not.toContainText('0d')
    expect(await existe(estacion, 'enviado')).toBe(false)
  } finally {
    await estacion.close()
  }
})

test('Esc y ⌘↵ que cierran la franja o la búsqueda no llegan a la TUI de detrás', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    await page.keyboard.type('./lector')
    await page.keyboard.press('Enter')
    await expect(pantalla(page)).toContainText('listo')
    for (const accion of ['paleta', 'buscar']) {
      await menu(estacion, accion)
      await expect(page.locator('dialog.paleta[open] input, .barra-busqueda input')).toBeFocused()
      if (accion === 'buscar') await mantener(page, 'Enter', 3)
      await page.keyboard.up('Enter')
      await mantener(page, 'Escape', 5)
      await expect(teclado(page)).toBeFocused()
      await page.keyboard.up('Escape')
      await page.keyboard.press('Escape')
    }
    await page.waitForTimeout(400)
    await page.keyboard.press('Escape')
    await expect(pantalla(page)).toContainText('<1b>')
    await expect(pantalla(page)).not.toContainText(/<1b>\s*<1b>/)

    // Abierto ya, ⌘↵ solo lo trae al lado: no hay terminal nueva que esperar.
    await elegir(estacion, 'proyectos', 'app')
    await page.keyboard.press('Enter')
    await page.keyboard.type('uno')
    await page.keyboard.press('Meta+Enter')
    await page.keyboard.press('Meta+Enter')
    await expect(paneles(page)).toHaveCount(2)
    await expect(pantalla(page)).toContainText('listo')
    await page.waitForTimeout(400)
    await expect(pantalla(page)).not.toContainText('0d')
  } finally {
    await estacion.close()
  }
})

test('Esc repetido no cierra una confirmación en curso, y su error se ve', async () => {
  const estacion = await abrir()
  const { electronApp, page } = estacion
  type ConCierre = typeof globalThis & { rechazarE2E: (error: Error) => void }
  try {
    await electronApp.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('estacion:kill')
      ipcMain.handle(
        'estacion:kill',
        () => new Promise((_resolver, rechazar) => ((globalThis as ConCierre).rechazarE2E = rechazar)),
      )
    })
    await page.keyboard.type('algo')
    await menu(estacion, 'matar')
    const dialogo = page.getByRole('dialog', { name: 'Terminar proceso' })
    await expect(dialogo).toBeFocused()
    await page.waitForTimeout(350)
    await page.keyboard.press('Enter')
    await expect(dialogo).toContainText('Terminando proceso…')
    for (let i = 0; i < 6; i++) await page.keyboard.press('Escape')
    await mantener(page, 'Escape', 10)
    await expect(dialogo).toBeVisible()
    await electronApp.evaluate(() => (globalThis as ConCierre).rechazarE2E(new Error('no se pudo')))
    // La tecla que seguía abajo no se lleva el error.
    await mantener(page, 'Escape', 5)
    await expect(dialogo.getByRole('alert')).toBeVisible()
    await page.keyboard.up('Escape')
    await page.keyboard.press('Escape')
    await expect(dialogo).toHaveCount(0)
    await expect(teclado(page)).toBeFocused()
    await menu(estacion, 'matar')
    await expect(dialogo).toBeVisible()
  } finally {
    await estacion.close()
  }
})
