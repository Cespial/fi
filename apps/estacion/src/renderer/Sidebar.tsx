import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, MouseEvent as EventoDeRaton } from 'react'
import type { SessionInfo } from '@estacion/protocol'
import { alRecibirAccion } from './acciones.js'
import type { SessionGroup } from './group-sessions.js'
import { textoDeAtencion, useEstadosAtencion } from './atencion-store.js'
import { nombreVisible, shortenPath } from './display-name.js'
import { textoDeSalida } from './estado-segmentos.js'
import { Icono } from './Icono.js'
import { ANCHO_MAXIMO, ANCHO_MINIMO } from './sidebar-ancho.js'

interface Props {
  oculta: boolean
  groups: SessionGroup[]
  activeId: string | null
  home: string
  onSelect: (id: string) => void
  onRequestKill: (id: string) => void
  onRename: (id: string, name: string | null) => void
  onAlternar: () => void
  ancho: number
  onAjustarAncho: (delta: number) => void
  onIniciarArrastreAncho: (evento: EventoDeRaton) => void
  onRestaurarAncho: () => void
  /** Terminales a la vista en algún panel; la del foco sigue siendo `activeId`. */
  visibles?: ReadonlySet<string>
  /** Nombre del proceso de proyecto de una terminal, para `nombreVisible`. El estado se lee de `atencion-store`. */
  nombreDeProceso?: (session: SessionInfo) => string | null
  /** Lo mismo con el del proyecto en cuya carpeta está. */
  nombreDeCarpeta?: (session: SessionInfo) => string | null
}

// El espacio horizontal, no la altura, decide si la barra pasa a overlay.
// A 700px todavía caben 232px de navegación + una columna de lectura útil;
// activarlo por altura hacía que la sidebar tapara el transcript en ventanas
// anchas pero bajas.
const CONSULTA_COMPACTA = '(max-width: 640px)'
// Más allá de la octava, las filas entran juntas: la espera ya se notaría.
const MAX_ESCALON = 7

function escalon(indice: number): CSSProperties {
  return { '--indice': Math.min(indice, MAX_ESCALON) } as CSSProperties
}

