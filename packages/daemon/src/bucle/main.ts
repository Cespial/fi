import { homedir } from 'node:os'
import { correrBucle } from './bucle.js'

const detener = new AbortController()
for (const senal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(senal, () => detener.abort())
// Al cerrarse la terminal, escribir falla; aún hay que matar a los hijos y dejar el registro.
process.stdout.on('error', () => {})

process.exitCode = await correrBucle(process.argv.slice(2), {
  home: homedir(),
  carpeta: process.cwd(),
  variables: process.env,
  detener: detener.signal,
  escribir: (datos) => void process.stdout.write(datos),
  // Convención de no-color.org: vacía es como si no estuviera.
  colores: process.stdout.isTTY && !process.env.NO_COLOR,
})
