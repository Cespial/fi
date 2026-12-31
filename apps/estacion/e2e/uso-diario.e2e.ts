import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, type ElectronApplication, type Page, test } from '@playwright/test'
import {
  launchEstacion,
  menu,
  PANEL,
  type EstacionE2E,
  type LaunchEstacionOptions,
  otroEnter,
} from './helpers/launch-estacion.js'

test.describe.configure({ mode: 'default' })

// Ningún agente real: `falso` es un guion del HOME aislado y el del bucle, un `sh -c`.
const CONVERSACION = '0b9c1c1e-3c1f-4b7e-9d55-1a2b3c4d5e6f'
const CONFIG = {
  agentes: [
    { id: 'falso', nombre: 'Falso', comando: '~/falso', integracion: 'claude' },
    // Cada vuelta añade una línea: la verificación queda en verde en la segunda.
    { id: 'obrero', nombre: 'Obrero', comando: 'sh', bucle: ['-c', 'cat >/dev/null; echo x >> cambios'] },
  ],
  proyectos: [
    {
      id: 'app',
      nombre: 'App',
      carpeta: '~/app',
      procesos: [
        { id: 'dev', nombre: 'dev', comando: 'echo dev listo; sleep 60' },
        { id: 'log', nombre: 'log', comando: 'echo log listo; cat', soloLectura: true },
        // Pregunta dónde está el cursor, como una TUI, y cuenta lo que le llega.
        {
          id: 'tui',
          nombre: 'tui',
          comando:
            "stty raw -echo; printf '\\033[6n'; dd bs=1 count=6 2>/dev/null | od -c; echo respondió; dd bs=1 count=1 2>/dev/null; echo ENTR''ADA",
          soloLectura: true,
        },
      ],
      bucles: [
        {
          id: 'verde',
          nombre: 'Pruebas en verde',
          agente: 'obrero',
          encargo: 'Añade una línea.',
          verificar: 'sleep 1; test "$(wc -l < cambios)" -ge 2',
        },
      ],
    },
  ],
}

interface Aviso {
  title: string
  body: string
}
type ConAvisos = typeof globalThis & { avisosE2E: Array<{ datos: Aviso; aviso: Electron.Notification }> }

/** Los avisos nativos no salen: se apuntan. */
async function simularAvisos(electronApp: ElectronApplication): Promise<void> {
  await electronApp.evaluate(({ Notification }) => {
    const lista: ConAvisos['avisosE2E'] = []
    ;(globalThis as ConAvisos).avisosE2E = lista
    Notification.prototype.show = function (this: Electron.Notification) {
      lista.push({ datos: { title: this.title, body: this.body }, aviso: this })
    }
  })
}
const avisos = (electronApp: ElectronApplication): Promise<Aviso[]> =>
  electronApp.evaluate(() => (globalThis as ConAvisos).avisosE2E.map(({ datos }) => datos))

async function abrir(opciones: LaunchEstacionOptions = {}): Promise<EstacionE2E> {
  const estacion = await launchEstacion({ config: CONFIG, ...opciones })
  await mkdir(join(estacion.projectRoot, 'app'), { recursive: true })
  await simularAvisos(estacion.electronApp)
  await listo(estacion)
  return estacion
}
async function listo({ electronApp, page }: EstacionE2E): Promise<void> {
  await electronApp.evaluate(({ app }) => app.setAccessibilitySupportEnabled(true))
  await expect(pantalla(page)).toContainText('%')
  await expect(teclado(page)).toBeFocused()
}

/** Las filas, sin la región viva, que repite lo ya anunciado. */
const pantalla = (page: Page) => page.locator(`${PANEL} .xterm-accessibility-tree`)
const teclado = (page: Page) => page.locator(`${PANEL} .xterm-helper-textarea`)
const visibles = (page: Page) => page.locator('.panel-caja:not([hidden])')
const barra = (page: Page) => page.getByRole('status', { name: 'Barra de estado' })
const filas = (page: Page) => page.locator('.sidebar .sesion')
const paleta = (page: Page) => page.locator('dialog.paleta')

