import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { arch, cpus, loadavg, platform, release } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { type Page, test } from '@playwright/test'
import { type EstacionE2E, launchEstacion, menu } from '../helpers/launch-estacion.js'
import { esperarPrompt, prepararVisor } from '../helpers/visor.js'

const correr = promisify(execFile)
const RAIZ = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const SALIDA = resolve(RAIZ, process.env.FI_MEDIDAS_SALIDA ?? 'dist/benchmarks/terminal.json')
const MUESTRAS = Number(process.env.FI_MEDIDAS_MUESTRAS ?? 5)
const TECLAS = 150
const BYTES = 20 * 1024 * 1024
const TERMINALES = 8

const LINEAS = {
  texto: 'const total = lineas.reduce((suma, linea) => suma + linea.length, 0) // 0123456789 abcdef\n',
  color:
    '\x1b[38;5;75mconst\x1b[0m \x1b[1mtotal\x1b[22m = lineas.\x1b[38;2;220;220;170mreduce\x1b[39m((suma) => ' +
    '\x1b[31msuma\x1b[0m + \x1b[48;5;236mlinea\x1b[49m.length) \x1b[3;90m// 0123456789\x1b[0m\n',
  unicode: 'La canción de mañana — 東京の天気は晴れ ✅ 😀 ┌──┐ │ñ│ └──┘ «cigüeña» λ → ∞ 한국어 текст\n',
}
type Corpus = keyof typeof LINEAS

/**
 * Cuánto puede empeorar cada medida frente a la línea base. Los tiempos van
 * holgados: con este Mac cargado se mueven al doble sin que fi haya cambiado.
 */
const TOLERANCIA = {
  ms: { medianRegressionPercent: 100, p95RegressionPercent: 200 },
  bytes: { medianRegressionPercent: 15, p95RegressionPercent: 20 },
}

const muestras: Record<string, { unidad: 'ms' | 'bytes'; valores: number[] }> = {}
const resincronizaciones: Record<string, number[]> = {}

function anotar(nombre: string, unidad: 'ms' | 'bytes', ...valores: number[]): void {
  ;(muestras[nombre] ??= { unidad, valores: [] }).valores.push(...valores)
}

function percentil(valores: number[], fraccion: number): number {
  const orden = valores.toSorted((a, b) => a - b)
  return Number(orden[Math.min(orden.length - 1, Math.ceil(orden.length * fraccion) - 1)]!.toFixed(3))
}

async function conCorpus(estacion: EstacionE2E): Promise<void> {
  for (const [nombre, linea] of Object.entries(LINEAS)) {
    const veces = Math.ceil(BYTES / Buffer.byteLength(linea))
    await writeFile(join(estacion.projectRoot, `${nombre}.txt`), linea.repeat(veces))
  }
  await writeFile(join(estacion.projectRoot, 'historial.txt'), LINEAS.color.repeat(12_000))
  await prepararVisor(estacion.page)
  await esperarPrompt(estacion.page)
}

/** De Enter a ver pintada la línea que sigue al `cat`; y lo más que la pantalla pasó sin cambiar. */
async function caudal(page: Page, corpus: Corpus, marca: string): Promise<{ total: number; hueco: number }> {
  // La marca no aparece entera en la línea tecleada.
  await page.keyboard.type(`cat ${corpus}.txt; echo ${marca}''FIN`)
  const medida = await page.evaluate(
    (fin) =>
      new Promise<{ total: number; hueco: number }>((resolver) => {
        const term = window.visorFi()
        const inicio = performance.now()
        let anterior = inicio
        let hueco = 0
        const alPintar = term.onRender(() => {
          const ahora = performance.now()
          hueco = Math.max(hueco, ahora - anterior)
          anterior = ahora
          const { active } = term.buffer
          const ultima = active.baseY + active.cursorY
          for (let y = ultima; y >= Math.max(0, ultima - 4); y--) {
            if (!active.getLine(y)!.translateToString().startsWith(fin)) continue
            alPintar.dispose()
            return resolver({ total: ahora - inicio, hueco })
          }
        })
        term.input('\r')
      }),
    `${marca}FIN`,
  )
  await esperarPrompt(page)
  return medida
}

