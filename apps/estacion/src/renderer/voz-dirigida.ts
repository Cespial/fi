/** Lo dictado para otro agente: «dile a Gobia que corra las pruebas». Puro; ante la duda, `null` y se escribe donde se estaba. */

interface Nombrado {
  id: string
  nombre: string
}
export interface DichoA {
  /** Al menos uno de los dos. */
  proyecto: string | null
  agente: string | null
  /** El encargo sin la fórmula, tal como se dijo y con mayúscula inicial. */
  texto: string
}

/** Sin tildes ni mayúsculas, letra por letra: una posición vale en los dos textos. */
const aplanar = (texto: string): string =>
  texto.replace(/[^\p{ASCII}]|[A-Z]/gu, (letra) => {
    const base = letra.normalize('NFD')[0]!.toLowerCase()
    return base.length === letra.length ? base : letra
  })

const DECIR = /^(?:dile|digale|decile) +/
const PEDIR = /^(?:pidele|pidale|pedile|preguntale|preguntele|avisale|avisele|recuerdale|encargale) +/
const A_QUIEN = /^(?:a|al(?: agente)?(?: de(?:l proyecto)?)?|al proyecto) +/
const DE_QUIEN = /^ +(?:de|del|en|en el|de el)(?: proyecto)? +/
/** Las formas en que se manda algo a un agente. Fuera las que también son nombre o adjetivo: «lista», «cuenta», «limpia», «para». */
const ORDENES = new Set(
  (
    'abre actualiza agrega ajusta analiza anade aplica arma arregla averigua ayuda ayudame baja borra busca cambia cierra ' +
    'compara comprueba configura confirma conecta consulta contesta copia corre corrige crea da deja depura describe despliega di ' +
    'documenta ejecuta elimina empieza encuentra ensaya entra envia escribe espera evita explica extrae formatea fusiona ' +
    'genera guarda haz implementa importa incluye inicia instala investiga lanza lee levanta manda mejora mira monta mueve ' +
    'muestra navega optimiza ordena organiza pasa pide piensa pon prepara prueba publica quita redacta refactoriza reinicia ' +
    'renombra repasa repite resuelve responde resume revierte revisa separa simplifica sube termina toma trae traduce une usa valida ' +
    've vuelve'
  ).split(' '),
)
/** «Tribai, sigue caído» cuenta algo; «sigue con lo tuyo» lo manda. */
const SEGUIR = /^(?:sigue|continua)(?: con | donde | en lo | por | y |[.!]?$)/
/** «Tribai, responde lento» también cuenta algo. */
const COMO_RESPONDE =
  /^(?:responde|contesta) (?:lento|rapido|bien|mal|tarde|raro|igual|mejor|peor|a veces|cuando|en \d|con (?:un |una )?(?:error|\d))/
const PROHIBIR =
  /^no (?:toques|hagas|subas|borres|cambies|uses|corras|publiques|despliegues|sigas|instales|crees|muevas)\b/
const PREGUNTA = /^¿|^(?:qué|cómo|cuándo|cuál|cuáles|cuántos?|cuántas?|dónde|quién|por qué)\s[^]*\?/iu

/** `muéstrame`, `súbelo`, `házmelo`: el verbo sin sus pronombres. */
function esOrden(plano: string): boolean {
  const resto = plano.replace(/^por favor,? +/, '')
  if (SEGUIR.test(resto) || PROHIBIR.test(resto)) return true
  if (COMO_RESPONDE.test(resto)) return false
  let verbo = /^[a-z]+/.exec(resto)?.[0] ?? ''
  for (let quitados = 0; quitados < 3; quitados++) {
    if (ORDENES.has(verbo)) return true
    verbo = verbo.replace(/(?:me|nos|le|les|lo|la|los|las|se)$/, '')
  }
  return false
}

type Hallado = { tipo: 'proyecto' | 'agente'; id: string; largo: number }

/** El nombre configurado que empieza ahí, entero; `null` también si dos se llaman igual. */
function nombreEn(plano: string, proyectos: readonly Nombrado[], agentes: readonly Nombrado[]): Hallado | null {
  const hallados = [
    ...proyectos.map((uno) => ({ ...uno, tipo: 'proyecto' as const })),
    ...agentes.map((uno) => ({ ...uno, tipo: 'agente' as const })),
  ].flatMap(({ id, nombre, tipo }): Hallado[] => {
    const suyo = aplanar(nombre.normalize('NFC')).trim()
    return suyo.length > 1 && plano.startsWith(suyo) && !/^[\p{L}\p{N}_-]/u.test(plano.slice(suyo.length))
      ? [{ tipo, id, largo: suyo.length }]
      : []
  })
  const largo = Math.max(...hallados.map((uno) => uno.largo))
  const mejores = hallados.filter((uno) => uno.largo === largo)
  return mejores.length === 1 ? mejores[0]! : null
}