export function Sidebar({
  oculta,
  groups,
  activeId,
  home,
  onSelect,
  onRequestKill,
  onRename,
  onAlternar,
  ancho,
  onAjustarAncho,
  onIniciarArrastreAncho,
  onRestaurarAncho,
  visibles,
  nombreDeProceso,
  nombreDeCarpeta,
}: Props) {
  const estados = useEstadosAtencion()
  const [editandoId, setEditandoId] = useState<string | null>(null)
  const [borrador, setBorrador] = useState('')
  const cierreRef = useRef<'confirmado' | 'cancelado' | null>(null)
  const renombreRef = useRef<HTMLInputElement>(null)
  const focoFilaRef = useRef<string | null>(null)

  const terminales = groups.flatMap((grupo) => grupo.sessions)

  const autocerrarSiCompacta = (): void => {
    if (typeof window.matchMedia === 'function' && window.matchMedia(CONSULTA_COMPACTA).matches) onAlternar()
  }

  const seleccionarTerminal = (id: string): void => {
    onSelect(id)
    autocerrarSiCompacta()
  }

  const iniciarRenombre = useCallback((id: string, valor: string): void => {
    focoFilaRef.current = id
    cierreRef.current = null
    setEditandoId(id)
    setBorrador(valor)
  }, [])

  useEffect(() => {
    if (editandoId !== null) renombreRef.current?.focus()
    else if (focoFilaRef.current !== null) {
      const id = focoFilaRef.current
      focoFilaRef.current = null
      document.querySelector<HTMLElement>(`[data-terminal-id="${id}"] .sesion-seleccionar`)?.focus()
    }
  }, [editandoId])

  const confirmar = (id: string) => {
    cierreRef.current = 'confirmado'
    // Vacío = descongelar: vuelve a mandar el título vivo.
    onRename(id, borrador.trim() === '' ? null : borrador.trim())
    setEditandoId(null)
  }

  useEffect(() => {
    return alRecibirAccion((accion) => {
      const [prefijo, id] = accion.split(':')
      if (id === undefined) return
      if (prefijo === 'terminal-renombrar') {
        const session = groups.flatMap((g) => g.sessions).find((s) => s.id === id)
        if (session) {
          iniciarRenombre(id, session.name ?? '')
        }
      } else if (prefijo === 'terminal-duplicar') {
        const session = groups.flatMap((g) => g.sessions).find((s) => s.id === id)
        if (session) window.estacion.create({ cwd: session.liveCwd, command: null, cols: 80, rows: 24 })
      } else if (prefijo === 'terminal-matar') {
        const session = groups.flatMap((grupo) => grupo.sessions).find((candidate) => candidate.id === id)
        if (session !== undefined) onRequestKill(id)
      }
    })
  }, [groups, iniciarRenombre, onRequestKill])

  return (
    <aside
      className="sidebar"
      aria-label="Barra lateral"
      aria-hidden={oculta || undefined}
      inert={oculta ? true : undefined}
    >
      <div className="arrastre">
        <button
          className="btn-sidebar fi-boton-icono"
          title="Ocultar barra lateral (⌘B)"
          aria-label="Ocultar barra lateral"
          onClick={onAlternar}
        >
          <Icono nombre="panel-lateral" />
        </button>
      </div>
      <section className="sidebar-seccion sidebar-seccion-terminales" aria-label="Terminales">
        <div className="lista">
          {terminales.length === 0 && <p className="sidebar-vacio">No hay terminales abiertas.</p>}
          {terminales.map((session, indice) => {
            const proceso = nombreDeProceso?.(session) ?? null
            const nombre = nombreVisible(session, proceso, nombreDeCarpeta?.(session) ?? null)
            const ruta = shortenPath(session.liveCwd, home)
            const carpeta = session.liveCwd.split('/').at(-1)
            const atencion = estados?.find(({ id }) => id === session.id) ?? null
            const estado = session.alive ? textoDeAtencion(atencion) : textoDeSalida(session.exitCode)
            return (
              <div
                key={session.id}
                data-terminal-id={session.id}
                style={escalon(indice)}
                className={[
                  'sesion',
                  session.id === activeId ? 'activa' : visibles?.has(session.id) ? 'visible' : '',
                  session.alive ? '' : 'muerta',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                {editandoId === session.id ? (
                  <input
                    ref={renombreRef}
                    className="renombre"
                    aria-label={`Renombrar terminal ${nombre}`}
                    value={borrador}
                    onChange={(e) => setBorrador(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') confirmar(session.id)
                      if (e.key === 'Escape') {
                        cierreRef.current = 'cancelado'
                        setEditandoId(null)
                      }
                    }}
                    onBlur={() => {
                      if (cierreRef.current) {
                        cierreRef.current = null
                        return
                      }
                      confirmar(session.id)
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className="sesion-seleccionar"
                    aria-current={session.id === activeId ? 'page' : undefined}
                    onClick={() => seleccionarTerminal(session.id)}
                    onDoubleClick={() => iniciarRenombre(session.id, session.name ?? '')}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      window.estacion.menuFila(session.id)
                    }}
                  >
                    <span className="solo-lector">Estado: {session.alive ? (estado ?? 'activa') : 'finalizada'}.</span>
                    <span className="lineas" title={`${nombre}\n${ruta}`}>
                      <span className="nombre">{nombre}</span>
                      {/* La de un proceso la dice su proyecto; y no se repite el nombre. */}
                      {proceso === null && carpeta !== nombre && !nombre.endsWith(` · ${carpeta}`) && (
                        <span className="ruta">{ruta === '~' ? ruta : carpeta}</span>
                      )}
                    </span>
                    {/* «En curso» solo dice que hay un comando: no hace falta verlo. */}
                    {estado !== null && estado !== 'en curso' && (
                      // El lector de pantalla ya lo oyó al principio de la fila.
                      <span
                        className={estado === 'te necesita' ? 'tiempo principal' : 'tiempo'}
                        aria-hidden={session.alive || undefined}
                      >
                        {estado}
                      </span>
                    )}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      </section>
      <div
        className="sidebar-resize"
        role="slider"
        aria-label="Cambiar ancho de la barra lateral"
        aria-orientation="horizontal"
        aria-valuemin={ANCHO_MINIMO}
        aria-valuemax={ANCHO_MAXIMO}
        aria-valuenow={ancho}
        tabIndex={0}
        onMouseDown={onIniciarArrastreAncho}
        onDoubleClick={onRestaurarAncho}
        onKeyDown={(event) => {
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault()
            onAjustarAncho(event.key === 'ArrowLeft' ? -8 : 8)
            return
          }
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onRestaurarAncho()
          }
        }}
        title="Arrastra o usa las flechas para ajustar el ancho · doble clic para restaurar"
      />
    </aside>
  )
}
