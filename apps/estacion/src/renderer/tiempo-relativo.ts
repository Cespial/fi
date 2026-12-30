const MINUTO = 60_000
const HORA = 60 * MINUTO
const DIA = 24 * HORA

const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic']

/**
 * «2 min», «3 h», «ayer», o «1 ago» más allá de 48 horas. `ahora` se pasa en
 * vez de leerse con `Date.now()` para que la función sea pura y comprobable
 * sin reloj real; un momento en el futuro (reloj desfasado) cae en «ahora»
 * porque cualquier resta negativa es menor que MINUTO.
 */
export function tiempoRelativo(momento: number, ahora: number): string {
  const transcurrido = ahora - momento
  if (transcurrido < MINUTO) return 'ahora'
  if (transcurrido < HORA) return `${Math.floor(transcurrido / MINUTO)} min`
  if (transcurrido < DIA) return `${Math.floor(transcurrido / HORA)} h`
  if (transcurrido < 2 * DIA) return 'ayer'
  const fecha = new Date(momento)
  return `${fecha.getDate()} ${MESES[fecha.getMonth()]}`
}
