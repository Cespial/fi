import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  ChatEvent,
  ChatInfo,
  ExecutionProfile,
  LegacyOrphanQuarantineSummary,
  RuntimeDescriptor,
  RuntimeProbe,
  SessionInfo,
  TrackedChangesConsent,
  WorktreeSourceInspection,
} from '@estacion/protocol'
import { CONFIG_POR_DEFECTO, type AgenteConfig, type Config } from '../shared/config-tipos.js'
import { leerErrorEstacion, mensajeErrorEstacion } from '../shared/ipc-seguro.js'
import { alRecibirAccion, emitirAccion } from './acciones.js'
import { accionesDeProyectos, sesionesDeSoloLectura } from './acciones-proyectos.js'
import { acumularLoteAcotado, ChatEventBatcher, prependHistoryPage } from './acumular.js'
import { comandoDeAgente, lanzamientoEnCurso } from './agentes.js'
import { agruparChats } from './agrupar-chats.js'
import { resumenAtencion, siguienteQueNecesita, textoDeAtencion } from './atencion-store.js'
import type { OrdenChats } from './agrupar-chats.js'
import { escucharAtajos } from './atajos-teclado.js'
import { BarraEstado } from './BarraEstado.js'
import {
  alCambiarBloques,
  anotarIntacta,
  conservarBloques,
  leerBloques,
  useEstadoBloques,
  useIntacta,
} from './bloques-store.js'
import { CabeceraPanel } from './CabeceraPanel.js'
import { construirComandos } from './comandos.js'
import { segmentosDeEstado } from './estado-segmentos.js'
import { EstadoVacio } from './EstadoVacio.js'
import { DictadoConservadoDialog, FranjaDictado } from './FranjaDictado.js'
import { PaletaComandos, type Destino, type ModoPaleta } from './PaletaComandos.js'
import { bucleTerminado, nombreDeProceso, refDeBucle } from './proyectos.js'
import { PanelesView } from './PanelesView.js'
import { useLanzamientos } from './lanzamientos.js'
import { esAccionDeFuente, tamanoTrasAccion } from './fuente.js'
import { groupSessions } from './group-sessions.js'
import { esperarTerminal, noHabraTerminal, vigilarTeclas } from './guardia-teclas.js'
import {
  applyHistoryPage,
  beginHistoryLoad,
  finishHistoryLoad,
  historyWindowForTranscript,
  type HistoryWindow,
} from './history-window.js'
import { configuracionRuntimeDisponible } from './runtime-disponibilidad.js'
import { ANCHO_POR_DEFECTO, anchoTrasArrastre } from './sidebar-ancho.js'
import type { CSSProperties, MouseEvent as EventoDeRaton } from 'react'
import { nombreVisible, shortenPath } from './display-name.js'
import { ChatView } from './ChatView.js'
import { Composer } from './Composer.js'
import { Sidebar } from './Sidebar.js'
import { enfocarTerminal, tecladoEnTerminal, useConservarTeclado } from './teclado-terminal.js'
import { TerminarActualizacionDialog } from './TerminarActualizacionDialog.js'
import { TerminarTerminalDialog, type TerminalObjetivo } from './TerminarTerminalDialog.js'
import { evacuarTranscript } from './transcript-cache.js'
import { WorktreeDiffDialog, type WorktreeDiffDialogState } from './WorktreeDiffDialog.js'
import { MAX_HOJAS, type EjePanel } from './paneles.js'
import { conOrigen } from './reabiertas.js'
import { copiarSalida, type SalidaPedida } from './salida-terminal.js'
import { hayAlgoCorriendo, useActualizacion } from './useActualizacion.js'
import { useAvisoDeBarra } from './useAvisoDeBarra.js'
import { useDictado } from './useDictado.js'
import { useEspacio } from './useEspacio.js'
import { patchVisible } from './patch-visible.js'
import { useAtencionDeTerminales } from './useAtencionDeTerminales.js'
import { usePaneles, type TerminalPedida } from './usePaneles.js'
import { useRamaGit } from './useRamaGit.js'
import { useRutinas } from './useRutinas.js'

/** Un chat o un borrador ocupan el lienzo entero, por delante de las terminales. `null` = se ven ellas. */
type Delante = { tipo: 'chat'; id: string } | { tipo: 'borrador' } | null
/** Lo que el panel central está mostrando: lo de delante o la terminal del panel con foco. */
type Seleccion = { tipo: 'terminal'; id: string } | Delante
type EstadoInspeccionWorktree =
  | { estado: 'idle' }
  | { estado: 'loading'; cwd: string }
  | { estado: 'ready'; cwd: string; inspeccion: WorktreeSourceInspection }
  | { estado: 'error'; cwd: string; mensaje: string; codigo: string | null }
  | { estado: 'initialized-empty'; cwd: string; mensaje: string; inicializadoPorEstacion: boolean }
const RUNTIME_POR_DEFECTO = 'claude-agent-sdk'
const EMPTY_TRANSCRIPT: ChatEvent[] = []

/** La de más arriba en la barra lateral, que es la de ⌘1. */
function primeraTerminalViva(sesiones: SessionInfo[], home: string): string | null {
  const ordenadas = groupSessions(sesiones, home).flatMap((grupo) => grupo.sessions)
  return ordenadas.find((sesion) => sesion.alive)?.id ?? null
}

/** Seguidos en una línea, el punto final sobra. */
const avisosDeConfig = (config: Config | null) => (config?.avisos ?? []).map((aviso) => aviso.replace(/\.$/, ''))

const NINGUNA: readonly string[] = []

