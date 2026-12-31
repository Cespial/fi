import { createHash } from 'node:crypto'

/** La del texto ya saneado: lo que se enseña y lo que se copia son lo mismo si coincide. */
export const huellaDe = (texto: string): string => createHash('sha256').update(texto).digest('hex').slice(0, 16)
