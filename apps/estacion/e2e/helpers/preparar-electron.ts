import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const COPIA = resolve(dirname(fileURLToPath(import.meta.url)), '../dist/electron-de-fondo')

/** El Electron de los E2E. `FI_E2E_VISIBLE=1` usa el normal, a la vista. */
export const EJECUTABLE =
  process.platform !== 'darwin' || process.env.FI_E2E_VISIBLE === '1'
    ? undefined
    : join(COPIA, 'Electron.app/Contents/MacOS/Electron')

/**
 * Desde electron 42 `npm ci` ya no baja el binario: `require('electron')` lo
 * descarga, de forma síncrona, la primera vez que alguien lo carga. Playwright
 * lo carga dentro de `electron.launch`, así que tras una instalación limpia esa
 * descarga consumía los 30 s del primer lanzamiento y tumbaba el primer test.
 * Aquí ocurre antes, fuera de cualquier timeout; ya instalado, no hace nada.
 */
export default function prepararElectron(): void {
  const instalador = createRequire(import.meta.url).resolve('electron/install.js')
  const { status, error } = spawnSync(process.execPath, [instalador], { stdio: 'inherit' })
  if (status !== 0) throw new Error('no se pudo instalar el binario de Electron para los E2E', { cause: error })
  if (EJECUTABLE !== undefined) prepararDeFondo(dirname(instalador))
}

function leer(ruta: string): string | null {
  try {
    return readFileSync(ruta, 'utf8')
  } catch {
    return null
  }
}

/**
 * macOS activa una app al abrirla, antes de que corra su código, y eso le quita
 * el foco a quien trabaja en este Mac. Una copia (clon de APFS: no ocupa) con
 * `LSBackgroundOnly` no se puede activar, y aun así pinta sus ventanas. Con
 * `LSUIElement` no basta: también toma el foco. `sin-molestar.cjs` las hace invisibles.
 */
function prepararDeFondo(electron: string): void {
  // El sufijo cambia cuando cambia lo que se le hace a la copia.
  const version = `${readFileSync(join(electron, 'dist/version'), 'utf8').trim()} con nombre`
  const lista = join(COPIA, 'version')
  if (leer(lista) === version) return
  rmSync(COPIA, { recursive: true, force: true })
  mkdirSync(dirname(COPIA), { recursive: true })
  const app = join(COPIA, 'Electron.app')
  const plist = join(app, 'Contents/Info.plist')
  for (const [orden, ...argumentos] of [
    ['/bin/mkdir', COPIA],
    ['/bin/cp', '-cR', join(electron, 'dist/Electron.app'), app],
    ['/usr/bin/plutil', '-replace', 'LSBackgroundOnly', '-bool', 'true', plist],
    // Si macOS llega a nombrarla (un permiso, el Monitor de Actividad), que se sepa qué es.
    ['/usr/bin/plutil', '-replace', 'CFBundleName', '-string', 'fi (pruebas)', plist],
    ['/usr/bin/plutil', '-replace', 'CFBundleDisplayName', '-string', 'fi (pruebas)', plist],
    ['/usr/bin/codesign', '--force', '--sign', '-', app],
  ] as const) {
    const { status, stderr } = spawnSync(orden, argumentos, { encoding: 'utf8' })
    if (status !== 0) throw new Error(`no se pudo preparar el Electron de fondo: ${stderr}`)
  }
  // Lo último: si algo falla antes, la próxima vez se empieza de nuevo.
  writeFileSync(lista, version)
}
