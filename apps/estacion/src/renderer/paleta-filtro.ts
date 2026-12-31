interface Filtrable {
  titulo: string
  palabras?: string[]
}

function normalizar(texto: string): string {
  return texto.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
}

function esSubsecuencia(consulta: string, texto: string): boolean {
  let desde = 0
  for (const letra of consulta) {
    const indice = texto.indexOf(letra, desde)
    if (indice < 0) return false
    desde = indice + letra.length
  }
  return true
}

/** 0 prefijo de palabra · 1 subcadena · 2 subsecuencia · 3 no coincide. */
function rango(consulta: string, texto: string): number {
  let indice = texto.indexOf(consulta)
  if (indice < 0) return esSubsecuencia(consulta, texto) ? 2 : 3
  for (; indice >= 0; indice = texto.indexOf(consulta, indice + 1)) {
    if (indice === 0 || !/[\p{L}\p{N}]/u.test(texto[indice - 1]!)) return 0
  }
  return 1
}

/** Filtra y ordena por cercanía; en empate, primero lo que lo dice en su título, y luego manda el orden de entrada (`sort` es estable). */
export function filtrarComandos<T extends Filtrable>(comandos: readonly T[], consulta: string): T[] {
  const buscado = normalizar(consulta.trim())
  if (buscado === '') return [...comandos]
  return comandos
    .map((comando) => {
      const [enTitulo, ...enPalabras] = [comando.titulo, ...(comando.palabras ?? [])].map((t) =>
        rango(buscado, normalizar(t)),
      )
      const mejor = Math.min(enTitulo!, ...enPalabras)
      return { comando, rango: mejor, porPalabra: enTitulo === mejor ? 0 : 1 }
    })
    .filter((entrada) => entrada.rango < 3)
    .sort((a, b) => a.rango - b.rango || a.porPalabra - b.porPalabra)
    .map(({ comando }) => comando)
}
