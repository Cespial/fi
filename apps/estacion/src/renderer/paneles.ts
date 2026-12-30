export type EjePanel = 'fila' | 'columna'
export type DireccionPanel = 'izquierda' | 'derecha' | 'arriba' | 'abajo'

export type NodoPanel =
  | { tipo: 'hoja'; id: string; sesion: string }
  | { tipo: 'division'; id: string; eje: EjePanel; proporcion: number; a: NodoPanel; b: NodoPanel }

export interface Disposicion {
  raiz: NodoPanel | null
  /** Id de la HOJA con foco, no de la sesión. */
  foco: string | null
  /** La hoja con foco ocupa todo el lienzo; el árbol sigue como estaba. No sobrevive a cerrar la ventana. */
  ampliado?: true
}

/** Fracciones 0–1 del lienzo. */
export interface Caja {
  x: number
  y: number
  ancho: number
  alto: number
}

export const MAX_HOJAS = 4
export const PROPORCION_MIN = 0.15
export const PROPORCION_MAX = 0.85
/** Un panel más pequeño que esto, en píxeles, no se crea. */
export const ANCHO_MIN_PANEL = 240
export const ALTO_MIN_PANEL = 120

const PASO = 0.05
/** Las fracciones salen de productos distintos: dos bordes iguales pueden diferir en el último decimal. */
const EPSILON = 1e-6
const VACIA: Disposicion = { raiz: null, foco: null }

type Hoja = Extract<NodoPanel, { tipo: 'hoja' }>
type NodoDivision = Extract<NodoPanel, { tipo: 'division' }>

const EJE_DE: Record<DireccionPanel, EjePanel> = {
  izquierda: 'fila',
  derecha: 'fila',
  arriba: 'columna',
  abajo: 'columna',
}
const avanza = (hacia: DireccionPanel) => hacia === 'derecha' || hacia === 'abajo'

const acotar = (proporcion: number) =>
  // Redondeada: veinte pasos de 0,05 no deben dejar 0,49999999999999994.
  Math.round(Math.min(PROPORCION_MAX, Math.max(PROPORCION_MIN, proporcion)) * 1e4) / 1e4

const hojas = (nodo: NodoPanel | null): Hoja[] =>
  nodo === null ? [] : nodo.tipo === 'hoja' ? [nodo] : [...hojas(nodo.a), ...hojas(nodo.b)]

const ids = (nodo: NodoPanel | null): string[] =>
  nodo === null ? [] : nodo.tipo === 'hoja' ? [nodo.id] : [nodo.id, ...ids(nodo.a), ...ids(nodo.b)]

/** El primer `p<n>` sin usar: la disposición se guarda y se relee, así que un contador global chocaría. */
function idLibre(ocupados: string[]): string {
  let n = 1
  while (ocupados.includes(`p${n}`)) n++
  return `p${n}`
}

/** Sustituye un nodo por id. Las ramas que no cambian conservan su identidad. */
function cambiar(nodo: NodoPanel, id: string, por: (nodo: NodoPanel) => NodoPanel): NodoPanel {
  if (nodo.id === id) return por(nodo)
  if (nodo.tipo === 'hoja') return nodo
  const a = cambiar(nodo.a, id, por)
  const b = cambiar(nodo.b, id, por)
  return a === nodo.a && b === nodo.b ? nodo : { ...nodo, a, b }
}

/** Todos los nodos con la caja que ocupan. */
function colocar(
  nodo: NodoPanel | null,
  caja: Caja = { x: 0, y: 0, ancho: 1, alto: 1 },
): Array<{ nodo: NodoPanel; caja: Caja }> {
  if (nodo === null) return []
  if (nodo.tipo === 'hoja') return [{ nodo, caja }]
  const { x, y, ancho, alto } = caja
  const p = nodo.proporcion
  const [a, b]: [Caja, Caja] =
    nodo.eje === 'fila'
      ? [
          { x, y, ancho: ancho * p, alto },
          { x: x + ancho * p, y, ancho: ancho * (1 - p), alto },
        ]
      : [
          { x, y, ancho, alto: alto * p },
          { x, y: y + alto * p, ancho, alto: alto * (1 - p) },
        ]
  return [{ nodo, caja }, ...colocar(nodo.a, a), ...colocar(nodo.b, b)]
}