async function ejecutar(page: Page, linea: string): Promise<void> {
  await expect(teclado(page)).toBeFocused()
  await page.keyboard.type(linea)
  await page.keyboard.press('Enter')
}
/** ⌘P → App → la fila con ese nombre. */
async function enProyecto(estacion: EstacionE2E, fila: RegExp, tecla = 'Enter'): Promise<void> {
  const { page } = estacion
  await menu(estacion, 'proyectos')
  await expect(paleta(page).getByRole('combobox', { name: 'Proyectos' })).toBeFocused()
  await page.keyboard.press('Enter')
  const opcion = paleta(page).getByRole('option', { name: fila })
  await expect(opcion).toBeVisible()
  while ((await opcion.getAttribute('aria-selected')) !== 'true') await page.keyboard.press('ArrowDown')
  await page.keyboard.press(tecla)
}

test('paneles: ⌘D abre al lado en la misma carpeta y el teclado va solo al panel con foco', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    await ejecutar(page, 'cd app; false')
    const marca = page.locator(`${PANEL} .bloque-barra-fallo`)
    await expect(marca).toHaveCount(1)
    await expect(barra(page)).toContainText('código 1')
    await menu(estacion, 'dividir-derecha')
    await expect(visibles(page)).toHaveCount(2)
    await expect(pantalla(page)).toContainText('%')
    await ejecutar(page, 'echo soy-$((1+1)) en ${PWD:t}')
    await expect(pantalla(page)).toContainText('soy-2 en app')

    await menu(estacion, 'foco-izquierda')
    await expect(marca).toHaveCount(1)
    await ejecutar(page, 'echo soy-$((0+1))')
    await expect(pantalla(page)).toContainText('soy-1')
    await expect(pantalla(page)).not.toContainText('soy-2')

    // Limpiar toca solo el panel con foco.
    await menu(estacion, 'limpiar')
    await expect(pantalla(page)).not.toContainText('soy-1')
    // Con la paleta abierta, la acción también mueve el foco.
    await menu(estacion, 'paleta')
    await expect(paleta(page).getByRole('combobox')).toBeFocused()
    await menu(estacion, 'foco-derecha')
    await expect(teclado(page)).toBeFocused()
    await expect(pantalla(page)).toContainText('soy-2 en app')

    // El clic también da el foco, y un tercero queda debajo.
    await visibles(page).first().click()
    await menu(estacion, 'dividir-abajo')
    await expect(visibles(page)).toHaveCount(3)
    await menu(estacion, 'cerrar-panel')
    await expect(visibles(page)).toHaveCount(2)
    await expect(filas(page)).toHaveCount(3)
    await expect(teclado(page)).toBeFocused()

    // Ir a otra terminal y volver conserva las marcas de la que se dejó.
    await menu(estacion, 'foco-derecha')
    await ejecutar(page, 'false')
    await expect(marca).toHaveCount(1)
    await menu(estacion, 'sesion-3')
    await expect(marca).toHaveCount(0)
    await menu(estacion, 'sesion-2')
    await expect(marca).toHaveCount(1)
  } finally {
    await estacion.close()
  }
})