export function App() {
  const home = window.estacion.home
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [delante, setDelante] = useState<Delante>(null)
  const lienzoRef = useRef<HTMLDivElement>(null)
  const paneles = usePaneles(sessions, lienzoRef)
  const dePaneles = paneles.acciones
  const visibles = delante === null ? paneles.enPantalla : NINGUNA
  const estados = useAtencionDeTerminales(visibles)
  const [status, setStatus] = useState<'connected' | 'disconnected'>('connected')
  // Un contador, no solo el estado, distingue dos conexiones sucesivas aunque
  // React agrupe un `disconnected -> connected` muy rápido en un solo render.
  const [connectionEpoch, setConnectionEpoch] = useState(0)
  const [fontSize, setFontSize] = useState(CONFIG_POR_DEFECTO.fontSize)
  const [config, setConfig] = useState<Config | null>(null)
  const chatPropio = config?.chatPropio ?? CONFIG_POR_DEFECTO.chatPropio
  const agentes = config?.agentes ?? CONFIG_POR_DEFECTO.agentes
  const proyectos = config?.proyectos ?? CONFIG_POR_DEFECTO.proyectos
  const chatPropioRef = useRef(chatPropio)
  const sesionesRef = useRef<SessionInfo[]>([])
  const [sinTerminales, setSinTerminales] = useState(false)
  const [paleta, setPaleta] = useState<ModoPaleta | null>(null)
  const [lanzamientos, setLanzamientos] = useLanzamientos(sessions)
  const conocidas = useRef<Set<string> | null>(null)
  const recienConectado = useRef(true)
  const conocidosChats = useRef<Set<string> | null>(null)
  const [chats, setChats] = useState<ChatInfo[]>([])
  const [draftCwd, setDraftCwd] = useState(window.estacion.home)
  const [draftRuntimeId, setDraftRuntimeId] = useState(RUNTIME_POR_DEFECTO)
  const [draftProfile, setDraftProfile] = useState<ExecutionProfile>('managed-safe')
  const [inspeccionWorktree, setInspeccionWorktree] = useState<EstadoInspeccionWorktree>({ estado: 'idle' })
  const [incluirCambiosTracked, setIncluirCambiosTracked] = useState(false)
  const [inicializandoGit, setInicializandoGit] = useState(false)
  const inicializandoGitRef = useRef(false)
  const [reintentoInspeccion, setReintentoInspeccion] = useState(0)
  const [dialogoDiff, setDialogoDiff] = useState<WorktreeDiffDialogState | null>(null)
  const [runtimes, setRuntimes] = useState<RuntimeDescriptor[]>([])
  const [runtimeProbes, setRuntimeProbes] = useState<RuntimeProbe[]>([])
  const [runtimeProbeContext, setRuntimeProbeContext] = useState<{
    runtimeId: string
    profile: ExecutionProfile
  } | null>(null)
  const [runtimeProbeRetry, setRuntimeProbeRetry] = useState(0)
  const { aviso, avisarEnBarra, fallar } = useAvisoDeBarra()
  const alCopiarSalida = useCallback(
    (salida: SalidaPedida) => void copiarSalida(salida, avisarEnBarra, fallar),
    [avisarEnBarra, fallar],
  )
  const actualizacion = useActualizacion(avisarEnBarra)
  const [legacyQuarantine, setLegacyQuarantine] = useState<LegacyOrphanQuarantineSummary | null>(null)
  const [purgingLegacyQuarantine, setPurgingLegacyQuarantine] = useState(false)
  const [enfocarBorrador, setEnfocarBorrador] = useState(true)
  const [terminalObjetivo, setTerminalObjetivo] = useState<TerminalObjetivo | null>(null)
  const [terminandoTerminal, setTerminandoTerminal] = useState(false)
  const [errorTerminarTerminal, setErrorTerminarTerminal] = useState<string | null>(null)
  const focoTrasBorrarChat = useRef<string | null>(null)
  const [transcripts, setTranscripts] = useState<Record<string, ChatEvent[]>>({})
  const lastSeq = useRef<Map<string, number>>(new Map())
  const [historyWindows, setHistoryWindows] = useState<Record<string, HistoryWindow>>({})
  const historyWindowsRef = useRef<Record<string, HistoryWindow>>({})
  const activeChatRef = useRef<string | null>(null)
  const resyncingChat = useRef<string | null>(null)
  const [eventBatcher] = useState(
    () =>
      new ChatEventBatcher(
        (batch) => {
          setTranscripts((current) => {
            let next = current
            for (const [id, events] of batch) {
              if (activeChatRef.current !== id) continue
              const previous = next[id] ?? []
              const bounded = acumularLoteAcotado(previous, events)
              if (bounded === previous) continue
              if (next === current) next = { ...current }
              next[id] = bounded
            }
            return next
          })
        },
        (flush) => window.requestAnimationFrame(flush),
      ),
  )
  const [ahora, setAhora] = useState(0)
  const [ordenChats, setOrdenChats] = useState<OrdenChats>(
    () => (localStorage.getItem('estacion.ordenChats') as OrdenChats | null) ?? 'recencia',
  )
  const estadosPrevios = useRef<Map<string, string>>(new Map())

  const updateHistoryWindow = useCallback(
    (id: string, update: HistoryWindow | null | ((current: HistoryWindow | undefined) => HistoryWindow | null)) => {
      setHistoryWindows((current) => {
        const value = typeof update === 'function' ? update(current[id]) : update
        const next = { ...current }
        if (value === null) delete next[id]
        else next[id] = value
        historyWindowsRef.current = next
        return next
      })
    },
    [],
  )

  // Persistido: la app reabre la sidebar como se cerró. La primera vez, oculta.
  const [ocultaSidebar, setOcultaSidebar] = useState<boolean>(
    () => localStorage.getItem('estacion.sidebarOculta') !== '0',
  )
  const layoutRef = useRef<HTMLDivElement>(null)
  useConservarTeclado(layoutRef)
  const focoSidebarPendiente = useRef<'mostrar' | 'ocultar' | null>(null)
  /** Al botón que queda a la vista, salvo que se esté escribiendo en la terminal. */
  const llevarFocoAlBoton = (boton: 'mostrar' | 'ocultar') => {
    if (!tecladoEnTerminal()) focoSidebarPendiente.current = boton
  }

  useEffect(() => {
    localStorage.setItem('estacion.sidebarOculta', ocultaSidebar ? '1' : '0')
  }, [ocultaSidebar])

  useEffect(() => {
    const id = focoTrasBorrarChat.current
    if (id === null || chats.some((chat) => chat.id === id)) return
    focoTrasBorrarChat.current = null
    const seleccionado = layoutRef.current?.querySelector<HTMLButtonElement>(
      '.lista-chats .sesion-seleccionar[aria-current="page"]',
    )
    const destino = seleccionado ?? layoutRef.current?.querySelector<HTMLButtonElement>('.nuevo-chat')
    destino?.focus()
  }, [chats])

  useEffect(() => {
    const destino = focoSidebarPendiente.current
    if (destino === null) return
    if ((destino === 'mostrar') !== ocultaSidebar) return
    focoSidebarPendiente.current = null
    const selector = ocultaSidebar ? '.franja-arrastre .btn-sidebar' : '.sidebar .btn-sidebar'
    layoutRef.current?.querySelector<HTMLButtonElement>(selector)?.focus()
  }, [ocultaSidebar])

  useEffect(() => () => eventBatcher.dispose(), [eventBatcher])

  const [anchoSidebar, setAnchoSidebar] = useState<number>(() => {
    const guardado = Number(localStorage.getItem('estacion.sidebarAncho'))
    if (!Number.isFinite(guardado) || guardado <= 0) return ANCHO_POR_DEFECTO
    // Acota por si el valor guardado quedó fuera de rango (p. ej. una versión
    // futura que cambie los topes): sin esto, la sidebar abriría fuera de
    // [ANCHO_MINIMO, ANCHO_MAXIMO] hasta el próximo arrastre.
    return anchoTrasArrastre(0, guardado)
  })

  useEffect(() => {
    localStorage.setItem('estacion.sidebarAncho', String(anchoSidebar))
  }, [anchoSidebar])

  // El ancho de la sidebar se anima con CSS. Si se despachara el
  // resize al cambiar el estado, la rejilla del terminal se recalcularía a
  // mitad de la animación, con la caja todavía cambiando de tamaño. Se
  // despacha cuando la transición de `grid-template-columns` TERMINA — así
  // xterm mide el ancho final, no uno intermedio. La Tarea 3 reutiliza este
  // mismo oyente para el restaurar-por-doble-clic.
  useEffect(() => {
    const el = layoutRef.current
    if (!el) return
    const onFin = (evento: TransitionEvent) => {
      if (evento.propertyName === 'grid-template-columns') window.dispatchEvent(new Event('resize'))
    }
    el.addEventListener('transitionend', onFin)
    return () => el.removeEventListener('transitionend', onFin)
  }, [])

  const activeId = delante === null ? paneles.conFoco : null
  const seleccion: Seleccion = activeId === null ? delante : { tipo: 'terminal', id: activeId }
  const chatActivo = delante?.tipo === 'chat' ? delante.id : null
  useLayoutEffect(() => {
    activeChatRef.current = chatActivo
  }, [chatActivo])
  const { espacio, reabiertas } = useEspacio({
    sesiones: sessions,
    home,
    estados,
    agentes,
    lanzamientos,
    disposicion: paneles.disposicion,
    montadas: paneles.montadas,
    alLanzar: (id, nuevo) => setLanzamientos((actuales) => new Map(actuales).set(id, nuevo)),
    alReabrir: ({ reabiertas, disposicion, mensaje }) => {
      setSinTerminales(reabiertas.length === 0)
      if (reabiertas.length === 0) return
      dePaneles.cambiar(() => disposicion)
      // La que se veía pudo no reabrirse.
      dePaneles.mostrarSiVacio(reabiertas[0]!)
      avisarEnBarra(mensaje)
    },
  })
  const siguienteAtencion = estados === null ? null : siguienteQueNecesita(estados, activeId)
  const sesionActiva = sessions.find((s) => s.id === activeId)
  const infoChatActivo = chats.find((chat) => chat.id === chatActivo)
  const bloques = useEstadoBloques(activeId)
  const intacta = useIntacta(activeId)
  const lanzamiento =
    sesionActiva === undefined
      ? null
      : lanzamientoEnCurso(sesionActiva.command, agentes, lanzamientos.get(sesionActiva.id), bloques?.cerrados ?? 0)
  const enPrompt = bloques?.hayMarcas
    ? bloques.enPrompt
    : // El shim pone el título justo antes de pintar cada prompt: con él, el shell ya llegó.
      intacta && sesionActiva !== undefined && sesionActiva.title !== ''
  const rama = useRamaGit(
    sesionActiva?.liveCwd ?? null,
    `${bloques?.cerrados ?? 0}·${estados?.find(({ id }) => id === activeId)?.seq ?? 0}`,
    sesionActiva?.alive === true && !enPrompt,
  )
  const soloLectura = useMemo(
    () =>
      sesionesDeSoloLectura({
        // Hasta su Enter, una reabierta admite teclas: si no, no habría cómo arrancarla.
        sesiones: sessions.map((s) => (reabiertas.get(s.id)?.fase === 'enviada' ? conOrigen(s, reabiertas) : s)),
        proyectos,
        home,
        agentes,
      }),
    [agentes, home, proyectos, reabiertas, sessions],
  )
  // Con un lanzamiento pendiente la terminal aún dice «en el prompt», y lo escrito caería dentro de la CLI.
  const puedeEscribirse =
    status === 'connected' &&
    sesionActiva?.alive === true &&
    enPrompt &&
    lanzamiento === null &&
    !soloLectura.has(sesionActiva.id)
  const { dictando, conservado, olvidarConservado, dictar } = useDictado({
    terminal: status === 'connected' && sesionActiva?.alive === true ? sesionActiva.id : null,
    rama,
    admite: (id) => status === 'connected' && sessions.some((s) => s.id === id && s.alive) && !soloLectura.has(id),
    alEscribir: espacio.tocar,
    avisarEnBarra,
    fallar,
  })
  const procesoDe = useCallback(
    (sesion: SessionInfo) => nombreDeProceso(conOrigen(sesion, reabiertas), proyectos, home, agentes),
    [agentes, home, proyectos, reabiertas],
  )
  const nombreDe = useCallback((sesion: SessionInfo) => nombreVisible(sesion, procesoDe(sesion)), [procesoDe])
  const draftRuntime = runtimes.find((runtime) => runtime.runtimeId === draftRuntimeId)
  const draftProbe =
    runtimeProbeContext?.runtimeId === draftRuntimeId && runtimeProbeContext.profile === draftProfile
      ? runtimeProbes.find((probe) => probe.runtimeId === draftRuntimeId)
      : undefined
  const managedSafeDisponible =
    draftRuntime?.capabilities.nativeSandbox === true && draftRuntime.capabilities.perToolApprovalGuaranteed === true
  const inspeccionActual: EstadoInspeccionWorktree =
    draftProfile !== 'managed-safe' || !managedSafeDisponible
      ? { estado: 'idle' }
      : inspeccionWorktree.estado !== 'idle' && inspeccionWorktree.cwd === draftCwd
        ? inspeccionWorktree
        : { estado: 'loading', cwd: draftCwd }
  const worktreeDraftValido =
    draftProfile !== 'managed-safe' ||
    (inspeccionActual.estado === 'ready' &&
      (!incluirCambiosTracked || inspeccionActual.inspeccion.trackedRevision !== null))
  const configuracionDraftValida =
    configuracionRuntimeDisponible(draftRuntime, draftProbe, draftProfile) && worktreeDraftValido

  useEffect(() => {
    if (status !== 'connected' || typeof window.estacion.legacyQuarantineSummary !== 'function') return
    let cancelled = false
    void window.estacion
      .legacyQuarantineSummary()
      .then((summary) => {
        if (!cancelled) setLegacyQuarantine(summary)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        const { code } = leerErrorEstacion(error)
        if (code !== 'UNSUPPORTED_CAPABILITY' && code !== 'CLIENT_DISCONNECTED') fallar('Privacidad local', error)
      })
    return () => {
      cancelled = true
    }
  }, [connectionEpoch, fallar, status])

  const purgeLegacyQuarantine = useCallback(async () => {
    if (legacyQuarantine === null || legacyQuarantine.orphanRecords === 0 || purgingLegacyQuarantine) return
    const confirmed = window.confirm(
      `¿Purgar ${legacyQuarantine.orphanRecords.toLocaleString('es-CO')} fragmentos legacy recuperables?\n\n` +
        'No están ligados a un chat visible. fi eliminará físicamente su contenido local de cuarentena; esta acción no se puede deshacer.',
    )
    if (!confirmed) return
    setPurgingLegacyQuarantine(true)
    try {
      const summary = await window.estacion.legacyQuarantinePurge()
      setLegacyQuarantine(summary)
      avisarEnBarra('Los datos legacy recuperables se purgaron físicamente del almacenamiento local.')
    } catch (error) {
      fallar('Purgar datos legacy recuperables', error)
    } finally {
      setPurgingLegacyQuarantine(false)
    }
  }, [avisarEnBarra, fallar, legacyQuarantine, purgingLegacyQuarantine])

  useEffect(() => {
    if (!chatPropio || draftProfile !== 'managed-safe' || !managedSafeDisponible || status !== 'connected') return

    let cancelled = false
    const cwd = draftCwd
    void window.estacion
      .worktreeSourceInspect(cwd)
      .then((inspeccion) => {
        if (!cancelled) setInspeccionWorktree({ estado: 'ready', cwd, inspeccion })
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          const { code, message } = leerErrorEstacion(error)
          setInspeccionWorktree(
            code === 'WORKTREE_EMPTY_REPOSITORY'
              ? { estado: 'initialized-empty', cwd, mensaje: message, inicializadoPorEstacion: false }
              : { estado: 'error', cwd, mensaje: message, codigo: code },
          )
        }
      })
    return () => {
      cancelled = true
    }
  }, [chatPropio, draftCwd, draftProfile, managedSafeDisponible, reintentoInspeccion, status])

  const inicializarFuenteGit = useCallback(async () => {
    if (inicializandoGitRef.current || status !== 'connected') return
    inicializandoGitRef.current = true
    setInicializandoGit(true)
    try {
      const result = await window.estacion.worktreeSourceInit(draftCwd)
      setIncluirCambiosTracked(false)
      if (result.ok) {
        setInspeccionWorktree({ estado: 'ready', cwd: draftCwd, inspeccion: result.inspection })
      } else if (result.error.code === 'WORKTREE_EMPTY_REPOSITORY') {
        setInspeccionWorktree({
          estado: 'initialized-empty',
          cwd: draftCwd,
          mensaje: result.error.message,
          inicializadoPorEstacion: true,
        })
      } else {
        setInspeccionWorktree({
          estado: 'error',
          cwd: draftCwd,
          mensaje: result.error.message,
          codigo: result.error.code,
        })
      }
    } catch (error) {
      const { code, message } = leerErrorEstacion(error)
      setInspeccionWorktree({ estado: 'error', cwd: draftCwd, mensaje: message, codigo: code })
    } finally {
      inicializandoGitRef.current = false
      setInicializandoGit(false)
    }
  }, [draftCwd, status])

  useEffect(() => {
    const actualizar = () => setAhora(Date.now())
    actualizar()
    const id = window.setInterval(actualizar, 60_000)
    return () => window.clearInterval(id)
  }, [])

  const groups = useMemo(() => groupSessions(sessions, home), [sessions, home])
  /** Orden de arriba abajo tal como se ve: primero las terminales, luego los chats. */
  const ordenVisual = useMemo<Array<{ tipo: 'chat' | 'terminal'; id: string }>>(
    () => [
      ...groups.flatMap((g) => g.sessions.map((s) => ({ tipo: 'terminal' as const, id: s.id }))),
      ...(chatPropio ? agruparChats(chats, ordenChats, ahora, home) : []).flatMap((g) =>
        g.chats.map((c) => ({ tipo: 'chat' as const, id: c.id })),
      ),
    ],
    [chatPropio, chats, ordenChats, ahora, home, groups],
  )

  /** Pide una terminal y le guarda sitio; con `eje`, en un panel nuevo. `false`: no cabe. */
  const crear = useCallback(
    (terminal: TerminalPedida & { arranque?: string; prefill?: string }, eje: EjePanel | null = null): boolean => {
      if (!dePaneles.esperar(terminal, eje)) return false
      esperarTerminal()
      espacio.alCrear(terminal.cwd)
      window.estacion.create({ ...terminal, cols: 80, rows: 24 })
      return true
    },
    [dePaneles, espacio],
  )
  const abrirTerminal = useCallback(
    (command: string | null, eje: EjePanel | null = null, prefill?: string): boolean => {
      // Desconectado, #send tiraría la trama sin decir nada; mejor no fingir.
      if (status !== 'connected') return false
      const activa = sessions.find((s) => s.id === activeId)
      return crear({ cwd: activa?.liveCwd ?? home, command, ...(prefill !== undefined && { prefill }) }, eje)
    },
    [activeId, crear, home, sessions, status],
  )
  /** El último comando de la terminal con foco, escrito y sin enviar en un panel a su derecha. */
  const repetirAlLado = useCallback(async () => {
    if (activeId === null || status !== 'connected') return
    esperarTerminal()
    try {
      const comando = await window.estacion.ultimoComando(activeId)
      if (comando === null) {
        noHabraTerminal()
        avisarEnBarra('no hay ningún comando que repetir')
      }
      // Sin sitio al lado, en el panel con foco.
      else if (!abrirTerminal(null, 'fila', comando)) abrirTerminal(null, null, comando)
    } catch (error) {
      noHabraTerminal()
      fallar('Repetir al lado', error)
    }
  }, [abrirTerminal, activeId, avisarEnBarra, fallar, status])
  const crearSesion = useCallback(() => void abrirTerminal(null), [abrirTerminal])

  const abrirAgente = (agente: AgenteConfig, modelo: string | null, destino: Destino) => {
    const command = comandoDeAgente(agente, modelo)
    // Sin sitio al lado, en el panel con foco.
    if (destino === 'foco' || !abrirTerminal(command, 'fila')) abrirTerminal(command)
  }

  // Cada comando que termina en la terminal activa: retira el lanzamiento de fi
  // y, si el shell no encontró la CLI, lo dice.
  useEffect(() => {
    if (activeId === null) return
    let vistos = leerBloques(activeId)?.cerrados ?? 0
    return alCambiarBloques(() => {
      const estado = leerBloques(activeId)
      if (estado === null || estado.cerrados <= vistos) return
      const command = sesionesRef.current.find((s) => s.id === activeId)?.command ?? null
      const terminado = lanzamientoEnCurso(command, agentes, lanzamientos.get(activeId), vistos)
      vistos = estado.cerrados
      if (terminado === null) return
      if (estado.ultimo?.exit === 127) {
        fallar(terminado.agente.comando, 'no instalado')
      }
      setLanzamientos((actuales) => {
        const quedan = new Map(actuales)
        quedan.delete(activeId)
        return quedan
      })
    })
  }, [activeId, agentes, fallar, lanzamientos, setLanzamientos])

  const crearChat = useCallback(() => {
    if (!chatPropio || status !== 'connected') return
    const activo = chats.find((c) => c.id === chatActivo)
    setDraftCwd(activo?.sourceCwd ?? sessions.find((s) => s.id === activeId)?.liveCwd ?? home)
    setDraftRuntimeId(RUNTIME_POR_DEFECTO)
    setDraftProfile('managed-safe')
    setIncluirCambiosTracked(false)
    setEnfocarBorrador(true)
    setDelante({ tipo: 'borrador' })
  }, [activeId, chatActivo, chatPropio, chats, home, sessions, status])

  const solicitarTerminarTerminal = useCallback(
    (id: string) => {
      const terminal = sessions.find((candidate) => candidate.id === id)
      if (terminal === undefined) {
        fallar('Terminal', 'ya no existe')
        return
      }
      if (!terminal.alive) {
        void Promise.resolve(window.estacion.kill(id))
          .then(() => espacio.alCerrar(id))
          .catch((error: unknown) => {
            fallar('Cerrar terminal finalizada', error)
          })
        return
      }
      setErrorTerminarTerminal(null)
      setTerminalObjetivo({ id, name: nombreDe(terminal) })
    },
    [espacio, fallar, nombreDe, sessions],
  )

  const confirmarTerminarTerminal = useCallback(async () => {
    if (terminalObjetivo === null || terminandoTerminal) return
    setTerminandoTerminal(true)
    setErrorTerminarTerminal(null)
    try {
      await window.estacion.kill(terminalObjetivo.id)
      espacio.alCerrar(terminalObjetivo.id)
      setTerminalObjetivo(null)
    } catch (error) {
      setErrorTerminarTerminal(mensajeErrorEstacion(error))
    } finally {
      setTerminandoTerminal(false)
    }
  }, [espacio, terminalObjetivo, terminandoTerminal])

  // Al quitarse el diálogo el foco se queda en ninguna parte.
  useEffect(() => (terminalObjetivo === null ? undefined : enfocarTerminal), [terminalObjetivo])

  const borrarChat = useCallback(
    (id: string) => {
      const chat = chats.find((candidate) => candidate.id === id)
      if (!chat) return
      const confirmed = window.confirm(
        `¿Borrar “${chat.name ?? chat.titulo}”?\n\n` +
          'fi eliminará su transcript y auditoría locales. El código, la rama y el worktree se conservarán. ' +
          'Claude o Codex también pueden conservar historial propio; esta acción no lo elimina.',
      )
      if (confirmed) {
        const active = document.activeElement
        if (
          chatActivo === id ||
          (active instanceof HTMLElement && active.closest('[data-chat-id]')?.getAttribute('data-chat-id') === id)
        ) {
          focoTrasBorrarChat.current = id
          setEnfocarBorrador(false)
        }
        void window.estacion.chatBorrar(id).catch((error: unknown) => {
          if (focoTrasBorrarChat.current === id) focoTrasBorrarChat.current = null
          fallar('Borrar chat', error)
        })
      }
    },
    [chatActivo, chats, fallar],
  )

  const iniciarArrastreAncho = (evento: EventoDeRaton) => {
    evento.preventDefault()
    const inicioX = evento.clientX
    const inicioAncho = anchoSidebar
    // Sin esto, cada micro-cambio de ancho quedaría sujeto a la
    // transición de `.layout` y el arrastre se sentiría con retraso de goma.
    layoutRef.current?.classList.add('arrastrando-ancho')
    // Bare MouseEvent aquí SÍ es el nativo del DOM (no el importado arriba):
    // este listener se registra con `addEventListener`, no como prop JSX.
    const onMove = (e: MouseEvent) => {
      setAnchoSidebar(anchoTrasArrastre(inicioAncho, e.clientX - inicioX))
      // Con la transición desactivada, `transitionend` nunca dispara durante
      // el arrastre: aquí es donde el resize se despacha, fotograma a
      // fotograma (TerminalView ya lo throttlea con rAF).
      window.dispatchEvent(new Event('resize'))
    }
    const onUp = () => {
      layoutRef.current?.classList.remove('arrastrando-ancho')
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const restaurarAnchoSidebar = () => setAnchoSidebar(ANCHO_POR_DEFECTO)

  const seleccionarChat = useCallback((id: string) => {
    setDelante({ tipo: 'chat', id })
  }, [])
  const seleccionarTerminal = useCallback(
    (id: string) => {
      setDelante(null)
      dePaneles.mostrar(id)
      // Si ya era la del foco nada cambia, y nadie más le devolvería el teclado.
      if (id === activeId) enfocarTerminal()
    },
    [activeId, dePaneles],
  )

  const cargarHistorialAnterior = useCallback(
    async (id: string): Promise<boolean> => {
      const snapshot = historyWindowsRef.current[id]
      const loading = beginHistoryLoad(snapshot)
      if (loading === null) return false
      const requestedBeforeSeq = loading.firstSeq
      updateHistoryWindow(id, loading)
      try {
        const page = await window.estacion.chatHistoryBefore(id, requestedBeforeSeq)
        const current = historyWindowsRef.current[id]
        if (activeChatRef.current !== id || current === undefined || current.firstSeq !== requestedBeforeSeq)
          return false
        const applied = applyHistoryPage(current, requestedBeforeSeq, page)
        updateHistoryWindow(id, applied.state)
        return applied.accepted
      } catch (error) {
        updateHistoryWindow(id, finishHistoryLoad)
        fallar('Cargar historial', error)
        return false
      }
    },
    [fallar, updateHistoryWindow],
  )

  const revisarWorktree = useCallback(async (id: string) => {
    setDialogoDiff({ chatId: id, estado: 'loading' })
    try {
      const revision = await window.estacion.worktreeDiff(id)
      setDialogoDiff((actual) => (actual?.chatId === id ? { chatId: id, estado: 'ready', revision } : actual))
    } catch (error) {
      const mensaje = mensajeErrorEstacion(error)
      setDialogoDiff((actual) => (actual?.chatId === id ? { chatId: id, estado: 'error', mensaje } : actual))
    }
  }, [])

  useEffect(() => {
    const offSessions = window.estacion.onSessions((next) => {
      setSessions(next)
      sesionesRef.current = next
      conservarBloques(new Set(next.map((s) => s.id)))
      // La primera lista es línea base; después, una sesión desconocida es una
      // recién creada (⌘T, ⌘J) y pasa al frente.
      const previas = conocidas.current
      conocidas.current = new Set(next.map((s) => s.id))
      const nuevas = previas === null ? [] : next.filter((s) => !previas.has(s.id))
      // Sin comando propio y recién abierta: nadie le ha enviado nada todavía.
      for (const s of nuevas) if (s.command === null) anotarIntacta(s.id)
      const reabriendo = recienConectado.current ? espacio.alConectar(next, previas !== null) : espacio.reabriendo()
      recienConectado.current = false
      const primera = primeraTerminalViva(next, home)
      // fi arranca en un prompt. Una sola vez: cerrar la última terminal
      // después es decisión del usuario.
      if (previas === null && primera === null && !reabriendo) {
        window.estacion.create({ cwd: home, command: null, cols: 80, rows: 24, encabezado: true })
      }
      setSinTerminales(previas !== null && next.length === 0 && !reabriendo)
      if (previas === null) {
        dePaneles.restaurar(conocidas.current)
        dePaneles.mostrarSiVacio(primera)
      } else dePaneles.conservar(conocidas.current, primera ?? next[0]?.id ?? null)
      // Una terminal recién creada se lleva el foco.
      for (const nueva of nuevas) {
        // Las que se reabren esperan a estar todas: van a los paneles que tenían.
        if (espacio.alLlegar(nueva)) continue
        dePaneles.colocarNueva(nueva)
        setDelante(null)
      }
    })
    // Volver a pedir la lista al reconectar no es redundante: el demonio que
    // responde puede no ser el que se cayó, y sin esta petición el panel se
    // queda enseñando las sesiones del muerto, con su punto de vivas incluido.
    const offStatus = window.estacion.onStatus((next) => {
      setStatus(next)
      if (next === 'connected') {
        recienConectado.current = true
        setConnectionEpoch((current) => current + 1)
        window.estacion.list()
        window.estacion.chatList()
      }
    })
    const offChats = window.estacion.onChats((next) => {
      setChats(next)
      const liveIds = new Set(next.map((chat) => chat.id))
      // Solo se poda después de que el daemon emite la lista post-commit: un
      // DELETE fallido conserva tanto la fila como la vista en memoria.
      setTranscripts((current) => Object.fromEntries(Object.entries(current).filter(([id]) => liveIds.has(id))))
      setHistoryWindows((current) => {
        const next = Object.fromEntries(Object.entries(current).filter(([id]) => liveIds.has(id)))
        historyWindowsRef.current = next
        return next
      })
      for (const id of lastSeq.current.keys()) {
        if (!liveIds.has(id)) lastSeq.current.delete(id)
      }
      const previos = conocidosChats.current
      conocidosChats.current = new Set(next.map((c) => c.id))
      const nuevo = previos === null ? undefined : next.find((c) => !previos.has(c.id))
      if (!chatPropioRef.current) return
      setDelante((actual) => {
        if (nuevo) return { tipo: 'chat', id: nuevo.id }
        if (actual?.tipo !== 'chat') return actual
        if (next.some((c) => c.id === actual.id)) return actual
        return next.at(-1) ? { tipo: 'chat', id: next.at(-1)!.id } : { tipo: 'borrador' }
      })
    })
    const offChatEvent = window.estacion.onChatEvent((id, evento, seq) => {
      if (activeChatRef.current !== id) return
      if (seq !== null) {
        // Tras detectar el primer hueco, el replay solicitado pasa a ser la
        // única fuente autoritativa. Ignorar la ráfaga live ya encolada evita
        // emitir O(n) unsubscribe/subscribe y agotar el presupuesto del daemon.
        if (resyncingChat.current === id) return
        const current = lastSeq.current.get(id) ?? 0
        if (seq <= current) return
        if (seq !== current + 1) {
          eventBatcher.flush()
          resyncingChat.current = id
          window.estacion.chatSuscribir(id, current)
          return
        }
        lastSeq.current.set(id, seq)
      }
      eventBatcher.push(id, evento)
    })
    const offChatTranscript = window.estacion.onChatTranscript((id, eventos, startSeq, nextSeq, truncated) => {
      if (activeChatRef.current !== id) return
      if (resyncingChat.current === id) resyncingChat.current = null
      if (startSeq === 0) eventBatcher.drop(id)
      else eventBatcher.flush()
      eventBatcher.resetStream(id)
      const backwardTail = truncated && startSeq > 0
      setTranscripts((previos) => {
        if (activeChatRef.current !== id) return previos
        const base = startSeq === 0 || truncated ? [] : (previos[id] ?? [])
        return {
          ...previos,
          [id]: acumularLoteAcotado(base, eventos, truncated && !backwardTail),
        }
      })
      if (startSeq === 0 || truncated) {
        updateHistoryWindow(id, historyWindowForTranscript(eventos, startSeq, truncated))
      }
      lastSeq.current.set(id, nextSeq)
    })
    const offChatTranscriptError = window.estacion.onChatTranscriptError((id, message) => {
      if (activeChatRef.current !== id) return
      if (resyncingChat.current === id) resyncingChat.current = null
      fallar('Sincronizar transcript', message)
    })
    const offConfig = window.estacion.onConfig((next) => {
      setConfig(next)
      // El archivo manda sobre el tamaño en curso: recargarlo es justo lo que
      // el usuario acaba de pedir al guardar.
      setFontSize(next.fontSize)
      document.documentElement.dataset.tema = next.tema
      document.documentElement.dataset.color = String(next.color)
      const [primero, ...resto] = avisosDeConfig(next)
      if (primero !== undefined)
        avisarEnBarra(`config.json: ${primero}${resto.length > 0 ? ` · ${resto.length} más` : ''}`)
      chatPropioRef.current = next.chatPropio
      if (!next.chatPropio) {
        // Apagado en vivo, no puede quedar un chat en pantalla sin forma de volver a él.
        setDialogoDiff(null)
        setDelante(null)
        setSinTerminales(conocidas.current !== null && sesionesRef.current.length === 0)
      }
    })
    const offError = window.estacion.onError((error) => {
      fallar('Daemon', error.message)
      dePaneles.olvidarEsperas()
      noHabraTerminal()
      // Si lo que falló fue la terminal de arranque, que al menos se vea cómo seguir.
      if (conocidas.current !== null && sesionesRef.current.length === 0) setSinTerminales(true)
    })
    window.estacion.list()
    window.estacion.chatList()
    // Apretón de manos, no carrera: la primera configuración se PIDE aquí, ya
    // suscritos. El proceso principal la mandaba en `did-finish-load` dando por
    // hecho que para entonces esta suscripción existía, pero el montaje de React
    // espera a que carguen las fuentes y nada ordena las dos cosas; perder la
    // carrera dejaba `~/.fi/config.json` sin aplicar, en silencio.
    window.estacion.pedirConfig()
    return () => {
      offSessions?.()
      offStatus?.()
      offChats?.()
      offChatEvent?.()
      offChatTranscript?.()
      offChatTranscriptError?.()
      offConfig?.()
      offError?.()
    }
  }, [avisarEnBarra, dePaneles, espacio, eventBatcher, fallar, home, updateHistoryWindow])

  useEffect(() => {
    if (chatActivo === null) return
    const seqByChat = lastSeq.current
    return () => {
      if (resyncingChat.current === chatActivo) resyncingChat.current = null
      window.estacion.chatDesuscribir(chatActivo)
      eventBatcher.drop(chatActivo)
      setTranscripts((current) =>
        activeChatRef.current === chatActivo ? current : evacuarTranscript(current, seqByChat, chatActivo),
      )
      if (activeChatRef.current !== chatActivo) updateHistoryWindow(chatActivo, null)
    }
  }, [chatActivo, eventBatcher, updateHistoryWindow])

  useEffect(() => {
    if (status !== 'connected' || chatActivo === null) return
    eventBatcher.flush()
    window.estacion.chatSuscribir(chatActivo, lastSeq.current.get(chatActivo))
  }, [chatActivo, connectionEpoch, eventBatcher, status])

  useEffect(() => {
    if (!chatPropio || status !== 'connected') return
    let cancelled = false
    void Promise.all([window.estacion.runtimeList(), window.estacion.runtimeProbe(draftRuntimeId, draftProfile)])
      .then(([descriptors, probes]) => {
        if (cancelled) return
        setRuntimes(descriptors)
        setRuntimeProbes(probes)
        setRuntimeProbeContext({ runtimeId: draftRuntimeId, profile: draftProfile })
        setDraftRuntimeId((current) =>
          descriptors.some((runtime) => runtime.runtimeId === current)
            ? current
            : (descriptors[0]?.runtimeId ?? RUNTIME_POR_DEFECTO),
        )
      })
      .catch((error: unknown) => {
        if (!cancelled) fallar('Comprobar runtime', error)
      })
    return () => {
      cancelled = true
    }
  }, [chatPropio, draftProfile, draftRuntimeId, fallar, runtimeProbeRetry, status])

  useEffect(() => {
    localStorage.setItem('estacion.ordenChats', ordenChats)
  }, [ordenChats])

  useEffect(() => vigilarTeclas(), [])
  useEffect(() => escucharAtajos(), [])

  useEffect(() => {
    return alRecibirAccion((accion) => {
      if (accion === 'paleta' || accion === 'agentes' || accion === 'proyectos' || accion === 'bandeja') {
        const modo = accion === 'paleta' ? 'comandos' : accion
        // Sin conexión no hay nada que abrir; sobre un diálogo, primero se responde.
        if ((modo !== 'comandos' && status !== 'connected') || document.querySelector('dialog[open]:not(.paleta)'))
          return
        setPaleta((actual) => (actual === modo && modo !== 'bandeja' ? null : modo))
        return
      }
      // Ya, no en el siguiente render: al cerrarse devuelve el foco a su panel, y
      // desharía el cambio de panel que pida esta acción.
      const abierta = document.querySelector<HTMLDialogElement>('dialog.paleta[open]')
      if (typeof abierta?.close === 'function') abierta.close()
      setPaleta(null)
      const sobreDialogo = document.querySelector('dialog[open]:not(.paleta)') !== null
      if (activeId !== null && !sobreDialogo && dePaneles.alRecibirAccion(accion)) return
      if (accion === 'nueva') crearChat()
      else if (accion.startsWith('dividir-')) {
        if (activeId !== null && !sobreDialogo) abrirTerminal(null, accion === 'dividir-derecha' ? 'fila' : 'columna')
      } else if (accion === 'repetir-al-lado') {
        if (!sobreDialogo) void repetirAlLado()
      } else if (accion === 'nueva-terminal') crearSesion()
      else if (accion === 'matar' && activeId) solicitarTerminarTerminal(activeId)
      else if (accion.startsWith('sesion-')) {
        const destino = ordenVisual[Number(accion.slice('sesion-'.length)) - 1]
        if (destino?.tipo === 'terminal') seleccionarTerminal(destino.id)
        else if (destino) seleccionarChat(destino.id)
      } else if (esAccionDeFuente(accion)) {
        // «Tamaño original» vuelve al tamaño del archivo, no a la constante
        // del código: los topes y el default viven en config-tipos.
        setFontSize((f) => tamanoTrasAccion(accion, f, config?.fontSize ?? CONFIG_POR_DEFECTO.fontSize))
      } else if (accion === 'alternar-sidebar') {
        llevarFocoAlBoton(ocultaSidebar ? 'ocultar' : 'mostrar')
        setOcultaSidebar(!ocultaSidebar)
      } else if (accion === 'siguiente-atencion') {
        if (siguienteAtencion !== null) seleccionarTerminal(siguienteAtencion)
      } else if (accion === 'terminal-anterior') {
        // Desde un chat, la anterior es la terminal que había detrás.
        if (sobreDialogo) return
        if (delante === null) dePaneles.mostrarAnterior()
        else if (paneles.conFoco !== null) seleccionarTerminal(paneles.conFoco)
      } else if (accion.startsWith('ir-terminal:')) {
        const id = accion.slice('ir-terminal:'.length)
        // Entre el aviso y el clic pudo cerrarse.
        if (sesionesRef.current.some((s) => s.id === id)) seleccionarTerminal(id)
      } else if (accion === 'terminal-renombrar' || accion === 'terminal-duplicar') {
        // Desde el menú: la del panel con foco.
        if (activeId !== null && !sobreDialogo) emitirAccion(`${accion}:${activeId}`)
      } else if (accion.startsWith('terminal-renombrar:')) {
        // El campo de renombrar vive en la barra lateral.
        setOcultaSidebar(false)
      }
    })
    // crearSesion/crearChat leen sessions/chats/activeId, y «Tamaño original» lee
    // config: re-suscribir cuando cambien es lo correcto.
  }, [
    abrirTerminal,
    activeId,
    config,
    crearChat,
    crearSesion,
    dePaneles,
    delante,
    ocultaSidebar,
    ordenVisual,
    paneles.conFoco,
    repetirAlLado,
    seleccionarChat,
    seleccionarTerminal,
    siguienteAtencion,
    solicitarTerminarTerminal,
    status,
  ])

  useEffect(() => {
    for (const chat of chats) {
      const previo = estadosPrevios.current.get(chat.id)
      estadosPrevios.current.set(chat.id, chat.estado)
      if (!chatPropio || previo === undefined || previo === chat.estado) continue
      // Solo las transiciones que piden tu atención; el proceso principal decide
      // si la ventana está al frente.
      if (chat.estado === 'needs-approval') {
        window.estacion.notificar('fi', 'Un agente necesita tu aprobación', chat.id === chatActivo)
      } else if (previo === 'working' && chat.estado === 'waiting') {
        window.estacion.notificar('fi', 'Un agente terminó su turno', chat.id === chatActivo)
      }
    }
    // Los chats borrados no dejan rastro: si vuelve uno con ese id, su primera
    // aparición no debe dispararse como transición.
    const vivos = new Set(chats.map((c) => c.id))
    for (const id of estadosPrevios.current.keys()) {
      if (!vivos.has(id)) estadosPrevios.current.delete(id)
    }
  }, [chats, chatActivo, chatPropio])

  const mostrarSidebar = () => {
    llevarFocoAlBoton('ocultar')
    setOcultaSidebar(false)
  }

  const deProyectos = accionesDeProyectos({
    proyectos,
    agentes,
    arranque: config?.arranque ?? null,
    // Una reabierta en la que no quedó nada escrito es un shell: ahí no corre su proceso.
    sesiones: sessions
      .filter(({ id }) => reabiertas.get(id)?.fase !== 'limpia')
      .map((sesion) => conOrigen(sesion, reabiertas)),
    sinEnviar: (id) => reabiertas.get(id)?.fase === 'escrita',
    home,
    conectado: status === 'connected',
    estados,
    avisar: fallar,
    avisarEnBarra,
    mostrar: (id, destino) => {
      setDelante(null)
      if (destino === 'derecha') dePaneles.mostrarAlLado(id)
      else dePaneles.mostrar(id)
    },
    crear: (terminal, destino) => {
      if (destino !== 'derecha' || !crear(terminal, 'fila')) crear(terminal)
    },
  })
  // Se calcula al pintar: abrir la paleta pinta, y al confirmar se vuelve a comprobar.
  const porReanudar = espacio.reanudables().map(({ id, comando }) => {
    const sesion = sessions.find((una) => una.id === id)
    return { id, comando, nombre: sesion === undefined ? '' : nombreDe(sesion) }
  })

  const verAvisosConfig = () => fallar('config.json', avisosDeConfig(config).join(' · '))
  const rutinas = useRutinas({
    home,
    ahora,
    estados,
    sesiones: sessions,
    nombreDe,
    avisosConfig: avisosDeConfig(config),
    abrirTerminal: (command) => abrirTerminal(command),
    irATerminal: seleccionarTerminal,
    abrirRutinas: () => setPaleta('rutinas'),
    verAvisosConfig,
    fallar,
  })
  const terminarActualizacion = actualizacion.pendiente ? actualizacion.pedir : null
  const comandos = construirComandos({
    conectado: status === 'connected',
    chatPropio,
    seleccion: seleccion?.tipo === 'borrador' ? null : seleccion,
    sesiones: ordenVisual.map(({ tipo, id }) => {
      const sesion = sessions.find((candidata) => candidata.id === id)
      const chat = chats.find((candidato) => candidato.id === id)
      return {
        tipo,
        id,
        titulo: sesion !== undefined ? nombreDe(sesion) : (chat?.name ?? chat?.titulo ?? ''),
        detalle: shortenPath(sesion?.liveCwd ?? chat?.sourceCwd ?? '', home),
        estado: textoDeAtencion(estados?.find((estado) => estado.id === id) ?? null),
      }
    }),
    paneles: paneles.cuantos,
    puedeDividir: paneles.cuantos < MAX_HOJAS,
    ampliado: paneles.ampliado,
    hayAtencion: siguienteAtencion !== null,
    pendientes: rutinas.deBandeja.pendientes.length,
    rutinas: rutinas.deRutinas.vistas.length,
    reanudables: porReanudar.length,
    reanudarAgente: activeId !== null && puedeEscribirse ? espacio.reanudacion(activeId) : null,
    terminarActualizacion,
    dictar,
    ordenChats,
    hayChats: chats.length > 0,
    puedeRevisarDiff: infoChatActivo?.profile === 'managed-safe' && infoChatActivo.worktree !== null,
    emitir: emitirAccion,
    abrirSelectorAgentes: () => setPaleta('agentes'),
    abrirSelectorProyectos: () => setPaleta('proyectos'),
    abrirReanudar: () => setPaleta('reanudar'),
    abrirBandeja: () => setPaleta('bandeja'),
    abrirRutinas: () => setPaleta('rutinas'),
    revisarDiff: () => {
      if (chatActivo !== null) void revisarWorktree(chatActivo)
    },
    cambiarOrdenChats: () => setOrdenChats((actual) => (actual === 'recencia' ? 'proyecto' : 'recencia')),
  })

  const usoDelChat = (chatActivo === null ? undefined : transcripts[chatActivo])?.findLast(
    (evento) => evento.t === 'uso-tokens',
  )
  const otras = estados && resumenAtencion(estados, new Set(visibles))
  const queNecesita = sessions.find(({ id }) => id === otras?.quien)
  const atencionActiva = estados?.find(({ id }) => id === activeId) ?? null
  const vivas = sessions.filter((s) => s.alive)
  const procesos = vivas.filter((sesion) =>
    hayAlgoCorriendo(sesion, estados?.find(({ id }) => id === sesion.id) ?? null, leerBloques(sesion.id)),
  )
  const segmentos = segmentosDeEstado({
    conexion: status,
    home,
    terminal:
      sesionActiva === undefined
        ? null
        : {
            session: sesionActiva,
            lanzamiento,
            bloques,
            atencion: atencionActiva,
            soloLectura: soloLectura.has(sesionActiva.id),
            bucle:
              sesionActiva.alive &&
              sesionActiva.command !== null &&
              refDeBucle(sesionActiva.command) !== null &&
              (bloques?.cerrados ?? 0) === 0 &&
              !bucleTerminado(atencionActiva),
            rama,
          },
    chat:
      infoChatActivo === undefined
        ? null
        : {
            info: infoChatActivo,
            runtimeName:
              runtimes.find((entry) => entry.runtimeId === infoChatActivo.runtimeId)?.displayName ??
              infoChatActivo.runtimeId,
            uso: usoDelChat ?? null,
          },
    onAbrirAgentes: () => emitirAccion('agentes'),
    onCopiarRuta: (ruta) => {
      window.estacion.escribirPortapapeles(ruta).catch((error: unknown) => {
        fallar('Copiar ruta', error)
      })
    },
    atencion: otras && { ...otras, nombre: queNecesita && nombreDe(queNecesita) },
    onSiguienteAtencion: () => emitirAccion('siguiente-atencion'),
    pendientes: rutinas.deLasRutinas,
    onAbrirBandeja: () => emitirAccion('bandeja'),
    avisosConfig: config?.avisos,
    onVerAvisosConfig: verAvisosConfig,
    onTerminarActualizacion: terminarActualizacion,
    dictando: dictando?.escuchando === true,
  })

  const titulo =
    sesionActiva !== undefined
      ? nombreDe(sesionActiva)
      : infoChatActivo !== undefined
        ? (infoChatActivo.name ?? infoChatActivo.titulo)
        : 'fi'

  return (
    <div
      className={['layout', ocultaSidebar ? 'sidebar-oculta' : ''].join(' ').trim()}
      style={{ '--ancho-sidebar': `${anchoSidebar}px` } as CSSProperties}
      ref={layoutRef}
    >
      <Sidebar
        oculta={ocultaSidebar}
        groups={groups}
        activeId={activeId}
        visibles={new Set(visibles)}
        nombreDeProceso={procesoDe}
        home={home}
        onSelect={seleccionarTerminal}
        onNewChat={crearChat}
        mostrarChats={chatPropio}
        onRequestKill={solicitarTerminarTerminal}
        onRename={(id, name) => window.estacion.rename(id, name)}
        chats={chats}
        chatActivo={chatActivo}
        ordenChats={ordenChats}
        onOrdenChats={setOrdenChats}
        onSelectChat={seleccionarChat}
        onBorrarChat={borrarChat}
        onRenombrarChat={(id, name) => window.estacion.chatRenombrar(id, name)}
        onAlternar={() => {
          llevarFocoAlBoton('mostrar')
          setOcultaSidebar(true)
        }}
        ancho={anchoSidebar}
        onAjustarAncho={(delta) => setAnchoSidebar((actual) => anchoTrasArrastre(actual, delta))}
        onIniciarArrastreAncho={iniciarArrastreAncho}
        onRestaurarAncho={restaurarAnchoSidebar}
        legacyQuarantine={legacyQuarantine}
        purgingLegacyQuarantine={purgingLegacyQuarantine}
        onPurgeLegacyQuarantine={() => void purgeLegacyQuarantine()}
      />
      <main className="panel-terminal">
        <CabeceraPanel titulo={titulo} sidebarOculta={ocultaSidebar} onMostrarSidebar={mostrarSidebar} />
        <div className="lienzo" ref={lienzoRef}>
          {/* A la vista lo dice la barra de estado, que no se lee en voz alta. */}
          {status === 'disconnected' && (
            <div className="solo-lector" role="alert">
              sin conexión con el daemon; reintentando
            </div>
          )}
          {chats
            .filter((chat) => chat.id === chatActivo && activeId === null)
            .map((chat) => {
              const runtime = runtimes.find((entry) => entry.runtimeId === chat.runtimeId)
              const transcript = transcripts[chat.id] ?? EMPTY_TRANSCRIPT
              const history = historyWindows[chat.id]
              const visibleTranscript = history
                ? prependHistoryPage(transcript, history.olderEvents, history.hasOlder || history.limited).eventos
                : transcript
              return (
                <ChatView
                  key={chat.id}
                  chatId={chat.id}
                  eventos={visibleTranscript}
                  estado={chat.estado}
                  desconectado={status !== 'connected'}
                  visible={chat.id === chatActivo && activeId === null}
                  profile={chat.profile}
                  runtimeName={runtime?.displayName ?? chat.runtimeId}
                  perToolApprovalGuaranteed={runtime?.capabilities.perToolApprovalGuaranteed === true}
                  hasOlder={history?.hasOlder === true}
                  historyLimited={history?.limited === true}
                  loadingOlder={history?.loading === true}
                  onLoadOlder={() => cargarHistorialAnterior(chat.id)}
                  onReviewDiff={
                    chat.profile === 'managed-safe' && chat.worktree !== null
                      ? () => revisarWorktree(chat.id)
                      : undefined
                  }
                />
              )
            })}
          <PanelesView
            disposicion={paneles.pintada}
            montadas={paneles.montadas}
            oculto={delante !== null}
            soloLectura={soloLectura}
            retieneTeclas={espacio.esperaSuLinea}
            fontSize={fontSize}
            fontFamily={config?.fontFamily ?? CONFIG_POR_DEFECTO.fontFamily}
            copiarAlSeleccionar={config?.copiarAlSeleccionar ?? CONFIG_POR_DEFECTO.copiarAlSeleccionar}
            onCopiarSalida={alCopiarSalida}
            onCambiar={(siguiente) => dePaneles.cambiar(() => siguiente)}
          />
          {seleccion === null && sinTerminales && <EstadoVacio />}
          {seleccion?.tipo === 'borrador' && (
            <div className="chat chat-borrador" aria-label="Nuevo chat de agente">
              <div className="chat-transcript estado-vacio">
                <h1>¿Qué quieres construir?</h1>
                <p className="estado-vacio-ruta">
                  <span>Proyecto</span>
                  <code title={draftCwd}>{draftCwd}</code>
                </p>
                <button
                  type="button"
                  className="elegir-proyecto fi-boton"
                  onClick={() => {
                    void window.estacion.elegirDirectorio().then((ruta) => {
                      if (ruta !== null) {
                        setDraftCwd(ruta)
                        setIncluirCambiosTracked(false)
                      }
                    })
                  }}
                >
                  Elegir proyecto…
                </button>
                <div className="configuracion-agente">
                  <label>
                    Runtime
                    <select
                      aria-label="Runtime del agente"
                      value={draftRuntimeId}
                      onChange={(event) => {
                        setDraftRuntimeId(event.target.value)
                        setIncluirCambiosTracked(false)
                      }}
                    >
                      {runtimes.map((runtime) => {
                        const probe = runtimeProbes.find((entry) => entry.runtimeId === runtime.runtimeId)
                        return (
                          <option key={runtime.runtimeId} value={runtime.runtimeId}>
                            {runtime.displayName}
                            {probe?.available === false ? ' (no disponible)' : ''}
                          </option>
                        )
                      })}
                    </select>
                  </label>
                  <label>
                    Perfil
                    <select
                      aria-label="Perfil de seguridad"
                      value={draftProfile}
                      onChange={(event) => {
                        setDraftProfile(event.target.value as ExecutionProfile)
                        setIncluirCambiosTracked(false)
                      }}
                    >
                      <option value="managed-safe" disabled={!managedSafeDisponible}>
                        managed-safe
                      </option>
                      <option value="native-compat">native-compat</option>
                    </select>
                  </label>
                </div>
                {draftProbe === undefined ? (
                  <p className="runtime-comprobando" role="status">
                    Comprobando disponibilidad de {draftRuntime?.displayName ?? draftRuntimeId} para {draftProfile}…
                  </p>
                ) : draftProbe.available === false ? (
                  <section className="runtime-no-disponible" role="alert" aria-label="Runtime no disponible">
                    <strong>
                      {draftRuntime?.displayName ?? draftRuntimeId} no está disponible para {draftProfile}
                    </strong>
                    <p>{draftProbe.error}</p>
                    <div className="runtime-recuperacion">
                      <button
                        type="button"
                        className="fi-boton"
                        onClick={() => setRuntimeProbeRetry((actual) => actual + 1)}
                      >
                        Volver a comprobar
                      </button>
                      {draftProfile === 'managed-safe' && (
                        <button type="button" className="fi-boton" onClick={() => setDraftProfile('native-compat')}>
                          Revisar native-compat
                        </button>
                      )}
                    </div>
                  </section>
                ) : draftProfile === 'native-compat' ? (
                  <p className="advertencia-perfil" role="alert">
                    native-compat carga configuración y políticas nativas, puede heredar entorno y credenciales, y no
                    garantiza aprobación por invocación ni aislamiento completo.
                  </p>
                ) : !managedSafeDisponible && draftRuntime !== undefined ? (
                  <p className="advertencia-perfil" role="alert">
                    Este build no puede certificar las garantías de managed-safe para {draftRuntime.displayName}. Elige
                    un runtime certificado o revisa y acepta native-compat explícitamente.
                  </p>
                ) : (
                  <p>El chat y su worktree aislado se crearán cuando envíes el primer mensaje.</p>
                )}
                {draftProfile === 'managed-safe' && managedSafeDisponible && (
                  <section className="revision-fuente" aria-label="Cambios locales del proyecto">
                    {inspeccionActual.estado === 'loading' && (
                      <p role="status">Revisando el estado Git del proyecto…</p>
                    )}
                    {inspeccionActual.estado === 'error' && (
                      <div className="revision-fuente-error" role="alert">
                        <p>No se pudo preparar un worktree aislado: {inspeccionActual.mensaje}</p>
                        {inspeccionActual.codigo === 'NOT_A_GIT_REPOSITORY' && (
                          <p>
                            Inicializar Git crea únicamente <code>.git</code>; no crea commits ni modifica tus archivos.
                          </p>
                        )}
                        <div className="revision-fuente-acciones">
                          {inspeccionActual.codigo === 'NOT_A_GIT_REPOSITORY' && (
                            <button
                              type="button"
                              className="fi-boton"
                              disabled={inicializandoGit}
                              onClick={() => void inicializarFuenteGit()}
                            >
                              {inicializandoGit ? 'Inicializando Git…' : 'Inicializar Git en este directorio'}
                            </button>
                          )}
                          <button
                            type="button"
                            className="fi-boton"
                            disabled={inicializandoGit}
                            onClick={() => {
                              setInspeccionWorktree({ estado: 'loading', cwd: draftCwd })
                              setReintentoInspeccion((actual) => actual + 1)
                            }}
                          >
                            Reintentar inspección
                          </button>
                          <button type="button" className="fi-boton" onClick={() => setDraftProfile('native-compat')}>
                            Usar native-compat
                          </button>
                        </div>
                      </div>
                    )}
                    {inspeccionActual.estado === 'initialized-empty' && (
                      <div className="revision-fuente-error" role="status">
                        <p>
                          {inspeccionActual.inicializadoPorEstacion
                            ? 'Git quedó inicializado, pero el repositorio todavía no tiene un commit.'
                            : 'El repositorio Git todavía no tiene un commit.'}
                        </p>
                        <p>{inspeccionActual.mensaje}</p>
                        <p>Crea el primer commit en el proyecto y vuelve a inspeccionarlo; fi no inventará uno.</p>
                        <div className="revision-fuente-acciones">
                          <button
                            type="button"
                            className="fi-boton"
                            onClick={() => {
                              setInspeccionWorktree({ estado: 'loading', cwd: draftCwd })
                              setReintentoInspeccion((actual) => actual + 1)
                            }}
                          >
                            Volver a inspeccionar
                          </button>
                          <button type="button" className="fi-boton" onClick={() => setDraftProfile('native-compat')}>
                            Usar native-compat
                          </button>
                        </div>
                      </div>
                    )}
                    {inspeccionActual.estado === 'ready' && (
                      <>
                        <p className="revision-fuente-meta">
                          Repo: {inspeccionActual.inspeccion.repositoryRoot} · HEAD{' '}
                          <code>{inspeccionActual.inspeccion.baseCommit.slice(0, 12)}</code>
                        </p>
                        {inspeccionActual.inspeccion.trackedChanges ? (
                          <>
                            <label className="incluir-cambios-tracked">
                              <input
                                type="checkbox"
                                checked={incluirCambiosTracked}
                                onChange={(event) => setIncluirCambiosTracked(event.target.checked)}
                              />
                              Incluir este patch de cambios tracked en el worktree
                            </label>
                            <details className="preview-patch">
                              <summary>Previsualizar patch tracked</summary>
                              {/* Un área con scroll horizontal necesita foco para que las flechas funcionen sin ratón. */}
                              {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
                              <pre role="region" aria-label="Previsualización del patch tracked" tabIndex={0}>
                                {patchVisible(inspeccionActual.inspeccion.trackedPatchPreview)}
                              </pre>
                              {patchVisible(inspeccionActual.inspeccion.trackedPatchPreview) !==
                                inspeccionActual.inspeccion.trackedPatchPreview && (
                                <p>Los controles bidireccionales invisibles se muestran como códigos Unicode.</p>
                              )}
                              {inspeccionActual.inspeccion.trackedPatchTruncated && (
                                <p>
                                  La previsualización está truncada; el consentimiento sigue ligado al patch completo.
                                </p>
                              )}
                            </details>
                          </>
                        ) : (
                          <p>No hay cambios tracked locales. El worktree partirá del HEAD actual.</p>
                        )}
                        {inspeccionActual.inspeccion.untrackedChanges && (
                          <p className="advertencia-untracked" role="status">
                            Hay archivos untracked o ignored. fi no los copiará automáticamente.
                          </p>
                        )}
                      </>
                    )}
                  </section>
                )}
              </div>
              <Composer
                estado="waiting"
                deshabilitado={false}
                bloquearEnvio={status !== 'connected' || !configuracionDraftValida}
                enfocarAlMontar={enfocarBorrador}
                placeholder={status === 'disconnected' ? 'Puedes escribir mientras el daemon reconecta…' : undefined}
                onEnviar={async (texto) => {
                  try {
                    let consentimiento: TrackedChangesConsent | undefined
                    if (draftProfile === 'managed-safe' && incluirCambiosTracked) {
                      if (inspeccionActual.estado !== 'ready' || inspeccionActual.inspeccion.trackedRevision === null) {
                        fallar(
                          'Crear chat',
                          'Los cambios tracked deben volver a inspeccionarse antes de crear el chat.',
                        )
                        return false
                      }
                      consentimiento = {
                        baseCommit: inspeccionActual.inspeccion.baseCommit,
                        revision: inspeccionActual.inspeccion.trackedRevision,
                      }
                    }
                    const chat = await window.estacion.chatCreate(
                      draftCwd,
                      texto,
                      draftRuntimeId,
                      draftProfile,
                      consentimiento,
                    )
                    setChats((actuales) =>
                      actuales.some((actual) => actual.id === chat.id) ? actuales : [...actuales, chat],
                    )
                    setDelante({ tipo: 'chat', id: chat.id })
                    return true
                  } catch (error) {
                    fallar('Crear chat', error)
                    if (draftProfile === 'managed-safe') {
                      setIncluirCambiosTracked(false)
                      setInspeccionWorktree({ estado: 'loading', cwd: draftCwd })
                      setReintentoInspeccion((actual) => actual + 1)
                    }
                    return false
                  }
                }}
                onDetener={() => undefined}
              />
            </div>
          )}
          {dialogoDiff !== null && (
            <WorktreeDiffDialog
              state={dialogoDiff}
              onClose={() => setDialogoDiff(null)}
              onRetry={() => {
                void revisarWorktree(dialogoDiff.chatId)
              }}
            />
          )}
          <TerminarTerminalDialog
            terminal={terminalObjetivo}
            pending={terminandoTerminal}
            error={errorTerminarTerminal}
            onConfirm={() => void confirmarTerminarTerminal()}
            onClose={() => {
              if (terminandoTerminal) return
              setTerminalObjetivo(null)
              setErrorTerminarTerminal(null)
            }}
          />
          {actualizacion.dialogo !== null && (
            <TerminarActualizacionDialog
              {...actualizacion.dialogo}
              terminales={vivas.length}
              terminadas={sessions.length - vivas.length}
              procesos={procesos.length}
              chats={chats.filter(({ estado }) => estado !== 'waiting').length}
            />
          )}
        </div>
        <FranjaDictado dictando={dictando} />
        <DictadoConservadoDialog
          conservado={conservado}
          onCopiar={(texto) => {
            window.estacion.escribirPortapapeles(texto).catch((error: unknown) => {
              fallar('Copiar el dictado', error)
            })
          }}
          onCerrar={olvidarConservado}
        />
        <BarraEstado {...segmentos} aviso={aviso} />
      </main>
      <PaletaComandos
        modo={paleta}
        comandos={comandos}
        agentes={agentes}
        onAbrirAgente={abrirAgente}
        deProyectos={deProyectos}
        deReanudar={{ terminales: porReanudar, onReanudar: espacio.reanudar }}
        deRutinas={rutinas.deRutinas}
        deBandeja={rutinas.deBandeja}
        onCerrar={() => setPaleta(null)}
      />
    </div>
  )
}
