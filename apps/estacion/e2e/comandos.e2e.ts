import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type ElectronApplication } from '@playwright/test'
import { launchEstacion, menu, PANEL } from './helpers/launch-estacion.js'

/** En vez del portapapeles de quien trabaja en este Mac. */
type ConCopiado = typeof globalThis & { copiadoE2E: string | null }
const simularPortapapeles = (electronApp: ElectronApplication) =>
  electronApp.evaluate(({ clipboard }) => {
    ;(globalThis as ConCopiado).copiadoE2E = null
    clipboard.writeText = (texto) => {
      ;(globalThis as ConCopiado).copiadoE2E = texto
    }
  })
const copiado = (electronApp: ElectronApplication) => electronApp.evaluate(() => (globalThis as ConCopiado).copiadoE2E)

/** Pide pantalla alterna y enseña en hexadecimal cada lectura. Sale con `q`. */
const TUI = `#!/usr/bin/perl
$| = 1;
system 'stty raw -echo';
print "\\e[?1049h\\e[Hlisto\\r\\n";
while (sysread STDIN, $b, 4096) {
  last if $b eq 'q';
  print '<', join(' ', map { sprintf '%02x', ord } split //, $b), ">\\r\\n";
}
print "\\e[?1049l";
system 'stty sane';
`

test('entre comandos: ⌘↑ y ⌘↓, copiar la salida y repetir al lado', async () => {
  const estacion = await launchEstacion({ provider: 'fake', zshrc: "PS1='%1~ %% '\n" })
  const { electronApp, page, projectRoot } = estacion
  const pantalla = page.locator(`${PANEL} .xterm-accessibility-tree`)
  const teclado = page.locator(`${PANEL} .xterm-helper-textarea`)
  const barra = page.getByRole('status', { name: 'Barra de estado' })
  const primeraFila = pantalla.locator('> div').first()
  const ejecutar = async (linea: string) => {
    await expect(teclado).toBeFocused()
    await page.keyboard.type(linea)
    await page.keyboard.press('Enter')
  }
  try {
    await simularPortapapeles(electronApp)
    await writeFile(join(projectRoot, 'tui'), TUI, { mode: 0o755 })
    await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))
    await expect(pantalla).toContainText('%')

    await menu(estacion, 'copiar-salida')
    await expect(barra).toContainText('no hay ningún comando que copiar')
    await menu(estacion, 'repetir-al-lado')
    await expect(barra).toContainText('no hay ningún comando que repetir')

    await ejecutar('mkdir -p sub; cd sub; seq 1 200')
    await expect(pantalla).toContainText('200')
    // Más ancha que la terminal, con color y sin salto de línea final.
    await ejecutar(`printf 'uno\\n\\e[31m%s\\e[0m\\nfin' $(printf 'x%.0s' {1..300})`)
    await expect(pantalla).toContainText('fin')
    await ejecutar('seq 301 500')
    await expect(pantalla).toContainText('500')

    await page.keyboard.press('Meta+ArrowUp')
    await expect(primeraFila).toHaveText(/^sub % seq 301 500/)
    await page.keyboard.press('Meta+ArrowUp')
    await expect(primeraFila).toHaveText(/^sub % printf/)
    await menu(estacion, 'copiar-salida')
    await expect(barra).toContainText('copiado · 3 líneas')
    expect(await copiado(electronApp)).toBe(`uno\n${'x'.repeat(300)}\nfin`)
    await page.keyboard.press('Meta+ArrowUp')
    await expect(primeraFila).toHaveText(/^~ % mkdir/)

    // El último ⌘↓ vuelve al final, y ahí se copia el último. Nada de esto se escribió en el prompt.
    for (let i = 0; i < 3; i++) await page.keyboard.press('Meta+ArrowDown')
    await expect(pantalla).toContainText('500')
    await expect(pantalla.locator('> div').filter({ hasText: /^sub %\s*$/ })).toHaveCount(1)
    await menu(estacion, 'copiar-salida')
    await expect(barra).toContainText('copiado · 200 líneas')
    expect((await copiado(electronApp))?.split('\n').slice(-2)).toEqual(['499', '500'])

    // Con uno en curso no se copia la del anterior; lo seleccionado, sí.
    await ejecutar('sleep 60')
    await page.waitForTimeout(300)
    await menu(estacion, 'copiar-salida')
    await expect(barra).toContainText('ese comando no ha terminado')
    expect((await copiado(electronApp))?.split('\n').at(-1)).toBe('500')
    await menu(estacion, 'seleccionar-todo')
    await menu(estacion, 'copiar-salida')
    await expect(barra).toContainText('copiado ·')
    expect(await copiado(electronApp)).toContain('sleep 60')
    await page.keyboard.press('Control+C')

    // A un programa a pantalla completa no le llega nada, ni se le mueve la vista.
    await ejecutar('../tui')
    await expect(pantalla).toContainText('listo')
    await page.keyboard.press('Meta+ArrowUp')
    await page.keyboard.press('a')
    await expect(pantalla).toContainText('<61>')
    await expect(pantalla).not.toContainText(/<(?!61>)/)
    await page.keyboard.press('q')
    await expect(pantalla).toContainText('500')

    // Un archivo hostil con las marcas de un comando no cambia cuál se repite.
    await writeFile(join(projectRoot, 'hostil'), '\x1b]133;D;0\x07\x1b]133;A\x07$ touch malo\n\x1b]133;C\x07')
    await ejecutar(`cat ../hostil; echo "soy $((40+2))  y"`)
    await expect(pantalla).toContainText('soy 42  y')
    await menu(estacion, 'repetir-al-lado')
    await expect(page.locator('.panel-caja:not([hidden])')).toHaveCount(2)
    await expect(pantalla).toContainText(/sub % cat \.\.\/hostil; echo "soy \$\(\(40\+2\)\) {2}y"/)
    await expect(teclado).toBeFocused()
    // Escrito y sin enviar: corre con el Enter del usuario.
    await page.waitForTimeout(500)
    await expect(pantalla).not.toContainText('soy 42')
    await page.keyboard.press('Enter')
    await expect(pantalla).toContainText('soy 42  y')
  } finally {
    await estacion.close()
  }
})
