/** Se importa justo antes que el addon de `anchos.ts`: los módulos se evalúan en orden. */
export const reserva = Buffer.poolSize
Buffer.poolSize = 0
