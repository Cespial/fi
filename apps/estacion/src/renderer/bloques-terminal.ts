import type { EstadoBloques } from './bloques-store.js'

// Máquina de estados de los bloques por comando (OSC 133). Pura: no conoce
// xterm; `pintor-bloques.ts` la alimenta y dibuja lo que diga.

export interface Marca {
  /** A: empieza el prompt. C: empieza la salida del comando. D: terminó. */
  marca: 'A' | 'C' | 'D'
  exit: number | null
}

export interface EventoMarca extends Marca {
  linea: number
}

export interface Bloque {
  lineaInicio: number
  /** `null`: sigue corriendo. */
  lineaFin: number | null
  exit: number | null
}

export interface EstadoMarcas {
  hayMarcas: boolean
  enPrompt: boolean
  /** Línea del último prompt, a la espera de su comando. */
  lineaPrompt: number | null
  /** Solo el último puede estar abierto (`lineaFin === null`). */
  bloques: readonly Bloque[]
  cerrados: number
  /**
   * Si al empezar a mirar había un comando corriendo. El snapshot del daemon no
   * trae marcas: al abrir una terminal que ya vivía no se sabe (`quizas`).
   */
  comandoPrevio: 'no' | 'quizas' | 'si'
  /** Último resultado sin bloque propio: se cerró antes de esta vista o en otra. */
  ultimoPrevio: EstadoBloques['ultimo']
}

/**
 * Los que se recuerdan: a tres marcadores por bloque, xterm los recorre todos con
 * cada línea que sale del scrollback. Con 500, imprimir costaba ocho veces más.
 */
export const MAX_BLOQUES = 100

export const SIN_MARCAS: EstadoMarcas = {
  hayMarcas: false,
  enPrompt: false,
  lineaPrompt: null,
  bloques: [],
  cerrados: 0,
  comandoPrevio: 'quizas',
  ultimoPrevio: null,
}

/**
 * Retoma lo último que se supo de una terminal tras un snapshot. Es de fiar
 * porque un shell en el prompt no arranca nada sin que fi le escriba; si había
 * un comando en curso, pudo terminar sin que nadie lo viera.
 */
export function continuar(previo: EstadoBloques | null): EstadoMarcas {
  if (previo === null || !previo.hayMarcas) return SIN_MARCAS
  return {
    ...SIN_MARCAS,
    hayMarcas: true,
    enPrompt: previo.enPrompt,
    cerrados: previo.cerrados,
    comandoPrevio: previo.enPrompt ? 'no' : 'si',
    ultimoPrevio: previo.ultimo,
  }
}

/**
 * Interpreta los datos de un OSC 133. Vienen del proceso, así que no son de
 * fiar: solo se admiten `A`, `C` y `D;<0–255>`, y el resto del texto (los
 * `;clave=valor` de otros shells) se descarta sin mirarlo.
 */
export function leerMarca(datos: string): Marca | null {
  const marca = datos[0]
  if ((marca !== 'A' && marca !== 'C' && marca !== 'D') || (datos.length > 1 && datos[1] !== ';')) return null
  if (marca !== 'D') return { marca, exit: null }
  const codigo = /^D;(\d{1,3})(?:;|$)/.exec(datos)
  const exit = codigo === null ? null : Number(codigo[1])
  return { marca, exit: exit !== null && exit <= 255 ? exit : null }
}

function abierto(estado: EstadoMarcas): Bloque | null {
  const ultimo = estado.bloques.at(-1)
  return ultimo !== undefined && ultimo.lineaFin === null ? ultimo : null
}

/**
 * Las marcas repetidas son inocuas: un shell que ya emita OSC 133 las manda
 * junto a las del shim, y solo cuenta la primera de cada pareja.
 */
export function aplicarMarca(estado: EstadoMarcas, { marca, exit, linea }: EventoMarca): EstadoMarcas {
  const enCurso = abierto(estado)
  if (marca === 'C') {
    if (enCurso !== null) return estado
    const nuevo: Bloque = {
      lineaInicio: estado.lineaPrompt ?? linea,
      lineaFin: null,
      exit: null,
    }
    return {
      ...estado,
      hayMarcas: true,
      enPrompt: false,
      lineaPrompt: null,
      bloques: [...estado.bloques, nuevo].slice(-MAX_BLOQUES),
      comandoPrevio: 'no',
    }
  }
  // El fin de un comando que empezó antes de esta vista: hay resultado, pero no
  // bloque que dibujar. Ante la duda solo cuenta un D con código; el primer
  // prompt de un shell nuevo llega con un A, y ahí no ha terminado nada.
  const cierraPrevio =
    enCurso === null &&
    (estado.comandoPrevio === 'si' || (estado.comandoPrevio === 'quizas' && marca === 'D' && exit !== null))
  // Un A sin D previo también cierra: el shell volvió al prompt sin decir cómo.
  const cierre: Partial<EstadoMarcas> =
    enCurso === null
      ? {
          comandoPrevio: 'no',
          ...(cierraPrevio && { cerrados: estado.cerrados + 1, ultimoPrevio: { exit } }),
        }
      : {
          bloques: [...estado.bloques.slice(0, -1), { ...enCurso, lineaFin: linea, exit }],
          cerrados: estado.cerrados + 1,
        }
  if (marca === 'D') return { ...estado, ...cierre, hayMarcas: true, enPrompt: estado.enPrompt || enCurso !== null }
  return { ...estado, ...cierre, hayMarcas: true, enPrompt: true, lineaPrompt: linea }
}

export function estadoPublico(estado: EstadoMarcas): EstadoBloques {
  const ultimo = estado.bloques.findLast((bloque) => bloque.lineaFin !== null)
  return {
    hayMarcas: estado.hayMarcas,
    enPrompt: estado.enPrompt,
    ultimo: ultimo === undefined ? estado.ultimoPrevio : { exit: ultimo.exit },
    cerrados: estado.cerrados,
  }
}

export function falloBloque({ exit }: Bloque): boolean {
  return exit !== null && exit !== 0
}
