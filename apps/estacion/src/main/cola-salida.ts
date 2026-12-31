/**
 * Junta en un solo buffer lo que llegó mientras el renderer estaba ocupado. Se une por bytes y no
 * por cadenas a propósito: un carácter UTF-8 puede llegar partido entre dos
 * lecturas de la PTY y decodificar cada mitad por separado lo destruye.
 */
export function concatenar(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) return chunks[0]!
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const salida = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    salida.set(chunk, offset)
    offset += chunk.length
  }
  return salida
}