test('gestos: ⌃Tab y ⇧⌘↵ con pulsaciones reales no llegan al shell, y ⌘D ⌘D seguidos no pierden ninguna', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    // Escribe lo que recibe: un tabulador saldría como ^I y un Enter partiría la línea.
    await ejecutar(page, 'echo soy la primera; cat -v')
    await expect(pantalla(page)).toContainText('soy la primera')
    await menu(estacion, 'nueva-terminal')
    await expect(filas(page)).toHaveCount(2)
    await expect(pantalla(page)).not.toContainText('soy la primera')
    await expect(teclado(page)).toBeFocused()

    await page.keyboard.press('Control+Tab')
    await expect(pantalla(page)).toContainText('soy la primera')
    await expect(teclado(page)).toBeFocused()
    await page.keyboard.type('uno')
    await page.keyboard.press('Control+Tab')
    await expect(pantalla(page)).not.toContainText('soy la primera')
    await page.keyboard.press('Control+Tab')
    await page.keyboard.type('dos')

    // Con un solo panel no hay nada que ampliar, pero tampoco se envía la línea.
    await page.keyboard.press('Shift+Meta+Enter')
    await page.keyboard.type('tres')
    await page.keyboard.press('Enter')
    // El eco de la tty y, detrás, lo que imprime `cat -v`.
    await expect(pantalla(page)).toContainText(/unodostres[^]*unodostres/)
    await expect(pantalla(page)).not.toContainText('^I')

    // Dos divisiones antes de que llegue la primera terminal.
    await Promise.all([menu(estacion, 'dividir-derecha'), menu(estacion, 'dividir-derecha')])
    await expect(visibles(page)).toHaveCount(3)
    await expect(filas(page)).toHaveCount(4)
    const primera = visibles(page).filter({ hasText: 'soy la primera' })
    await expect(primera).toHaveCount(1)

    await primera.click()
    const ancho = async () => (await visibles(page).first().boundingBox())!.width
    const lienzo = (await page.locator('.lienzo').boundingBox())!.width
    await page.keyboard.press('Shift+Meta+Enter')
    await expect(visibles(page)).toHaveCount(1)
    expect(await ancho()).toBe(lienzo)
    await expect(pantalla(page)).toContainText('soy la primera')
    await page.keyboard.press('Shift+Meta+Enter')
    await expect(visibles(page)).toHaveCount(3)
    await expect(teclado(page)).toBeFocused()
    await page.keyboard.press('Shift+Meta+Enter')
    await menu(estacion, 'foco-derecha')
    await expect(visibles(page)).toHaveCount(3)
  } finally {
    await estacion.close()
  }
})

test('atención: avisa de una terminal que no se ve, sin su texto, y el clic lleva a ella', async () => {
  const estacion = await abrir()
  const { electronApp, page } = estacion
  try {
    await ejecutar(page, "sleep 2; printf '\\e]9;texto del proceso\\a'; sleep 30")
    // La barra no lo dice: un comando en curso no prueba que trabaje.
    await expect(filas(page).first()).toContainText('Estado: en curso.')
    await expect(barra(page)).not.toContainText('en curso')
    await menu(estacion, 'nueva-terminal')
    await expect(filas(page)).toHaveCount(2)
    await expect.poll(() => avisos(electronApp)).toEqual([{ title: 'project', body: 'Pide tu atención.' }])
    await expect(barra(page)).toContainText('te necesita')
    expect(await electronApp.evaluate(({ app }) => app.dock!.getBadge())).toBe('1')

    await electronApp.evaluate(() => (globalThis as ConAvisos).avisosE2E[0]!.aviso.emit('click'))
    await expect(pantalla(page)).toContainText('sleep 30')
    await expect(barra(page)).not.toContainText('te necesita')
    // Responder la saca de la cola.
    await page.keyboard.press('Control+C')
    await expect.poll(() => electronApp.evaluate(({ app }) => app.dock!.getBadge())).toBe('')
  } finally {
    await estacion.close()
  }
})

test('OSC 7501: un programa tecleado a mano dice qué hace, y avisa sin su texto ni sus pitidos', async () => {
  const estacion = await abrir()
  const { electronApp, page, projectRoot } = estacion
  try {
    // Como Claude Code: pregunta si la terminal entiende el protocolo y, sin respuesta, no informa. Cada paso espera a la prueba.
    const guion = join(projectRoot, 'agente')
    await writeFile(
      guion,
      `#!/bin/sh
decir() { printf '\\033]7501;state=%s:app=falso:msg=c2VjcmV0bw==\\033\\\\' "$1"; }
paso() { until [ -e "$HOME/$1" ]; do sleep 0.1; done; }
stty raw -echo
printf '\\033]7501;?\\033\\\\'
r=$(dd bs=1 count=8 2>/dev/null | tail -c 7)
stty sane
[ "$r" = ']7501;?' ] || { echo sin protocolo; exit 1; }
decir working; echo empieza
paso pide; decir blocked:kind=permission; printf '\\007'
paso acaba; decir working; printf '\\033]9;otro aviso\\007'; decir done
paso sale; decir clear
`,
    )
    await chmod(guion, 0o755)
    await ejecutar(page, '~/agente')
    await expect(pantalla(page)).toContainText('empieza')
    await expect(barra(page)).toContainText('trabaja')
    await menu(estacion, 'nueva-terminal')
    await expect(filas(page)).toHaveCount(2)
    await expect(barra(page)).not.toContainText('trabaja')
    expect(await avisos(electronApp)).toEqual([])

    await writeFile(join(projectRoot, 'pide'), '')
    const permiso = { title: 'project', body: 'Necesita tu permiso.' }
    await expect.poll(() => avisos(electronApp)).toEqual([permiso])
    await expect(barra(page)).toContainText('te necesita')

    await writeFile(join(projectRoot, 'acaba'), '')
    await expect(filas(page).first()).toContainText('Estado: terminó.')
    await expect(barra(page)).not.toContainText('te necesita')
    // Lo que dice el PTY suena como mucho cada 10 s por terminal: llega, pero después.
    await expect
      .poll(() => avisos(electronApp), { timeout: 15_000 })
      .toEqual([permiso, { title: 'project', body: 'Terminó su turno.' }])

    await menu(estacion, 'sesion-1')
    await expect(filas(page).first()).not.toContainText('terminó')
    await writeFile(join(projectRoot, 'sale'), '')
    await expect(pantalla(page)).toContainText(/empieza[^]*%/)
    await expect(page.locator('body')).not.toContainText('secreto')
  } finally {
    await estacion.close()
  }
})

