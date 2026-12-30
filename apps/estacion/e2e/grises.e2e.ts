import { expect, type Page, test } from '@playwright/test'
import { launchEstacion, PANEL } from './helpers/launch-estacion.js'

/** SGR de cada muestra: lo que piden git, las CLI de los agentes y los casos más difíciles de leer en gris. */
const MUESTRAS = {
  rojo: '31',
  verde: '32',
  azul: '34',
  'rojo puro': '38;2;255;0;0',
  'azul puro': '38;2;0;0;255',
  'magenta puro': '38;2;255;0;255',
  'rojo oscuro': '38;2;120;0;0',
  'rojo de 256': '38;5;196',
  'azul de 256': '38;5;21',
  'quitado de Claude': '38;2;255;255;255;48;2;122;41;54',
  'puesto de Claude': '38;2;255;255;255;48;2;34;92;43',
  'rojo sobre rojo': '38;2;255;80;80;48;2;122;41;54',
}
type Muestra = keyof typeof MUESTRAS
interface Medida {
  texto: number
  fondo: number
  contraste: number
  gris: boolean
}

/** Mide en los píxeles que se ven, después del filtro. Cada muestra ocupa una fila. */
async function medir(page: Page): Promise<Record<Muestra, Medida>> {
  const png = (await page.locator(`${PANEL} .xterm-screen`).screenshot({ animations: 'disabled' })).toString('base64')
  const filas = await page.locator(`${PANEL} .xterm-accessibility-tree > div`).allInnerTexts()
  const desde = filas.findIndex((fila) => fila.startsWith('MMMM'))
  const medidas = await page.evaluate(
    async ({ png, total, desde, cuantas }) => {
      const datos = Uint8Array.from(atob(png), (letra) => letra.charCodeAt(0))
      const imagen = await createImageBitmap(new Blob([datos], { type: 'image/png' }))
      const lienzo = new OffscreenCanvas(imagen.width, imagen.height).getContext('2d')!
      lienzo.drawImage(imagen, 0, 0)
      const alto = imagen.height / total
      const luz = (canal: number) => (canal <= 10.31475 ? canal / 3294.6 : ((canal / 255 + 0.055) / 1.055) ** 2.4)
      return Array.from({ length: cuantas }, (_, i) => {
        // Por dentro de la fila y de las primeras letras.
        const { data } = lienzo.getImageData(8, Math.ceil((desde + i) * alto) + 2, Math.round(alto * 1.5), alto - 4)
        const pixeles = Array.from({ length: data.length / 4 }, (_, p) => [...data.subarray(p * 4, p * 4 + 3)])
        const veces = new Map<number, number>()
        for (const [r] of pixeles) veces.set(r!, (veces.get(r!) ?? 0) + 1)
        // Los dos tonos más repetidos: el fondo y el interior de la letra. El resto es suavizado.
        const [[fondo], [texto]] = [...veces].sort((a, b) => b[1] - a[1]) as [[number, number], [number, number]]
        const [mayor, menor] = [luz(fondo), luz(texto)].sort((a, b) => b - a) as [number, number]
        const gris = pixeles.every((canales) => new Set(canales).size === 1)
        return { fondo, texto, contraste: (mayor + 0.05) / (menor + 0.05), gris }
      })
    },
    { png, total: filas.length, desde, cuantas: Object.keys(MUESTRAS).length },
  )
  return Object.fromEntries(Object.keys(MUESTRAS).map((nombre, i) => [nombre, medidas[i]])) as Record<Muestra, Medida>
}

for (const tema of ['oscuro', 'claro']) {
  test(`terminal en grises, tema ${tema}: todo se lee y un diff se distingue`, async () => {
    const { electronApp, page, close } = await launchEstacion({ provider: 'fake', config: { tema, fontSize: 28 } })
    try {
      await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))
      const pantalla = page.locator(`${PANEL} .xterm-accessibility-tree`)
      await expect(pantalla).toContainText('%')
      const lineas = Object.values(MUESTRAS).map((sgr) => `\\e[1;${sgr}mMMMMMM\\e[0m\\n`)
      await page.keyboard.type(`clear; printf '${lineas.join('')}'; read`)
      await page.keyboard.press('Enter')
      await expect(pantalla).toContainText(/(M{6}\s*){12}/)
      await page.waitForTimeout(500)
      const medidas = await medir(page)
      for (const [nombre, { contraste, gris }] of Object.entries(medidas)) {
        expect.soft(gris, nombre).toBe(true)
        expect.soft(contraste, nombre).toBeGreaterThanOrEqual(4.5)
      }
      expect.soft(Math.abs(medidas.rojo.texto - medidas.verde.texto)).toBeGreaterThanOrEqual(60)
      expect.soft(medidas['puesto de Claude'].fondo - medidas['quitado de Claude'].fondo).toBeGreaterThanOrEqual(8)
    } finally {
      await close()
    }
  })
}
