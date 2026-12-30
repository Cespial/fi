import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import paquete from '../package.json' with { type: 'json' }
import { launchEstacion, menu, PANEL } from './helpers/launch-estacion.js'

test.describe.configure({ mode: 'serial' })

// Ninguna CLI real: `falso` es un script del HOME aislado y `ausente` no existe.
const AGENTES = [
  { id: 'falso', nombre: 'Falso', comando: '~/mis cosas/falso', flagModelo: '--model', modelos: ['uno', 'dos'] },
  { id: 'ausente', nombre: 'Ausente', comando: 'agente-que-no-existe' },
]

test('paleta y agentes: terminal nueva con modelo, al lado, y CLI ausente', async () => {
  const estacion = await launchEstacion({ config: { agentes: AGENTES } })
  const { electronApp, page, projectRoot } = estacion
  const barra = page.getByRole('status', { name: 'Barra de estado' })
  const pantalla = page.locator(`${PANEL} .xterm-accessibility`)
  const paleta = page.locator('dialog.paleta')
  const abrirSelector = async () => {
    await menu(estacion, 'agentes')
    await expect(paleta.getByRole('combobox', { name: 'Abrir agente' })).toBeFocused()
  }
  try {
    await mkdir(join(projectRoot, 'mis cosas'), { recursive: true })
    const guion = join(projectRoot, 'mis cosas/falso')
    await writeFile(guion, '#!/bin/sh\necho "agente [$*]"\nread linea\necho "fin $linea"\n')
    await chmod(guion, 0o755)
    await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))

    await test.step('⌘K abre la paleta con el foco en el campo y Esc lo devuelve a la terminal', async () => {
      await expect(page.locator(`${PANEL} .xterm-helper-textarea`)).toBeFocused()
      // La versión sale del package.json de la app, a través del daemon.
      await expect(page.locator(`${PANEL} .xterm-accessibility-tree > div`).first()).toHaveText(
        `φ v${paquete.version} · ⌘K comandos`,
      )
      await menu(estacion, 'paleta')
      await expect(paleta.getByRole('combobox')).toBeFocused()
      await page.keyboard.type('nueva term')
      await expect(paleta.getByRole('option', { selected: true })).toContainText('Nueva terminal')
      await page.keyboard.press('Escape')
      await expect(paleta).toHaveCount(0)
      await expect(page.locator(`${PANEL} .xterm-helper-textarea`)).toBeFocused()
    })

    await test.step('⌘J con modelo abre una terminal nueva; la barra lo nombra hasta que sale', async () => {
      await abrirSelector()
      await page.keyboard.press('ArrowRight')
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Enter')
      await expect(pantalla).toContainText('agente [--model uno]')
      await expect(barra).toContainText(/^falso·uno·/)
      await expect(pantalla).not.toContainText('⌘K comandos')
      // Volver a ella mientras corre no pierde al agente.
      await menu(estacion, 'sesion-1')
      await expect(barra).not.toContainText('falso')
      await menu(estacion, 'sesion-2')
      await expect(barra).toContainText(/^falso·uno·/)
      await expect(pantalla).toContainText('agente [--model uno]')
      await page.keyboard.type('x')
      await page.keyboard.press('Enter')
      await expect(barra).not.toContainText('falso')
      // Ni resucita al recargar la ventana sobre la misma sesión.
      await page.reload({ waitUntil: 'domcontentloaded' })
      await menu(estacion, 'sesion-2')
      await expect(pantalla).toContainText('fin x')
      await expect(barra).not.toContainText('falso')
    })

    await test.step('⌘↵ lo abre al lado, sin tocar lo que hubiera a medio teclear', async () => {
      await page.locator(`${PANEL} .xterm-helper-textarea`).focus()
      await page.keyboard.type('echo intacto')
      await abrirSelector()
      await page.keyboard.press('Meta+Enter')
      await expect(page.locator('.panel-caja:not([hidden])')).toHaveCount(2)
      await expect(pantalla).toContainText('agente []')
      await expect(barra).toContainText(/^falso·/)
      // Recargar la ventana no lo olvida.
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(pantalla).toContainText('agente []')
      await expect(barra).toContainText(/^falso·/)
      await page.locator(`${PANEL} .xterm-helper-textarea`).focus()
      await page.keyboard.type('y')
      await page.keyboard.press('Enter')
      await expect(barra).not.toContainText('falso')
      await menu(estacion, 'foco-izquierda')
      await expect(pantalla).toContainText('echo intacto')
      await menu(estacion, 'foco-derecha')
      await menu(estacion, 'cerrar-panel')
    })

    await test.step('una CLI que no existe se dice en la barra, y el siguiente Enter lo quita', async () => {
      // Un .zshrc real tarda más que engancharse a la sesión. Con el HOME vacío
      // el fallo cabría entero en el snapshot, que no trae marcas.
      await writeFile(join(projectRoot, '.zshrc'), 'sleep 1\n')
      await abrirSelector()
      await page.keyboard.type('ausente')
      await page.keyboard.press('Enter')
      const aviso = page.getByRole('alert')
      await expect(aviso).toHaveText('agente-que-no-existe: no instalado')
      await expect(page.locator(`${PANEL} .bloque-barra-fallo`)).toBeVisible()
      await page.keyboard.press('Enter')
      await expect(aviso).toHaveCount(0)
      await expect(barra).toContainText('código 127')
    })

    await test.step('todo cae en la misma columna y en filas de 14 px: terminal, franja, búsqueda y barra', async () => {
      const caja = async (selector: string) => (await page.locator(selector).first().boundingBox())!
      const fila = await caja(`${PANEL} .xterm-accessibility-tree > div`)
      expect(fila.height).toBe(14)
      const { x: columna } = await caja(`${PANEL} .terminal-host`)
      const { x: margen } = await caja(`${PANEL} .bloque-barra-fallo`)
      expect((await caja('.barra-estado .segmento')).x).toBe(columna)
      const barraDeEstado = await caja('.barra-estado')

      await menu(estacion, 'paleta')
      await expect(paleta.getByRole('combobox')).toBeFocused()
      expect((await caja('.franja-barra')).x).toBe(margen)
      expect((await caja('.paleta input')).x).toBe(columna)
      const opcion = await caja('.paleta-item')
      expect([opcion.x, opcion.height]).toEqual([columna, 14])
      const franja = await caja('.paleta')
      expect(franja.y + franja.height).toBe(barraDeEstado.y)
      await page.keyboard.press('Escape')

      await menu(estacion, 'buscar')
      await expect(page.getByRole('textbox', { name: 'Buscar en terminal' })).toBeFocused()
      expect((await caja('.barra-busqueda .franja-barra')).x).toBe(margen)
      // En el sitio de la barra de estado: no tapa ninguna fila.
      expect(await caja('.barra-busqueda')).toEqual(barraDeEstado)

      // Ni tapa un error, que se pone a su derecha, ni lo que diga ese lado de la barra.
      const busqueda = page.locator('.barra-busqueda')
      const cajaDeBusqueda = async () => {
        const { x, width } = (await busqueda.boundingBox())!
        return x + width
      }
      await electronApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]!.webContents.send('estacion:error', {
          code: null,
          retryable: false,
          message: `falló ${'y se explica '.repeat(20)}`,
        }),
      )
      await expect(page.getByRole('alert')).toContainText('falló')
      const aviso = await caja('.barra-estado-aviso')
      expect(aviso.width).toBeGreaterThan(200)
      expect(await cajaDeBusqueda()).toBeCloseTo(aviso.x, 0)
      expect((await caja('.barra-busqueda input')).width).toBeGreaterThan(100)
      await page.keyboard.press('Enter')
      await expect(page.getByRole('alert')).toHaveCount(0)
      expect(await caja('.barra-busqueda')).toEqual(barraDeEstado)
      await page.keyboard.press('Escape')
      await expect(page.locator(`${PANEL} .xterm-helper-textarea`)).toBeFocused()
    })
  } finally {
    await estacion.close()
  }
})