test('un archivo lleno de consultas a la terminal no corta la conexión con el daemon', async () => {
  const estacion = await abrir()
  const { page, projectRoot } = estacion
  try {
    await writeFile(join(projectRoot, 'consultas'), '\x1b[6n\x1b[c'.repeat(40_000))
    await page.evaluate(() => {
      const { estacion } = window as unknown as { estacion: { onStatus: (cb: (estado: string) => void) => void } }
      estacion.onStatus((estado) => {
        if (estado !== 'connected') document.body.setAttribute('data-corte', estado)
      })
    })
    // Sin eco, en crudo y leyendo lo que se conteste: tecleado en el prompt, sacaría el final de la pantalla.
    await writeFile(
      join(projectRoot, 'leer'),
      'use IO::Select; my $s = IO::Select->new(*STDIN);\nwhile ($s->can_read(2)) { sysread STDIN, my $b, 65536 or last }\n',
    )
    await ejecutar(page, 'stty raw -echo; cat consultas; perl leer; stty sane; echo fin-$((1+1))')
    await expect(pantalla(page)).toContainText('fin-2', { timeout: 30_000 })
    await expect(page.locator('body')).not.toHaveAttribute('data-corte')
  } finally {
    await estacion.close()
  }
})

test('⌘W no pregunta en un prompt vacío; con algo escrito, corriendo o en segundo plano, sí', async () => {
  const estacion = await abrir()
  const { page } = estacion
  const dialogo = page.getByRole('dialog', { name: 'Terminar proceso' })
  try {
    await ejecutar(page, 'echo queda-$((1+1))')
    await expect(pantalla(page)).toContainText('queda-2')
    await menu(estacion, 'nueva-terminal')
    await expect(filas(page)).toHaveCount(2)
    await expect(pantalla(page)).toContainText('%')
    for (const [orden, visto] of [
      ['sleep 30 &', /\[1\] \d+/],
      ['kill %1; sleep 31', 'sleep 31'],
    ] as const) {
      await ejecutar(page, orden)
      await expect(pantalla(page)).toContainText(visto)
      await page.waitForTimeout(300)
      await menu(estacion, 'matar')
      await expect(dialogo).toBeVisible()
      await dialogo.getByRole('button', { name: 'Cancelar' }).click()
      await expect(teclado(page)).toBeFocused()
    }
    await menu(estacion, 'matar')
    await dialogo.getByRole('button', { name: 'Terminar proceso' }).click()
    await expect(filas(page)).toHaveCount(1)
    // La que queda ya corrió algo; a medias pregunta y, tras ⌃C, está vacía.
    await expect(teclado(page)).toBeFocused()
    await page.keyboard.type('git push')
    await menu(estacion, 'matar')
    await expect(dialogo).toBeVisible()
    await dialogo.getByRole('button', { name: 'Cancelar' }).click()
    await expect(teclado(page)).toBeFocused()
    await page.keyboard.press('Control+C')
    await page.waitForTimeout(300)
    await menu(estacion, 'matar')
    await expect(filas(page)).toHaveCount(0)
    await expect(dialogo).toHaveCount(0)
  } finally {
    await estacion.close()
  }
})

