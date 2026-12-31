/**
 * Claude Code cambia por «[Pasted text]» un pegado de más de 800 caracteres, y
 * entonces lo trata como texto traído de otra parte.
 * https://code.claude.com/docs/en/terminal-config#paste-large-content
 */
const MAX_TROZO = 700
/** Entre trozo y trozo, para que cada uno sea un pegado distinto. */
const PAUSA_MS = 250

/** Parte por espacios, sin perder ninguno. */
export function trozosDeDictado(texto: string): string[] {
  const trozos: string[] = []
  let resto = texto
  while (resto.length > MAX_TROZO) {
    const espacio = resto.lastIndexOf(' ', MAX_TROZO - 1)
    const corte = espacio > 0 ? espacio + 1 : MAX_TROZO
    trozos.push(resto.slice(0, corte))
    resto = resto.slice(corte)
  }
  return [...trozos, resto]
}

export function crearInsercion(pegar: (texto: string) => void) {
  let pendientes: string[] = []
  let espera: ReturnType<typeof setTimeout> | undefined
  const siguiente = () => {
    const trozo = pendientes.shift()
    if (trozo === undefined) return
    // Antes de pegar: `pegar` vuelve a entrar por `vaciar` si alguien escribe.
    espera = pendientes.length > 0 ? setTimeout(siguiente, PAUSA_MS) : undefined
    pegar(trozo)
  }
  /** Lo que falte, ya: lo que se teclee va detrás de lo dictado, no en medio. */
  const vaciar = () => {
    if (pendientes.length === 0) return
    clearTimeout(espera)
    const resto = pendientes.join('')
    pendientes = []
    pegar(resto)
  }
  return {
    escribir: (texto: string) => {
      vaciar()
      pendientes = trozosDeDictado(texto)
      siguiente()
    },
    vaciar,
  }
}

/** El texto llega en décimas; más, y se nota que el teclado no responde. */
const RETENER_MS = 2_000

const retenidas = new Map<string, { salidas: Array<() => void>; tope: ReturnType<typeof setTimeout> }>()

/** Desde que se termina de dictar hasta que llega el texto: un Enter en medio se adelantaría a lo dictado. */
export function retenerEntrada(sessionId: string): void {
  if (retenidas.has(sessionId)) return
  retenidas.set(sessionId, { salidas: [], tope: setTimeout(() => soltarEntrada(sessionId), RETENER_MS) })
}

/** `descartar`: lo dictado se fue a otra parte, y un Enter suelto enviaría lo que hubiera escrito. */
export function soltarEntrada(sessionId: string, descartar = false): void {
  const retenida = retenidas.get(sessionId)
  if (retenida === undefined) return
  retenidas.delete(sessionId)
  clearTimeout(retenida.tope)
  if (!descartar) for (const salir of retenida.salidas) salir()
}

/** Deja salir lo tecleado: ya, o detrás del dictado que esa terminal está esperando. */
export function trasElDictado(sessionId: string, salir: () => void): void {
  const retenida = retenidas.get(sessionId)
  if (retenida === undefined) salir()
  else retenida.salidas.push(salir)
}

type Receptor = (texto: string) => boolean

const receptores = new Map<string, Receptor>()

/** La vista de una terminal se ofrece a recibir lo dictado. Devuelve cómo retirarla. */
export function recibirDictado(sessionId: string, receptor: Receptor): () => void {
  receptores.set(sessionId, receptor)
  return () => {
    if (receptores.get(sessionId) === receptor) receptores.delete(sessionId)
  }
}

/** `false`: esa terminal no está montada o no admite teclas, y no se ha escrito nada. */
export function escribirDictado(sessionId: string, texto: string): boolean {
  return receptores.get(sessionId)?.(texto) ?? false
}
