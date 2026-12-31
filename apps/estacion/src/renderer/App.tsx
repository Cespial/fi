import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { SessionInfo } from '@estacion/protocol'
import { CONFIG_POR_DEFECTO, expandirCarpeta, type AgenteConfig, type Config } from '../shared/config-tipos.js'
import { mensajeErrorEstacion } from '../shared/ipc-seguro.js'
import { textoParaAgente } from '../shared/pegado-seguro.js'
import { alRecibirAccion, emitirAccion } from './acciones.js'
import { accionesDeProyectos, sesionesDeSoloLectura } from './acciones-proyectos.js'
import { comandoDeAgente, lanzamientoEnCurso } from './agentes.js'
import { resumenAtencion, siguienteQueNecesita, textoDeAtencion } from './atencion-store.js'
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
import { useConversaciones } from './conversaciones.js'
import { segmentosDeEstado } from './estado-segmentos.js'
import { EstadoVacio } from './EstadoVacio.js'
import { DictadoConservadoDialog, FranjaDictado } from './FranjaDictado.js'
import { PaletaComandos, type Destino, type ModoPaleta } from './PaletaComandos.js'
import {
  bucleTerminado,
  comandoTerminado,
  nombreDeCarpeta,
  nombreDeProceso,
  procesoDeSesion,
  refDeBucle,
} from './proyectos.js'
import { PanelesView } from './PanelesView.js'
import { useLanzamientos } from './lanzamientos.js'
import { esAccionDeFuente, tamanoTrasAccion } from './fuente.js'
import { esDeIntento } from './filas-intentos.js'
import { groupSessions } from './group-sessions.js'
import { esperarTerminal, noHabraTerminal, teclaMantenida, vigilarTeclas } from './guardia-teclas.js'
import { ANCHO_POR_DEFECTO, anchoTrasArrastre } from './sidebar-ancho.js'
import type { CSSProperties, MouseEvent as EventoDeRaton } from 'react'
import { cerrarFranja } from './cerrar-franja.js'
import { nombreVisible, shortenPath } from './display-name.js'
import { Mesa, type AperturaMesa, type Borradores } from './Mesa.js'
import { filasDeMesa, type FilaAjena } from './filas-mesa.js'
import { fraseDeVuelta, trasLoPrevio, useVozDirigida, type VozPuesta } from './useVozDirigida.js'
import { destinoDeVoz, reconocerDestino, type AgenteAbierto } from './voz-dirigida.js'
import { Sidebar } from './Sidebar.js'
import { enfocarTerminal, tecladoEnTerminal, useConservarTeclado } from './teclado-terminal.js'
import { TerminarActualizacionDialog } from './TerminarActualizacionDialog.js'
import { TerminarTerminalDialog, type TerminalObjetivo } from './TerminarTerminalDialog.js'
import { MAX_HOJAS, type EjePanel } from './paneles.js'
import { alLlegarConLinea, esperarConLinea, olvidarPrompts, promptVacio } from './prompt-vacio.js'
import { conOrigen } from './reabiertas.js'
import { copiarSalida, type SalidaPedida } from './salida-terminal.js'
import { hayAlgoCorriendo, useActualizacion } from './useActualizacion.js'
import { useAnadirProyecto } from './useAnadirProyecto.js'
import { useAvisoDeBarra } from './useAvisoDeBarra.js'
import { DE_LA_MESA, useDictado } from './useDictado.js'
import { useEncargos } from './useEncargos.js'
import { useEspacio } from './useEspacio.js'
import { useAtencionDeTerminales } from './useAtencionDeTerminales.js'
import { usePaneles, type TerminalPedida } from './usePaneles.js'
import { useRamaGit } from './useRamaGit.js'
import { useIntentos } from './useIntentos.js'
import { useEnvioAGrok } from './useEnvioAGrok.js'
import { useRutinas } from './useRutinas.js'