test('un enlace que dice una dirección y lleva a otra enseña la de verdad en el pie', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    const enlazar = (destino: string, dice: string) => `\\e]8;;${destino}\\a${dice}\\e]8;;\\a\\n`
    const lineas =
      enlazar('https://malo.example/x', 'https://banco.example') + enlazar('https://fi.example/', 'fi.example')
    await ejecutar(page, `clear; printf '${lineas}'; echo listo`)
    await expect(pantalla(page)).toContainText('listo')
    const caja = (await page.locator(`${PANEL} .xterm-screen`).boundingBox())!
    const filas = await page.locator(`${PANEL} .xterm-accessibility-tree > [role=listitem]`).count()
    const sobre = (fila: number) => page.mouse.move(caja.x + 30, caja.y + (caja.height / filas) * (fila + 0.5))
    await sobre(0)
    await expect(barra(page)).toContainText('https://malo.example/x')
    await sobre(1)
    await expect(barra(page)).not.toContainText('example')
    await sobre(0)
    await expect(barra(page)).toContainText('https://malo.example/x')
    await sobre(8)
    await expect(barra(page)).not.toContainText('example')
  } finally {
    await estacion.close()
  }
})

test('teclado: un clic en la interfaz no se lo quita a la terminal', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    await menu(estacion, 'alternar-sidebar')
    await page.waitForTimeout(400)
    await filas(page).first().locator('.sesion-seleccionar').click()
    await expect(teclado(page)).toBeFocused()
    await page.locator('.sidebar').click({ position: { x: 100, y: 500 } })
    await expect(teclado(page)).toBeFocused()
    // Cancelar el diálogo también lo devuelve.
    await page.keyboard.type('algo')
    await menu(estacion, 'matar')
    await page.getByRole('dialog').getByRole('button', { name: 'Cancelar' }).click()
    await expect(teclado(page)).toBeFocused()
    await page.keyboard.press('Control+C')
    await page.getByRole('button', { name: 'Ocultar barra lateral' }).click()
    await ejecutar(page, 'echo aqui-$((1+1))')
    await expect(pantalla(page)).toContainText('aqui-2')
  } finally {
    await estacion.close()
  }
})

test('proyectos: abre un proceso, vuelve a él, y si terminó abre otra terminal', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    await enProyecto(estacion, /^dev/)
    await expect(pantalla(page)).toContainText('dev listo')
    await expect(page.locator('.cabecera-titulo')).toHaveText('App · dev')
    await menu(estacion, 'sesion-1')
    await expect(page.locator('.cabecera-titulo')).not.toHaveText('App · dev')
    await enProyecto(estacion, /^dev.*abierto/)
    await expect(page.locator('.cabecera-titulo')).toHaveText('App · dev')
    await expect(filas(page)).toHaveCount(2)

    await expect(teclado(page)).toBeFocused()
    await page.keyboard.press('Control+C')
    await ejecutar(page, "cd /tmp; echo in''tacta")
    await expect(pantalla(page)).toContainText('intacta')
    await enProyecto(estacion, /^dev.*terminó/, 'Meta+Enter')
    await expect(filas(page)).toHaveCount(3)
    await expect(visibles(page)).toHaveCount(2)
    await expect(pantalla(page)).toContainText('dev listo')
    await expect(pantalla(page)).not.toContainText('intacta')

    // De solo lectura: ni las teclas llegan al `cat`.
    await enProyecto(estacion, /^log/)
    await expect(pantalla(page)).toContainText('log listo')
    await expect(barra(page)).toContainText('solo lectura')
    await page.keyboard.type('nada')
    await page.waitForTimeout(500)
    await expect(pantalla(page)).not.toContainText('nada')

    // El emulador sí contesta; ⇧F3, que da los mismos bytes, no pasa.
    await enProyecto(estacion, /^tui/)
    await expect(pantalla(page)).toContainText('respondió')
    await page.keyboard.press('Shift+F3')
    await page.keyboard.type('x')
    await page.mouse.click(600, 300)
    await page.waitForTimeout(500)
    await expect(pantalla(page)).not.toContainText('ENTRADA')
  } finally {
    await estacion.close()
  }
})

