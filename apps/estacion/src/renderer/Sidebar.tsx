import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, MouseEvent as EventoDeRaton } from 'react'
import type { ChatInfo, LegacyOrphanQuarantineSummary, SessionInfo } from '@estacion/protocol'
import { alRecibirAccion } from './acciones.js'
import type { SessionGroup } from './group-sessions.js'
import type { OrdenChats } from './agrupar-chats.js'
import { agruparChats } from './agrupar-chats.js'
import { textoDeAtencion, useEstadosAtencion } from './atencion-store.js'
import { nombreVisible, shortenPath } from './display-name.js'
import { ESTADO_CHAT_ACCESIBLE, textoDeSalida } from './estado-segmentos.js'
import { Icono } from './Icono.js'
import { ANCHO_MAXIMO, ANCHO_MINIMO } from './sidebar-ancho.js'
import { tiempoRelativo } from './tiempo-relativo.js'

interface Props {
  oculta: boolean
  groups: SessionGroup[]
  activeId: string | null
  home: string
  onSelect: (id: string) => void
  onNewChat: () => void
  /** Sección Chats, «Nuevo chat» y atajo de aprobaciones. */
  mostrarChats: boolean
  onRequestKill: (id: string) => void
  onRename: (id: string, name: string | null) => void
  chats: ChatInfo[]
  chatActivo: string | null
  ordenChats: OrdenChats
  onOrdenChats: (orden: OrdenChats) => void
  onSelectChat: (id: string) => void
  onBorrarChat: (id: string) => void
  onRenombrarChat: (id: string, name: string | null) => void
  onAlternar: () => void
  ancho: number
  onAjustarAncho: (delta: number) => void
  onIniciarArrastreAncho: (evento: EventoDeRaton) => void
  onRestaurarAncho: () => void
  legacyQuarantine: LegacyOrphanQuarantineSummary | null
  purgingLegacyQuarantine: boolean
  onPurgeLegacyQuarantine: () => void
  /** Terminales a la vista en algún panel; la del foco sigue siendo `activeId`. */
  visibles?: ReadonlySet<string>
  /** Nombre del proceso de proyecto de una terminal, para `nombreVisible`. El estado se lee de `atencion-store`. */
  nombreDeProceso?: (session: SessionInfo) => string | null
}