/** La sesión nueva queda en `b` y con foco. Si no cabe otra hoja o `hoja` ya no existe, devuelve la misma `d`. */
export function dividir(d: Disposicion, hoja: string, eje: EjePanel, sesionNueva: string): Disposicion {
  const actuales = hojas(d.raiz)
  if (actuales.some(({ sesion }) => sesion === sesionNueva)) return ponerSesion(d, sesionNueva)
  if (d.raiz === null || actuales.length >= MAX_HOJAS || !actuales.some(({ id }) => id === hoja)) return d
  const ocupados = ids(d.raiz)
  const division = idLibre(ocupados)
  const nueva = idLibre([...ocupados, division])
  const raiz = cambiar(d.raiz, hoja, (a) => ({
    tipo: 'division',
    id: division,
    eje,
    proporcion: 0.5,
    a,
    b: { tipo: 'hoja', id: nueva, sesion: sesionNueva },
  }))
  return { raiz, foco: nueva }
}

/** Con `MAX_HOJAS`, o si alguna mitad quedara por debajo del mínimo en un lienzo de ese tamaño en píxeles, `false`. */
export function puedeDividir(
  d: Disposicion,
  hoja: string,
  eje: EjePanel,
  lienzo: { ancho: number; alto: number },
): boolean {
  const todas = cajas(d)
  const caja = todas.find((una) => una.hoja === hoja)?.caja
  if (caja === undefined || todas.length >= MAX_HOJAS) return false
  const ancho = (caja.ancho * lienzo.ancho) / (eje === 'fila' ? 2 : 1)
  const alto = (caja.alto * lienzo.alto) / (eje === 'columna' ? 2 : 1)
  return ancho >= ANCHO_MIN_PANEL && alto >= ALTO_MIN_PANEL
}

/** Una terminal pedida que aún no llega: `create` no devuelve su id. */
export interface Espera {
  /** Hace de id de sesión hasta que se conozca el suyo. */
  id: string
  /** La sesión, u otra espera, que tenía el foco al pedirla. */
  junto: string | null
  /** `null`: ocupa el panel de `junto`; si no, lo divide. */
  eje: EjePanel | null
}

/**
 * La terminal que llega va donde se pidió, aunque entre medias cambiara el
 * foco. Si ese panel ya no está, cuenta el que tiene el foco: una división
 * sigue dividiendo, para no echar de su sitio a la que se está viendo.
 */
export function colocarEsperada(d: Disposicion, { junto, eje }: Omit<Espera, 'id'>, sesion: string): Disposicion {
  const destino = hojas(d.raiz).find((hoja) => hoja.sesion === junto)?.id ?? d.foco
  if (destino === null) return ponerSesion(d, sesion)
  const dividida = eje === null ? d : dividir(d, destino, eje, sesion)
  return dividida === d ? ponerSesion(enfocar(d, destino), sesion) : dividida
}

/** Quita una hoja. El foco solo se mueve, a la hoja contigua del hermano, si lo tenía la que se va. */
function sinHoja(d: Disposicion, hoja: string): Disposicion {
  if (d.raiz === null) return d
  if (d.raiz.id === hoja) return VACIA
  const padre = colocar(d.raiz)
    .map(({ nodo }) => nodo)
    .find((nodo): nodo is NodoDivision => nodo.tipo === 'division' && (nodo.a.id === hoja || nodo.b.id === hoja))
  if (padre === undefined) return d
  const cierraA = padre.a.id === hoja
  const hermano = cierraA ? padre.b : padre.a
  let vecina = hermano
  while (vecina.tipo === 'division') vecina = vecina.eje === padre.eje && !cierraA ? vecina.b : vecina.a
  const raiz = cambiar(d.raiz, padre.id, () => hermano)
  if (d.foco === hoja) return { raiz, foco: vecina.id }
  // Lo que acaba detrás no encoge la que se está viendo.
  return d.ampliado && raiz.tipo === 'division' ? { ...d, raiz } : { raiz, foco: d.foco }
}

/** El hermano ocupa el hueco y se lleva el foco, si lo tenía la cerrada. La única hoja no se cierra. */
export function cerrarHoja(d: Disposicion, hoja: string): Disposicion {
  return d.raiz?.tipo === 'division' ? sinHoja(d, hoja) : d
}