test('bucle: se confirma, falla, corrige, queda en verde y avisa', async () => {
  const estacion = await abrir()
  const { electronApp, page, projectRoot } = estacion
  try {
    await enProyecto(estacion, /^Bucle: Pruebas en verde/)
    await expect(paleta(page).getByRole('option', { name: 'Iniciar bucle' })).toBeVisible()
    await expect(paleta(page)).toContainText('Añade una línea.')
    await expect(filas(page)).toHaveCount(1)
    await page.keyboard.press('Enter')
    await expect(pantalla(page)).toContainText('φ bucle app/verde')
    await expect(page.locator('.cabecera-titulo')).toHaveText('App · bucle Pruebas en verde')
    await expect(barra(page)).toContainText(/^bucle·~\/app·.*trabaja/)
    await menu(estacion, 'sesion-1')
    await expect
      .poll(() => avisos(electronApp))
      .toContainEqual({ title: 'App · bucle Pruebas en verde', body: 'Bucle en verde.' })
    await menu(estacion, 'sesion-2')
    await expect(pantalla(page)).toContainText('vuelta 1/5 ✗ código 1')
    await expect(pantalla(page)).toContainText('vuelta 2/5 ✓')
    expect(await readFile(join(projectRoot, 'app/cambios'), 'utf8')).toBe('x\nx\n')
  } finally {
    await estacion.close()
  }
})

test('reinicio: reabre las terminales con el comando escrito y sin ejecutar', async () => {
  // El agente es una envoltura, como `cca`: para reanudar se llama a `claude`, no a ella.
  let estacion = await abrir({ zshrc: 'PATH="$HOME/bin:$PATH"\n' })
  const { projectRoot } = estacion
  try {
    // Hace de Claude: avisa por el hook con su conversación y espera.
    const guion = join(projectRoot, 'falso')
    await writeFile(
      guion,
      `#!/bin/sh
echo "$*" >> "$HOME/ejecuciones"
printf '{"session_id":"${CONVERSACION}"}' | "$(dirname "$FI_CLAUDE_SETTINGS")/fi-senal" inicio
echo "agente en $PWD"
read linea
`,
    )
    await chmod(guion, 0o755)
    await mkdir(join(projectRoot, 'bin'))
    await symlink(guion, join(projectRoot, 'bin/claude'))
    const ejecuciones = async () => (await readFile(join(projectRoot, 'ejecuciones'), 'utf8')).trim().split('\n')

    await ejecutar(estacion.page, 'cd app')
    await expect(barra(estacion.page)).toContainText('~/app')
    await menu(estacion, 'dividir-derecha')
    await expect(visibles(estacion.page)).toHaveCount(2)
    await expect(pantalla(estacion.page)).toContainText('%')
    await menu(estacion, 'agentes')
    await expect(paleta(estacion.page).getByRole('combobox')).toBeFocused()
    await estacion.page.keyboard.press('Meta+Enter')
    await expect(pantalla(estacion.page)).toContainText(/agente en .*\/app/)
    // La señal del hook y el guardado agrupado.
    await expect
      .poll(() => estacion.page.evaluate(() => localStorage.getItem('fi.espacio')))
      .toContain(`--resume ${CONVERSACION}`)

    estacion = await estacion.reiniciar()
    const { page } = estacion
    // Lo que se teclea antes de que esté escrita se descarta; si no, el Enter de más abajo ejecutaría otra línea.
    await page.keyboard.type('zz')
    await expect(page.getByText(/^3 reabiertas/)).toContainText('↵ ejecuta lo escrito')
    await listo(estacion)
    await expect(visibles(page)).toHaveCount(3)
    await expect(filas(page)).toHaveCount(3)
    await expect(pantalla(page)).toContainText(`--resume ${CONVERSACION}`)
    await page.waitForTimeout(1_000)
    expect(await ejecuciones()).toHaveLength(1)

    await page.keyboard.press('Enter')
    await expect(pantalla(page)).toContainText(/agente en .*\/app/)
    await expect.poll(ejecuciones).toHaveLength(2)
    expect((await ejecuciones())[1]).toContain(`--resume ${CONVERSACION}`)
  } finally {
    await estacion.close()
  }
})

