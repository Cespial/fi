/**
 * OSC 7501, «Program Status Protocol», revisión 0.4 (2026-10-10):
 * https://www.superlogical.com/rex/docs/build/program-status
 *
 * Es salida del PTY: puede escribirla cualquier `cat`. De cada informe solo se
 * guarda el estado y, si está bloqueado, de qué tipo. Los textos (`msg`,
 * `title`) se validan, porque un informe con uno inválido se descarta entero,
 * y se tiran sin guardarlos.
 */
const ESTADOS = ['idle', 'working', 'done', 'blocked', 'error'] as const
const MOTIVOS = ['permission', 'question', 'auth'] as const
export type EstadoPrograma = (typeof ESTADOS)[number]

/** Lo que declaran, en conjunto, los programas de una terminal. */
export interface ResumenPrograma {
  estado: EstadoPrograma
  /** Solo con `blocked`; `null` = no lo dijo. */
  motivo: (typeof MOTIVOS)[number] | null
}

/** Lo que va tras `OSC 7501 ;` cuando un programa pregunta si la terminal entiende el protocolo. */
export const CONSULTA_DE_DETECCION = '?'
export const RESPUESTA_DE_DETECCION = `\x1b]7501;?:states=${ESTADOS.join()}:kinds=${MOTIVOS.join()}\x1b\\`

/** De `ESC ]` al terminador son 4.096 bytes; 9 son el envoltorio. */
const MAX_CUERPO = 4_096 - 9
const MAX_CLAVE = 16
const MAX_APP = 32
const MAX_REGISTROS = 256
/** Bytes ya decodificados. */
const MAX_TEXTO: Record<string, number> = { msg: 2_048, title: 192 }
const RAIZ = ''
/** Sin bloqueos ni raíz, lo que cuenta de los hijos. */
const ORDEN_DE_HIJOS: readonly EstadoPrograma[] = ['working', 'error', 'done', 'idle']

function esTextoValido(valor: string, maximo: number): boolean {
  if (valor.length > Math.ceil(maximo / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(valor)) return false
  const sinRelleno = valor.replace(/=+$/, '')
  if (sinRelleno.length % 4 === 1 || (sinRelleno !== valor && valor.length % 4 !== 0)) return false
  const bytes = Buffer.from(sinRelleno, 'base64')
  if (bytes.length > maximo) return false
  try {
    return !/\p{Cc}/u.test(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return false
  }
}

const esId = (id: string): boolean =>
  id.length <= 128 && /^[A-Za-z0-9_.+-]{1,32}(?:\/[A-Za-z0-9_.+-]{1,32}){0,7}$/.test(id)

/** `null` = el informe rompe un límite o trae un texto o un `id` inválido: se descarta entero. */
function leerPares(cuerpo: string): Map<string, string> | null {
  if (cuerpo.length > MAX_CUERPO) return null
  const pares = new Map<string, string>()
  for (const par of cuerpo.split(':')) {
    const igual = par.indexOf('=')
    const clave = par.slice(0, igual).trim()
    const valor = par.slice(igual + 1).trim()
    if (igual === -1 || !/^[a-z]+$/.test(clave)) continue
    if (clave.length > MAX_CLAVE) return null
    // Saltarse un `id` malformado escribiría sobre la raíz.
    if (clave === 'id' && !esId(valor)) return null
    if (!/^[A-Za-z0-9_.,+/=-]*$/.test(valor)) continue
    if (clave === 'app' && valor.length > MAX_APP) return null
    const maximo = MAX_TEXTO[clave]
    if (maximo !== undefined && !esTextoValido(valor, maximo)) return null
    pares.set(clave, valor)
  }
  return pares
}

/** Los registros de una terminal, uno por `id`; el último actualizado va al final. */
export class RegistrosPrograma {
  #registros = new Map<string, ResumenPrograma>()

  /** `false` = informe inválido o de un estado desconocido: no cambió nada. */
  aplicar(cuerpo: string): boolean {
    const pares = leerPares(cuerpo)
    const id = pares?.get('id') ?? RAIZ
    const dicho = pares?.get('state')
    if (dicho === 'clear') {
      for (const otro of this.#registros.keys()) {
        if (id === RAIZ || otro === id || otro.startsWith(`${id}/`)) this.#registros.delete(otro)
      }
      return true
    }
    const estado = ESTADOS.find((conocido) => conocido === dicho)
    if (estado === undefined) return false
    const motivo = estado === 'blocked' ? MOTIVOS.find((conocido) => conocido === pares?.get('kind')) : undefined
    this.#registros.delete(id)
    this.#registros.set(id, { estado, motivo: motivo ?? null })
    if (this.#registros.size > MAX_REGISTROS) this.#registros.delete(this.#registros.keys().next().value!)
    return true
  }

  /** Hay prompt: lo que estaba en marcha ya no lo está; cómo acabó, sí vale. */
  alPrompt(): void {
    for (const [id, { estado }] of this.#registros) {
      if (estado !== 'done' && estado !== 'error') this.#registros.delete(id)
    }
  }

  vaciar(): void {
    this.#registros.clear()
  }

  /** Si algo espera al usuario, eso; si no, lo que diga la raíz, que ya cuenta con sus hijos. */
  resumen(): ResumenPrograma | null {
    const todos = [...this.#registros.values()]
    return (
      todos.findLast(({ estado }) => estado === 'blocked') ??
      this.#registros.get(RAIZ) ??
      ORDEN_DE_HIJOS.map((buscado) => todos.find(({ estado }) => estado === buscado)).find(Boolean) ??
      null
    )
  }
}
