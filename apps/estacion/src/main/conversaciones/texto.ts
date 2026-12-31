/** Para comparar: sin tildes ni mayúsculas. */
export function plegar(texto: string): string {
  return texto.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
}

export function palabrasDe(consulta: string): string[] {
  return [...new Set(plegar(consulta).split(/\s+/u).filter(Boolean))].slice(0, 8)
}

const LETRA = /[\p{L}\p{N}]/u

/** Dónde empieza una palabra que comienza así: «iva» está en «el IVA» y no en «activa». -1 si no está. */
export function posicionDe(palabra: string, plegado: string): number {
  const exigeInicio = LETRA.test(palabra[0]!)
  for (let en = plegado.indexOf(palabra); en >= 0; en = plegado.indexOf(palabra, en + 1)) {
    if (!exigeInicio || en === 0 || !LETRA.test(plegado[en - 1]!)) return en
  }
  return -1
}

/** Una línea para pintar: sin controles, sin caracteres de formato (los bidireccionales cambian lo que se lee) y recortada. */
export function enUnaLinea(texto: string, maximo: number): string {
  const limpio = texto
    // Lo que sobra no se limpia: un mensaje puede traer megas.
    .slice(0, maximo * 8)
    .replace(/[\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
    .trim()
  const letras = Array.from(limpio)
  return letras.length <= maximo ? limpio : `${letras.slice(0, maximo).join('').trimEnd()}…`
}

/** Letras antes de la coincidencia: en una franja estrecha tiene que verse. */
const ANTES = 24

/** Lo que rodea a la primera de las palabras en ese texto. */
export function trozoDe(texto: string, palabras: readonly string[], maximo: number): string {
  // Plegar puede cambiar la longitud: cada letra plegada recuerda de dónde salió.
  const origen: number[] = []
  let plegado = ''
  let indice = 0
  for (const letra of texto) {
    const suya = letra <= '\x7f' ? letra.toLowerCase() : plegar(letra)
    for (let i = 0; i < suya.length; i++) origen.push(indice)
    plegado += suya
    indice += letra.length
  }
  const halladas = palabras.map((palabra) => posicionDe(palabra, plegado)).filter((en) => en >= 0)
  const en = origen[Math.min(...halladas)] ?? 0
  // Un poco de contexto antes, desde el principio de una palabra.
  const desde = en <= ANTES ? 0 : texto.slice(en - ANTES, en).search(/\s/u) + en - ANTES + 1
  return `${desde > 0 ? '…' : ''}${enUnaLinea(texto.slice(desde), maximo)}`
}