/** De la tecla, con la hora que le pone el navegador, al fotograma en que xterm pinta su eco. */
async function latencias(page: Page): Promise<number[]> {
  await page.keyboard.type('cat > /dev/null')
  await page.keyboard.press('Enter')
  await page.waitForTimeout(500)
  await page.evaluate(() => {
    const term = window.visorFi()
    const ecos: number[] = []
    let pendiente: { desde: number; columna: number } | null = null
    document.addEventListener(
      'keydown',
      (evento) => {
        pendiente = evento.key === 'Enter' ? null : { desde: evento.timeStamp, columna: term.buffer.active.cursorX }
      },
      true,
    )
    term.onRender(() => {
      if (pendiente === null || term.buffer.active.cursorX <= pendiente.columna) return
      ecos.push(performance.now() - pendiente.desde)
      pendiente = null
    })
    Object.assign(window, { ecosFi: ecos })
  })
  const cuantos = () => page.evaluate(() => (window as unknown as { ecosFi: number[] }).ecosFi.length)
  for (let i = 0; i < TECLAS; i++) {
    if (i % 30 === 29) {
      await page.keyboard.press('Enter')
      await page.waitForFunction(() => window.visorFi().buffer.active.cursorX === 0)
    }
    await page.keyboard.press('abcdefghij'[i % 10]!)
    while ((await cuantos()) <= i) await page.waitForTimeout(5)
    // Sin ritmo fijo: caería siempre en el mismo punto del fotograma.
    await page.waitForTimeout(20 + ((i * 7) % 17))
  }
  const ecos = await page.evaluate(() => (window as unknown as { ecosFi: number[] }).ecosFi)
  await page.keyboard.press('Control+C')
  await esperarPrompt(page)
  return ecos
}

/** Lo que macOS le cuenta a cada proceso (`phys_footprint`), comprimido incluido: a RSS le falta eso. */
async function memoria(pids: number[]): Promise<number> {
  let total = 0
  for (const pid of pids) {
    const { stdout } = await correr('/usr/bin/footprint', ['-f', 'bytes', '-p', String(pid)])
    const bytes = Number(/Footprint: (\d+) B/.exec(stdout)?.[1])
    if (!Number.isSafeInteger(bytes)) throw new Error(`footprint ilegible: ${stdout.slice(0, 500)}`)
    total += bytes
  }
  return total
}

async function medirMemoria(estacion: EstacionE2E, terminales: number, cuando = ''): Promise<void> {
  await estacion.page.waitForTimeout(3_000)
  const daemon = Number(await readFile(join(estacion.projectRoot, '../user-data/e2e-daemon.pid'), 'utf8'))
  const app = await estacion.electronApp.evaluate(({ app: electron }) => electron.getAppMetrics().map(({ pid }) => pid))
  for (let i = 0; i < 3; i++) {
    anotar(`memoria_app_${terminales}${cuando}_bytes`, 'bytes', await memoria(app))
    anotar(`memoria_daemon_${terminales}${cuando}_bytes`, 'bytes', await memoria([daemon]))
    await estacion.page.waitForTimeout(500)
  }
}

test.describe.configure({ mode: 'serial' })

test('arranque hasta el prompt', async () => {
  for (let i = 0; i < MUESTRAS; i++) {
    let estacion = await launchEstacion()
    const hastaElPrompt = async () => {
      await prepararVisor(estacion.page)
      const visto = await esperarPrompt(estacion.page)
      return visto - (await estacion.electronApp.evaluate(() => process.getCreationTime()!))
    }
    try {
      anotar('arranque_en_frio_ms', 'ms', await hastaElPrompt())
      estacion = await estacion.reabrir()
      anotar('arranque_con_daemon_ms', 'ms', await hastaElPrompt())
    } finally {
      await estacion.close()
    }
  }
})

