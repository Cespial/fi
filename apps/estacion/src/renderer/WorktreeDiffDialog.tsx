import { useEffect, useRef } from 'react'
import type { WorktreeDiffReview } from '@estacion/protocol'
import { Icono } from './Icono.js'
import { patchVisible } from './patch-visible.js'

/* eslint-disable jsx-a11y/no-noninteractive-tabindex -- El patch con scroll propio necesita foco para operar con teclado. */

export type WorktreeDiffDialogState =
  | { chatId: string; estado: 'loading' }
  | { chatId: string; estado: 'ready'; revision: WorktreeDiffReview }
  | { chatId: string; estado: 'error'; mensaje: string }

interface Props {
  state: WorktreeDiffDialogState
  onClose: () => void
  onRetry: () => void
}

const FORMATO_INSTANTANEA = new Intl.DateTimeFormat('es-CO', {
  year: 'numeric',
  month: 'short',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  timeZoneName: 'short',
})

export function WorktreeDiffDialog({ state, onClose, onRetry }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const resultadoRef = useRef<HTMLElement | null>(null)
  const cargandoRef = useRef<HTMLParagraphElement>(null)
  const reintentarRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const dialog = ref.current
    if (dialog !== null && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
    }
    return () => {
      if (dialog?.open) {
        if (typeof dialog.close === 'function') dialog.close()
        else dialog.removeAttribute('open')
      }
    }
  }, [])

  useEffect(() => {
    if (state.estado === 'ready') resultadoRef.current?.focus()
    else if (state.estado === 'loading') cargandoRef.current?.focus()
    else reintentarRef.current?.focus()
  }, [state.estado])

  return (
    <dialog
      ref={ref}
      className="dialogo-diff"
      aria-labelledby="titulo-dialogo-diff"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <header>
        <div>
          <h2 id="titulo-dialogo-diff">Cambios del worktree</h2>
          <p>Revisión de solo lectura. fi no fusionará ni descartará código automáticamente.</p>
        </div>
        <div className="dialogo-diff-acciones">
          {state.estado === 'ready' && (
            <button type="button" className="fi-boton-fantasma" onClick={onRetry}>
              Actualizar diff
            </button>
          )}
          <button type="button" className="fi-boton-icono" aria-label="Cerrar revisión de cambios" onClick={onClose}>
            <Icono nombre="cerrar" />
          </button>
        </div>
      </header>

      {state.estado === 'loading' && <div className="fi-progreso" />}
      <div className="dialogo-diff-cuerpo">
        {state.estado === 'loading' && (
          <p ref={cargandoRef} role="status" tabIndex={-1}>
            Generando diff aislado…
          </p>
        )}
        {state.estado === 'error' && (
          <div className="dialogo-diff-error" role="alert">
            <p>{state.mensaje}</p>
            <button ref={reintentarRef} type="button" className="fi-boton" onClick={onRetry}>
              Reintentar
            </button>
          </div>
        )}
        {state.estado === 'ready' && (
          <>
            <p className="dialogo-diff-frescura" data-freshness="snapshot">
              Instantánea generada{' '}
              <time dateTime={new Date(state.revision.generatedAt).toISOString()}>
                {FORMATO_INSTANTANEA.format(state.revision.generatedAt)}
              </time>
              . Se conserva sin cambios hasta que la actualices.
            </p>
            <dl>
              <div>
                <dt>Rama</dt>
                <dd>{state.revision.branch}</dd>
              </div>
              <div>
                <dt>Base</dt>
                <dd>
                  <code>{state.revision.baseCommit}</code>
                </dd>
              </div>
              <div>
                <dt>HEAD</dt>
                <dd>
                  <code>{state.revision.headCommit}</code>
                </dd>
              </div>
            </dl>
            {state.revision.patch === '' ? (
              <p
                ref={(node) => {
                  resultadoRef.current = node
                }}
                role="status"
                tabIndex={-1}
              >
                El worktree no tiene cambios tracked.
              </p>
            ) : (
              <>
                {/* El patch tiene scroll propio: el foco permite recorrerlo con teclado. */}
                <pre
                  ref={(node) => {
                    resultadoRef.current = node
                  }}
                  className="dialogo-diff-patch"
                  role="region"
                  aria-label="Patch del worktree"
                  tabIndex={0}
                >
                  {patchVisible(state.revision.patch)}
                </pre>
              </>
            )}
            {state.revision.patch !== patchVisible(state.revision.patch) && (
              <p className="advertencia-untracked" role="status">
                Los controles bidireccionales invisibles se muestran como códigos Unicode.
              </p>
            )}
            {state.revision.truncated && (
              <p className="advertencia-untracked" role="status">
                El diff visible está truncado al presupuesto de seguridad. Revisa el worktree directamente para ver el
                resto.
              </p>
            )}
          </>
        )}
      </div>
    </dialog>
  )
}
