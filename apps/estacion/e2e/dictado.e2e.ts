import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { launchEstacion, menu, PANEL, type EstacionE2E } from './helpers/launch-estacion.js'

/** Hace de `fi-dictado`. `~/dictado-guion` dice cómo se porta; apunta su PID y lo que le piden. */
const AUXILIAR = `#!/usr/bin/perl
$| = 1;
my $h = $ENV{HOME};
sub apuntar { my ($f, $t) = @_; open my $o, '>>', "$h/$f"; print $o $t; close $o }
sub guion { open my $g, '<', "$h/dictado-guion" or return ''; my $x = <$g>; close $g; $x }
apuntar('dictado-pids', "$$\\n");
apuntar('dictado-peticion', scalar <STDIN>);
print qq({"t":"escuchando"}\\n{"t":"parcial","firme":"Revisa","provisional":"los canvios"}\\n);
exit 1 if guion() eq 'muere';
while (<STDIN>) {
  next unless /terminar/;
  sleep 60 if guion() eq 'cuelga';
  print qq({"t":"final","texto":"Revisa los cambios de\\\\ntrivia\\\\u001b[201~"}\\n);
  exit;
}
`
/** Hace de agente: enseña en hexadecimal cada lectura. Pide pegado entre corchetes. Sale con \`q\`. */
const LECTOR = `#!/usr/bin/perl
$| = 1;
system 'stty raw -echo';
print "\\e[?2004hlisto\\r\\n";
while (sysread STDIN, $b, 4096) {
  last if $b eq 'q';
  print '<', join(' ', map { sprintf '%02x', ord } split //, $b), ">\\r\\n";
}
system 'stty sane';
`
const ESCRITO = 'Revisa los cambios de Tribai [201~ '
const CONFIG = {
  dictado: { vocabulario: ['Kelsen'], correcciones: { trivia: 'Tribai' } },
  proyectos: [
    {
      id: 'app',
      nombre: 'Gobia',
      carpeta: '~',
      procesos: [{ id: 'log', nombre: 'log', comando: 'echo log listo; cat', soloLectura: true }],
      bucles: [],
    },
  ],
}

const pantalla = (page: Page) => page.locator(`${PANEL} .xterm-accessibility-tree`)
const teclado = (page: Page) => page.locator(`${PANEL} .xterm-helper-textarea`)
const franja = (page: Page) => page.getByRole('group', { name: 'Dictado', exact: true })
const conservado = (page: Page) => page.getByRole('dialog', { name: 'Dictado sin escribir' })
const texto = async (page: Page) => (await pantalla(page).innerText()).replaceAll('\u00a0', ' ')
/** Lo que se envió a una CLI, sin los cortes de línea de la pantalla. */
const hex = (cadena: string) => Buffer.from(cadena).toString('hex')

