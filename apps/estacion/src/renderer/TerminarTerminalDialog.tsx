import { ConfirmarDialog } from './ConfirmarDialog.js'

export interface TerminalObjetivo {
  id: string
  name: string
}

interface Props {
  terminal: TerminalObjetivo | null
  pending: boolean
  error: string | null
  onConfirm: () => void
  onClose: () => void
}

/** Confirmación única para el menú contextual, la paleta y ⌘W. El padre es dueño del RPC. */
export function TerminarTerminalDialog({ terminal, ...resto }: Props) {
  if (terminal === null) return null
  return (
    <ConfirmarDialog
      key={terminal.id}
      titulo="Terminar proceso"
      pregunta={
        <>
          ¿Terminar «<b>{terminal.name}</b>»?
        </>
      }
      verbo="terminar"
      confirmar="Terminar proceso"
      enCurso="Terminando proceso…"
      {...resto}
    />
  )
}
