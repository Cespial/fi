import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { escribirClaude, escribirCodex, idInventado } from '../test/helpers/conversaciones-inventadas.js'
import { launchEstacion, menu, otroEnter, PANEL, type EstacionE2E } from './helpers/launch-estacion.js'

const DIA = 86_400_000
const CONFIG = {
  proyectos: [
    { id: 'tienda', nombre: 'Tienda', carpeta: '~/tienda', procesos: [{ id: 'web', nombre: 'web', comando: 'ls' }] },
    { id: 'libros', nombre: 'Contabilidad', carpeta: '~/libros', procesos: [] },
  ],
}
// Ninguna CLI real: estas dos solo dicen con qué se las llamó y se quedan abiertas.
const ZSHRC = `PS1='%1~ %% '
claude() { echo "claude falso [$*]"; read; }
codex() { echo "codex falso [$*]"; read; }
`

async function sembrar(home: string): Promise<void> {
  const hoy = Date.now()
  const claude = join(home, '.claude')
  for (const carpeta of ['tienda', 'libros', 'borrada']) await mkdir(join(home, carpeta), { recursive: true })
  const en = (carpeta: string) => join(home, carpeta)
  await escribirClaude(claude, {
    n: 1,
    carpeta: en('tienda'),
    fecha: hoy - 3 * DIA,
    turnos: [
      { usuario: 'Prepara la factura de la tienda para diciembre', agente: 'Miro qué impuestos lleva.' },
      { usuario: 'Sí', agente: 'Al total se le suma el IVA y se le resta la ReteFuente del proveedor.' },
    ],
  })
  await escribirCodex(join(home, '.codex'), {
    n: 2,
    carpeta: en('libros'),
    fecha: hoy - 9 * DIA,
    usuario: 'Cuadra el libro de compras del trimestre',
    agente: 'La retefuente estaba contada dos veces y el IVA quedaba por debajo.',
  })
  await escribirClaude(claude, {
    n: 3,
    carpeta: en('borrada'),
    fecha: hoy - 40 * DIA,
    turnos: [{ usuario: 'Explica IVA y retefuente con un ejemplo corto', agente: 'Claro.' }],
  })
  await escribirClaude(claude, {
    n: 4,
    carpeta: en('tienda'),
    fecha: hoy - DIA,
    turnos: [{ usuario: 'Revisa los colores del catálogo', agente: 'Hecho.', resultado: 'IVA retefuente' }],
  })
  await escribirClaude(join(home, '.claude-dos'), {
    n: 5,
    carpeta: en('tienda'),
    fecha: hoy - 5 * DIA,
    turnos: [{ usuario: 'Compara neveras para la tienda', agente: 'Hecho.' }],
  })
  // Relleno: que haya entre qué buscar.
  for (let n = 100; n < 400; n++) {
    await escribirClaude(claude, {
      n,
      carpeta: en('tienda'),
      fecha: hoy - n * DIA,
      turnos: [
        { usuario: `Tarea de relleno ${n}`, agente: 'texto inventado '.repeat(200), resultado: 'x'.repeat(50_000) },
      ],
    })
  }
  await rm(en('borrada'), { recursive: true })
}