async function abrir(): Promise<EstacionE2E> {
  const estacion = await launchEstacion({
    zshrc: "PS1='%% '\n",
    config: CONFIG,
    dictado: AUXILIAR,
  })
  const { electronApp, page, projectRoot } = estacion
  await writeFile(join(projectRoot, 'lector'), LECTOR, { mode: 0o755 })
  await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))
  await expect(pantalla(page)).toContainText('%')
  await expect(teclado(page)).toBeFocused()
  return estacion
}
const guion = ({ projectRoot }: EstacionE2E, cual: string) => writeFile(join(projectRoot, 'dictado-guion'), cual)
const pids = async ({ projectRoot }: EstacionE2E) =>
  (await readFile(join(projectRoot, 'dictado-pids'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(Number)
const vive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const sinAuxiliares = (estacion: EstacionE2E) =>
  expect.poll(async () => (await pids(estacion)).filter(vive), { message: 'ningún auxiliar sigue vivo' }).toEqual([])

async function dobleToque(page: Page): Promise<void> {
  for (let i = 0; i < 2; i++) await page.keyboard.press('MetaRight', { delay: 40 })
}

test('mantener ⌘ derecha y soltar escribe sin Enter, limpio y corregido; Esc no escribe', async () => {
  const estacion = await abrir()
  const { page, projectRoot } = estacion
  try {
    await page.keyboard.type('./lector')
    await page.keyboard.press('Enter')
    await expect(pantalla(page)).toContainText('listo')

    await page.keyboard.down('MetaRight')
    await expect(franja(page)).toHaveText(/Revisa\s+los canvios/)
    await expect(page.locator('[data-segmento="dictado"]')).toHaveText('dictando')
    // Sobre la barra de estado, dentro del panel y sin quitarle el teclado a la terminal.
    const caja = (await franja(page).boundingBox())!
    const barra = (await page.locator('.barra-estado').boundingBox())!
    expect(Math.round(caja.y + caja.height)).toBe(Math.round(barra.y))
    expect(caja.height).toBeLessThan(40)
    await expect(teclado(page)).toBeFocused()
    await page.keyboard.up('MetaRight')

    // Un solo pegado entre corchetes: el que venía dentro del texto no lo cierra, y no hay ningún 0d.
    const pegado = hex(`\x1b[200~${ESCRITO}\x1b[201~`)
    await expect.poll(async () => (await texto(page)).replace(/\s/g, '')).toContain(`<${pegado}>`)
    await expect(franja(page)).toHaveCount(0)
    const peticion = JSON.parse(await readFile(join(projectRoot, 'dictado-peticion'), 'utf8')) as {
      idioma: string
      vocabulario: string[]
    }
    expect(peticion.idioma).toBe('es-MX')
    expect(peticion.vocabulario.slice(0, 3)).toEqual(['Kelsen', 'Gobia', 'log'])

    const antes = await texto(page)
    await page.keyboard.down('MetaRight')
    await expect(franja(page)).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(franja(page)).toHaveCount(0)
    await page.keyboard.up('MetaRight')
    await page.waitForTimeout(500)
    // Tampoco le llega el Esc: interrumpiría al agente.
    expect(await texto(page)).toBe(antes)
    await sinAuxiliares(estacion)
  } finally {
    await estacion.close()
  }
})

test('un atajo con ⌘ derecha es un atajo: no dicta, y si ya dictaba lo cancela', async () => {
  const estacion = await abrir()
  const { page } = estacion
  const paleta = page.locator('dialog.paleta')
  try {
    await page.keyboard.down('MetaRight')
    await page.keyboard.press('k')
    await menu(estacion, 'paleta')
    await page.waitForTimeout(400)
    await page.keyboard.up('MetaRight')
    await expect(paleta).toBeVisible()
    expect(await pids(estacion)).toEqual([])
    // Con la franja abierta no hay a quién dictarle.
    await page.keyboard.down('MetaRight')
    await page.waitForTimeout(400)
    await page.keyboard.up('MetaRight')
    expect(await pids(estacion)).toEqual([])
    await page.keyboard.press('Escape')
    await expect(teclado(page)).toBeFocused()

    await page.keyboard.down('MetaRight')
    await expect(franja(page)).toBeVisible()
    await page.keyboard.press('k')
    await menu(estacion, 'paleta')
    await expect(franja(page)).toHaveCount(0)
    await expect(paleta).toBeVisible()
    await page.keyboard.up('MetaRight')
    await page.waitForTimeout(300)
    expect(await texto(page)).not.toContain('Revisa')
    await sinAuxiliares(estacion)
  } finally {
    await estacion.close()
  }
})

test('doble toque: manos libres; se escribe donde empezó aunque se cambie de terminal', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    const primera = await page.locator(PANEL).getAttribute('data-sesion')
    await dobleToque(page)
    await expect(franja(page)).toBeVisible()
    await menu(estacion, 'nueva-terminal')
    await expect(page.locator(PANEL)).not.toHaveAttribute('data-sesion', primera!)
    await expect(teclado(page)).toBeFocused()
    await expect(franja(page)).toBeVisible()
    await page.keyboard.press('MetaRight', { delay: 40 })
    await expect(franja(page)).toHaveCount(0)
    await expect(pantalla(page)).toContainText('%')
    expect(await texto(page)).not.toContain('Revisa')
    await menu(estacion, 'terminal-anterior')
    await expect(page.locator(PANEL)).toHaveAttribute('data-sesion', primera!)
    await expect(pantalla(page)).toContainText('Revisa los cambios de Tribai')

    // También desde ⌘K.
    await menu(estacion, 'paleta')
    await expect(page.getByRole('combobox')).toBeFocused()
    await page.keyboard.type('dictar')
    await page.keyboard.press('Enter')
    await expect(franja(page)).toBeVisible()
    await expect(teclado(page)).toBeFocused()
    await page.keyboard.press('Escape')
    await sinAuxiliares(estacion)
  } finally {
    await estacion.close()
  }
})

test('un Enter que se adelanta al texto sale detrás de lo dictado', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    await page.keyboard.type('./lector')
    await page.keyboard.press('Enter')
    await expect(pantalla(page)).toContainText('listo')
    await dobleToque(page)
    await expect(franja(page)).toBeVisible()
    await page.keyboard.press('MetaRight', { delay: 40 })
    await page.keyboard.press('Enter')
    const pegado = hex(`\x1b[200~${ESCRITO}\x1b[201~`)
    await expect
      .poll(async () => (await texto(page)).replace(/\s/g, ''))
      .toMatch(new RegExp(`listo<${pegado}(?:0d>|><0d>)`))
    await sinAuxiliares(estacion)
  } finally {
    await estacion.close()
  }
})

