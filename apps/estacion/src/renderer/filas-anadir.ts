import type { ProyectoConfig } from '../shared/config-tipos.js'
import type { MiradaCarpeta, PropuestaProyecto } from '../shared/proyecto-nuevo.js'
import type { Dato, Fila } from './PaletaComandos.js'
import { textoVisible } from './proyectos.js'

export interface PropsAnadir {
  /** Lo que se puede hacer con la carpeta de la terminal; `null` = nada, o aún se mira. */
  mirada: MiradaCarpeta
  /** El id con el que quedó; `null` si no se pudo, y ya se dijo por qué. */
  onAnadir: (propuesta: PropuestaProyecto) => Promise<string | null>
  onQuitar: (proyecto: ProyectoConfig) => Promise<void>
  onCopiar: (propuesta: PropuestaProyecto) => void
  onAbrirConfig: () => void
}

export const QUE_ES_UN_PROYECTO = 'Un proyecto es una carpeta con sus agentes, sus comandos y sus pruebas.'
export const COMO_EMPEZAR = `${QUE_ES_UN_PROYECTO} Entra en la suya con cd y vuelve a ⌘P.`

/** La última de ⌘P. */
export function filaDeAnadir(mirada: MiradaCarpeta, alElegir: (propuesta: PropuestaProyecto) => void): Fila[] {
  if (mirada === null) return []
  const nombre = textoVisible('proyecto' in mirada ? mirada.proyecto.nombre : mirada.nombre, 64)
  const titulo = `Añadir ${nombre} como proyecto`
  if (!('proyecto' in mirada))
    return [{ id: 'anadir:', titulo, detalle: `no se puede: ${mirada.motivo}`, deshabilitado: true }]
  // Un id de proyecto no lleva `:`.
  return [{ id: 'anadir:', titulo, verbos: { abrir: 'ver' }, entrar: () => alElegir(mirada) }]
}

export function datosDeAnadir({ proyecto, impedimento }: PropuestaProyecto): Dato[] {
  const { nombre, carpeta, procesos, verificar } = proyecto
  return [
    ...(impedimento === null ? [] : [{ nombre: 'fi no lo escribe', valor: impedimento, suyo: true }]),
    { nombre: 'Nombre', valor: nombre, suyo: true },
    // Entera: es donde se abrirá todo.
    { nombre: 'Carpeta', valor: carpeta, suyo: true, entero: true },
    ...(procesos.length === 0 ? [{ nombre: 'Abre', valor: 'solo una terminal en la carpeta' }] : []),
    ...procesos.map(({ nombre, comando }, indice) => ({
      nombre: indice === 0 ? 'Abre' : '',
      valor: comando ?? nombre,
      suyo: true,
    })),
    { nombre: 'Verificar', valor: verificar ?? 'nada; fi no vio cómo', suyo: verificar !== undefined },
    ...(impedimento === null
      ? [{ nombre: 'Se escribe en', valor: '~/.fi/config.json · nada se ejecuta hasta que lo abras' }]
      : []),
  ]
}

export function filasDeAnadir(props: PropsAnadir, propuesta: PropuestaProyecto, alAceptar: () => void): Fila[] {
  if (propuesta.impedimento === null) {
    const verbos = { abrir: 'añadir' }
    return [{ id: 'aceptar', titulo: 'Añadir', conCmd: false, sinCerrar: true, verbos, ejecutar: alAceptar }]
  }
  return [
    {
      id: 'copiar',
      titulo: 'Copiar el proyecto',
      detalle: 'para pegarlo en «proyectos»',
      conCmd: false,
      sinCerrar: true,
      verbos: { abrir: 'copiar' },
      ejecutar: () => props.onCopiar(propuesta),
    },
    { id: 'abrir', titulo: 'Abrir configuración', conCmd: false, ejecutar: props.onAbrirConfig },
  ]
}

const contar = (n: number, uno: string, varios: string) => (n === 0 ? [] : [`${n} ${n === 1 ? uno : varios}`])

/** `intentos`: encargos suyos sin descartar, que se verían dentro de él. */
export function datosDeQuitar(proyecto: ProyectoConfig, carpeta: string, intentos: number): Dato[] {
  const { procesos, bucles, rutinas = [] } = proyecto
  const define = [
    ...contar(procesos.length, 'proceso', 'procesos'),
    ...contar(bucles.length, 'bucle', 'bucles'),
    ...contar(rutinas.length, 'rutina', 'rutinas'),
  ]
  return [
    { nombre: 'Sale de config.json', valor: ['el proyecto', ...define].join(' · '), suyo: true },
    { nombre: 'Carpeta', valor: `${carpeta} · no se toca, ni sus terminales abiertas` },
    ...(intentos === 0
      ? []
      : [{ nombre: 'Intentos', valor: `${intentos} sin descartar; desde ⌘P ya no se verán`, suyo: true }]),
    { nombre: 'Copia', valor: '~/.fi/config.json.anterior' },
  ]
}

export const filasDeQuitar = (alAceptar: () => void): Fila[] => [
  {
    id: 'aceptar',
    titulo: 'Quitar de fi',
    conCmd: false,
    sinCerrar: true,
    verbos: { abrir: 'quitar' },
    ejecutar: alAceptar,
  },
]
