import { expect, test } from '@playwright/test'
import { launchEstacion, menu, otroEnter } from './helpers/launch-estacion.js'

test.describe.configure({ mode: 'serial' })

test('terminal al arrancar → zsh real → navegación confinada → cierre limpio', async () => {
  const estacion = await launchEstacion()
  const { electronApp, page } = estacion

  try {
    await test.step('arranca en una terminal con el foco puesto, sin barra lateral ni rastro del chat', async () => {
      await expect(page.locator('.terminal-host')).toBeVisible()
      await expect(page.locator('.xterm-helper-textarea')).toBeFocused()
      await expect(page.locator('.lista').nth(0).locator('.sesion')).toHaveCount(1)
      await expect(page.getByLabel('Nuevo chat de agente')).toHaveCount(0)
      await expect(page.locator('.nuevo-chat, .lista-chats')).toHaveCount(0)

      await expect(page.locator('.sidebar')).toHaveAttribute('inert', '')
      await expect(page.locator('.sidebar')).toHaveAttribute('aria-hidden', 'true')
      // Con el ratón, el teclado sigue en la terminal; con el teclado, el foco pasa al botón que queda.
      const boton = (accion: string) => page.getByRole('button', { name: `${accion} barra lateral` })
      await boton('Mostrar').click()
      await expect(boton('Ocultar')).toBeVisible()
      await expect(page.locator('.xterm-helper-textarea')).toBeFocused()
      await boton('Ocultar').press('Enter')
      await expect(page.locator('.sidebar')).toHaveAttribute('inert', '')
      await expect(boton('Mostrar')).toBeFocused()
      await boton('Mostrar').press('Enter')
      await expect(boton('Ocultar')).toBeFocused()
    })

    await test.step('es una PTY real y conserva UTF-8 de extremo a extremo', async () => {
      await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))
      const terminal = page.locator('.terminal-host')
      await expect(terminal).toBeVisible()
      await expect(page.locator('.lista').nth(0).locator('.sesion')).toHaveCount(1)

      const input = terminal.locator('.xterm-helper-textarea')
      await expect(input).toBeAttached()
      await expect(terminal.locator('.xterm-accessibility')).toBeAttached()
      await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(false))
      await expect(terminal.locator('.xterm-accessibility')).toHaveCount(0)
      await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))
      await expect(terminal.locator('.xterm-accessibility')).toBeAttached()
      await input.focus()
      // WebGL sigue pintando las celdas visibles, mientras el modo lector de
      // pantalla mantiene un árbol accesible paralelo. El título OSC prueba,
      // además, bytes PTY de salida, parsing del daemon, IPC y Unicode.
      // Playwright solo sintetiza con `keyboard.type()` caracteres que puede
      // mapear al teclado físico. Un pegado de una sola línea es una entrada
      // realista, pasa por la ruta segura de TerminalView y conserva Unicode.
      await terminal.evaluate((node, text) => {
        const clipboard = new DataTransfer()
        clipboard.setData('text/plain', text)
        node.dispatchEvent(
          new ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            clipboardData: clipboard,
          }),
        )
      }, 'printf \'\\033]0;ESTACION_E2E_ZSH=%s_UTF8=café λ 東京\\a\' "$ZSH_VERSION"; sleep 30')
      await otroEnter(page)
      await expect(page.locator('.lista').nth(0).locator('.nombre')).toHaveText(
        /ESTACION_E2E_ZSH=\d+\.\d+_UTF8=café λ 東京/,
      )
      await page.keyboard.press('Control+C')
    })

    await test.step('el pegado multilínea no ejecuta nada sin consentimiento', async () => {
      const terminal = page.locator('.terminal-host')
      const sessionTitle = page.locator('.lista').nth(0).locator('.nombre')
      // Mantener el proceso vivo evita que la integración zsh restaure el
      // título al cwd antes de que Playwright pueda observar el OSC 0.
      const command = "printf '\\033]0;ESTACION_E2E_PASTE_OK\\a'; sleep 30\n# segunda línea"

      page.once('dialog', async (dialog) => {
        expect(dialog.type()).toBe('confirm')
        expect(dialog.message()).toContain('¿Pegar 2 líneas en la terminal?')
        await dialog.dismiss()
      })
      await terminal.evaluate((node, text) => {
        const clipboard = new DataTransfer()
        clipboard.setData('text/plain', text)
        node.dispatchEvent(
          new ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            clipboardData: clipboard,
          }),
        )
      }, command)
      await page.waitForTimeout(300)
      await expect(sessionTitle).not.toHaveText('ESTACION_E2E_PASTE_OK')

      page.once('dialog', async (dialog) => {
        expect(dialog.message()).toContain('El pegado puede ejecutar comandos.')
        await dialog.accept()
      })
      await terminal.evaluate((node, text) => {
        const clipboard = new DataTransfer()
        clipboard.setData('text/plain', text)
        node.dispatchEvent(
          new ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            clipboardData: clipboard,
          }),
        )
      }, command)
      // Bracketed paste conserva el texto como edición del prompt: aceptar el
      // diálogo autoriza pegar, no ejecutar. Solo un Enter explícito del
      // usuario debe entregar el comando a zsh.
      await page.waitForTimeout(300)
      await expect(sessionTitle).not.toHaveText('ESTACION_E2E_PASTE_OK')
      const input = terminal.locator('.xterm-helper-textarea')
      await input.focus()
      await page.keyboard.press('Enter')
      await expect(sessionTitle).toHaveText('ESTACION_E2E_PASTE_OK')
      await page.keyboard.press('Control+C')
    })

    await test.step('deniega popups y conserva la única ventana privilegiada', async () => {
      const initialUrl = page.url()
      const popupWasDenied = await page.evaluate(() => window.open('https://example.com', '_blank') === null)
      expect(popupWasDenied).toBe(true)
      await expect.poll(() => electronApp.windows().length).toBe(1)
      await expect(page.locator('.terminal-host')).toBeVisible()

      const pedirTerminar = () => menu(estacion, 'matar')
      await pedirTerminar()
      const killDialog = page.getByRole('dialog', { name: 'Terminar proceso' })
      await expect(killDialog).toBeVisible()
      await expect(killDialog).toContainText(/^¿Terminar «.+»\?/)
      // El diálogo tiene el foco, y un espacio no confirma nada.
      await expect(killDialog).toBeFocused()
      await page.keyboard.press('Space')
      await page.keyboard.press('Escape')
      await expect(killDialog).toHaveCount(0)
      await expect(page.locator('.terminal-host')).toBeVisible()

      await pedirTerminar()
      await expect(killDialog).toBeFocused()
      // Un segundo Enter pegado al que lo abrió no cuenta.
      await page.waitForTimeout(350)
      await page.keyboard.press('Enter')
      await expect(page.locator('.terminal-host')).toHaveCount(0)
      await expect(page.locator('.vacio-fi')).toBeVisible()

      await page.evaluate(() => {
        const link = document.createElement('a')
        link.href = 'https://example.com/escape-attempt'
        link.textContent = 'intento de navegación'
        document.body.append(link)
        link.click()
      })
      await expect
        .poll(async () => {
          return await electronApp.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows()[0]?.webContents.getURL(),
          )
        })
        .toBe(initialUrl)
      // Chromium conserva una navegación pendiente aunque Electron haya
      // ejecutado preventDefault(). Una recarga local explícita la liquida y
      // deja el ciclo de cierre observable por Playwright.
      const reloaded = page.waitForEvent('domcontentloaded')
      await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.reload())
      await reloaded
    })

    await test.step('desmonta la ventana y cierra el proceso principal con código cero', async () => {
      const exitCode = await estacion.close()
      expect(exitCode).toBe(0)
    })
  } finally {
    await estacion.close()
  }
})