test('retomar: ⌘P busca en las conversaciones y deja escrita la línea que las reanuda', async () => {
  const estacion: EstacionE2E = await launchEstacion({ config: CONFIG, zshrc: ZSHRC })
  const { electronApp, page, projectRoot } = estacion
  const paleta = page.locator('dialog.paleta')
  const opciones = paleta.getByRole('option')
  const elegida = paleta.getByRole('option', { selected: true })
  const pantalla = page.locator(`${PANEL} .xterm-accessibility`)
  const terminales = page.locator('.sidebar .sesion')
  const abrir = async () => {
    await menu(estacion, 'proyectos')
    await expect(paleta.getByRole('combobox', { name: 'Proyectos' })).toBeFocused()
  }
  const lineaDe = (n: number) => `--resume ${idInventado(n)}`
  try {
    await sembrar(projectRoot)
    await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))
    await expect(page.locator(`${PANEL} .xterm-helper-textarea`)).toBeFocused()

    await test.step('vacío es la lista de proyectos; al escribir salen las conversaciones, las recientes antes', async () => {
      await abrir()
      await expect(opciones).toHaveCount(2)
      await page.keyboard.type('iva retefuente')
      await expect(opciones).toHaveCount(3)
      // La que lo dice en su primer encargo, primero; ninguna por la salida de una herramienta.
      await expect(opciones.nth(0)).toContainText('Explica IVA y retefuente')
      await expect(opciones.nth(1)).toContainText('Prepara la factura')
      await expect(opciones.nth(1)).toContainText('se le resta la ReteFuente')
      await expect(opciones.nth(1)).toContainText('Tienda · ')
      await expect(opciones.nth(2)).toContainText('Contabilidad · ')
      if (process.env.FI_CAPTURAS_DIR) {
        await mkdir(process.env.FI_CAPTURAS_DIR, { recursive: true })
        await page.waitForTimeout(400)
        await page.screenshot({ path: join(process.env.FI_CAPTURAS_DIR, 'retomar.png') })
      }
    })

    await test.step('seguir tecleando cancela lo anterior: solo queda lo de la última consulta', async () => {
      await page.keyboard.type(' trimestre')
      await expect(opciones).toHaveCount(1)
      await expect(elegida).toContainText('Cuadra el libro')
      await paleta.getByRole('combobox').fill('')
      await page.keyboard.type('relleno 1')
      await page.keyboard.type('23', { delay: 5 })
      await expect(opciones).toHaveCount(1)
      await expect(elegida).toContainText('Tarea de relleno 123')
      await page.waitForTimeout(500)
      await expect(opciones).toHaveCount(1)
      await paleta.getByRole('combobox').fill('')
      await expect(opciones).toHaveCount(2)
    })

    await test.step('↵ abre la de Claude en su carpeta, escrita y sin enviar', async () => {
      await page.keyboard.type('factura diciembre')
      await expect(elegida).toContainText('Prepara la factura')
      await page.keyboard.press('Enter')
      await expect(pantalla).toContainText(`tienda % claude ${lineaDe(1)}`)
      await page.waitForTimeout(1_000)
      await expect(pantalla).not.toContainText('claude falso')
      await otroEnter(page)
      await expect(pantalla).toContainText(`claude falso [${lineaDe(1)}]`)
    })

    await test.step('la de Codex, igual', async () => {
      await abrir()
      await page.keyboard.type('trimestre')
      await expect(elegida).toContainText('Cuadra el libro')
      await page.keyboard.press('Enter')
      await expect(pantalla).toContainText(`libros % codex resume ${idInventado(2)}`)
      await page.waitForTimeout(1_000)
      await expect(pantalla).not.toContainText('codex falso')
    })

    await test.step('escrita y sin enviar ya cuenta: ↵ vuelve a ella, también tras recargar la ventana', async () => {
      const antes = await terminales.count()
      expect(antes).toBeGreaterThan(1)
      await menu(estacion, 'sesion-1')
      await expect(pantalla).not.toContainText('codex resume')
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(page.locator(`${PANEL} .xterm-helper-textarea`)).toBeFocused()
      await abrir()
      await page.keyboard.type('trimestre')
      await expect(elegida).toContainText('Cuadra el libro')
      await page.keyboard.press('Enter')
      await expect(pantalla).toContainText(`libros % codex resume ${idInventado(2)}`)
      expect(await terminales.count()).toBe(antes)
    })

    await test.step('la de otra cuenta lleva su carpeta de datos en la línea', async () => {
      await abrir()
      await page.keyboard.type('nevera')
      await expect(elegida).toContainText('Compara neveras')
      await page.keyboard.press('Enter')
      await expect(pantalla).toContainText(`.claude-dos claude ${lineaDe(5)}`)
    })

    await test.step('si ya está abierta, ↵ vuelve a ella', async () => {
      const antes = await terminales.count()
      expect(antes).toBeGreaterThan(1)
      await abrir()
      await page.keyboard.type('factura diciembre')
      await expect(elegida).toContainText('Prepara la factura')
      await page.keyboard.press('Enter')
      await expect(pantalla).toContainText(`claude falso [${lineaDe(1)}]`)
      expect(await terminales.count()).toBe(antes)
    })

    await test.step('si su carpeta ya no existe, lo dice y la abre en la personal', async () => {
      await abrir()
      await page.keyboard.type('ejemplo corto')
      await expect(elegida).toContainText('Explica IVA')
      await page.keyboard.press('Enter')
      await expect(pantalla).toContainText(`claude ${lineaDe(3)}`)
      await expect(page.locator('.barra-estado')).toContainText('~/borrada ya no existe')
    })

    await test.step('dentro de un proyecto, solo las suyas', async () => {
      await abrir()
      await page.keyboard.type('contab')
      await page.keyboard.press('Enter')
      await expect(paleta.getByRole('combobox', { name: 'Contabilidad' })).toBeFocused()
      await page.keyboard.type('retefuente')
      await expect(opciones).toHaveCount(1)
      await expect(elegida).toContainText('Cuadra el libro')
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
    })
  } finally {
    await estacion.close()
  }
})
