/**
 * Añade o quita un elemento de `proyectos` cambiando solo ese trozo del texto.
 * `JSON.stringify` del archivo entero perdería lo que el usuario escribió:
 * sangrías, orden de las claves numéricas, claves repetidas, `1.0`.
 *
 * El texto ya pasó por `JSON.parse`: aquí no se comprueba que sea válido.
 */
interface Tramo {
  inicio: number
  fin: number
}

const CLAVE = 'proyectos'

function saltarEspacio(texto: string, desde: number): number {
  let i = desde
  while (/\s/.test(texto[i] ?? '')) i++
  return i
}

function finDeCadena(texto: string, inicio: number): number {
  let i = inicio + 1
  while (texto[i] !== '"') i += texto[i] === '\\' ? 2 : 1
  return i + 1
}

function finDeValor(texto: string, inicio: number): number {
  if (texto[inicio] === '"') return finDeCadena(texto, inicio)
  let i = inicio
  if (texto[inicio] !== '{' && texto[inicio] !== '[') {
    while (i < texto.length && !/[\s,\]}]/.test(texto[i]!)) i++
    return i
  }
  let abiertos = 0
  do {
    const letra = texto[i]!
    if (letra === '"') {
      i = finDeCadena(texto, i)
      continue
    }
    if (letra === '{' || letra === '[') abiertos++
    else if (letra === '}' || letra === ']') abiertos--
    i++
  } while (abiertos > 0)
  return i
}

/** Los elementos de la lista que empieza en `inicio`. */
function elementosDe(texto: string, inicio: number): Tramo[] {
  const elementos: Tramo[] = []
  let i = saltarEspacio(texto, inicio + 1)
  while (texto[i] !== ']') {
    const fin = finDeValor(texto, i)
    elementos.push({ inicio: i, fin })
    i = saltarEspacio(texto, fin)
    if (texto[i] === ',') i = saltarEspacio(texto, i + 1)
  }
  return elementos
}

function miembrosDe(texto: string, inicio: number): Array<Tramo & { clave: string; valor: number }> {
  const miembros = []
  let i = saltarEspacio(texto, inicio + 1)
  while (texto[i] !== '}') {
    const trasClave = finDeCadena(texto, i)
    const valor = saltarEspacio(texto, saltarEspacio(texto, trasClave) + 1)
    const fin = finDeValor(texto, valor)
    miembros.push({ inicio: i, fin, clave: JSON.parse(texto.slice(i, trasClave)) as string, valor })
    i = saltarEspacio(texto, fin)
    if (texto[i] === ',') i = saltarEspacio(texto, i + 1)
  }
  return miembros
}

/** El blanco que hay justo antes de `posicion`. */
const blancoAntes = (texto: string, posicion: number) => /\s*$/.exec(texto.slice(0, posicion))![0]
const sangriaDe = (texto: string, posicion: number) =>
  /^[ \t]*/.exec(texto.slice(texto.lastIndexOf('\n', posicion - 1) + 1))![0]
const poner = (texto: string, desde: number, hasta: number, nuevo: string) =>
  texto.slice(0, desde) + nuevo + texto.slice(hasta)

/** El texto con `proyecto` al final de `proyectos`, escrito como lo que ya hay. */
export function conProyecto(texto: string, proyecto: Record<string, unknown>): string {
  const raiz = saltarEspacio(texto, 0)
  const miembros = miembrosDe(texto, raiz)
  const salto = texto.includes('\r\n') ? '\r\n' : '\n'
  const unidad = (miembros[0] && /\n([ \t]+)$/.exec(blancoAntes(texto, miembros[0].inicio))?.[1]) ?? '  '
  const pintar = (sangria: string) => JSON.stringify(proyecto, null, unidad).replaceAll('\n', salto + sangria)
  const enLista = (sangria: string) => `[${salto}${sangria}${unidad}${pintar(sangria + unidad)}${salto}${sangria}]`

  // De una clave repetida vale la última, como al leer.
  const lista = miembros.findLast(({ clave }) => clave === CLAVE)
  if (lista === undefined) {
    const ultimo = miembros.at(-1)
    if (ultimo === undefined) {
      const fin = finDeValor(texto, raiz)
      return poner(texto, raiz, fin, `{${salto}${unidad}"${CLAVE}": ${enLista(unidad)}${salto}}`)
    }
    const antes = blancoAntes(texto, ultimo.inicio)
    const nuevo = antes.includes('\n')
      ? `"${CLAVE}": ${enLista(sangriaDe(texto, ultimo.inicio))}`
      : `"${CLAVE}":[${JSON.stringify(proyecto)}]`
    return poner(texto, ultimo.fin, ultimo.fin, `,${antes}${nuevo}`)
  }

  const ultimo = elementosDe(texto, lista.valor).at(-1)
  if (ultimo === undefined) {
    const enVariasLineas = blancoAntes(texto, lista.inicio).includes('\n')
    const nueva = enVariasLineas ? enLista(sangriaDe(texto, lista.inicio)) : `[${JSON.stringify(proyecto)}]`
    return poner(texto, lista.valor, lista.fin, nueva)
  }
  const antes = blancoAntes(texto, ultimo.inicio)
  const enVariasLineas = antes.includes('\n') || texto.slice(ultimo.inicio, ultimo.fin).includes('\n')
  const nuevo = enVariasLineas ? pintar(sangriaDe(texto, ultimo.inicio)) : JSON.stringify(proyecto)
  return poner(texto, ultimo.fin, ultimo.fin, `,${antes}${nuevo}`)
}

/** El texto sin el elemento `indice` de `proyectos`. */
export function sinProyecto(texto: string, indice: number): string {
  const lista = miembrosDe(texto, saltarEspacio(texto, 0)).findLast(({ clave }) => clave === CLAVE)!
  const elementos = elementosDe(texto, lista.valor)
  const este = elementos[indice]!
  if (elementos.length === 1) return poner(texto, lista.valor, lista.fin, '[]')
  // Con él se va una coma: la de antes o, si es el primero, la de después.
  return indice === 0
    ? poner(texto, este.inicio, elementos[1]!.inicio, '')
    : poner(texto, elementos[indice - 1]!.fin, este.fin, '')
}