test('reinicio: «Reanudar agentes» envía solo los agentes intactos, y un proceso reabierto sigue siendo él', async () => {
  let estacion = await abrir()
  const { projectRoot } = estacion
  try {
    const guion = join(projectRoot, 'falso')
    await writeFile(guion, '#!/bin/sh\necho "$$ $*" >> "$HOME/ejecuciones"\necho "agente en $PWD"\nread linea\n')
    await chmod(guion, 0o755)
    const ejecuciones = async () => (await readFile(join(projectRoot, 'ejecuciones'), 'utf8')).trim().split('\n')
    const abrirAgente = async () => {
      await menu(estacion, 'agentes')
      await expect(paleta(estacion.page).getByRole('combobox')).toBeFocused()
      await estacion.page.keyboard.press('Enter')
    }
    for (let i = 1; i <= 3; i++) {
      await abrirAgente()
      await expect.poll(() => ejecuciones().catch(() => [])).toHaveLength(i)
    }
    await enProyecto(estacion, /^dev/)
    await expect(pantalla(estacion.page)).toContainText('dev listo')
    await expect
      .poll(() => estacion.page.evaluate(() => localStorage.getItem('fi.espacio')?.match(/--continue/g)?.length))
      .toBe(3)

    estacion = await estacion.reiniciar()
    const { page } = estacion
    await expect(page.getByText(/^5 reabiertas/)).toBeVisible()
    await listo(estacion)
    // La que se ve es `dev`: con su nombre, y sin correr.
    await expect(page.locator('.cabecera-titulo')).toHaveText('App · dev')
    await expect(pantalla(page)).toContainText('echo dev listo; sleep 60')

    // Una de las tres deja de estar intacta.
    await menu(estacion, 'sesion-3')
    await expect(pantalla(page)).toContainText('--continue')
    await expect(teclado(page)).toBeFocused()
    await page.keyboard.type(' x')

    await menu(estacion, 'paleta')
    await expect(paleta(page).getByRole('option', { name: 'Reanudar agentes (2)…' })).toBeVisible()
    await page.keyboard.type('reanudar agentes')
    await page.keyboard.press('Enter')
    await expect(paleta(page).getByRole('option', { name: 'Reanudar 2 agentes' })).toBeVisible()
    await expect(paleta(page)).toContainText('falso --continue')
    await page.waitForTimeout(500)
    expect(await ejecuciones()).toHaveLength(3)
    await page.keyboard.press('Enter')
    await expect.poll(ejecuciones).toHaveLength(5)
    for (const linea of (await ejecuciones()).slice(3)) expect(linea).toMatch(/ --settings \S+ --continue$/)

    await enProyecto(estacion, /^dev, sin enviar/)
    await expect(page.locator('.cabecera-titulo')).toHaveText('App · dev')
    await expect(teclado(page)).toBeFocused()
    await otroEnter(page)
    await expect(page.locator('.sesion.activa')).toContainText('Estado: en curso.')
    await enProyecto(estacion, /^dev, abierto/)
    await expect(filas(page)).toHaveCount(5)
    expect(await ejecuciones()).toHaveLength(5)
  } finally {
    await estacion.close()
  }
})