test('en solo lectura no escribe: conserva el texto y ofrece copiarlo', async () => {
  const estacion = await abrir()
  const { electronApp, page } = estacion
  try {
    await menu(estacion, 'proyectos')
    await page.keyboard.type('gobia')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(350)
    await page.keyboard.type('log')
    await page.keyboard.press('Enter')
    await expect(pantalla(page)).toContainText('log listo')
    await expect(teclado(page)).toBeFocused()
    // Sin tocar el portapapeles de quien trabaja en este Mac.
    await electronApp.evaluate(({ clipboard }) => {
      const copiado: string[] = []
      Object.assign(globalThis, { copiado })
      clipboard.writeText = (valor: string) => void copiado.push(valor)
    })
    await dobleToque(page)
    await expect(franja(page)).toBeVisible()
    await page.keyboard.press('MetaRight', { delay: 40 })
    await expect(conservado(page)).toContainText(ESCRITO.trim())
    await page.waitForTimeout(350)
    await page.keyboard.press('Enter')
    await expect(conservado(page)).toHaveCount(0)
    await expect
      .poll(() => electronApp.evaluate(() => (globalThis as unknown as { copiado: string[] }).copiado))
      .toEqual([ESCRITO.trim()])
    expect(await texto(page)).not.toContain('Revisa')
    await expect(teclado(page)).toBeFocused()
  } finally {
    await estacion.close()
  }
})

test('si el auxiliar muere lo dice, y cerrar la ventana termina el que haya', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    await guion(estacion, 'muere')
    await page.keyboard.down('MetaRight')
    await expect(conservado(page)).toContainText('El dictado se interrumpió')
    await expect(conservado(page)).toContainText('Revisa los canvios')
    await expect(franja(page)).toHaveCount(0)
    await page.keyboard.up('MetaRight')
    await page.keyboard.press('Escape')
    await expect(conservado(page)).toHaveCount(0)
    await expect(teclado(page)).toBeFocused()
    expect(await texto(page)).not.toContain('Revisa')

    await guion(estacion, 'cuelga')
    await dobleToque(page)
    await expect(franja(page)).toBeVisible()
    await page.keyboard.press('MetaRight', { delay: 40 })
    const ultimo = (await pids(estacion)).at(-1)!
    expect(vive(ultimo)).toBe(true)
    await estacion.close()
    await expect.poll(() => vive(ultimo)).toBe(false)
  } finally {
    await estacion.close()
  }
})