const conMayuscula = (texto: string) =>
  texto.replace(/^([¿¡]?)(\p{L})/u, (_, signo, letra) => signo + letra.toUpperCase())

export function reconocerDestino(
  dicho: string,
  proyectos: readonly Nombrado[],
  agentes: readonly Nombrado[],
): DichoA | null {
  const texto = dicho.normalize('NFC').trim()
  const plano = aplanar(texto)
  let en = 0
  const avanzar = (patron: RegExp): boolean => {
    const largo = patron.exec(plano.slice(en))?.[0].length
    if (largo === undefined) return false
    en += largo
    return true
  }
  const nombre = (): Hallado | null => {
    const hallado = nombreEn(plano.slice(en), proyectos, agentes)
    if (hallado !== null) en += hallado.largo
    return hallado
  }
  /** «Codex», «Codex de Tribai» o «Tribai». */
  const destino = (): Omit<DichoA, 'texto'> | null => {
    const uno = nombre()
    if (uno === null) return null
    if (uno.tipo === 'proyecto') return { proyecto: uno.id, agente: null }
    const antes = en
    const otro = avanzar(DE_QUIEN) ? nombre() : null
    if (otro?.tipo === 'proyecto') return { proyecto: otro.id, agente: uno.id }
    en = antes
    return { proyecto: null, agente: uno.id }
  }
  const entregar = (quien: Omit<DichoA, 'texto'>): DichoA | null => {
    const encargo = texto.slice(en).trim()
    return /\p{L}{2}/u.test(encargo) ? { ...quien, texto: conMayuscula(encargo) } : null
  }

  const decir = avanzar(DECIR)
  if (decir || avanzar(PEDIR)) {
    const quien = avanzar(A_QUIEN) ? destino() : null
    if (quien === null) return null
    const resto = plano.slice(en)
    // Para dos a la vez no hay una fila que elegir.
    if (/^,? *(?:y|e|o|u|ni) /.test(resto) || / y (?:dile |pidele |preguntale )?al? [^ ]+ que /.test(resto)) return null
    const conQue = / que $|^[,:]? *que +/.exec(resto)
    // «que» introduce el encargo; «qué falta» ya es la pregunta.
    const esPregunta = conQue !== null && texto.slice(en, en + conQue[0].length).includes('qué')
    if (conQue !== null && !esPregunta) en += conQue[0].length
    else if (!avanzar(decir ? /^ *[,:] *(?=.)/ : /^ *[,:]? +/)) return null
    return entregar(quien)
  }

  const enProyecto = avanzar(/^en (?:el proyecto )?(?=.)/)
  const quien = destino()
  // Un agente a secas («Claude, revisa…») es como se le habla al que se tiene delante.
  if (quien === null || quien.proyecto === null || !avanzar(/^ *[,:] +/)) return null
  const manda = esOrden(plano.slice(en)) || (!enProyecto && PREGUNTA.test(texto.slice(en)))
  return manda ? entregar(quien) : null
}

/** Un agente abierto, del último que se usó al primero. */
export interface AgenteAbierto {
  sesion: string
  proyecto: string | null
  agente: string
}

export type Destino = { sesion: string } | { abrir: { proyecto: string; agente: string } }

/** A cuál va; `null`: a ninguno en concreto, o al que se tiene delante. */
export function destinoDeVoz(
  { proyecto, agente }: Omit<DichoA, 'texto'>,
  abiertos: readonly AgenteAbierto[],
  desde: string,
  /** El que se abriría en ese proyecto; `null` = ninguno que reciba encargos. */
  porAbrir: (proyecto: string, agente: string | null) => string | null,
): Destino | null {
  const suyos = abiertos.filter(
    (uno) => (proyecto === null || uno.proyecto === proyecto) && (agente === null || uno.agente === agente),
  )
  let elegido = suyos[0]
  if (proyecto === null && suyos.length > 1) {
    const aqui = abiertos.find(({ sesion }) => sesion === desde)?.proyecto ?? null
    const cerca = suyos.filter((uno) => aqui !== null && uno.proyecto === aqui)
    elegido = cerca.length === 1 ? cerca[0] : undefined
  }
  if (elegido !== undefined) return elegido.sesion === desde ? null : { sesion: elegido.sesion }
  if (proyecto === null) return null
  const nuevo = porAbrir(proyecto, agente)
  return nuevo === null ? null : { abrir: { proyecto, agente: nuevo } }
}
