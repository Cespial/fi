const sinAdornos = (direccion: string) =>
  direccion
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/$/, '')

/**
 * La dirección de un enlace cuando su texto no es ya ella; `null` si lo es. Como la entiende el navegador: un
 * dominio con letras que se confunden sale en `xn--…`, y lo invisible, como `%E2…`.
 */
export function destinoQueNoDice(uri: string, texto: string): string | null {
  const destino = URL.canParse(uri) ? new URL(uri).href : uri
  return sinAdornos(texto) === sinAdornos(destino) ? null : destino
}
