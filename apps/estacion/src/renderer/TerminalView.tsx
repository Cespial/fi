import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebglAddon } from '@xterm/addon-webgl'
import { UnicodeGraphemesAddon } from '@xterm/addon-unicode-graphemes'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal, type ITheme } from '@xterm/xterm'
import { ofrecerAcceso } from './acceso-terminal.js'
import { alRecibirAccion } from './acciones.js'
import { pintarEntreFotogramas } from './salida-sincronizada.js'
import { citar } from './agentes.js'
import { bytesDeBinario } from './binario.js'
import { anotarLineaEnviada, esIntacta, leerBloques, publicarBloques } from './bloques-store.js'
import { empezoAqui, trasDialogoNativo } from './guardia-teclas.js'
import { crearInsercion, recibirDictado, trasElDictado } from './insertar-dictado.js'
import { instalarBloques, type PintorBloques } from './pintor-bloques.js'
import { anotarTecleado, vigilarPrompt } from './prompt-vacio.js'
import { leerFilas, type SalidaPedida } from './salida-terminal.js'
import { crearFiltroSoloLectura } from './solo-lectura.js'
import { leerDecoracionesBusqueda, leerTemaXterm, observarTema } from './tema-xterm.js'
import { LINEAS_DE_SCROLLBACK } from '@estacion/protocol/terminal'
import { BarraBusqueda } from './BarraBusqueda.js'
import { esUrlSegura } from '../shared/url-segura.js'
import { destinoQueNoDice } from '../shared/enlaces.js'
import { motivoPegadoRechazado, pegarConConfirmacion } from '../shared/pegado-seguro.js'

const REDUCIR_MOVIMIENTO = '(prefers-reduced-motion: reduce)'
const DURACION_SCROLL_MS = 120
/** Lo que manda ⌥↵: Claude Code y Codex bajan de línea sin enviar. ⇧↵ en xterm es un Enter cualquiera. */
const SALTO_SIN_ENVIAR = '\x1b\r'
/** ⌃V: Claude Code y Codex leen entonces la imagen del portapapeles. */
const PEGAR_IMAGEN = '\x16'

/** En el prompt del shell, ⌃V haría literal la siguiente tecla. */
const enElPrompt = (sessionId: string) => leerBloques(sessionId)?.enPrompt === true || esIntacta(sessionId)

function temaActual(): ITheme {
  return {
    ...leerTemaXterm(getComputedStyle(document.documentElement)),
    // Al fijar el ancho de la barra, xterm dibuja también su regla de
    // coincidencias, con un filete negro que aquí sobra.
    overviewRulerBorder: '#00000000',
  }
}

// Sin `decorations` el addon ni siquiera dispara `onDidChangeResults` (corta
// con `if (!hasDecorations) return`). Se leen en cada búsqueda para seguir el tema.
function decoracionesBusqueda() {
  return leerDecoracionesBusqueda(getComputedStyle(document.documentElement))
}

interface Props {
  sessionId: string
  visible: boolean
  fontSize: number
  fontFamily: string
  copiarAlSeleccionar: boolean
  /** Es la del panel con foco: solo ella recibe el teclado y las acciones del menú. Sin decirlo, la visible. */
  conFoco?: boolean
  /** No envía al proceso teclas, ratón, foco ni pegado; sí lo que contesta el propio emulador. */
  soloLectura?: boolean
  /** Se consulta con cada tecla: `true` la descarta, como en solo lectura. */
  retieneTeclas?: (sesion: string) => boolean
  /** Cambia cuando la caja que la contiene cambia de tamaño sin que cambie la ventana. */
  medida?: string
  /** Se pidió copiar la salida de un comando. */
  onCopiarSalida?: (salida: SalidaPedida) => void
  /** A dónde lleva de verdad el enlace bajo el ratón, si su texto no lo dice; `null` al salir de él. */
  onEnlace?: (destino: string | null) => void
}

/**
 * Ruta única de pegado. `Terminal.paste`, a diferencia de escribir directo al
 * IPC, respeta el modo bracketed-paste que haya anunciado el programa del PTY.
 */
