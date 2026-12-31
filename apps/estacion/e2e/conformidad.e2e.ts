import { copyFile, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type Page, test } from '@playwright/test'
import { type EstacionE2E, launchEstacion } from './helpers/launch-estacion.js'
import { esperarPrompt, prepararVisor, volcar, type Volcado } from './helpers/visor.js'

/**
 * Lo que fi contesta y pinta como terminal, preguntado desde dentro por
 * `helpers/conformidad.mjs`. Lo que no soporta también se afirma, con su
 * porqué: si cambia, esta prueba lo dice. La tabla está en `benchmarks/README.md`.
 */
const PROGRAMA = join(dirname(fileURLToPath(import.meta.url)), 'helpers/conformidad.mjs')

async function abrir(): Promise<EstacionE2E> {
  const estacion = await launchEstacion()
  await copyFile(PROGRAMA, join(estacion.projectRoot, 'conformidad.mjs'))
  await prepararVisor(estacion.page)
  await esperarPrompt(estacion.page)
  return estacion
}

async function correr(page: Page, escena: string): Promise<void> {
  await page.keyboard.type(`${process.execPath} conformidad.mjs ${escena}`)
  await page.keyboard.press('Enter')
}

/** Lo que el programa dejó escrito al terminar un paso. */
async function leer<T>({ projectRoot }: EstacionE2E, nombre: string): Promise<T> {
  let datos: T | undefined
  await expect(async () => {
    datos = JSON.parse(await readFile(join(projectRoot, `${nombre}.json`), 'utf8')) as T
  }).toPass({ timeout: 15_000 })
  return datos!
}

/** Las filas sin estilos ni anchos. */
const textos = ({ filas }: Volcado) => filas.map((fila) => fila.replace(/\{[^}]*\}|⟨\d⟩/g, '').replaceAll('·', ''))

const porModo = (valor: (modo: number) => 1 | 2) =>
  Object.fromEntries([25, 1000, 1002, 1004, 1006, 1049, 2004, 2026].map((modo) => [modo, `[?${modo};${valor(modo)}$y`]))

test('contesta a las consultas y a los modos que usan Claude Code y Codex, y mide el texto', async () => {
  const estacion = await abrir()
  try {
    await correr(estacion.page, 'consultas')
    const { contesta, apagados, encendidos, anchos } = await leer<Record<string, Record<string, unknown>>>(
      estacion,
      'consultas',
    )
    expect.soft(contesta).toEqual({
      DA1: '\x1b[?1;2c',
      DA2: '\x1b[>0;276;0c',
      DSR: '\x1b[0n',
      CPR: '\x1b[7;13R',
      // Sin respuesta: no están en xterm.js 6.0.
      'teclado de Kitty': '',
      XTVERSION: '',
      'fondo (OSC 11)': expect.stringMatching(/^.\]11;rgb:[\da-f]{4}\/[\da-f]{4}\/[\da-f]{4}.\\$/) as unknown,
    })
    // 1: puesto; 2: quitado. El 25 (cursor visible) nace puesto.
    expect.soft(apagados).toEqual(porModo((modo) => (modo === 25 ? 1 : 2)))
    expect.soft(encendidos).toEqual(porModo((modo) => (modo === 25 ? 2 : 1)))
    expect.soft(anchos).toEqual({
      'tilde compuesta': 1,
      'tilde combinada': 1,
      'chino, japonés': 2,
      coreano: 2,
      marco: 1,
      'emoji del plano básico': 2,
      'emoji simple': 2,
      'selector de emoji (VS16)': 2,
      'selector de texto (VS15)': 1,
      'emoji con tono de piel': 2,
      'emoji con ZWJ': 2,
      bandera: 2,
    })
  } finally {
    await estacion.close()
  }
})

