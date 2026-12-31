import { dirname } from 'node:path'

/** `/tmp` es un enlace a `/private/tmp`, y la app le pasa al daemon la ruta real. */
const sinPrivate = (ruta = '') => ruta.replace(/^\/private\//, '/')

/** Antes de que el daemon arranque en una prueba, todo lo suyo tiene que estar en la carpeta temporal. */
export function exigirDatosAislados(entorno = process.env) {
  const temporal = `${dirname(sinPrivate(entorno.ESTACION_USER_DATA_DIR))}/`
  if (!/^\/tmp\/[^/]+\/$/.test(temporal)) throw new Error(`carpeta de datos E2E sin aislar: ${temporal}`)
  if (!sinPrivate(entorno.HOME).startsWith(temporal)) throw new Error(`HOME sale de la prueba: ${entorno.HOME}`)
}