function pegarEnTerminal(term: Terminal, texto: string): void {
  const rechazo = motivoPegadoRechazado(texto)
  if (rechazo !== null) {
    window.alert(rechazo)
    trasDialogoNativo()
    return
  }
  pegarConConfirmacion(
    texto,
    (aceptado) => term.paste(aceptado),
    (mensaje) => {
      const aceptado = window.confirm(mensaje)
      trasDialogoNativo()
      return aceptado
    },
    term.modes.bracketedPasteMode,
  )
}

/** Un ancestro oculto también cuenta: ahí no hay medidas, y ajustar mandaría al proceso una rejilla mínima. */
const estaOculta = (wrap: HTMLElement | null) => wrap === null || wrap.closest('[hidden]') !== null

const SOLTAR_LIENZO_MS = 30_000

Terminal.strings.promptLabel = 'Entrada de la terminal'

/** El fallback de xterm es su renderizador DOM: funciona, pero conviene saber que estamos en él. */
function ponerLienzo(term: Terminal, alPerderlo: () => void): WebglAddon | null {
  try {
    const webgl = new WebglAddon()
    // Sin esto, perder el contexto WebGL deja la pantalla negra para siempre.
    webgl.onContextLoss(() => {
      webgl.dispose()
      alPerderlo()
    })
    term.loadAddon(webgl)
    return webgl
  } catch (error) {
    console.warn('WebGL no disponible; usando renderizador DOM', error)
    return null
  }
}

/** xterm quita el canvas, pero su memoria gráfica espera al recolector, que en reposo puede no pasar nunca. */
function quitarLienzo(term: Terminal, webgl: WebglAddon): void {
  const lienzos = [...(term.element?.querySelectorAll('canvas') ?? [])]
  webgl.dispose()
  for (const lienzo of lienzos) {
    if (!lienzo.isConnected) lienzo.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext()
  }
}