test('pinta una TUI completa, y al reabrir fi el visor queda igual que estaba', async () => {
  let estacion = await abrir()
  try {
    // Historial con color y sin él detrás de la TUI.
    await estacion.page.keyboard.type('for i in {1..200}; do print -P "%F{$i}linea $i%f ñ 東京"; done')
    await estacion.page.keyboard.press('Enter')
    await expect.poll(async () => textos(await volcar(estacion.page))).toContain('linea 200 ñ 東京')
    await correr(estacion.page, 'alternativa')
    const antes = await leer<Record<string, unknown>>(estacion, 'antes')
    const pintado = await volcar(estacion.page)

    expect.soft(pintado.pantalla).toBe('alternate')
    expect
      .soft(textos(pintado).slice(0, 8))
      .toEqual(['fila 1', 'fila 2', 'insertada', 'fila 4', 'fila 6', '', '>>fila 7', 'la '])
    // Cada color y cada atributo, en la celda que toca.
    const celdas = pintado.filas[9]!.split('·')
    expect.soft(celdas[0]).toMatch(/^2\{t\d+:208\}$/)
    expect.soft(celdas[4]).toMatch(new RegExp(`^r\\{t\\d+:${0x010203},f\\d+:${0xfaf0e6}\\}$`))
    expect.soft(celdas[9]).toBe('t{negrita,cursiva,subrayado,inverso,tachado}')
    expect.soft(celdas[14]).toBe('t{tenue}')
    expect.soft(pintado.enlaces).toEqual(['10:https://example.com/fi'])
    await expect.soft(estacion.page.locator('.sidebar .sesion .nombre').first()).toHaveText('conformidad')

    estacion = await estacion.reabrir()
    const { page } = estacion
    await prepararVisor(page)
    await expect.poll(async () => (await volcar(page)).pantalla).toBe('alternate')
    const reabierto = await volcar(page)
    expect.soft(reabierto.filas).toEqual(pintado.filas)
    expect.soft(reabierto.cursor).toEqual(pintado.cursor)
    await expect.soft(page.locator('.sidebar .sesion .nombre').first()).toHaveText('conformidad')
    // SerializeAddon no guarda los enlaces OSC 8: el texto vuelve sin el suyo.
    expect.soft(reabierto.enlaces).toEqual([])

    await expect(page.locator('.xterm-helper-textarea').first()).toBeFocused()
    await page.keyboard.press('p')
    expect.soft(await leer(estacion, 'despues')).toEqual(antes)

    await page.keyboard.press('q')
    await leer(estacion, 'fin')
    await esperarPrompt(page)
    const alSalir = await volcar(page)
    expect.soft(alSalir.pantalla).toBe('normal')
    expect.soft(textos(alSalir)).toEqual(expect.arrayContaining(['linea 1 ñ 東京', 'linea 200 ñ 東京']))
  } finally {
    await estacion.close()
  }
})

test('salida sincronizada sin pausa entre fotogramas: no se congela, y ninguno sale a medias', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    await correr(page, 'encadenada')
    await page.waitForTimeout(1_500)
    await page.evaluate(() => {
      const term = window.visorFi()
      const vistos: Array<{ cuando: number; texto: string }> = []
      term.onRender(() => {
        const { active } = term.buffer
        const numero = (fila: number) =>
          active
            .getLine(active.baseY + fila)!
            .translateToString()
            .slice(0, 3)
        vistos.push({ cuando: performance.now(), texto: `${numero(0)}-${numero(3)}` })
      })
      Object.assign(window, { vistosFi: vistos })
    })
    await page.keyboard.press('1')
    await leer(estacion, 'encadenada')
    const vistos = await page.evaluate(
      () => (window as unknown as { vistosFi: Array<{ cuando: number; texto: string }> }).vistosFi,
    )
    const enteros = vistos.filter(({ texto }) => /^(\d{3})-\1$/.test(texto))
    // Antes no se pintaba ninguno mientras duraba. El margen es para un Mac cargado.
    const pausas = enteros.slice(1).map(({ cuando }, i) => cuando - enteros[i]!.cuando)
    expect(enteros.length).toBeGreaterThan(3)
    expect(Math.max(...pausas)).toBeLessThan(500)
    expect(vistos.filter(({ texto }) => /^\d{3}-\d{3}$/.test(texto)).length).toBe(enteros.length)
    await page.keyboard.press('q')
  } finally {
    await estacion.close()
  }
})

test('salida sincronizada (modo 2026): nunca se ve un fotograma a medias', async () => {
  const estacion = await abrir()
  const { page } = estacion
  try {
    await correr(page, 'sincronizada')
    await leer(estacion, 'lista')
    await page.evaluate(() => {
      const term = window.visorFi()
      const vistos: string[] = []
      term.onRender(() => {
        const numero = (fila: number) =>
          term.buffer.active
            .getLine(term.buffer.active.baseY + fila)!
            .translateToString()
            .slice(0, 3)
        vistos.push(`${numero(0)}-${numero(3)}`)
      })
      Object.assign(window, { vistosFi: vistos })
    })
    const vistos = async () =>
      await page.evaluate(() => (window as unknown as { vistosFi: string[] }).vistosFi.splice(0))
    const aMedias = (fotogramas: string[]) => fotogramas.filter((visto) => visto.slice(0, 3) !== visto.slice(4))
    await vistos()

    // El testigo: el mismo dibujo sin el modo sí se ve a medias.
    await page.keyboard.press('1')
    await leer(estacion, 'sin')
    expect(aMedias(await vistos())).not.toEqual([])

    await page.keyboard.press('2')
    await leer(estacion, 'con')
    await page.waitForTimeout(100)
    const enteros = await vistos()
    // El primero borra lo que dejó el testigo; ninguno mezcla dos números.
    expect(aMedias(enteros)).toEqual([])
    // Cuántos se ven depende de la carga del Mac; el último, no.
    expect(enteros.at(-1)).toBe('015-015')

    await page.keyboard.press('3')
    await leer(estacion, 'abierta')
    expect(await vistos()).not.toContain('999-999')
    await expect.poll(vistos, { timeout: 3_000 }).toContain('999-999')
    await page.keyboard.press('q')
  } finally {
    await estacion.close()
  }
})
