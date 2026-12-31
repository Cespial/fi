import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { exigirDatosAislados } from './helpers/datos-aislados.mjs'

// El daemon de producción se desacopla de Electron para sobrevivir a la
// ventana. En E2E queremos conservar esa arquitectura real, pero también
// conocer exactamente qué proceso debemos cerrar al terminar el test.
const userData = process.env.ESTACION_USER_DATA_DIR
if (!userData) throw new Error('ESTACION_USER_DATA_DIR es obligatorio en E2E')

await mkdir(userData, { recursive: true, mode: 0o700 })
await writeFile(join(userData, 'e2e-daemon.pid'), `${process.pid}\n`, { mode: 0o600 })
try {
  exigirDatosAislados()
  await import('../../../packages/daemon/dist/termd.mjs')
} catch (error) {
  const diagnostic = error instanceof Error ? (error.stack ?? error.message) : String(error)
  await writeFile(join(userData, 'e2e-daemon-error.log'), `${diagnostic}\n`, { mode: 0o600 })
  throw error
}
