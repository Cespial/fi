/**
 * Convierte la cadena de `Terminal.onBinary` a bytes. xterm entrega ahí un
 * byte por carácter (latin-1), no texto: mandarla por el canal de texto la
 * codificaría como UTF-8 y todo byte ≥ 0x80 llegaría al programa partido en
 * dos. Es el camino de la codificación legacy del ratón.
 */
export function bytesDeBinario(datos: string): Uint8Array {
  const bytes = new Uint8Array(datos.length)
  for (let i = 0; i < datos.length; i++) bytes[i] = datos.charCodeAt(i) & 0xff
  return bytes
}
