import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { launchEstacion, menu, otroEnter, PANEL } from './helpers/launch-estacion.js'

// Ningún agente real: `claude` es un guion del HOME aislado.
const ZSHRC = "PS1='%1~ %% '\nPATH=$HOME/.local/bin:$PATH\n"
const CAPTURAS = process.env.FI_CAPTURAS
const paleta = (page: Page) => page.locator('dialog.paleta')
const barra = (page: Page) => page.getByRole('status', { name: 'Barra de estado' })

test('proyectos: de ⌘P vacío a abrir su agente, sin escribir config.json a mano, y vuelta atrás', async () => {
  const estacion = await launchEstacion({ zshrc: ZSHRC })
  const { page, projectRoot } = estacion
  const config = join(projectRoot, '.fi/config.json')
  const enDisco = () => readFile(config, 'utf8').catch(() => null)
  const pantalla = page.locator(`${PANEL} .xterm-accessibility-tree`)
  const opciones = () => paleta(page).getByRole('option')
  const captura = async (nombre: string) => {
    if (CAPTURAS) await page.screenshot({ path: join(resolve(CAPTURAS), `${nombre}.png`) })
  }
  const abrir = async () => {
    await menu(estacion, 'proyectos')
    await expect(paleta(page).getByRole('combobox')).toBeFocused()
  }
  const irA = async (carpeta: string, prompt: string) => {
    await page.locator(`${PANEL} .xterm-helper-textarea`).focus()
    await page.keyboard.type(`clear; cd ${carpeta}\n`)
    await expect(pantalla).toContainText(`${prompt} %`)
    await expect(barra(page)).toContainText(prompt)
  }
  try {
    await estacion.electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))
    await mkdir(join(projectRoot, 'Tienda Online/.git'), { recursive: true })
    await mkdir(join(projectRoot, 'Tienda Online/src'))
    await writeFile(
      join(projectRoot, 'Tienda Online/package.json'),
      '{"scripts":{"dev":"vite","test":"vitest run","preinstall":"touch ~/se-ejecuto"}}',
    )
    await writeFile(join(projectRoot, 'Tienda Online/pnpm-lock.yaml'), '')
    await mkdir(join(projectRoot, '.local/bin'), { recursive: true })
    for (const agente of ['claude', 'codex']) {
      await writeFile(join(projectRoot, '.local/bin', agente), `#!/bin/sh\necho "soy ${agente} en $PWD"\ncat\n`)
      await chmod(join(projectRoot, '.local/bin', agente), 0o755)
    }
    await expect(pantalla).toContainText('%')

    await test.step('en la carpeta personal no se ofrece nada: dice cómo empezar', async () => {
      await abrir()
      await expect(paleta(page)).toContainText('Un proyecto es una carpeta con sus agentes')
      await expect(paleta(page)).toContainText('Entra en la suya con cd')
      await page.waitForTimeout(500)
      await expect(opciones()).toHaveCount(0)
      await captura('1-vacio-en-casa')
      await page.keyboard.press('Escape')
    })

    await test.step('desde una subcarpeta ofrece su repositorio, y enseña lo que escribirá', async () => {
      await irA('Tienda\\ Online/src', 'src')
      await abrir()
      await expect(opciones()).toHaveText(['Añadir Tienda Online como proyecto'])
      await captura('2-vacio-ofrece')
      await otroEnter(page)
      await expect(paleta(page).locator('.paleta-datos')).toContainText('~/Tienda Online')
      await expect(paleta(page).locator('.paleta-datos')).toContainText('pnpm run dev')
      await captura('3-confirmar')
      expect(await enDisco()).toBeNull()
    })

    await test.step('↵ lo escribe y queda elegido; ↵ ↵ abre su Claude en su carpeta', async () => {
      await otroEnter(page)
      await expect(opciones().first()).toContainText('~/Tienda Online')
      await expect(opciones()).toHaveCount(1)
      await expect(barra(page)).toContainText('Tienda Online añadido')
      await captura('4-anadido')
      expect(JSON.parse((await enDisco())!)).toEqual({
        proyectos: [
          {
            id: 'tienda-online',
            nombre: 'Tienda Online',
            carpeta: '~/Tienda Online',
            procesos: [
              { id: 'claude', nombre: 'Claude', agente: 'claude' },
              { id: 'codex', nombre: 'Codex', agente: 'codex' },
              { id: 'dev', nombre: 'dev', comando: 'pnpm run dev' },
            ],
            verificar: 'pnpm run test',
          },
        ],
      })
      await otroEnter(page)
      await expect(opciones().first()).toContainText('Claude')
      await captura('5-dentro')
      await otroEnter(page)
      await expect(pantalla).toContainText(`soy claude en ${projectRoot}/Tienda Online`)
      expect(await readdir(projectRoot)).not.toContain('se-ejecuto')
    })

    await test.step('⌫ lo quita de fi: ni su carpeta ni su terminal se tocan', async () => {
      const antes = await enDisco()
      await abrir()
      await expect(opciones()).toHaveCount(1)
      await page.keyboard.press('Backspace')
      await expect(opciones()).toHaveText(['Quitar de fi'])
      await captura('6-quitar')
      await otroEnter(page)
      await expect(opciones()).toHaveText(['Añadir Tienda Online como proyecto'])
      expect(JSON.parse((await enDisco())!)).toEqual({ proyectos: [] })
      expect(await readFile(`${config}.anterior`, 'utf8')).toBe(antes)
      expect(await readdir(join(projectRoot, 'Tienda Online'))).toContain('package.json')
      await page.keyboard.press('Escape')
      await expect(pantalla).toContainText('soy claude')
    })

    await test.step('un archivo con comentarios no se toca: dice por qué y deja copiarlo', async () => {
      const mio = '{\n  // lo mío\n  "tema": "oscuro",\n}\n'
      await writeFile(config, mio)
      await expect(barra(page)).toContainText('error de sintaxis')
      await abrir()
      await expect(opciones().last()).toHaveText('Añadir Tienda Online como proyecto')
      await page.keyboard.press('ArrowUp')
      await otroEnter(page)
      await expect(paleta(page)).toContainText('tiene comentarios, una coma de más u otro error de sintaxis')
      await expect(opciones().first()).toContainText('Copiar el proyecto')
      await captura('7-no-lo-toca')
      expect(await enDisco()).toBe(mio)
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
    })
  } finally {
    await estacion.close()
  }
})
