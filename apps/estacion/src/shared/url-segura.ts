/**
 * Devuelve la representación canónica de una URL que puede salir al navegador.
 * Solo se admite HTTPS: `http:` permitiría que un enlace OSC 8 inyectado por
 * la salida de una terminal degradase una navegación que el usuario percibe
 * como confiable. También se rechazan credenciales embebidas para no enviarlas
 * accidentalmente al navegador, historial o logs del sistema.
 */
export function normalizarUrlExterna(url: string): string | null {
  try {
    const analizada = new URL(url.trim())
    if (analizada.protocol !== 'https:') return null
    if (analizada.username !== '' || analizada.password !== '') return null
    if (analizada.hostname === '') return null
    return analizada.href
  } catch {
    return null
  }
}

/** Comprobación booleana para los call sites que no necesitan la URL canónica. */
export function esUrlSegura(url: string): boolean {
  return normalizarUrlExterna(url) !== null
}

const HOSTS_LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * `ELECTRON_RENDERER_URL` es una entrada del entorno, no una fuente confiable.
 * Solo existe en desarrollo y debe apuntar literalmente a loopback; aceptar
 * cualquier hostname permitiría cargar una página remota con acceso al preload.
 */
export function normalizarUrlRendererDesarrollo(url: string | undefined, appEmpaquetada: boolean): string | null {
  if (url === undefined || url.trim() === '' || appEmpaquetada) return null
  try {
    const analizada = new URL(url.trim())
    if (analizada.protocol !== 'http:' && analizada.protocol !== 'https:') return null
    if (!HOSTS_LOOPBACK.has(analizada.hostname)) return null
    if (analizada.username !== '' || analizada.password !== '') return null
    return analizada.href
  } catch {
    return null
  }
}

/** CSP de la única página privilegiada. En producción el renderer no usa red. */
export function politicaSeguridadContenido(urlDesarrollo: string | null): string {
  const directivas = [
    "default-src 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'none'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
  ]

  if (urlDesarrollo === null) {
    directivas.push("script-src 'self'", "connect-src 'none'")
  } else {
    const origen = new URL(urlDesarrollo).origin
    const websocket = origen.replace(/^http/, 'ws')
    // Vite necesita eval para source maps/HMR; esta excepción solo se genera
    // después de comprobar que la página vive literalmente en loopback.
    directivas.push("script-src 'self' 'unsafe-eval'", `connect-src 'self' ${websocket}`)
  }

  return directivas.join('; ')
}