/** La de más arriba en la barra lateral, que es la de ⌘1. */
function primeraTerminalViva(sesiones: SessionInfo[], home: string): string | null {
  const ordenadas = groupSessions(sesiones, home).flatMap((grupo) => grupo.sessions)
  return ordenadas.find((sesion) => sesion.alive)?.id ?? null
}

/** Seguidos en una línea, el punto final sobra. */
const avisosDeConfig = (config: Config | null) => (config?.avisos ?? []).map((aviso) => aviso.replace(/\.$/, ''))

export function App() {
  const home = window.estacion.home
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const lienzoRef = useRef<HTMLDivElement>(null)
  const paneles = usePaneles(sessions, lienzoRef)
  const dePaneles = paneles.acciones
  const visibles = paneles.enPantalla
  const estados = useAtencionDeTerminales(visibles)
  const [status, setStatus] = useState<'connected' | 'disconnected'>('connected')
  const [fontSize, setFontSize] = useState(CONFIG_POR_DEFECTO.fontSize)
  const [config, setConfig] = useState<Config | null>(null)
  const agentes = config?.agentes ?? CONFIG_POR_DEFECTO.agentes
  const proyectos = config?.proyectos ?? CONFIG_POR_DEFECTO.proyectos
  const sesionesRef = useRef<SessionInfo[]>([])
  const [sinTerminales, setSinTerminales] = useState(false)
  const [paleta, setPaleta] = useState<ModoPaleta | null>(null)
  const [mesa, setMesa] = useState<(AperturaMesa & { deVoz?: FilaAjena }) | null>(null)
  /** El daemon deja mirar y responder; uno anterior a 3.16, no. */
  const [conMesa, setConMesa] = useState(false)
  /** Lo escrito en la mesa y sin enviar, por fila. */
  const [borradores, setBorradores] = useState<Borradores>({})
  const borradoresRef = useRef(borradores)
  useLayoutEffect(() => {
    borradoresRef.current = borradores
  })
  const abrirMesa = useCallback((como: AperturaMesa & { deVoz?: FilaAjena } = {}) => {
    // Lo que se dejó escrito responde a lo que se vea ahora.
    setBorradores((actuales) =>
      Object.fromEntries(Object.entries(actuales).map(([fila, suyo]) => [fila, { ...suyo, seq: null }])),
    )
    cerrarFranja()
    setPaleta(null)
    setMesa(como)
  }, [])
  const [lanzamientos, setLanzamientos] = useLanzamientos(sessions)
  const conocidas = useRef<Set<string> | null>(null)
  const recienConectado = useRef(true)
  const { aviso, avisarEnBarra, fallar } = useAvisoDeBarra()
  /** A dónde lleva el enlace bajo el ratón, si su texto no lo dice. */
  const [enlace, setEnlace] = useState<string | null>(null)
  const alCopiarSalida = useCallback(
    (salida: SalidaPedida) => void copiarSalida(salida, avisarEnBarra, fallar),
    [avisarEnBarra, fallar],
  )
  const actualizacion = useActualizacion(avisarEnBarra)
  const [terminalObjetivo, setTerminalObjetivo] = useState<TerminalObjetivo | null>(null)
  const [terminandoTerminal, setTerminandoTerminal] = useState(false)
  const [errorTerminarTerminal, setErrorTerminarTerminal] = useState<string | null>(null)
  const [ahora, setAhora] = useState(0)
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
    const destino = focoSidebarPendiente.current
    if (destino === null) return
    if ((destino === 'mostrar') !== ocultaSidebar) return
    focoSidebarPendiente.current = null
    const selector = ocultaSidebar ? '.franja-arrastre .btn-sidebar' : '.sidebar .btn-sidebar'
    layoutRef.current?.querySelector<HTMLButtonElement>(selector)?.focus()
  }, [ocultaSidebar])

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

  const activeId = paneles.conFoco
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
  const dirigirRef = useRef<(texto: string, sesion: string) => boolean>(() => false)
  const { dictando, conservado, conservar, escribir, olvidarConservado, dictar } = useDictado({
    terminal: status === 'connected' && sesionActiva?.alive === true ? sesionActiva.id : null,
    rama,
    admite: (id) => status === 'connected' && sessions.some((s) => s.id === id && s.alive) && !soloLectura.has(id),
    dirigir: (texto, sesion) => dirigirRef.current(texto, sesion),
    alEscribir: espacio.tocar,
    avisarEnBarra,
    fallar,
  })
  const devolverVoz = useCallback(
    (puesta: VozPuesta) => {
      const { fila, previo, sesion } = puesta
      setBorradores((actuales) => ({ ...actuales, [fila]: { texto: previo, seq: null } }))
      escribir(fraseDeVuelta(puesta, borradoresRef.current[fila]?.texto ?? ''), sesion)
    },
    [escribir],
  )
  const voz = useVozDirigida(devolverVoz)
  const { alCerrar: alCerrarMesa, poner: ponerVoz } = voz
  const cerrarMesa = useCallback(() => {
    setMesa(null)
    alCerrarMesa()
  }, [alCerrarMesa])
  const procesoDe = useCallback(
    (sesion: SessionInfo) => nombreDeProceso(conOrigen(sesion, reabiertas), proyectos, home, agentes),
    [agentes, home, proyectos, reabiertas],
  )
  const carpetaDe = useCallback((sesion: SessionInfo) => nombreDeCarpeta(sesion, proyectos, home), [home, proyectos])
  const nombreDe = useCallback(
    (sesion: SessionInfo) => nombreVisible(sesion, procesoDe(sesion), carpetaDe(sesion)),
    [carpetaDe, procesoDe],
  )

  useEffect(() => {
    const actualizar = () => setAhora(Date.now())
    actualizar()
    const id = window.setInterval(actualizar, 60_000)
    return () => window.clearInterval(id)
  }, [])

  const groups = useMemo(() => groupSessions(sessions, home), [sessions, home])
  /** De arriba abajo, tal como se ven en la barra lateral: es el orden de ⌘1…⌘9. */
  const ordenVisual = useMemo(() => groups.flatMap((grupo) => grupo.sessions), [groups])

  /** Pide una terminal y le guarda sitio; con `eje`, en un panel nuevo. `false`: no cabe. */
  const crear = useCallback(
    (terminal: TerminalPedida & { arranque?: string; prefill?: string }, eje: EjePanel | null = null): boolean => {
      if (!dePaneles.esperar(terminal, eje)) return false
      esperarTerminal()
      espacio.alCrear(terminal.cwd)
      if (terminal.prefill !== undefined) esperarConLinea(terminal.cwd)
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

  const solicitarTerminarTerminal = useCallback(
    (id: string) => {
      const terminal = sessions.find((candidate) => candidate.id === id)
      if (terminal === undefined) {
        fallar('Terminal', 'ya no existe')
        return
      }
      // Mantener ⌘W no va cerrando una tras otra.
      const sinNada = promptVacio(id) && !reabiertas.has(id) && !teclaMantenida()
      if (!terminal.alive || sinNada) {
        void Promise.resolve(window.estacion.kill(id))
          .then(() => espacio.alCerrar(id))
          .catch((error: unknown) => {
            fallar('Cerrar terminal', error)
          })
        return
      }
      setErrorTerminarTerminal(null)
      setTerminalObjetivo({ id, name: nombreDe(terminal) })
    },
    [espacio, fallar, nombreDe, reabiertas, sessions],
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

  const seleccionarTerminal = useCallback(
    (id: string) => {
      dePaneles.mostrar(id)
      // Si ya era la del foco nada cambia, y nadie más le devolvería el teclado.
      if (id === activeId) enfocarTerminal()
    },
    [activeId, dePaneles],
  )

  useEffect(() => {
    const offSessions = window.estacion.onSessions((next) => {
      setSessions(next)
      sesionesRef.current = next
      conservarBloques(new Set(next.map((s) => s.id)))
      olvidarPrompts(new Set(next.map((s) => s.id)))
      // La primera lista es línea base; después, una sesión desconocida es una
      // recién creada (⌘T, ⌘J) y pasa al frente.
      const previas = conocidas.current
      conocidas.current = new Set(next.map((s) => s.id))
      // Las de los intentos las abre el daemon: están ahí para mirarlas, sin quitarle el sitio a nadie.
      const propias = next.filter((s) => !esDeIntento(s))
      const nuevas = previas === null ? [] : propias.filter((s) => !previas.has(s.id))
      // Sin comando propio y recién abierta: nadie le ha enviado nada todavía.
      for (const s of nuevas) {
        if (s.command !== null) continue
        anotarIntacta(s.id)
        alLlegarConLinea(s.id, s.cwd)
      }
      if (recienConectado.current) {
        void window.estacion
          .admiteMesa()
          .catch(() => false)
          .then(setConMesa)
      }
      const reabriendo = recienConectado.current ? espacio.alConectar(next, previas !== null) : espacio.reabriendo()
      recienConectado.current = false
      const primera = primeraTerminalViva(propias, home)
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
      }
    })
    // Volver a pedir la lista al reconectar no es redundante: el demonio que
    // responde puede no ser el que se cayó, y sin esta petición el panel se
    // queda enseñando las sesiones del muerto, con su punto de vivas incluido.
    const offStatus = window.estacion.onStatus((next) => {
      setStatus(next)
      if (next === 'connected') {
        recienConectado.current = true
        window.estacion.list()
      }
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
    })
    const offError = window.estacion.onError((error) => {
      fallar('Daemon', error.message)
      dePaneles.olvidarEsperas()
      noHabraTerminal()
      // Si lo que falló fue la terminal de arranque, que al menos se vea cómo seguir.
      if (conocidas.current !== null && sesionesRef.current.length === 0) setSinTerminales(true)
    })
    window.estacion.list()
    // Apretón de manos, no carrera: la primera configuración se PIDE aquí, ya
    // suscritos. El proceso principal la mandaba en `did-finish-load` dando por
    // hecho que para entonces esta suscripción existía, pero el montaje de React
    // espera a que carguen las fuentes y nada ordena las dos cosas; perder la
    // carrera dejaba `~/.fi/config.json` sin aplicar, en silencio.
    window.estacion.pedirConfig()
    return () => {
      offSessions?.()
      offStatus?.()
      offConfig?.()
      offError?.()
    }
  }, [avisarEnBarra, dePaneles, espacio, fallar, home])

  useEffect(() => vigilarTeclas(), [])
  useEffect(() => escucharAtajos(), [])

  useEffect(() => {
    return alRecibirAccion((accion) => {
      const sobreDialogo = document.querySelector('dialog[open]:not(.paleta)') !== null
      if (accion === 'paleta' || accion === 'agentes' || accion === 'proyectos') {
        const modo = accion === 'paleta' ? 'comandos' : accion
        // Sin conexión no hay nada que abrir; sobre un diálogo, primero se responde.
        if ((modo !== 'comandos' && status !== 'connected') || sobreDialogo) return
        if (mesa !== null) cerrarFranja()
        cerrarMesa()
        setPaleta((actual) => (actual === modo ? null : modo))
        return
      }
      if (accion === 'abrir-mesa' || (accion === 'mesa' && conMesa && mesa === null)) {
        // Un aviso de macOS no la empieza de nuevo: se perdería lo escrito.
        if (status === 'connected' && !sobreDialogo && mesa === null) abrirMesa()
        return
      }
      cerrarFranja()
      setPaleta(null)
      cerrarMesa()
      if (activeId !== null && !sobreDialogo && dePaneles.alRecibirAccion(accion)) return
      if (accion.startsWith('dividir-')) {
        if (activeId !== null && !sobreDialogo) abrirTerminal(null, accion === 'dividir-derecha' ? 'fila' : 'columna')
      } else if (accion === 'repetir-al-lado') {
        if (!sobreDialogo) void repetirAlLado()
      } else if (accion === 'nueva-terminal') crearSesion()
      else if (accion === 'matar' && activeId) solicitarTerminarTerminal(activeId)
      else if (accion.startsWith('sesion-')) {
        const destino = ordenVisual[Number(accion.slice('sesion-'.length)) - 1]
        if (destino !== undefined) seleccionarTerminal(destino.id)
      } else if (esAccionDeFuente(accion)) {
        // «Tamaño original» vuelve al tamaño del archivo, no a la constante
        // del código: los topes y el default viven en config-tipos.
        setFontSize((f) => tamanoTrasAccion(accion, f, config?.fontSize ?? CONFIG_POR_DEFECTO.fontSize))
      } else if (accion === 'alternar-sidebar') {
        llevarFocoAlBoton(ocultaSidebar ? 'ocultar' : 'mostrar')
        setOcultaSidebar(!ocultaSidebar)
      } else if (accion === 'mesa') {
        // Con la mesa ya abierta, o con un daemon que no la tiene: a la primera que te necesita.
        if (siguienteAtencion !== null) seleccionarTerminal(siguienteAtencion)
      } else if (accion === 'terminal-anterior') {
        if (!sobreDialogo) dePaneles.mostrarAnterior()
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
    // crearSesion lee sessions/activeId, y «Tamaño original» lee
    // config: re-suscribir cuando cambien es lo correcto.
  }, [
    abrirMesa,
    abrirTerminal,
    activeId,
    cerrarMesa,
    conMesa,
    config,
    crearSesion,
    dePaneles,
    mesa,
    ocultaSidebar,
    ordenVisual,
    repetirAlLado,
    seleccionarTerminal,
    siguienteAtencion,
    solicitarTerminarTerminal,
    status,
  ])

  const mostrarSidebar = () => {
    llevarFocoAlBoton('ocultar')
    setOcultaSidebar(false)
  }

  const mostrarTerminal = (id: string, destino: Destino) => {
    if (destino === 'derecha') dePaneles.mostrarAlLado(id)
    else dePaneles.mostrar(id)
  }
  const crearEn = (terminal: Parameters<typeof crear>[0], destino: Destino) => {
    if (destino !== 'derecha' || !crear(terminal, 'fila')) crear(terminal)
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
    mostrar: mostrarTerminal,
    crear: crearEn,
  })
  const deConversaciones = useConversaciones({
    proyectos,
    agentes,
    sesiones: sessions,
    estados,
    home,
    avisarEnBarra,
    mostrar: mostrarTerminal,
    crear: crearEn,
    reabiertas,
    dejarEscrita: espacio.dejarEscrita,
  })
  // Se calcula al pintar: abrir la paleta pinta, y al confirmar se vuelve a comprobar.
  const porReanudar = espacio.reanudables().map(({ id, comando }) => {
    const sesion = sessions.find((una) => una.id === id)
    return { id, comando, nombre: sesion === undefined ? '' : nombreDe(sesion) }
  })

  const verAvisosConfig = () => fallar('config.json', avisosDeConfig(config).join(' · '))
  const intentos = useIntentos({
    home,
    abrir: (terminal) => void crear(terminal),
    irATerminal: seleccionarTerminal,
    abrirComparacion: () => setPaleta('intentos'),
    avisarEnBarra,
    fallar,
  })
  const rutinas = useRutinas({
    home,
    ahora,
    abrirTerminal: (command) => abrirTerminal(command),
    abrirRutinas: () => setPaleta('rutinas'),
    fallar,
  })
  const encargos = useEncargos({
    carpeta: config?.encargos ?? null,
    mirando: mesa !== null,
    proyectos,
    agentes,
    sesiones: sessions,
    home,
    conectado: status === 'connected',
    crear,
    avisarEnBarra,
    fallar,
  })
  const filasMesa = filasDeMesa({
    // Un intento ya tiene su fila, que dice en qué vuelta va.
    sesiones: sessions.filter((sesion) => !esDeIntento(sesion)),
    estados: estados ?? [],
    ajenas: [...rutinas.pendientes, ...intentos.filas, ...encargos.filas, ...(mesa?.deVoz ? [mesa.deVoz] : [])],
    nombreDe,
    esAgente: (sesion) =>
      !comandoTerminado(estados?.find(({ id }) => id === sesion.id) ?? null) &&
      lanzamientoEnCurso(
        sesion.command,
        agentes,
        lanzamientos.get(sesion.id),
        leerBloques(sesion.id)?.cerrados ?? 0,
      ) !== null,
    esBucle: (sesion) => refDeBucle(sesion.command) !== null,
    numeroDe: (id) => {
      const puesto = ordenVisual.findIndex((sesion) => sesion.id === id) + 1
      return puesto >= 1 && puesto <= 9 ? puesto : null
    },
    irATerminal: seleccionarTerminal,
    darPorVista: (id, seq) => window.estacion.atencionVista(id, seq),
  })
  // Lo escrito para una que ya no tiene fila se ofrece, una vez, al cerrar la mesa.
  const huerfanos = Object.keys(borradores).filter((fila) => mesa === null && !filasMesa.some(({ id }) => id === fila))
  if (huerfanos.length > 0) {
    setBorradores(Object.fromEntries(Object.entries(borradores).filter(([fila]) => !huerfanos.includes(fila))))
    const textos = huerfanos.map((fila) => borradores[fila]!.texto).filter((texto) => texto.trim() !== '')
    if (textos.length > 0) conservar({ texto: textos.join('\n\n'), porque: 'Quedó sin enviar: ese agente ya no está' })
  }
  const ultima = paneles.recientes.find((id) => filasMesa.some(({ sesion }) => sesion === id))
  const ultimaUsada = ultima === undefined ? null : `terminal-${ultima}`
  /** Los agentes a los que se les puede hablar por su proyecto, del último que se usó al primero. */
  const agentesAbiertos = (): AgenteAbierto[] => {
    const uso = (id: string) => paneles.recientes.indexOf(id) + 1 || Infinity
    return sessions
      .filter(({ id, alive }) => alive && !soloLectura.has(id) && filasMesa.some(({ sesion }) => sesion === id))
      .sort((a, b) => uso(a.id) - uso(b.id) || b.createdAt - a.createdAt)
      .flatMap((sesion): AgenteAbierto[] => {
        const atencion = estados?.find(({ id }) => id === sesion.id) ?? null
        if (comandoTerminado(atencion) || reabiertas.get(sesion.id)?.fase === 'escrita') return []
        const suyo = procesoDeSesion(conOrigen(sesion, reabiertas), proyectos, home, agentes)
        if (suyo?.proceso.agente)
          return [{ sesion: sesion.id, proyecto: suyo.proyecto.id, agente: suyo.proceso.agente }]
        const cerrados = leerBloques(sesion.id)?.cerrados ?? 0
        const lanzado = lanzamientoEnCurso(sesion.command, agentes, lanzamientos.get(sesion.id), cerrados)
        if (lanzado === null) return []
        const proyecto = proyectos.find(({ carpeta }) => expandirCarpeta(carpeta, home) === sesion.cwd)
        return [{ sesion: sesion.id, proyecto: proyecto?.id ?? null, agente: lanzado.agente.id }]
      })
  }
  const dirigir = (texto: string, desde: string): boolean => {
    if (!conMesa || status !== 'connected' || document.querySelector('dialog[open]') !== null) return false
    const dicho = reconocerDestino(texto, proyectos, agentes)
    if (dicho === null) return false
    const destino = destinoDeVoz(dicho, agentesAbiertos(), desde, (id, pedido) => {
      const suyos = proyectos.find((proyecto) => proyecto.id === id)?.procesos ?? []
      const candidatos = pedido === null ? suyos.map(({ agente }) => agente) : [pedido]
      return candidatos.find((uno) => agentes.some((a) => a.id === uno && a.integracion !== 'ninguna')) ?? null
    })
    if (destino === null) return false
    const poner = (fila: string, deVoz?: FilaAjena) => {
      const previo = borradores[fila]?.texto ?? ''
      ponerVoz({ dicho: texto, encargo: dicho.texto, previo, sesion: desde, fila })
      abrirMesa({ fila, conTexto: true, ...(deVoz && { deVoz }) })
      setBorradores((actuales) => ({ ...actuales, [fila]: { texto: trasLoPrevio(previo, dicho.texto), seq: null } }))
    }
    if ('sesion' in destino) {
      poner(`terminal-${destino.sesion}`)
      return true
    }
    const proyecto = proyectos.find(({ id }) => id === destino.abrir.proyecto)!
    const agente = agentes.find(({ id }) => id === destino.abrir.agente)!
    const deVoz: FilaAjena = {
      id: 'voz',
      titulo: `abrir ${agente.nombre} en ${proyecto.nombre}`,
      detalle: 'empieza con lo que escribas',
      cuando: null,
      admiteTexto: true,
      vistazo: [`${shortenPath(expandirCarpeta(proyecto.carpeta, home), home)} · ${comandoDeAgente(agente, null)}`],
      abrir: (escrito) => {
        const encargo = textoParaAgente(escrito).trim()
        void deProyectos.encargar(proyecto, agente, encargo).then((abierto) => {
          if (!abierto) conservar({ texto: encargo, porque: `No se pudo abrir ${agente.nombre} en ${proyecto.nombre}` })
        })
      },
    }
    poner(deVoz.id, deVoz)
    return true
  }
  useLayoutEffect(() => {
    dirigirRef.current = dirigir
  })
  const deAnadir = useAnadirProyecto({
    carpeta: sesionActiva?.liveCwd ?? null,
    mirando: paleta === 'proyectos',
    proyectos,
    avisarEnBarra,
    fallar,
  })
  const enviarAGrok = useEnvioAGrok({ terminal: activeId, ofreciendo: paleta === 'comandos', avisarEnBarra, fallar })
  const terminarActualizacion = actualizacion.pendiente ? actualizacion.pedir : null
  const comandos = construirComandos({
    conectado: status === 'connected',
    enTerminal: activeId !== null,
    sesiones: ordenVisual.map((sesion) => ({
      id: sesion.id,
      titulo: nombreDe(sesion),
      detalle: shortenPath(sesion.liveCwd, home),
      estado: textoDeAtencion(estados?.find(({ id }) => id === sesion.id) ?? null),
    })),
    paneles: paneles.cuantos,
    puedeDividir: paneles.cuantos < MAX_HOJAS,
    ampliado: paneles.ampliado,
    hayAtencion: siguienteAtencion !== null,
    mesa: conMesa,
    rutinas: rutinas.deRutinas.vistas.length,
    reanudables: porReanudar.length,
    reanudarAgente: activeId !== null && puedeEscribirse ? espacio.reanudacion(activeId) : null,
    terminarActualizacion,
    dictar,
    enviarAGrok,
    emitir: emitirAccion,
    abrirSelectorAgentes: () => setPaleta('agentes'),
    abrirSelectorProyectos: () => setPaleta('proyectos'),
    abrirReanudar: () => setPaleta('reanudar'),
    abrirRutinas: () => setPaleta('rutinas'),
    abrirConfig: deAnadir.onAbrirConfig,
  })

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
              (refDeBucle(sesionActiva.command) !== null || esDeIntento(sesionActiva)) &&
              (bloques?.cerrados ?? 0) === 0 &&
              !bucleTerminado(atencionActiva),
            rama,
          },
    onAbrirAgentes: () => emitirAccion('agentes'),
    onCopiarRuta: (ruta) => {
      window.estacion.escribirPortapapeles(ruta).catch((error: unknown) => {
        fallar('Copiar ruta', error)
      })
    },
    atencion: otras && { ...otras, nombre: queNecesita && nombreDe(queNecesita) },
    // Un daemon anterior no tiene mesa para las terminales: como ⌘U, se va a la primera.
    onAtencion: () => emitirAccion(conMesa ? 'abrir-mesa' : 'mesa'),
    onAbrirMesa: () => emitirAccion('abrir-mesa'),
    pendientes: rutinas.pendientes.length + intentos.porComparar + encargos.nuevos,
    avisosConfig: config?.avisos,
    onVerAvisosConfig: verAvisosConfig,
    onTerminarActualizacion: terminarActualizacion,
    dictando: dictando?.escuchando === true,
  })

  const titulo = sesionActiva === undefined ? 'fi' : nombreDe(sesionActiva)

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
        nombreDeCarpeta={carpetaDe}
        home={home}
        onSelect={seleccionarTerminal}
        onRequestKill={solicitarTerminarTerminal}
        onRename={(id, name) => window.estacion.rename(id, name)}
        onAlternar={() => {
          llevarFocoAlBoton('mostrar')
          setOcultaSidebar(true)
        }}
        ancho={anchoSidebar}
        onAjustarAncho={(delta) => setAnchoSidebar((actual) => anchoTrasArrastre(actual, delta))}
        onIniciarArrastreAncho={iniciarArrastreAncho}
        onRestaurarAncho={restaurarAnchoSidebar}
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
          <PanelesView
            disposicion={paneles.pintada}
            montadas={paneles.montadas}
            soloLectura={soloLectura}
            retieneTeclas={espacio.esperaSuLinea}
            fontSize={fontSize}
            fontFamily={config?.fontFamily ?? CONFIG_POR_DEFECTO.fontFamily}
            copiarAlSeleccionar={config?.copiarAlSeleccionar ?? CONFIG_POR_DEFECTO.copiarAlSeleccionar}
            onCopiarSalida={alCopiarSalida}
            onEnlace={setEnlace}
            onCambiar={(siguiente) => dePaneles.cambiar(() => siguiente)}
          />
          {activeId === null && sinTerminales && <EstadoVacio />}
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
              vuelta={espacio.vuelta()}
              trabajando={vivas
                .filter((sesion) => textoDeAtencion(estados?.find(({ id }) => id === sesion.id) ?? null) === 'trabaja')
                .map(nombreDe)}
            />
          )}
        </div>
        <FranjaDictado dictando={dictando?.sesion.startsWith(DE_LA_MESA) ? null : dictando} />
        <DictadoConservadoDialog
          conservado={conservado}
          onCopiar={(texto) => {
            window.estacion.escribirPortapapeles(texto).catch((error: unknown) => {
              fallar('Copiar el dictado', error)
            })
          }}
          onCerrar={olvidarConservado}
        />
        <BarraEstado {...segmentos} aviso={aviso ?? (enlace === null ? null : { texto: enlace, error: false })} />
      </main>
      <PaletaComandos
        modo={paleta}
        comandos={comandos}
        agentes={agentes}
        onAbrirAgente={abrirAgente}
        deProyectos={deProyectos}
        deAnadir={deAnadir}
        deConversaciones={deConversaciones}
        deReanudar={{ terminales: porReanudar, onReanudar: espacio.reanudar }}
        deRutinas={rutinas.deRutinas}
        deIntentos={intentos.deIntentos}
        dictando={dictando}
        onCerrar={() => setPaleta(null)}
      />
      <Mesa
        apertura={mesa}
        filas={filasMesa}
        estados={estados ?? []}
        ahora={ahora}
        responde={conMesa}
        abiertas={new Set(sessions.filter(({ alive }) => alive).map(({ id }) => id))}
        soloLectura={soloLectura}
        dictando={dictando}
        borradores={borradores}
        onBorradores={setBorradores}
        preferida={ultimaUsada}
        onEntrega={(fila, paso) => {
          voz.alEntregar(fila, paso)
          const suya = filasMesa.find(({ id }) => id === fila)
          if (paso === 'hecho' && suya?.sesion) avisarEnBarra(`enviado a ${suya.titulo}`)
        }}
        onCerrar={cerrarMesa}
      />
    </div>
  )
}
