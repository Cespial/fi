import { chmod, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { launchEstacion, PANEL } from './helpers/launch-estacion.js'

/** Hace de CLI a pantalla completa: terminal en crudo, y enseña en hexadecimal cada lectura. Sale con `q`. */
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

test('lo que recibe una CLI: ⇧↵, Tab, una imagen pegada y un archivo soltado', async () => {
  const { electronApp, page, projectRoot, close } = await launchEstacion({ provider: 'fake' })
  const pantalla = page.locator(`${PANEL} .xterm-accessibility-tree`)
  const teclado = page.locator(`${PANEL} .xterm-helper-textarea`)
  const recibido = async (hex: string) => {
    await expect(pantalla).toContainText(`<${hex}>`)
    await expect(teclado).toBeFocused()
  }
  try {
    await writeFile(join(projectRoot, 'lector'), LECTOR)
    await chmod(join(projectRoot, 'lector'), 0o755)
    await writeFile(join(projectRoot, "foto d'ayer.png"), 'x')
    await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))
    await expect(pantalla).toContainText('%')
    await expect(teclado).toBeFocused()

    /** Pegar una imagen sin tocar el portapapeles de quien trabaja en este Mac. */
    const pegarImagen = () =>
      teclado.evaluate((destino) => {
        const clipboardData = new DataTransfer()
        clipboardData.items.add(new File(['x'], 'image.png', { type: 'image/png' }))
        destino.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
      })
    // En el prompt no llega: la siguiente tecla saldría literal.
    await pegarImagen()
    await page.keyboard.type('./lector')
    await page.keyboard.press('Enter')
    await expect(pantalla).toContainText('listo')

    await page.keyboard.press('Shift+Enter')
    await recibido('1b 0d')
    await page.keyboard.press('Enter')
    await recibido('0d')
    await page.keyboard.press('Tab')
    await recibido('09')
    await page.keyboard.press('Shift+Tab')
    await recibido('1b 5b 5a')
    await pegarImagen()
    await recibido('16')

    // Un `File` con ruta de verdad solo sale de un selector de archivos.
    await page.evaluate(() => {
      const campo = Object.assign(document.createElement('input'), { type: 'file', id: 'e2e-archivo' })
      document.body.append(campo)
    })
    await page.locator('#e2e-archivo').setInputFiles(join(projectRoot, "foto d'ayer.png"))
    await teclado.evaluate((destino) => {
      const dataTransfer = new DataTransfer()
      dataTransfer.items.add(document.querySelector<HTMLInputElement>('#e2e-archivo')!.files![0]!)
      destino.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }))
    })
    const hex = (texto: string) => Buffer.from(texto).toString('hex').match(/../g)!.join(' ')
    // Una ruta larga se parte en varias filas.
    const sinHuecos = (texto: string) => texto.replace(/\s/g, '')
    await expect
      .poll(async () => sinHuecos((await pantalla.innerText()).replaceAll('\n', '')))
      .toContain(sinHuecos(hex(`project/foto d'\\''ayer.png' `)))
    await expect(teclado).toBeFocused()

    // Sin lector de pantalla, igual.
    await page.keyboard.type('q')
    await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(false))
    await expect(pantalla).toHaveCount(0)
    await page.keyboard.type('./lector > salida')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(1_000)
    await page.keyboard.press('Shift+Enter')
    await page.waitForTimeout(200)
    await page.keyboard.press('Shift+Tab')
    await page.waitForTimeout(200)
    await page.keyboard.type('q')
    await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))
    await page.keyboard.type('clear; cat salida')
    await page.keyboard.press('Enter')
    await expect(pantalla).toContainText(/<1b 0d>\s*<1b 5b 5a>/)
  } finally {
    await close()
  }
})
