import type { SessionInfo } from '@estacion/protocol'

const carpetaDe = (session: SessionInfo) => session.liveCwd.split('/').filter(Boolean).at(-1) ?? '/'

/**
 * La regla única del nombre a mostrar: renombre manual, título vivo, carpeta.
 * `proyecto`: el de esa carpeta. En su prompt, zsh pone de título la carpeta, y
 * eso no dice más que ella.
 */
export function displayName(session: SessionInfo, proyecto: string | null = null): string {
  const carpeta = carpetaDe(session)
  if (session.name) return session.name
  if (session.title && session.title !== carpeta) return session.title
  return proyecto ?? carpeta
}

/**
 * El nombre que se ve en pantalla. `proceso` es el de proyecto («Gobia ·
 * runner») si la terminal es uno: gana al título vivo, pero no al que puso el
 * usuario.
 */
export function nombreVisible(session: SessionInfo, proceso: string | null, proyecto: string | null = null): string {
  return session.name || proceso || displayName(session, proyecto)
}

/** `/Users/x/kelsen` → `~/kelsen`. No toca rutas fuera del home. */
export function shortenPath(path: string, home: string): string {
  if (home === '') return path
  if (path === home) return '~'
  if (path.startsWith(home + '/')) return '~' + path.slice(home.length)
  return path
}