test('caudal', async () => {
  const estacion = await launchEstacion()
  let resincronizada = 0
  estacion.page.on('console', (mensaje) => {
    if (mensaje.text().includes('re-sincronizando')) resincronizada++
  })
  try {
    await conCorpus(estacion)
    for (let i = 0; i < MUESTRAS; i++) {
      for (const corpus of Object.keys(LINEAS) as Corpus[]) {
        resincronizada = 0
        const { total, hueco } = await caudal(estacion.page, corpus, `${corpus}${i}`)
        anotar(`caudal_${corpus}_20mib_ms`, 'ms', total)
        anotar(`caudal_${corpus}_sin_pintar_ms`, 'ms', hueco)
        ;(resincronizaciones[corpus] ??= []).push(resincronizada)
      }
    }
  } finally {
    await estacion.close()
  }
})

test('latencia de la tecla al pintado', async () => {
  const estacion = await launchEstacion()
  const { page } = estacion
  try {
    await conCorpus(estacion)
    anotar('tecla_en_reposo_ms', 'ms', ...(await latencias(page)))
    await page.keyboard.type('while :; do cat texto.txt; done')
    await page.keyboard.press('Enter')
    await menu(estacion, 'dividir-derecha')
    await page.waitForFunction(() => document.querySelectorAll('.panel-caja .terminal-wrap:not([hidden])').length === 2)
    await esperarPrompt(page)
    anotar('tecla_con_otro_panel_imprimiendo_ms', 'ms', ...(await latencias(page)))
  } finally {
    await estacion.close()
  }
})

test('memoria con el historial lleno', async () => {
  const estacion = await launchEstacion()
  const { page } = estacion
  try {
    await conCorpus(estacion)
    for (let i = 1; i <= TERMINALES; i++) {
      if (i > 1) {
        await menu(estacion, 'nueva-terminal')
        await page.waitForFunction(() => window.visorFi().buffer.active.baseY === 0)
        await esperarPrompt(page)
      }
      await page.keyboard.type('cat historial.txt')
      await page.keyboard.press('Enter')
      await page.waitForFunction(() => window.visorFi().buffer.active.baseY >= 10_000)
      await esperarPrompt(page)
      if (i === 1) await medirMemoria(estacion, 1)
    }
    await medirMemoria(estacion, TERMINALES)
    // A los 30 s de no verse, cada terminal suelta su lienzo.
    await page.waitForTimeout(40_000)
    await medirMemoria(estacion, TERMINALES, '_en_reposo')
  } finally {
    await estacion.close()
  }
})

test.afterAll(async () => {
  if (Object.keys(muestras).length === 0) return
  const git = async (...args: string[]) => (await correr('/usr/bin/git', ['-C', RAIZ, ...args])).stdout.trim()
  const resultado = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    gitCommit: await git('rev-parse', 'HEAD'),
    workingTreeDirty: (await git('status', '--porcelain')) !== '',
    environment: {
      platform: platform(),
      arch: arch(),
      osRelease: release(),
      cpu: cpus()[0]?.model ?? 'unknown',
      logicalCpus: cpus().length,
      node: process.version,
      loadAverage: loadavg().map((carga) => Number(carga.toFixed(1))),
    },
    resincronizaciones,
    metrics: Object.fromEntries(
      Object.entries(muestras).map(([nombre, { unidad, valores }]) => [
        nombre,
        {
          unit: unidad,
          direction: 'lower',
          thresholds: TOLERANCIA[unidad],
          samples: valores.map((valor) => Number(valor.toFixed(1))),
          median: percentil(valores, 0.5),
          p95: percentil(valores, 0.95),
        },
      ]),
    ),
  }
  await mkdir(dirname(SALIDA), { recursive: true })
  await writeFile(SALIDA, `${JSON.stringify(resultado, null, 2)}\n`)
  for (const [nombre, { median, p95, unit }] of Object.entries(resultado.metrics)) {
    console.log(`${nombre}: mediana ${median} ${unit}, p95 ${p95} ${unit}`)
  }
  console.log(`resincronizaciones: ${JSON.stringify(resincronizaciones)}`)
})