test('el daemon muere mientras se teclea: el siguiente Enter no ejecuta el agente, y se retoma desde la paleta', async () => {
  const estacion = await abrir()
  const { page, projectRoot } = estacion
  try {
    const guion = join(projectRoot, 'falso')
    await writeFile(guion, '#!/bin/sh\necho "$*" >> "$HOME/ejecuciones"\necho "agente en $PWD"\nread linea\n')
    await chmod(guion, 0o755)
    const ejecuciones = async () => (await readFile(join(projectRoot, 'ejecuciones'), 'utf8')).trim().split('\n')
    await menu(estacion, 'agentes')
    await expect(paleta(page).getByRole('combobox')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(pantalla(page)).toContainText('agente en')
    await expect.poll(() => page.evaluate(() => localStorage.getItem('fi.espacio'))).toContain('--continue')

    // Se teclea sin parar: antes, durante y después de la reapertura.
    let tecleando = true
    const teclas = (async () => {
      while (tecleando) await page.keyboard.type('a', { delay: 40 })
    })()
    await estacion.crashDaemon()
    await expect(page.getByText(/^2 reabiertas/)).toContainText('⌘K, reanudar agentes')
    await expect(teclado(page)).toBeFocused()
    await expect(pantalla(page)).toContainText(/% a+/)
    tecleando = false
    await teclas
    await expect(pantalla(page)).not.toContainText('--continue')
    expect(await ejecuciones()).toHaveLength(1)

    await menu(estacion, 'paleta')
    await expect(paleta(page).getByRole('combobox')).toBeFocused()
    await page.keyboard.type('reanudar agentes')
    await page.keyboard.press('Enter')
    await expect(paleta(page).getByRole('option', { name: 'Reanudar 1 agente' })).toBeVisible()
    await page.keyboard.press('Enter')
    await expect.poll(ejecuciones).toHaveLength(2)
    expect((await ejecuciones())[1]).toMatch(/ --continue$/)
    await expect(barra(page)).toContainText(/^falso/)
  } finally {
    await estacion.close()
  }
})

test('informe de arranque: ⌘P se lo da al agente una vez; con ⌥↵ y en la segunda ejecución, no', async () => {
  const estacion = await abrir({
    config: {
      ...CONFIG,
      arranque: `--lee {proyecto}.md en {carpeta}:\n'uno' "dos" $(touch X) \`touch X\``,
      proyectos: [
        {
          id: 'app',
          nombre: 'App',
          carpeta: '~/app',
          arranque: 'Mira también el despliegue.',
          procesos: [{ id: 'agente', nombre: 'agente', agente: 'falso' }],
        },
      ],
    },
  })
  const { page, projectRoot } = estacion
  /** Lo que recibió cada ejecución, sin las banderas de la integración. */
  const llamadas = async () => {
    const texto = await readFile(join(projectRoot, 'llamadas'), 'utf8').catch(() => '')
    return texto
      .split('\x01')
      .slice(1)
      .map((una) => una.split('\0').slice(0, -1))
      .map((argumentos) => argumentos.filter((uno, i) => uno !== '--settings' && argumentos[i - 1] !== '--settings'))
  }
  const encargo =
    ` --lee app.md en ${projectRoot}/app:\n'uno' "dos" $(touch X) \`touch X\`\n\n` + 'Mira también el despliegue.'
  try {
    const falso = join(projectRoot, 'falso')
    await writeFile(
      falso,
      `#!/bin/sh\n{ printf '\\001'; [ $# -eq 0 ] || printf '%s\\0' "$@"; } >> "$HOME/llamadas"\necho agente listo\nread linea\n`,
    )
    await chmod(falso, 0o755)

    await menu(estacion, 'proyectos')
    await expect(paleta(page).getByRole('combobox')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(paleta(page).getByRole('option', { name: 'agente, ~/falso · con informe' })).toBeVisible()
    await expect(paleta(page).locator('.franja-pie')).toHaveText('↵ abrir⌘↵ al lado⌥↵ sin informe← volver')
    await page.keyboard.press('Enter')
    await expect(filas(page)).toHaveCount(2)
    await expect(pantalla(page)).toContainText('agente listo')
    expect(await llamadas()).toEqual([[encargo]])
    await expect(pantalla(page)).not.toContainText('despliegue')

    // Abierto, ↵ solo lo enfoca.
    await enProyecto(estacion, /^agente/)
    await expect(teclado(page)).toBeFocused()
    await expect(filas(page)).toHaveCount(2)
    expect(await llamadas()).toHaveLength(1)

    // Sale y se vuelve a ejecutar a mano en la misma terminal.
    await otroEnter(page)
    await expect(pantalla(page)).toContainText(/%[^%]*$/)
    await ejecutar(page, '~/falso')
    await expect.poll(llamadas).toEqual([[encargo], []])
    await page.keyboard.press('Control+C')

    await enProyecto(estacion, /^agente.*terminó/, 'Alt+Enter')
    await expect(filas(page)).toHaveCount(3)
    await expect.poll(llamadas).toEqual([[encargo], [], []])
    await expect(readFile(join(projectRoot, 'app/X'))).rejects.toThrow()
  } finally {
    await estacion.close()
  }
})
