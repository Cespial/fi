import type { EncargoVista, IntentoVista, PlanDeIntentos } from '@estacion/protocol'
import type { FilaAjena } from './filas-mesa.js'
import type { Dato, Fila } from './PaletaComandos.js'
import { textoVisible } from './proyectos.js'

/** Lo que necesitan «Encargar…» y la comparación. */
export interface PropsIntentos {
  /** `null`: sin conexión, o un daemon anterior. */
  encargos: readonly EncargoVista[] | null
  /** El encargo cuya comparación está abierta. */
  comparado: string | null
  /** Lo que se haría en ese proyecto, o por qué no se puede; `null` = aún se está mirando. */
  plan: (proyecto: string) => { plan: PlanDeIntentos } | { motivo: string } | null
  onPlanear: (proyecto: string) => void
  /** Lo que se escribió y no llegó a empezar: no se pierde al cerrar la franja. */
  borrador: (proyecto: string) => string
  onBorrador: (proyecto: string, texto: string) => void
  onEmpezar: (proyecto: string, plan: PlanDeIntentos, agentes: string[], encargo: string) => void
  onComparar: (encargo: string) => void
  onIrATerminal: (sesion: string) => void
  onVerCambios: (encargo: EncargoVista, intento: IntentoVista) => void
  onQuedarme: (encargo: EncargoVista, intento: IntentoVista) => void
  /** Vuelve a contar lo que hay en su copia: el usuario va a decidir sobre ello. */
  onRevisar: (intento: IntentoVista) => void
  onDescartar: (intento: IntentoVista) => void
}

const contar = (n: number, uno: string, varios: string) => `${n} ${n === 1 ? uno : varios}`

export const LINEA_DE_INTENTO = /^(?:fi-bucle|"\$FI_BUCLE") --intento [0-9a-f]{16}$/
/** La terminal de un intento: ni toma el foco al nacer ni se reabre tras reiniciar el Mac. */
export const esDeIntento = ({ command }: { command: string | null }): boolean => LINEA_DE_INTENTO.test(command ?? '')

export function duracionCorta(ms: number): string {
  const segundos = Math.round(ms / 1_000)
  if (segundos < 60) return `${segundos} s`
  const minutos = Math.round(segundos / 60)
  return minutos < 60 ? `${minutos} min` : `${Math.floor(minutos / 60)} h ${minutos % 60} min`
}

const FINES: Record<NonNullable<IntentoVista['fin']>, string> = {
  verde: 'pruebas ✓',
  'sin-verificar': 'sin pruebas',
  vueltas: 'pruebas ✗',
  'sin-cambios': 'pruebas ✗',
  preparar: 'no se preparó',
  agente: 'falló el agente',
  cuota: 'límite de uso',
  tiempo: 'se acabó el tiempo',
  detenido: 'detenido',
  interrumpido: 'interrumpido',
  'no-creado': 'no se creó',
}

const trabaja = ({ estado }: IntentoVista) => ['preparando', 'corriendo', 'midiendo'].includes(estado)

/** `pruebas ✓`, `vuelta 2/5`, `sin cambios`… */
export function textoDeIntento(intento: IntentoVista, vueltas: number): string {
  const { estado, fin, archivos, vuelta, commit, verificado } = intento
  if (estado === 'descartando' || estado === 'midiendo') return estado
  if (estado === 'preparando' || (estado === 'corriendo' && vuelta === 0)) return 'preparando'
  if (estado === 'corriendo') return `vuelta ${vuelta}/${vueltas}`
  // Unas pruebas, pasen o no, no dicen nada de quien no tocó nada.
  const probado = fin === 'verde' || fin === 'sin-verificar' || fin === 'vueltas' || fin === 'sin-cambios'
  if (probado && commit !== null && archivos === 0) return 'sin cambios'
  // El ✓ es de un commit exacto: el de la rama.
  if (fin === 'verde' && !verificado) return commit === null ? 'sin medir' : 'sin comprobar'
  return fin === null ? '' : FINES[fin]
}

/** Lo que hay que mirar antes de fiarse del ✓. */
function loQueToco(pruebas: boolean, dependencias: boolean): string {
  const que = [pruebas && 'pruebas', dependencias && 'dependencias'].filter(Boolean)
  return que.length === 0 ? '' : `tocó ${que.join(' y ')}`
}

/** `+120 −31`, `1 binario`, o las dos cosas. */
function lineasDe({ archivos, binarios, mas, menos }: IntentoVista): string {
  const cuantos = binarios === 0 ? '' : contar(binarios, 'binario', 'binarios')
  if (binarios === archivos) return cuantos
  return `+${mas} −${menos}${cuantos && ` y ${cuantos}`}`
}