/** Si la sesión ya está visible, enfoca su hoja; si no, reemplaza la del foco. Sin hojas, crea la primera. */
export function ponerSesion(d: Disposicion, sesion: string): Disposicion {
  const actuales = hojas(d.raiz)
  const visible = actuales.find((hoja) => hoja.sesion === sesion)
  if (visible !== undefined) return enfocar(d, visible.id)
  const destino = actuales.find(({ id }) => id === d.foco) ?? actuales[0]
  if (d.raiz === null || destino === undefined) return { raiz: { tipo: 'hoja', id: 'p1', sesion }, foco: 'p1' }
  return { ...d, raiz: cambiar(d.raiz, destino.id, () => ({ ...destino, sesion })), foco: destino.id }
}

/** Sesión desaparecida: cierra su hoja. */
export function quitarSesion(d: Disposicion, sesion: string): Disposicion {
  const hoja = hojas(d.raiz).find((una) => una.sesion === sesion)
  return hoja === undefined ? d : sinHoja(d, hoja.id)
}

/** Da el foco a una hoja concreta (un clic). */
export function enfocar(d: Disposicion, hoja: string): Disposicion {
  return d.foco === hoja ? d : { raiz: d.raiz, foco: hoja }
}

/** Con una sola hoja no hay nada que ampliar. */
export function alternarAmpliado(d: Disposicion): Disposicion {
  if (d.raiz?.tipo !== 'division') return d
  const { raiz, foco } = d
  return d.ampliado ? { raiz, foco } : { raiz, foco, ampliado: true }
}

/** Lo que se pinta: con el panel ampliado, solo su hoja. */
export function enLienzo(d: Disposicion): Disposicion {
  const hoja = d.ampliado && hojas(d.raiz).find(({ id }) => id === d.foco)
  return hoja ? { raiz: hoja, foco: hoja.id } : d
}

/** Geométrico: de las hojas que tocan ese borde, la de mayor solape. */
export function moverFoco(d: Disposicion, hacia: DireccionPanel): Disposicion {
  const todas = cajas(d)
  const origen = todas.find(({ hoja }) => hoja === d.foco)?.caja
  if (origen === undefined) return d
  const enFila = EJE_DE[hacia] === 'fila'
  // Cada caja como dos tramos: `[desde, hasta]` en el sentido del movimiento y en el transversal.
  const tramos = ({ x, y, ancho, alto }: Caja) => {
    const h = [x, x + ancho] as const
    const v = [y, y + alto] as const
    return enFila ? { largo: h, cruce: v } : { largo: v, cruce: h }
  }
  const desde = tramos(origen)
  let mejor = { hoja: d.foco!, solape: EPSILON }
  for (const { hoja, caja } of todas) {
    const { largo, cruce } = tramos(caja)
    const distancia = avanza(hacia) ? largo[0] - desde.largo[1] : desde.largo[0] - largo[1]
    if (Math.abs(distancia) > EPSILON) continue
    const solape = Math.min(cruce[1], desde.cruce[1]) - Math.max(cruce[0], desde.cruce[0])
    if (solape > mejor.solape + EPSILON) mejor = { hoja, solape }
  }
  return enfocar(d, mejor.hoja)
}

/**
 * Mueve la división más cercana en ese eje; `paso` por defecto 0,05. Con una a
 * cada lado, la del lado hacia el que se empuja: así la hoja crece.
 */
export function redimensionar(d: Disposicion, hoja: string, hacia: DireccionPanel, paso = PASO): Disposicion {
  const crece = avanza(hacia)
  // De la más cercana a la más lejana.
  const ancestros: Array<{ division: NodoDivision; enA: boolean }> = []
  const buscar = (nodo: NodoPanel | null): boolean => {
    if (nodo === null) return false
    if (nodo.tipo === 'hoja') return nodo.id === hoja
    const enA = buscar(nodo.a)
    if (!enA && !buscar(nodo.b)) return false
    if (nodo.eje === EJE_DE[hacia]) ancestros.push({ division: nodo, enA })
    return true
  }
  buscar(d.raiz)
  const { division } = ancestros.find(({ enA }) => enA === crece) ?? ancestros[0] ?? {}
  return division === undefined ? d : fijarProporcion(d, division.id, division.proporcion + (crece ? paso : -paso))
}

