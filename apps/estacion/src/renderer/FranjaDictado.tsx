import { ConfirmarDialog } from './ConfirmarDialog.js'
import type { DictadoConservado, Dictando } from './useDictado.js'

/** Lo que se va entendiendo, sobre la barra de estado. No es un diálogo: el teclado sigue en la terminal. */
export function FranjaDictado({ dictando }: { dictando: Dictando | null }) {
  const visible = dictando?.escuchando === true
  return (
    <>
      {/* Montado siempre: un lector de pantalla no anuncia una región que aparece ya con texto. */}
      <span className="solo-lector" role="status">
        {visible ? 'dictando' : ''}
      </span>
      {visible && (
        <div className="franja franja-dictado" role="group" aria-label="Dictado">
          <span className="franja-barra" aria-hidden="true" />
          <div className="dictado-texto">
            <p>
              <b>{dictando.firme}</b> {dictando.provisional}
            </p>
          </div>
        </div>
      )}
    </>
  )
}

interface PropsConservado {
  conservado: DictadoConservado | null
  onCopiar: (texto: string) => void
  onCerrar: () => void
}

/** Lo dictado no tenía dónde escribirse: no se pierde ni va a parar a otra terminal. */
export function DictadoConservadoDialog({ conservado, onCopiar, onCerrar }: PropsConservado) {
  if (conservado === null) return null
  return (
    <ConfirmarDialog
      titulo="Dictado sin escribir"
      pregunta={conservado.porque}
      detalle={conservado.texto}
      verbo="copiar"
      confirmar="Copiar el dictado"
      cancelar="cerrar"
      enCurso=""
      pending={false}
      error={null}
      onConfirm={() => {
        onCopiar(conservado.texto)
        onCerrar()
      }}
      onClose={onCerrar}
    />
  )
}