/** Las columnas de la comparación, alineadas entre sí: la letra es de ancho fijo. */
export function lineasDeComparacion({ intentos, vueltas }: EncargoVista): string[] {
  const filas = intentos.map((intento) => {
    const { archivos, vuelta, ms, unido, tocoPruebas, tocoDependencias } = intento
    const que = textoDeIntento(intento, vueltas)
    if (trabaja(intento) || intento.estado === 'descartando') return [que]
    return [
      que,
      ...(archivos === 0 ? ['', ''] : [contar(archivos, 'archivo', 'archivos'), lineasDe(intento)]),
      vuelta === 0 ? '' : contar(vuelta, 'vuelta', 'vueltas'),
      ms === 0 ? '' : duracionCorta(ms),
      unido ? 'ya unido' : loQueToco(tocoPruebas, tocoDependencias),
    ]
  })
  const anchos = [0, 1, 2, 3, 4, 5].map((columna) => Math.max(...filas.map((fila) => (fila[columna] ?? '').length)))
  return filas.map((fila) =>
    fila
      .map((texto, columna) => (columna === 4 ? texto.padStart(anchos[4]!) : texto.padEnd(anchos[columna]!)))
      .filter((_, columna) => anchos[columna] !== 0)
      .join('   ')
      .trimEnd(),
  )
}

export function filasDeComparacion(
  props: PropsIntentos,
  encargo: EncargoVista,
  alDescartar: (id: string) => void,
): Fila[] {
  const lineas = lineasDeComparacion(encargo)
  return encargo.intentos.map((intento, indice): Fila => {
    const { id, agente, archivos, sesion, estado } = intento
    const comparable = estado === 'terminado' && archivos > 0
    return {
      id,
      titulo: textoVisible(agente.nombre, 64),
      detalle: lineas[indice]!,
      deshabilitado: estado === 'descartando',
      conCmd: comparable,
      verbos: {
        abrir: comparable ? 'ver cambios' : 'su terminal',
        alLado: 'quedarme con este',
        descartar: 'descartar',
      },
      ...(comparable
        ? { ejecutar: (cmd) => (cmd ? props.onQuedarme(encargo, intento) : props.onVerCambios(encargo, intento)) }
        : sesion !== null && { ejecutar: () => props.onIrATerminal(sesion) }),
      descartar: () => {
        if (estado === 'terminado') props.onRevisar(intento)
        alDescartar(id)
      },
    }
  })
}

export function datosDeComparacion({ titulo, intentos }: EncargoVista, elegido: string | undefined): Dato[] {
  const rama = intentos.find(({ id }) => id === elegido)?.rama ?? null
  return [
    { nombre: 'Encargo', valor: titulo, suyo: true },
    ...(rama === null ? [] : [{ nombre: 'Rama', valor: rama }]),
    ...intentos.flatMap(({ agente, nota }) => (nota === null ? [] : [{ nombre: agente.nombre, valor: nota }])),
  ]
}

/** Confirmar que se borra: qué se pierde, con las cuentas de ahora. */
export function filasDeDescartar(props: PropsIntentos, intento: IntentoVista, alAceptar: () => void): Fila[] {
  const ejecutar = () => {
    props.onDescartar(intento)
    alAceptar()
  }
  const verbos = { abrir: 'descartar' }
  return [{ id: 'descartar', titulo: 'Descartar', conCmd: false, sinCerrar: true, verbos, ejecutar }]
}

export function datosDeDescartar(intento: IntentoVista): Dato[] {
  const { archivos, ignorados, aparte, unido, nota, marca, estado, fin } = intento
  const deLaRama = unido
    ? ''
    : archivos === 0
      ? ''
      : `${contar(archivos, 'archivo', 'archivos')} · ${lineasDe(intento)}`
  const fuera = ignorados === 0 ? '' : `${contar(ignorados, 'archivo', 'archivos')} que Git ignora`
  const guardado =
    aparte === null
      ? 'quizá más: no se pudo comprobar'
      : aparte === 0
        ? ''
        : `${contar(aparte, 'rama o stash', 'ramas o stash')} con trabajo sin comparar`
  let pierde = [deLaRama, fuera, guardado].filter(Boolean).join(' y ')
  if (estado !== 'terminado') pierde = 'lo que lleve: se detiene ahora'
  else if (fin === 'no-creado') pierde = 'nada: no llegó a empezar'
  else if (marca === null) pierde = 'lo que haya en su copia; no se pudo medir'
  else if (pierde === '') pierde = unido ? 'nada: ya lo uniste' : 'nada: no cambió ningún archivo'
  return [
    { nombre: 'Se pierde', valor: pierde, suyo: !pierde.startsWith('nada') },
    { nombre: 'Se borra', valor: 'su copia, con los commits y ramas que hiciera en ella, y su terminal' },
    ...(nota === null ? [] : [{ nombre: 'Nota', valor: nota }]),
  ]
}

/** `Claude`, `Claude y Codex`, `Claude, Codex y Otro` */
function enumerar(nombres: readonly string[]): string {
  if (nombres.length < 2) return nombres.join('')
  return `${nombres.slice(0, -1).join(', ')} y ${nombres.at(-1)!}`
}

