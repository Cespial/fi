import { ConfirmarDialog } from './ConfirmarDialog.js'

export interface Vuelta {
  terminales: number
  conLinea: number
}

interface Props {
  /** Vivas ahora mismo. */
  terminales: number
  /** Las que ya terminaron y aún enseñan su resultado: no se reabren. */
  terminadas: number
  /** Las que tienen algo corriendo además del shell. */
  procesos: number
  /** De las vivas, las que se reabren, y cuántas de ellas con su línea escrita. */
  vuelta: Vuelta
  /** Los nombres de las que tienen un agente a mitad de un turno. */
  trabajando: readonly string[]
  pending: boolean
  error: string | null
  onConfirm: () => void
  onClose: () => void
}

type Cuenta = Pick<Props, 'terminales' | 'terminadas' | 'procesos'>

function loQueSeCierra({ terminales, terminadas, procesos }: Cuenta): string {
  const contar = (n: number, uno: string, varios: string) => (n === 0 ? [] : [n === 1 ? `1 ${uno}` : `${n} ${varios}`])
  const partes = [
    ...contar(terminales, 'terminal', 'terminales'),
    ...contar(terminadas, 'terminal que ya terminó', 'terminales que ya terminaron'),
    ...contar(procesos, 'proceso en marcha', 'procesos en marcha'),
  ]
  if (partes.length === 0) return 'No hay nada abierto que cerrar.'
  const lista = new Intl.ListFormat('es').format(partes)
  return `Se ${terminales + terminadas + procesos === 1 ? 'cerrará' : 'cerrarán'} ${lista}.`
}

function loQueVuelve(terminales: number, { terminales: vuelven, conLinea }: Vuelta): string {
  if (terminales === 0) return ''
  if (vuelven === 0) return ' No se reabren.'
  const cuales = vuelven === 1 ? 'Vuelve' : vuelven < terminales ? `Vuelven ${vuelven},` : 'Vuelven'
  const cuantas = conLinea === vuelven ? '' : `${conLinea} `
  const linea = conLinea === 0 ? '' : `; ${cuantas}con su línea escrita, sin ejecutar`
  return ` ${cuales} en su carpeta, sin el historial en pantalla${linea}.`
}

function loQueSeCorta(trabajando: readonly string[]): string | null {
  if (trabajando.length === 0) return null
  if (trabajando.length === 1) return `«${trabajando[0]}» está trabajando y se cortará.`
  return `${trabajando.length} agentes están trabajando y se cortarán.`
}

export function TerminarActualizacionDialog(props: Props) {
  const { terminales, terminadas, procesos, vuelta, trabajando, ...resto } = props
  const corte = loQueSeCorta(trabajando)
  const detalle = (
    <>
      {corte !== null && (
        <>
          <strong>{corte}</strong>{' '}
        </>
      )}
      {loQueSeCierra({ terminales, terminadas, procesos })}
      {loQueVuelve(terminales, vuelta)}
    </>
  )
  return (
    <ConfirmarDialog
      titulo="Terminar la actualización"
      pregunta="¿Terminar la actualización?"
      detalle={detalle}
      verbo="terminar"
      confirmar="Cerrar y terminar"
      enCurso="Terminando la actualización…"
      {...resto}
    />
  )
}