type FocoFila = { tipo: 'chat' | 'terminal'; id: string }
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
  onNewChat,
  mostrarChats,
  onRequestKill,
  onRename,
  chats,
  chatActivo,
  ordenChats,
  onOrdenChats,
  onSelectChat,
  onBorrarChat,
  onRenombrarChat,
  onAlternar,
  ancho,
  onAjustarAncho,
  onIniciarArrastreAncho,
  onRestaurarAncho,
  legacyQuarantine,
  purgingLegacyQuarantine,
  onPurgeLegacyQuarantine,
  visibles,
  nombreDeProceso,
}: Props) {
  const estados = useEstadosAtencion()
  const [editandoId, setEditandoId] = useState<string | null>(null)
  const [borrador, setBorrador] = useState('')
  const cierreRef = useRef<'confirmado' | 'cancelado' | null>(null)
  const renombreRef = useRef<HTMLInputElement>(null)
  const focoFilaRef = useRef<FocoFila | null>(null)
  const [chatsAbiertos, setChatsAbiertos] = useState(true)
  // Un solo intervalo para toda la lista, no uno por fila.
  const [ahora, setAhora] = useState(() => Date.now())

  const gruposChats = agruparChats(chats, ordenChats, ahora, home)
  const chatsOrdenados = gruposChats.flatMap((grupo) => grupo.chats)
  const terminales = groups.flatMap((grupo) => grupo.sessions)
  const pendientes = chatsOrdenados.filter((chat) => chat.estado === 'needs-approval')

  const selectorFila = ({ tipo, id }: FocoFila): string =>
    tipo === 'chat' ? `[data-chat-id="${id}"] .sesion-seleccionar` : `[data-terminal-id="${id}"] .sesion-seleccionar`

  const autocerrarSiCompacta = (): void => {
    if (typeof window.matchMedia === 'function' && window.matchMedia(CONSULTA_COMPACTA).matches) onAlternar()
  }

  const seleccionarChat = (id: string): void => {
    onSelectChat(id)
    autocerrarSiCompacta()
  }

  const seleccionarTerminal = (id: string): void => {
    onSelect(id)
    autocerrarSiCompacta()
  }

  const iniciarRenombre = useCallback((fila: FocoFila, valor: string): void => {
    focoFilaRef.current = fila
    cierreRef.current = null
    setEditandoId(fila.id)
    setBorrador(valor)
  }, [])

  useEffect(() => {
    if (editandoId !== null) renombreRef.current?.focus()
    else if (focoFilaRef.current !== null) {
      const fila = focoFilaRef.current
      focoFilaRef.current = null
      document.querySelector<HTMLElement>(selectorFila(fila))?.focus()
    }
  }, [editandoId])

  useEffect(() => {
    const id = setInterval(() => setAhora(Date.now()), 60_000)
    return () => clearInterval(id)
  }, [])

  const confirmar = (id: string, guardar: (id: string, name: string | null) => void) => {
    cierreRef.current = 'confirmado'
    // Vacío = descongelar: en terminales vuelve a mandar el título vivo; en
    // chats, vuelve al título derivado del primer prompt.
    guardar(id, borrador.trim() === '' ? null : borrador.trim())
    setEditandoId(null)
  }

  useEffect(() => {
    return alRecibirAccion((accion) => {
      const [prefijo, id] = accion.split(':')
      if (id === undefined || (prefijo?.startsWith('chat-') && !mostrarChats)) return
      if (prefijo === 'chat-renombrar') {
        const chat = chats.find((c) => c.id === id)
        if (chat) {
          setChatsAbiertos(true)
          iniciarRenombre({ tipo: 'chat', id }, chat.name ?? '')
        }
      } else if (prefijo === 'chat-borrar') {
        onBorrarChat(id)
      } else if (prefijo === 'terminal-renombrar') {
        const session = groups.flatMap((g) => g.sessions).find((s) => s.id === id)
        if (session) {
          iniciarRenombre({ tipo: 'terminal', id }, session.name ?? '')
        }
      } else if (prefijo === 'terminal-duplicar') {
        const session = groups.flatMap((g) => g.sessions).find((s) => s.id === id)
        if (session) window.estacion.create({ cwd: session.liveCwd, command: null, cols: 80, rows: 24 })
      } else if (prefijo === 'terminal-matar') {
        const session = groups.flatMap((grupo) => grupo.sessions).find((candidate) => candidate.id === id)
        if (session !== undefined) onRequestKill(id)
      }
    })
  }, [chats, groups, iniciarRenombre, mostrarChats, onBorrarChat, onRequestKill])

  return (
    <aside
      className="sidebar"
      aria-label="Chats y terminales"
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
      {mostrarChats && (
        <button
          className="accion-lateral nuevo-chat nuevo-chat-primario"
          onClick={() => {
            onNewChat()
            autocerrarSiCompacta()
          }}
        >
          <Icono nombre="mas" />
          <span>Nuevo chat</span>
          <kbd className="fi-kbd" aria-hidden="true">
            ⇧⌘T
          </kbd>
        </button>
      )}
      <section className="sidebar-seccion sidebar-seccion-terminales" aria-label="Terminales">
        <div className="lista">
          {terminales.length === 0 && <p className="sidebar-vacio">No hay terminales abiertas.</p>}
          {terminales.map((session, indice) => {
            const proceso = nombreDeProceso?.(session) ?? null
            const nombre = nombreVisible(session, proceso)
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
                      if (e.key === 'Enter') confirmar(session.id, onRename)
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
                      confirmar(session.id, onRename)
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className="sesion-seleccionar"
                    aria-current={session.id === activeId ? 'page' : undefined}
                    onClick={() => seleccionarTerminal(session.id)}
                    onDoubleClick={() => iniciarRenombre({ tipo: 'terminal', id: session.id }, session.name ?? '')}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      window.estacion.menuFila('terminal', session.id)
                    }}
                  >
                    <span className="solo-lector">Estado: {session.alive ? (estado ?? 'activa') : 'finalizada'}.</span>
                    <span className="lineas" title={`${nombre}\n${ruta}`}>
                      <span className="nombre">{nombre}</span>
                      {/* La de un proceso la dice su proyecto; y no se repite el nombre. */}
                      {proceso === null && carpeta !== nombre && (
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
      {mostrarChats && (
        <section className="sidebar-seccion" aria-labelledby="titulo-chats">
          <div className="seccion-cabecera">
            <button
              id="titulo-chats"
              className="seccion-toggle"
              aria-expanded={chatsAbiertos}
              aria-controls="contenido-chats"
              onClick={() => setChatsAbiertos((abierto) => !abierto)}
            >
              <Icono nombre="chevron-abajo" tam={12} className="chevron-seccion" />
              Chats
              <span className="contador" aria-label={`${chats.length} chats`}>
                {chats.length}
              </span>
            </button>
            <span className="cabecera-acciones">
              {pendientes.length > 0 && (
                <button
                  className="atajo-aprobaciones"
                  onClick={() => {
                    setChatsAbiertos(true)
                    seleccionarChat(pendientes[0]!.id)
                  }}
                >
                  Revisar <span aria-label={`${pendientes.length} pendientes`}>{pendientes.length}</span>
                </button>
              )}
              <button
                className="selector-orden"
                title="Cambiar el orden de los chats"
                onClick={() => onOrdenChats(ordenChats === 'recencia' ? 'proyecto' : 'recencia')}
              >
                {ordenChats === 'recencia' ? 'recientes' : 'proyecto'}
              </button>
            </span>
          </div>
          <div id="contenido-chats" className="lista lista-chats" hidden={!chatsAbiertos}>
            {gruposChats.length === 0 && <p className="sidebar-vacio">Todavía no hay chats.</p>}
            {gruposChats.map((grupo) => (
              <div key={grupo.key}>
                <h3 className="grupo">{grupo.label}</h3>
                {grupo.chats.map((chat) => (
                  <div
                    key={chat.id}
                    data-chat-id={chat.id}
                    style={escalon(chatsOrdenados.indexOf(chat))}
                    className={['sesion', chat.id === chatActivo ? 'activa' : ''].join(' ').trim()}
                  >
                    {editandoId === chat.id ? (
                      <input
                        ref={renombreRef}
                        className="renombre"
                        aria-label={`Renombrar chat ${chat.name ?? chat.titulo}`}
                        value={borrador}
                        onChange={(e) => setBorrador(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') confirmar(chat.id, onRenombrarChat)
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
                          confirmar(chat.id, onRenombrarChat)
                        }}
                        onClick={(e) => e.stopPropagation()}
                      />
                    ) : (
                      <button
                        type="button"
                        className={['sesion-seleccionar', chat.id === chatActivo ? 'activa' : ''].join(' ').trim()}
                        aria-current={chat.id === chatActivo ? 'page' : undefined}
                        onClick={() => seleccionarChat(chat.id)}
                        onDoubleClick={() => {
                          iniciarRenombre({ tipo: 'chat', id: chat.id }, chat.name ?? '')
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault()
                          window.estacion.menuFila('chat', chat.id)
                        }}
                      >
                        <span className="icono-fila" aria-hidden="true">
                          <Icono nombre="chat" />
                          <span className={`punto estado-${chat.estado}`} />
                        </span>
                        <span className="solo-lector">Estado: {ESTADO_CHAT_ACCESIBLE[chat.estado]}.</span>
                        <span
                          className="lineas"
                          title={`${chat.name ?? chat.titulo}\n${shortenPath(chat.sourceCwd, home)}${chat.worktree ? `\nRama: ${chat.worktree.branch}` : ''}`}
                        >
                          <span className="nombre">{chat.name ?? chat.titulo}</span>
                          <span className="ruta">
                            {shortenPath(chat.sourceCwd, home)}
                            {chat.worktree && <span className="rama-worktree"> · {chat.worktree.branch}</span>}
                          </span>
                        </span>
                        <span className="tiempo">{tiempoRelativo(chat.ultimaActividad, ahora)}</span>
                      </button>
                    )}
                    <button
                      className="cerrar fi-boton-icono"
                      title="Borrar el chat"
                      aria-label={`Borrar el chat ${chat.name ?? chat.titulo}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        onBorrarChat(chat.id)
                      }}
                    >
                      <Icono nombre="cerrar" tam={12} />
                    </button>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </section>
      )}
      {legacyQuarantine !== null && legacyQuarantine.orphanRecords > 0 && (
        <section className="privacidad-legacy" aria-labelledby="titulo-privacidad-legacy">
          <strong id="titulo-privacidad-legacy">Datos legacy recuperables</strong>
          <span>
            {legacyQuarantine.orphanRecords.toLocaleString('es-CO')} fragmentos sin chat visible ·{' '}
            {legacyQuarantine.orphanBytes < 1024
              ? `${legacyQuarantine.orphanBytes.toLocaleString('es-CO')} B`
              : `${(legacyQuarantine.orphanBytes / 1024).toLocaleString('es-CO', { maximumFractionDigits: 1 })} KiB`}
          </span>
          <button
            type="button"
            className="fi-boton"
            disabled={purgingLegacyQuarantine}
            onClick={onPurgeLegacyQuarantine}
          >
            {purgingLegacyQuarantine ? 'Purgando…' : 'Purgar datos recuperables'}
          </button>
        </section>
      )}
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
