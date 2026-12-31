import { execFile } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { promisify } from 'node:util'
import { dictadoCompilado as salida, root } from './packaging-paths.mjs'

const execFileAsync = promisify(execFile)
const fuente = resolve(root, 'apps/estacion/dictado/fi-dictado.swift')

/** `null`: aquí no se puede compilar, y fi no ofrecerá dictar. */
async function sdkDeMacos() {
  if (process.platform !== 'darwin') return null
  try {
    const { stdout } = await execFileAsync('/usr/bin/xcrun', ['--sdk', 'macosx', '--show-sdk-version'])
    return Number.parseInt(stdout, 10)
  } catch {
    return null
  }
}

// Uno de otra compilación no debe colarse en el paquete.
await rm(dirname(salida), { recursive: true, force: true })
const sdk = await sdkDeMacos()
// Las API de transcripción llegaron con el SDK de macOS 26.
if (sdk === null || sdk < 26) {
  console.warn(`sin dictado: hace falta Xcode con el SDK de macOS 26 (hay ${sdk ?? 'ninguno'})`)
} else {
  await mkdir(dirname(salida), { recursive: true })
  await execFileAsync('/usr/bin/xcrun', [
    '--sdk',
    'macosx',
    'swiftc',
    '-O',
    '-parse-as-library',
    '-swift-version',
    '5',
    '-target',
    'arm64-apple-macos14.0',
    '-o',
    salida,
    fuente,
  ])
  // Ad hoc y con hardened runtime: así aquí ya rigen los permisos que llevará con firma de verdad.
  await execFileAsync('/usr/bin/codesign', [
    '--force',
    '--sign',
    '-',
    '--options',
    'runtime',
    '--identifier',
    'co.cespial.fi.dictado',
    '--entitlements',
    resolve(root, 'apps/estacion/build/entitlements.dictado.plist'),
    salida,
  ])
  console.log(`dictado: ${salida}`)
}