export function filasDeConfirmar(
  props: PropsIntentos,
  proyecto: string,
  { plan }: { plan: PlanDeIntentos },
  encargo: string,
): Fila[] {
  const { agentes, libres } = plan
  const empezar = (titulo: string, elegidos: PlanDeIntentos['agentes'], quienes?: string): Fila => {
    const caben = elegidos.length <= libres
    return {
      id: `empezar-${elegidos.map(({ id }) => id).join('-')}`,
      titulo,
      detalle: caben
        ? quienes
        : libres === 0
          ? 'ya hay 3 intentos corriendo'
          : `ahora solo ${libres === 1 ? 'cabe' : 'caben'} ${libres} más`,
      deshabilitado: !caben,
      conCmd: false,
      verbos: { abrir: 'empezar' },
      ejecutar: () =>
        props.onEmpezar(
          proyecto,
          plan,
          elegidos.map(({ id }) => id),
          encargo,
        ),
    }
  }
  const todos = enumerar(agentes.map(({ nombre }) => textoVisible(nombre, 64)))
  if (agentes.length === 1) return [empezar('Empezar', agentes, todos)]
  return [
    empezar(`Empezar ${agentes.length} intentos`, agentes, todos),
    ...agentes.map((agente) => empezar(`Solo ${textoVisible(agente.nombre, 64)}`, [agente])),
  ]
}

export function datosDeConfirmar({ plan }: { plan: PlanDeIntentos }, encargo: string): Dato[] {
  const { agentes, rama, commit, sinGuardar, preparar, verificar, vueltas, minutosAgente } = plan
  const desde = `${rama ?? 'sin rama'} · ${commit.slice(0, 7)}`
  return [
    { nombre: 'Desde', valor: sinGuardar ? `${desde} · tus cambios sin commit no entran` : desde, suyo: sinGuardar },
    ...agentes.map(({ nombre, comando }) => ({ nombre, valor: `${comando} · tus permisos`, entero: true })),
    ...(preparar === null ? [] : [{ nombre: 'Preparar', valor: preparar, suyo: true, entero: true }]),
    verificar === null
      ? { nombre: 'Verificar', valor: 'nada: se comparan sin veredicto' }
      : { nombre: 'Verificar', valor: `${verificar} · ejecuta lo que escriban`, suyo: true, entero: true },
    { nombre: 'Límite', valor: `máx. ${contar(vueltas, 'vuelta', 'vueltas')} · ${minutosAgente} min cada una` },
    // Al final: puede ser largo, y lo de arriba tiene que verse sin desplazarse.
    { nombre: 'Encargo', valor: encargo, suyo: true, entero: true },
  ]
}

/** Las entradas de un proyecto en ⌘P: encargar algo, y lo ya encargado mientras no se descarte. */
export function filasDeEncargos(props: PropsIntentos, proyecto: string, encargar: () => void): Fila[] {
  if (props.encargos === null) return []
  const suyos = props.encargos.filter((encargo) => encargo.proyecto === proyecto)
  return [
    {
      id: 'encargar',
      titulo: 'Encargar…',
      entrar: encargar,
    },
    ...suyos.map((encargo): Fila => ({
      id: `encargo-${encargo.id}`,
      titulo: `Intentos: ${textoVisible(encargo.titulo, 64)}`,
      estado: resumen(encargo),
      conCmd: false,
      ejecutar: () => props.onComparar(encargo.id),
    })),
  ]
}

function resumen({ intentos, listo }: EncargoVista): string {
  if (listo !== null) return contar(intentos.length, 'listo', 'listos')
  return contar(intentos.filter(trabaja).length, 'corriendo', 'corriendo')
}

/**
 * Lo que los intentos ponen en la mesa: uno por fila mientras corren, y una sola por
 * encargo cuando acaban todos, hasta que se abra su comparación.
 */
export function filasDeMesa(
  encargos: readonly EncargoVista[],
  {
    onComparar,
    onIrATerminal,
    onVisto,
  }: Pick<PropsIntentos, 'onComparar' | 'onIrATerminal'> & {
    onVisto: (encargo: string) => void
  },
): FilaAjena[] {
  return encargos.flatMap((encargo): FilaAjena[] => {
    const { id, nombreProyecto, titulo, cuando, listo, visto, intentos, vueltas } = encargo
    const proyecto = textoVisible(nombreProyecto, 64)
    const comparar = () => onComparar(id)
    if (listo === null) {
      return intentos
        .filter(({ estado }) => estado !== 'descartando')
        .map((intento) => ({
          id: `intento-${intento.id}`,
          titulo: `${proyecto} · intento ${textoVisible(intento.agente.nombre, 64)}`,
          detalle: textoDeIntento(intento, vueltas),
          cuando,
          enMarcha: true,
          vistazo: [titulo],
          abrir: intento.sesion === null ? comparar : () => onIrATerminal(intento.sesion!),
        }))
    }
    if (visto) return []
    const ancho = Math.max(...intentos.map(({ agente }) => agente.nombre.length))
    return [
      {
        id: `encargo-${id}`,
        titulo: proyecto,
        detalle: `${contar(intentos.length, 'intento listo', 'intentos listos')} · ${titulo}`,
        cuando: listo,
        vistazo: lineasDeComparacion(encargo).map(
          (linea, i) => `${intentos[i]!.agente.nombre.padEnd(ancho)}   ${linea}`,
        ),
        abrir: comparar,
        descartar: () => onVisto(id),
      },
    ]
  })
}
