import { dirname, sep } from 'node:path'

/**
 * El daemon migra los chats de `~/.termd` y borra los originales. Antes de que
 * arranque en una prueba, todo lo suyo tiene que estar en la carpeta temporal.
 */
export function exigirDatosAislados(entorno = process.env) {
  const temporal = dirname(entorno.ESTACION_USER_DATA_DIR ?? '') + sep
  if (!/^(?:\/private)?\/tmp\/[^/]+\/$/.test(temporal)) throw new Error(`carpeta de datos E2E sin aislar: ${temporal}`)
  for (const clave of ['ESTACION_LEGACY_CHAT_DIR', 'ESTACION_LEGACY_SOCKET_PATH']) {
    const ruta = entorno[clave]
    if (ruta !== undefined && !ruta.startsWith(temporal)) throw new Error(`${clave} sale de la prueba: ${ruta}`)
  }
}
