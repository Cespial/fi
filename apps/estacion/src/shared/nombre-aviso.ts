import type { SessionInfo } from '@estacion/protocol'

const MAX_NOMBRE = 40

function sanear(texto: string): string {
  const limpio = texto
    .replace(/\s+/gu, ' ')
    // Controles y caracteres de formato: los bidireccionales cambian lo que se lee.
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/ +/g, ' ')
    .trim()
  // Por puntos de código: cortar por unidades UTF-16 parte los emojis.
  const letras = Array.from(limpio)
  return letras.length <= MAX_NOMBRE ? limpio : `${letras.slice(0, MAX_NOMBRE).join('')}…`
}

/**
 * Único texto variable de un aviso del sistema: el nombre que puso el usuario,
 * el del proceso de proyecto («Gobia · runner») o la carpeta de creación. Nunca
 * `title` ni `liveCwd`, que los escribe el proceso.
 */
export function nombreParaAviso(s: Pick<SessionInfo, 'name' | 'cwd'>, proceso: string | null): string {
  const carpeta = s.cwd.split('/').filter(Boolean).at(-1)
  for (const candidato of [s.name, proceso, carpeta]) {
    const nombre = sanear(candidato ?? '')
    if (nombre !== '') return nombre
  }
  return 'Terminal'
}