/** Lleva una división a una proporción, dentro de los topes. Sin cambio, devuelve la misma `d`. */
export function fijarProporcion(d: Disposicion, division: string, proporcion: number): Disposicion {
  if (d.raiz === null) return d
  const acotada = acotar(proporcion)
  const raiz = cambiar(d.raiz, division, (nodo) =>
    nodo.tipo === 'hoja' || nodo.proporcion === acotada ? nodo : { ...nodo, proporcion: acotada },
  )
  return raiz === d.raiz ? d : { raiz, foco: d.foco }
}

export function cajas(d: Disposicion): Array<{ hoja: string; sesion: string; caja: Caja }> {
  return colocar(d.raiz).flatMap(({ nodo, caja }) =>
    nodo.tipo === 'hoja' ? [{ hoja: nodo.id, sesion: nodo.sesion, caja }] : [],
  )
}

export interface Divisor {
  division: string
  eje: EjePanel
  proporcion: number
  /** La línea: sin grosor en el sentido en que se arrastra. */
  caja: Caja
  /** Lo que se reparten las dos mitades: convierte píxeles de arrastre en proporción. */
  region: Caja
}

export function divisores(d: Disposicion): Divisor[] {
  return colocar(d.raiz).flatMap(({ nodo, caja: region }) => {
    if (nodo.tipo === 'hoja') return []
    const { id: division, eje, proporcion } = nodo
    const { x, y, ancho, alto } = region
    const caja =
      eje === 'fila'
        ? { x: x + ancho * proporcion, y, ancho: 0, alto }
        : { x, y: y + alto * proporcion, ancho, alto: 0 }
    return [{ division, eje, proporcion, caja, region }]
  })
}

/** Cambia la sesión de cada hoja y cierra las que se quedan sin ninguna o repiten una ya puesta. */
function podar(d: Disposicion, sesionPara: (sesion: string) => string | undefined): Disposicion {
  const puestas = new Set<string>()
  const recorrer = (nodo: NodoPanel): NodoPanel | null => {
    if (nodo.tipo === 'hoja') {
      const sesion = sesionPara(nodo.sesion)
      if (sesion === undefined || puestas.has(sesion)) return null
      puestas.add(sesion)
      return { ...nodo, sesion }
    }
    const a = recorrer(nodo.a)
    const b = recorrer(nodo.b)
    return a === null || b === null ? (a ?? b) : { ...nodo, a, b }
  }
  const raiz = d.raiz === null ? null : recorrer(d.raiz)
  const quedan = hojas(raiz)
  return { raiz, foco: (quedan.find(({ id }) => id === d.foco) ?? quedan[0])?.id ?? null }
}

const esObjeto = (valor: unknown): valor is Record<string, unknown> => typeof valor === 'object' && valor !== null
const esId = (valor: unknown): valor is string => typeof valor === 'string' && valor !== ''

/** `null` si algo no cuadra. La profundidad se acota: con `MAX_HOJAS` no puede haber más divisiones. */
function leerNodo(valor: unknown, profundidad = 0): NodoPanel | null {
  if (!esObjeto(valor) || !esId(valor.id) || profundidad >= MAX_HOJAS) return null
  const { tipo, id, sesion, eje, proporcion } = valor
  if (tipo === 'hoja') return esId(sesion) ? { tipo, id, sesion } : null
  if (tipo !== 'division' || (eje !== 'fila' && eje !== 'columna') || !Number.isFinite(proporcion)) return null
  const a = leerNodo(valor.a, profundidad + 1)
  const b = leerNodo(valor.b, profundidad + 1)
  return a === null || b === null ? null : { tipo, id, eje, proporcion: acotar(proporcion as number), a, b }
}

/** Valida lo guardado y poda las sesiones que no están en `vivas`. Con basura, `{ raiz: null, foco: null }`. */
export function sanear(d: unknown, vivas: ReadonlySet<string>): Disposicion {
  const raiz = esObjeto(d) ? leerNodo(d.raiz) : null
  const usados = ids(raiz)
  if (!esObjeto(d) || hojas(raiz).length > MAX_HOJAS || new Set(usados).size !== usados.length) return VACIA
  return podar({ raiz, foco: esId(d.foco) ? d.foco : null }, (sesion) => (vivas.has(sesion) ? sesion : undefined))
}

/** Cambia los ids de sesión (viejo → nuevo) sin tocar la forma; las que no están en el mapa se podan. */
export function reasignarSesiones(d: Disposicion, mapa: ReadonlyMap<string, string>): Disposicion {
  return podar(d, (sesion) => mapa.get(sesion))
}
