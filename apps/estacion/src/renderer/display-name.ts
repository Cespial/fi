import type { SessionInfo } from '@estacion/protocol'

/** La regla única del nombre a mostrar: renombre manual, título vivo, carpeta. */
export function displayName(session: SessionInfo): string {
  if (session.name) return session.name
  if (session.title) return session.title
  return session.liveCwd.split('/').filter(Boolean).at(-1) ?? '/'
}

/**
 * El nombre que se ve en pantalla. `proceso` es el de proyecto («Gobia ·
 * runner») si la terminal es uno: gana al título vivo, pero no al que puso el
 * usuario.
 */
export function nombreVisible(session: SessionInfo, proceso: string | null): string {
  return session.name || proceso || displayName(session)
}

/** `/Users/x/kelsen` → `~/kelsen`. No toca rutas fuera del home. */
export function shortenPath(path: string, home: string): string {
  if (home === '') return path
  if (path === home) return '~'
  if (path.startsWith(home + '/')) return '~' + path.slice(home.length)
  return path
}