export function TerminalView({
  sessionId,
  visible,
  fontSize,
  fontFamily,
  copiarAlSeleccionar,
  conFoco = visible,
  soloLectura = false,
  retieneTeclas,
  medida,
  onCopiarSalida,
  onEnlace,
}: Props) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal>(null)
  const webglRef = useRef<WebglAddon | null>(null)
  const fitRef = useRef<FitAddon>(null)
  const searchRef = useRef<SearchAddon>(null)
  const bloquesRef = useRef<PintorBloques>(null)
  const attachedRef = useRef(false)
  const rafResizeRef = useRef(0)
  const textoBuscadoRef = useRef('')
  const [conectado, setConectado] = useState(false)
  const [buscando, setBuscando] = useState(false)
  const [resultados, setResultados] = useState({ indice: -1, total: 0 })
  // Un ref, no la prop directa: el efecto de montaje solo depende de sessionId,
  // así que si el copy-on-select leyera la prop capturada, cambiar la
  // configuración no se enteraría sin recrear el terminal entero.
  const copiarRef = useRef(copiarAlSeleccionar)
  useEffect(() => {
    copiarRef.current = copiarAlSeleccionar
  }, [copiarAlSeleccionar])
  const enlaceRef = useRef(onEnlace)
  useEffect(() => {
    enlaceRef.current = onEnlace
  }, [onEnlace])
  /** Si ahora mismo no puede salir nada del usuario hacia el proceso. */
  const cerradaRef = useRef(() => soloLectura)
  /** La selección o, si no hay, la salida del último comando. */
  const elegidoRef = useRef((): SalidaPedida => {
    const texto = termRef.current?.getSelection() ?? ''
    if (texto === '') return bloquesRef.current?.salida() ?? null
    return { texto, lineas: texto.split('\n').length, recortada: false }
  })
  const pegar = (term: Terminal, texto: string) => {
    if (!cerradaRef.current()) pegarEnTerminal(term, texto)
  }
  // El copy-on-select solo puede copiar lo que selecciona el USUARIO con el
  // ratón. `@xterm/addon-search` resalta cada coincidencia llamando a
  // `terminal.select(...)`, y eso dispara `onSelectionChange`: como la búsqueda
  // es incremental, cada tecla escrita en la barra —y cada Enter, y cada
  // Shift+Enter— pisaba el portapapeles con un trozo del scrollback. El usuario
  // copiaba un comando en otra app, pulsaba Cmd+F para buscar dónde pegarlo,
  // escribía tres letras y lo copiado había desaparecido. Por eso el
  // copy-on-select se suprime mientras la barra está abierta.
  // Mismo patrón que `copiarRef` y por el mismo motivo: un ref, porque el
  // efecto de montaje solo depende de sessionId —recrearlo perdería la
  // pantalla— y el valor tiene que leerse EN EL EVENTO, no capturado al montar.
  const buscandoRef = useRef(false)
  useEffect(() => {
    buscandoRef.current = buscando
  }, [buscando])
  // Se levanta solo mientras corre una selección que hace el programa
  // («Seleccionar todo» del menú contextual): sin esto copiaba en silencio
  // hasta 10.000 líneas de scrollback.
  const seleccionDelProgramaRef = useRef(false)

  // De layout, como el que la muestra: ese ajusta el tamaño antes de pintar y
  // necesita la terminal ya creada.
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return

    const abrirLink = (uri: string) => {
      if (esUrlSegura(uri)) window.estacion.abrirUrl(uri)
    }

    // jsdom no implementa matchMedia.
    const movimientoReducido = typeof window.matchMedia === 'function' ? window.matchMedia(REDUCIR_MOVIMIENTO) : null

    // Sin @xterm/addon-ligatures a propósito: exige APIs de Node que el
    // renderer aislado (contextIsolation) no tiene. Decisión del plan UX.
    //
    // La fuente sale de las props —que ya vienen del archivo de configuración—,
    // no de constantes copiadas aquí: con `{"fontSize": 18}` el terminal nacía
    // a 13 y solo lo corregía el efecto de `fontSize` un instante después. Los
    // efectos de abajo siguen encargándose de los cambios posteriores, así que
    // capturarlas al montar es correcto.
    const term = new Terminal({
      fontFamily,
      fontSize,
      scrollback: LINEAS_DE_SCROLLBACK,
      fontWeight: '400',
      fontWeightBold: '600',
      lineHeight: 1,
      cursorStyle: 'block',
      cursorBlink: false,
      cursorInactiveStyle: 'outline',
      smoothScrollDuration: movimientoReducido?.matches ? 0 : DURACION_SCROLL_MS,
      // También es el ancho de la barra de scroll, y el que FitAddon le resta
      // a la rejilla (14 px si no se dice nada).
      overviewRuler: { width: 6 },
      // Como Ghostty (bold-color = null): la negrita cambia de peso, nunca de
      // color. El default de xterm la saltaba al color brillante.
      drawBoldTextInBrightColors: false,
      allowProposedApi: true,
      // Solo contestar qué tamaño tiene; mover o cambiar la ventana sigue negado.
      windowOptions: { getWinSizePixels: true, getCellSizePixels: true, getWinSizeChars: true },
      // Más abajo se reemplaza con el valor autoritativo de Electron y sigue
      // sus cambios en vivo. Durante esa consulta breve el fallback inclusivo
      // es `true`: un fallo IPC no debe volver invisible el terminal al lector.
      screenReaderMode: true,
      // Los colores ANSI son datos del proceso: una aplicación puede pedir
      // casi el mismo color del fondo del tema. xterm ajusta esos pares en el
      // render para conservar contraste AA sin reescribir el scrollback.
      minimumContrastRatio: 4.5,
      theme: temaActual(),
      // xterm instala un proveedor OSC 8 aunque WebLinksAddon tenga handler
      // propio. Sin este handler, su fallback pide confirmación y después usa
      // window.open(), creando una BrowserWindow privilegiada en Electron.
      linkHandler: {
        activate: (_evento, uri) => abrirLink(uri),
        // Un enlace OSC 8 puede decir una dirección y llevar a otra.
        hover: (_evento, uri, { start, end }) => {
          const linea = term.buffer.active.getLine(start.y - 1)
          const dice = start.y === end.y ? linea?.translateToString(false, start.x - 1, end.x) : undefined
          enlaceRef.current?.(destinoQueNoDice(uri, dice ?? ''))
        },
        leave: () => enlaceRef.current?.(null),
        allowNonHttpProtocols: false,
      },
    })
    let disposed = false
    let accessibilityChanges = 0
    const offAccessibilitySupportChanged = window.estacion.onAccessibilitySupportChanged((enabled) => {
      accessibilityChanges++
      term.options.screenReaderMode = enabled
    })
    // Suscribirse antes de leer cierra la carrera entre el snapshot inicial y
    // `accessibility-support-changed`. Si llega un evento mientras el invoke
    // está en vuelo, ese evento más reciente gana sobre la respuesta obsoleta.
    const changesBeforeInitialRead = accessibilityChanges
    void window.estacion
      .accessibilitySupportEnabled()
      .then((enabled) => {
        if (!disposed && accessibilityChanges === changesBeforeInitialRead) {
          term.options.screenReaderMode = enabled
        }
      })
      .catch((error: unknown) => {
        if (!disposed) console.warn('no se pudo consultar el soporte de accesibilidad', error)
      })
    const fit = new FitAddon()
    term.loadAddon(fit)
    // Un emoji ocupa dos columnas, como lo cuentan las TUI. El daemon carga lo mismo.
    term.loadAddon(new UnicodeGraphemesAddon())
    const search = new SearchAddon()
    term.loadAddon(search)
    searchRef.current = search
    const offResultados = search.onDidChangeResults(({ resultIndex, resultCount }) => {
      setResultados({ indice: resultIndex, total: resultCount })
    })
    term.open(host)
    webglRef.current = ponerLienzo(term, () => (webglRef.current = null))
    term.loadAddon(new WebLinksAddon((_evento, uri) => abrirLink(uri)))

    // Copy-on-select, el default de Ghostty: seleccionar ya copia, sin Cmd+C.
    // Configurable desde el archivo; por eso consulta el ref, no la prop.
    const offSeleccion = term.onSelectionChange(() => {
      if (!copiarRef.current) return
      // Solo las selecciones del usuario llegan al portapapeles: las que hace
      // el programa —el resaltado de la búsqueda, «Seleccionar todo»— entran
      // por este mismo evento y destruirían lo que el usuario tuviera copiado.
      if (buscandoRef.current || seleccionDelProgramaRef.current) return
      const seleccion = term.getSelection()
      if (seleccion === '') return
      // Chromium rechaza con NotAllowedError si el documento no tiene foco:
      // sin este catch el fallo queda invisible y el usuario cree que copió.
      window.estacion.escribirPortapapeles(seleccion).catch((error: unknown) => {
        console.warn('el portapapeles rechazó la escritura de la selección', error)
      })
    })
    termRef.current = term
    fitRef.current = fit

    const bloques = instalarBloques(term, host, (estado) => publicarBloques(sessionId, estado), leerBloques(sessionId))
    bloquesRef.current = bloques
    // Después de los bloques: xterm pregunta primero al último, y ellos se quedan con la marca.
    const dejarDeVigilar = vigilarPrompt(term, sessionId)
    const offFotogramas = pintarEntreFotogramas(term)
    const offPantalla = term.buffer.onBufferChange((activa) => {
      wrapRef.current?.classList.toggle('en-alterna', activa.type === 'alternate')
    })
    const offTema = observarTema(() => {
      term.options.theme = temaActual()
    })
    const onMovimiento = () => {
      term.options.smoothScrollDuration = movimientoReducido?.matches ? 0 : DURACION_SCROLL_MS
    }
    movimientoReducido?.addEventListener('change', onMovimiento)

    let ultimaSalida = performance.now()
    const offAcceso = ofrecerAcceso(sessionId, {
      admitePegado: () => term.modes.bracketedPasteMode,
      quietaHace: () => performance.now() - ultimaSalida,
      pantalla: () => leerFilas(term.buffer.active, term.buffer.active.baseY, term.buffer.active.baseY + term.rows, 0),
      elegido: () => elegidoRef.current(),
    })
    const offOutput = window.estacion.onOutput((id, generation, sequence, data) => {
      if (id !== sessionId) return
      ultimaSalida = performance.now()
      // El callback es el crédito: main no cruza el siguiente chunk por
      // Electron hasta que xterm terminó de parsear este. Confirmar antes de
      // aquí volvería a convertir el socket acotado en una cola sin límite.
      term.write(data, () => {
        window.estacion.outputAck(sessionId, generation, sequence)
      })
    })
    const offAttached = window.estacion.onAttached((id, snapshot, generation) => {
      if (id !== sessionId) return
      setConectado(true)
      term.reset()
      wrapRef.current?.classList.toggle('en-alterna', term.buffer.active.type === 'alternate')
      // También se acredita el snapshot: el daemon puede haber acumulado
      // salida viva detrás del marcador y no debe adelantarse a este parseo.
      term.write(snapshot, () => {
        // Aquí y no al resetear: xterm aún podía tener por parsear salida
        // anterior al snapshot, con marcas que ya no corresponden.
        bloques.reiniciar()
        window.estacion.attachedAck(sessionId, generation)
      })
    })
    const offPtyResync = window.estacion.onPtyResync((id, reason) => {
      if (id !== sessionId || !attachedRef.current) return
      console.warn(`re-sincronizando la terminal: ${reason}`)
      // main ya hizo detach y vació todo lo no acreditado. Este attach nuevo
      // solicita un snapshot autoritativo; no se intenta reutilizar el stream.
      window.estacion.attach(sessionId, term.cols, term.rows)
    })

    term.attachCustomKeyEventHandler((evento) => {
      if (evento.type !== 'keydown') return true
      if (!empezoAqui(evento)) {
        evento.preventDefault()
        return false
      }
      // Con lector de pantalla xterm no la cancela, y el navegador se llevaría el foco a otra parte.
      if (evento.key === 'Tab') evento.preventDefault()
      const soloMayus = evento.shiftKey && !evento.ctrlKey && !evento.altKey && !evento.metaKey
      // 229: el Enter que acepta lo que se está componiendo.
      if (evento.key !== 'Enter' || !soloMayus || evento.isComposing || evento.keyCode === 229) return true
      evento.preventDefault()
      term.input(SALTO_SIN_ENVIAR)
      return false
    })

    // Por la vía de pegado y sin preguntar: lo dictado es siempre una sola línea.
    let dictando = false
    const insercion = crearInsercion((texto) => {
      dictando = true
      term.paste(texto)
      dictando = false
    })
    const offDictado = recibirDictado(sessionId, (texto) => {
      // Sin enganchar, el daemon no admitiría lo que se le mande.
      if (cerradaRef.current() || !attachedRef.current) return false
      insercion.escribir(texto)
      return true
    })

    const puedeSalir = crearFiltroSoloLectura(term)
    const enviar = (data: string) => {
      if (data !== SALTO_SIN_ENVIAR && /[\r\n]/.test(data)) {
        bloques.lineaEnviada()
        anotarLineaEnviada(sessionId)
      }
      window.estacion.input(sessionId, data)
    }
    /** Lo que sale del usuario, y no de la propia terminal. */
    const enviarSuyo = (data: string) => {
      anotarTecleado(sessionId, data)
      enviar(data)
    }
    term.onData((data) => {
      const automatica = puedeSalir(data)
      if (cerradaRef.current() && !automatica) return
      if (automatica) return enviar(data)
      if (dictando) return enviarSuyo(data)
      trasElDictado(sessionId, () => {
        insercion.vaciar()
        enviarSuyo(data)
      })
    })
    // xterm emite la codificación legacy del ratón por onBinary, no por
    // onData. Sin esta línea ninguna TUI recibe un clic.
    term.onBinary((data) => {
      if (!cerradaRef.current()) window.estacion.inputBytes(sessionId, bytesDeBinario(data))
    })

    // Se consulta el DOM (`estaOculta`) en vez de la prop `visible`: este
    // efecto solo depende de sessionId, así que la prop quedaría capturada y
    // obsoleta. El `hidden` vive en el envoltorio, no en `host`, desde que la
    // barra de búsqueda necesita superponerse al host sin ocultarse con él.
    const onResize = () => {
      if (estaOculta(wrapRef.current)) return
      if (rafResizeRef.current) return
      rafResizeRef.current = requestAnimationFrame(() => {
        rafResizeRef.current = 0
        // Pudo ocultarse entre el aviso y el fotograma.
        if (estaOculta(wrapRef.current)) return
        const colsAntes = term.cols
        const rowsAntes = term.rows
        fit.fit()
        // SIGWINCH solo si la rejilla cambió de verdad: arrastrar la ventana
        // deja de bombardear al demonio 60 veces por segundo.
        if (term.cols !== colsAntes || term.rows !== rowsAntes) {
          window.estacion.resize(sessionId, term.cols, term.rows)
        }
      })
    }
    window.addEventListener('resize', onResize)

    const onContextMenu = (evento: MouseEvent) => {
      evento.preventDefault()
      window.estacion.menuContextual(term.getSelection() !== '')
    }
    host.addEventListener('contextmenu', onContextMenu)

    // Cmd+V, la opción Paste del menú nativo y cualquier pegado del textarea
    // de xterm terminan aquí antes que el listener interno del emulador. Eso
    // permite confirmar texto multilínea y luego usar una única ruta segura.
    const onPaste = (evento: ClipboardEvent) => {
      evento.preventDefault()
      evento.stopImmediatePropagation()
      const texto = evento.clipboardData?.getData('text/plain')
      if (texto !== undefined) {
        const conImagen = [...(evento.clipboardData?.items ?? [])].some(
          ({ kind, type }) => kind === 'file' && type.startsWith('image/'),
        )
        if (texto !== '') pegar(term, texto)
        else if (conImagen && !enElPrompt(sessionId)) term.input(PEGAR_IMAGEN)
        return
      }
      window.estacion
        .leerPortapapeles()
        .then((leido) => pegar(term, leido))
        .catch((error: unknown) => {
          console.warn('el portapapeles rechazó la lectura de pegar', error)
        })
    }
    host.addEventListener('paste', onPaste, true)

    // Se evita aunque no se escriba nada: si no, la ventana intentaría abrir el archivo.
    const onArrastrar = (evento: DragEvent) => {
      if (!evento.dataTransfer?.types.includes('Files')) return
      evento.preventDefault()
      evento.dataTransfer.dropEffect = cerradaRef.current() ? 'none' : 'copy'
    }
    const onSoltar = (evento: DragEvent) => {
      if (!evento.dataTransfer?.types.includes('Files')) return
      evento.preventDefault()
      const rutas = [...evento.dataTransfer.files]
        .map((archivo) => window.estacion.rutaDeArchivo(archivo))
        .filter((ruta) => ruta !== null)
      if (rutas.length === 0) return
      pegar(term, `${rutas.map(citar).join(' ')} `)
      term.focus()
    }
    host.addEventListener('dragover', onArrastrar)
    host.addEventListener('drop', onSoltar)

    return () => {
      disposed = true
      dejarDeVigilar()
      enlaceRef.current?.(null)
      insercion.vaciar()
      offDictado()
      offAcceso()
      window.removeEventListener('resize', onResize)
      host.removeEventListener('contextmenu', onContextMenu)
      host.removeEventListener('paste', onPaste, true)
      host.removeEventListener('dragover', onArrastrar)
      host.removeEventListener('drop', onSoltar)
      offOutput()
      offAttached()
      offPtyResync()
      offAccessibilitySupportChanged()
      if (attachedRef.current) {
        window.estacion.detach(sessionId)
        attachedRef.current = false
      }
      if (rafResizeRef.current) cancelAnimationFrame(rafResizeRef.current)
      offResultados.dispose()
      offSeleccion.dispose()
      offPantalla.dispose()
      offFotogramas()
      offTema()
      movimientoReducido?.removeEventListener('change', onMovimiento)
      bloques.dispose()
      term.dispose()
    }
    // fontFamily/fontSize se actualizan en efectos separados para no destruir
    // el buffer; incluirlos aquí recrearía el terminal en cada cambio de zoom.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  useLayoutEffect(() => {
    cerradaRef.current = () => soloLectura || retieneTeclas?.(sessionId) === true
  }, [soloLectura, retieneTeclas, sessionId])

  // Teclear no salta al final del scrollback, y el campo se anuncia como de
  // solo lectura. Copiar, buscar y desplazarse siguen.
  useLayoutEffect(() => {
    const term = termRef.current
    if (!term) return
    term.options.scrollOnUserInput = !soloLectura
    if (term.textarea) term.textarea.readOnly = soloLectura
  }, [soloLectura, sessionId])

  // De layout: con el ajuste después de pintar, volver a mostrarla enseñaría un
  // fotograma con el tamaño de antes.
  useLayoutEffect(() => {
    if (!visible) return
    const term = termRef.current
    const fit = fitRef.current
    if (!term || !fit) return
    const { cols, rows } = term
    const sinLienzo = webglRef.current === null
    if (sinLienzo) webglRef.current = ponerLienzo(term, () => (webglRef.current = null))
    fit.fit()
    if (attachedRef.current) {
      if (sinLienzo || term.cols !== cols || term.rows !== rows) {
        // xterm sigue en pausa hasta que el navegador le avisa de que se ve:
        // mientras, enseñaría la rejilla de antes.
        const clases = wrapRef.current!.classList
        clases.add('ajustando')
        const primerPintado = term.onRender(() => {
          primerPintado.dispose()
          clases.remove('ajustando')
        })
      }
      window.estacion.resize(sessionId, term.cols, term.rows)
    } else {
      // Attach perezoso: una vista que nunca se mostró jamás engancha, así
      // que ninguna sesión de fondo vuelve a degradarse a 80x24.
      attachedRef.current = true
      window.estacion.attach(sessionId, term.cols, term.rows)
    }
  }, [visible, sessionId])

  // El lienzo de una que no se ve gasta unos 60 MB de GPU. Volver pronto a ella no lo rehace.
  useEffect(() => {
    if (visible) return
    const plazo = setTimeout(() => {
      if (webglRef.current !== null && termRef.current !== null) quitarLienzo(termRef.current, webglRef.current)
      webglRef.current = null
    }, SOLTAR_LIENZO_MS)
    return () => clearTimeout(plazo)
  }, [visible, sessionId])

  // Antes de pintar y no por el `resize` de la ventana: ese ajusta dentro de un
  // fotograma y xterm, que borra el lienzo al cambiar de tamaño, no lo redibuja
  // hasta el siguiente. Arrastrando un divisor, eso es un parpadeo continuo.
  useLayoutEffect(() => {
    const term = termRef.current
    if (!term || medida === undefined || !attachedRef.current || estaOculta(wrapRef.current)) return
    const { cols, rows } = term
    fitRef.current?.fit()
    if (term.cols !== cols || term.rows !== rows) window.estacion.resize(sessionId, term.cols, term.rows)
  }, [medida, sessionId])

  useEffect(() => {
    if (visible && conFoco) termRef.current?.focus()
  }, [visible, conFoco, sessionId])

  useEffect(() => {
    // El daemon que contesta puede no ser el que se cayó: hasta su primera lista no se sabe si tiene esta terminal.
    let porReenganchar = false
    const offStatus = window.estacion.onStatus((status) => {
      const term = termRef.current
      // Sin bloque, el cursor dice que lo que se teclee no llega a ninguna parte.
      if (term) term.options.cursorStyle = status === 'connected' ? 'block' : 'underline'
      porReenganchar = status === 'connected' && attachedRef.current
    })
    const offSessions = window.estacion.onSessions((sesiones) => {
      if (!porReenganchar) return
      porReenganchar = false
      const term = termRef.current
      if (term && sesiones.some(({ id }) => id === sessionId)) window.estacion.attach(sessionId, term.cols, term.rows)
    })
    return () => {
      offStatus()
      offSessions()
    }
  }, [sessionId])

  useEffect(() => {
    const term = termRef.current
    const fit = fitRef.current
    if (!term || !fit) return
    term.options.fontFamily = fontFamily
    // Se consulta el envoltorio, no el host: mismo criterio que `onResize`.
    if (estaOculta(wrapRef.current)) return
    fit.fit()
    window.estacion.resize(sessionId, term.cols, term.rows)
  }, [fontFamily, sessionId])

  useEffect(() => {
    const term = termRef.current
    const fit = fitRef.current
    if (!term || !fit) return
    term.options.fontSize = fontSize
    if (estaOculta(wrapRef.current)) return
    fit.fit()
    window.estacion.resize(sessionId, term.cols, term.rows)
  }, [fontSize, sessionId])

  useEffect(() => {
    return alRecibirAccion((accion) => {
      if (!conFoco || estaOculta(wrapRef.current)) return
      if (accion === 'limpiar') {
        // Primero el buffer del demonio (fuente de verdad), luego el local.
        window.estacion.clear(sessionId)
        termRef.current?.clear()
        bloquesRef.current?.limpiar()
      } else if (accion === 'comando-anterior' || accion === 'comando-siguiente') {
        bloquesRef.current?.saltar(accion === 'comando-anterior' ? 'anterior' : 'siguiente')
      } else if (accion === 'copiar-salida') {
        onCopiarSalida?.(elegidoRef.current())
      } else if (accion === 'buscar') {
        setBuscando(true)
        // Ya abierta, vuelve a ella: es donde Esc la cierra.
        wrapRef.current?.querySelector<HTMLElement>('.barra-busqueda input')?.focus()
      } else if (accion === 'copiar') {
        const seleccion = termRef.current?.getSelection() ?? ''
        // Sin este catch, igual que en copy-on-select, un fallo de foco queda
        // invisible: el usuario cree que copió y el portapapeles sigue vacío.
        if (seleccion !== '') {
          window.estacion.escribirPortapapeles(seleccion).catch((error: unknown) => {
            console.warn('el portapapeles rechazó la escritura de copiar', error)
          })
        }
      } else if (accion === 'pegar') {
        window.estacion
          .leerPortapapeles()
          .then((texto) => {
            const term = termRef.current
            if (term) pegar(term, texto)
          })
          .catch((error: unknown) => {
            console.warn('el portapapeles rechazó la lectura de pegar', error)
          })
      } else if (accion === 'seleccionar-todo') {
        // `selectAll` dispara `onSelectionChange` de forma síncrona —xterm hace
        // `refresh()` y `fire()` dentro de la misma llamada—, así que la
        // bandera envuelve exactamente a la llamada. Sin ella, «Seleccionar
        // todo» copiaba hasta 10.000 líneas al portapapeles sin decir nada.
        seleccionDelProgramaRef.current = true
        try {
          termRef.current?.selectAll()
        } finally {
          seleccionDelProgramaRef.current = false
        }
      }
    })
  }, [sessionId, conFoco, onCopiarSalida])

  return (
    <div className="terminal-wrap" ref={wrapRef} hidden={!visible}>
      {!conectado && (
        <div className="fi-progreso terminal-conectando" role="progressbar" aria-label="Conectando la terminal" />
      )}
      {buscando && (
        <BarraBusqueda
          indice={resultados.indice}
          total={resultados.total}
          onBuscar={(t) => {
            textoBuscadoRef.current = t
            if (t === '') {
              // clearDecorations() no dispara onDidChangeResults: sin este reset
              // manual el contador se queda pegado al conteo de la búsqueda anterior.
              searchRef.current?.clearDecorations()
              setResultados({ indice: -1, total: 0 })
            } else {
              searchRef.current?.findNext(t, { incremental: true, decorations: decoracionesBusqueda() })
            }
          }}
          onSiguiente={() =>
            searchRef.current?.findNext(textoBuscadoRef.current, { decorations: decoracionesBusqueda() })
          }
          onAnterior={() =>
            searchRef.current?.findPrevious(textoBuscadoRef.current, { decorations: decoracionesBusqueda() })
          }
          onCerrar={() => {
            searchRef.current?.clearDecorations()
            setResultados({ indice: -1, total: 0 })
            // Sin este reset, reabrir la barra vacía y pulsar Enter repite la
            // búsqueda anterior aunque el campo se vea en blanco.
            textoBuscadoRef.current = ''
            setBuscando(false)
            termRef.current?.focus()
          }}
        />
      )}
      <div className="terminal-host" ref={hostRef} />
    </div>
  )
}
