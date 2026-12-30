import { ConfirmarDialog } from './ConfirmarDialog.js'
import { MAX_TERMINALES_GUARDADAS } from './espacio-guardado.js'

interface Props {
  /** Vivas ahora mismo. */
  terminales: number
  /** Las que ya terminaron y aún enseñan su resultado: no se reabren. */
  terminadas: number
  /** Las que tienen algo corriendo además del shell. */
  procesos: number
  /** Chats con un turno en curso. */
  chats: number
  pending: boolean
  error: string | null
  onConfirm: () => void
  onClose: () => void
}

type Cuenta = Pick<Props, 'terminales' | 'terminadas' | 'procesos' | 'chats'>

function loQueSeCierra({ terminales, terminadas, procesos, chats }: Cuenta): string {
  const contar = (n: number, uno: string, varios: string) => (n === 0 ? [] : [n === 1 ? `1 ${uno}` : `${n} ${varios}`])
  const partes = [
    ...contar(terminales, 'terminal', 'terminales'),
    ...contar(terminadas, 'terminal que ya terminó', 'terminales que ya terminaron'),
    ...contar(procesos, 'proceso en marcha', 'procesos en marcha'),
    ...contar(chats, 'chat que está trabajando', 'chats que están trabajando'),
  ]
  if (partes.length === 0) return 'No hay nada abierto que cerrar.'
  const lista = new Intl.ListFormat('es').format(partes)
  return `Se ${terminales + terminadas + procesos + chats === 1 ? 'cerrará' : 'cerrarán'} ${lista}.`
}

export function TerminarActualizacionDialog({ terminales, terminadas, procesos, chats, ...resto }: Props) {
  const detalle = [
    loQueSeCierra({ terminales, terminadas, procesos, chats }),
    ...(terminales > 0 ? ['Se reabren en su carpeta, con el comando escrito y sin ejecutar.'] : []),
    ...(terminales > MAX_TERMINALES_GUARDADAS ? [`Solo se reabren ${MAX_TERMINALES_GUARDADAS}.`] : []),
  ].join(' ')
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
