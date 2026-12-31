import type { EntradaBandeja, RutinaVista } from '@estacion/protocol'
import { shortenPath } from './display-name.js'
import type { Dato, Fila } from './PaletaComandos.js'
import { textoVisible } from './proyectos.js'
import { tiempoRelativo } from './tiempo-relativo.js'

/** Lo que el modo `rutinas` necesita. */
export interface PropsRutinas {
  vistas: readonly RutinaVista[]
  home: string
  ahora: number
  /** `huella`: la definición que se estaba leyendo al aceptar; `null` pausa. */
  onActivar: (vista: RutinaVista, huella: string | null) => void
  onCorrer: (vista: RutinaVista, huella: string) => void
}

/** Lo que el modo `bandeja` necesita: ya en orden. */
export interface PropsBandeja {
  pendientes: readonly Pendiente[]
  ahora: number
}

export interface Pendiente {
  id: string
  titulo: string
  detalle: string
  /** ms epoch; `null` = no se sabe. */
  cuando: number | null
  abrir: () => void
  /** Darlo por visto sin abrirlo; ausente = no se quita así. */
  descartar?: () => void
}

type Resultado = NonNullable<RutinaVista['ultima']>['resultado']
const RESULTADOS: Record<Resultado, string> = {
  nada: 'nada',
  atencion: 'atención',
  error: 'error',
  cuota: 'límite de uso',
  detenida: 'detenida',
}

export function hace(momento: number, ahora: number): string {
  const texto = tiempoRelativo(momento, ahora)
  return / (?:min|h)$/.test(texto) ? `hace ${texto}` : texto
}

export function nombreDeRutina({ nombreProyecto, nombre }: RutinaVista | EntradaBandeja): string {
  return `${textoVisible(nombreProyecto, 64)} · ${textoVisible(nombre, 64)}`
}

/** `activa · hace 12 min · nada`, `pausada hasta mañana`, `apagada`… */
export function textoDeRutina({ activa, corriendo, pausa, ultima }: RutinaVista, ahora: number): string {
  if (corriendo) return 'corriendo'
  if (!activa) return 'apagada'
  if (pausa === 'errores') return 'pausada hasta mañana · errores'
  if (pausa === 'cuota') return 'pausada hasta mañana'
  return ultima === null ? 'activa' : `activa · ${hace(ultima.cuando, ahora)} · ${RESULTADOS[ultima.resultado]}`
}

export const claveDeRutina = ({ proyecto, rutina }: RutinaVista): string => `${proyecto}/${rutina}`

export function filasDeRutinas({ vistas, ahora }: PropsRutinas, entrar: (vista: RutinaVista) => void): Fila[] {
  return vistas.map((vista) => ({
    id: claveDeRutina(vista),
    titulo: nombreDeRutina(vista),
    detalle: `cada ${vista.cada}`,
    estado: textoDeRutina(vista, ahora),
    entrar: () => entrar(vista),
  }))
}

/** Lo que se puede hacer con una; debajo van sus datos: esta es la confirmación. */
export function filasDeRutina({ onActivar, onCorrer }: PropsRutinas, vista: RutinaVista, huella: string): Fila[] {
  const activar: Fila = {
    id: 'activar',
    titulo: 'Activar',
    conCmd: false,
    ejecutar: () => onActivar(vista, huella),
  }
  const correr: Fila = {
    id: 'correr',
    titulo: 'Correr ahora',
    detalle: vista.corriendo ? 'ya está corriendo' : undefined,
    deshabilitado: vista.corriendo,
    conCmd: false,
    ejecutar: () => onCorrer(vista, huella),
  }
  const pausar: Fila = { id: 'pausar', titulo: 'Pausar', conCmd: false, ejecutar: () => onActivar(vista, null) }
  // Apagada pero corriendo, por «Correr ahora»: pausar es lo que la detiene.
  if (!vista.activa) return vista.corriendo ? [activar, correr, pausar] : [activar, correr]
  // Activarla otra vez la prueba ya, sin esperar a mañana.
  return vista.pausa === 'errores' ? [activar, correr, pausar] : [correr, pausar]
}

export const VERBOS: Record<string, string> = { activar: 'activar', correr: 'correr', pausar: 'pausar' }

export function datosDeRutina(vista: RutinaVista, home: string): Dato[] {
  const { encargo, carpeta, agente, permite, comando, cada, horario, maximoDiario, minutos, hoy } = vista
  return [
    { nombre: 'Agente', valor: agente },
    // Solo llegan hasta aquí la CLI conocida y sus límites: un lanzador propio no se ofrece.
    { nombre: 'Comando', valor: comando, entero: true },
    { nombre: 'Puede', valor: permite },
    { nombre: 'Carpeta', valor: shortenPath(carpeta, home), entero: true },
    { nombre: 'Cada', valor: horario === null ? cada : `${cada} · ${horario}` },
    { nombre: 'Límite', valor: `máx. ${maximoDiario} al día · ${minutos} min${hoy > 0 ? ` · hoy ${hoy}` : ''}` },
    // Al final: puede ser largo, y lo de arriba tiene que verse sin desplazarse.
    { nombre: 'Encargo', valor: encargo, suyo: true, entero: true },
  ]
}

export function filasDeBandeja({ pendientes, ahora }: PropsBandeja): Fila[] {
  return pendientes.map(({ id, titulo, detalle, cuando, abrir, descartar }) => ({
    id,
    titulo: textoVisible(titulo, 130),
    detalle: textoVisible(detalle, 200),
    estado: cuando === null ? undefined : hace(cuando, ahora),
    conCmd: false,
    ejecutar: abrir,
    descartar,
  }))
}
