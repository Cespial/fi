import type { IMarker, Terminal } from '@xterm/xterm'
import type { EstadoBloques } from './bloques-store.js'
import { aplicarMarca, continuar, estadoPublico, falloBloque, leerMarca, MAX_BLOQUES } from './bloques-terminal.js'
import { acabaEnMarcaDeZsh, leerFilas, type SalidaPedida } from './salida-terminal.js'

/** Un comando terminado, donde está ahora en el buffer. */
interface Tramo {
  inicio: IMarker
  /** Donde empieza su salida, debajo de la línea del comando. */
  salida: IMarker
  fin: IMarker
  /** Lo que ocupa su salida en la fila de `fin`, si no acabó en un salto de línea. */
  columnas: number
  /** zsh le puso detrás su `%` de salida sin salto de línea. */
  conMarcaDeZsh: boolean
  /** Solo si falló. */
  barra: HTMLElement | null
}

export interface PintorBloques {
  /** Tras vaciar la pantalla: quita lo dibujado sin olvidar en qué va el shell. */
  limpiar: () => void
  /** Tras un snapshot, que no trae marcas: lo dibujado se va, lo sabido queda. */
  reiniciar: () => void
  /** Se pulsó Enter: puede haber arrancado algo aunque aún no llegue su C. */
  lineaEnviada: () => void
  /** Lleva la vista al comando que empieza antes o después de lo que se ve. Tras el último, al final. */
  saltar: (hacia: 'anterior' | 'siguiente') => void
  /** La del comando elegido con `saltar`, si sigue a la vista; si no, la del último, si ya terminó. */
  salida: () => SalidaPedida
  dispose: () => void
}

/**
 * Dibuja, a partir de las marcas OSC 133, una barra en el margen de los comandos
 * que fallaron. El resto no deja rastro a la vista, pero se recuerda dónde está.
 *
 * No es una decoración de xterm: esas se ocultan en cuanto SU línea sale de la
 * vista, así que la de un comando con más salida que pantalla no se vería nunca;
 * además recortan lo que cae a la izquierda de la rejilla. Va sobre el host y se
 * recoloca al pintar.
 */
export function instalarBloques(
  term: Terminal,
  host: HTMLElement,
  publicar: (estado: EstadoBloques) => void,
  /** Lo último que se supo de esta terminal en una vista anterior. */
  previo: EstadoBloques | null = null,
): PintorBloques {
  let estado = continuar(previo)
  let lineaEnviada = false
  let inicio: IMarker | undefined
  let salida: IMarker | undefined
  /** El `inicio` del comando al que llevó el último salto. */
  let elegido: IMarker | undefined
  /** Se borró la pantalla con el comando en ella, y con ella sus marcadores. */
  let porReponer = false
  let tramos: Tramo[] = []
  let publicacionPendiente = false
  let desechado = false

  /** Lo que se puede afirmar si se deja de mirar ahora mismo. */
  const loSabido = (): EstadoBloques => {
    const publico = estadoPublico(estado)
    return { ...publico, enPrompt: publico.enPrompt && !lineaEnviada }
  }

  const enAlterna = () => term.buffer.active.type === 'alternate'

  // xterm parsea un chunk entero de forma síncrona: un archivo lleno de marcas
  // cuesta así un solo render de React, no uno por marca.
  const programarPublicacion = () => {
    if (publicacionPendiente) return
    publicacionPendiente = true
    queueMicrotask(() => {
      publicacionPendiente = false
      if (!desechado) publicar(estadoPublico(estado))
    })
  }

  const quitar = (tramo: Tramo) => {
    if (!tramos.includes(tramo)) return
    tramos = tramos.filter((otro) => otro !== tramo)
    tramo.fin.dispose()
    tramo.inicio.dispose()
    tramo.salida.dispose()
    tramo.barra?.remove()
  }

  const soltarInicio = () => {
    inicio?.dispose()
    salida?.dispose()
    inicio = salida = undefined
  }

  const quitarTodo = () => {
    soltarInicio()
    for (const tramo of tramos) quitar(tramo)
  }

  const colocarBarras = () => {
    const conBarra = tramos.filter(({ barra }) => barra !== null)
    if (conBarra.length === 0) return
    const pantalla = host.querySelector('.xterm-screen')
    if (pantalla === null || enAlterna()) return
    const altoFila = pantalla.clientHeight / term.rows
    const primera = term.buffer.active.viewportY
    for (const { inicio, fin, barra } of conBarra) {
      // Un inicio ya descartado (línea −1) quedó por encima de todo el scrollback.
      const desde = Math.max(0, inicio.line - primera)
      const hasta = Math.min(term.rows, fin.line - primera)
      barra!.hidden = hasta <= desde
      barra!.style.top = `${desde * altoFila}px`
      barra!.style.height = `${Math.max(0, hasta - desde) * altoFila}px`
    }
  }

  const enLoAlto = () => term.registerMarker(-term.buffer.active.cursorY)

  /** Sin su A (la vista se enganchó con el prompt ya pintado), el comando está justo encima de su salida. */
  const enLaLineaDelComando = () => {
    const { active } = term.buffer
    let subir = Math.min(1, active.cursorY)
    while (subir < active.cursorY && active.getLine(active.baseY + active.cursorY - subir)?.isWrapped) subir++
    return term.registerMarker(-subir)
  }

  /** Tras borrar la pantalla, lo que imprima el comando en curso empieza en lo alto de ella. */
  const reponer = () => {
    if (!porReponer || enAlterna()) return
    porReponer = false
    if (inicio?.isDisposed) inicio = enLoAlto()
    if (salida?.isDisposed) salida = enLoAlto()
  }

  /** Descartado sin que se borrara la pantalla: se fue por arriba del scrollback, y es suyo todo lo que hay. */
  const sirve = (marcador: IMarker | undefined): marcador is IMarker =>
    marcador !== undefined &&
    (!marcador.isDisposed || (!porReponer && term.buffer.normal.length >= term.rows + (term.options.scrollback ?? 0)))

  const cerrarTramo = (fallo: boolean) => {
    // Con el prompt en la primera fila la pantalla se acaba de borrar
    // (`clear`): encima no queda nada que marcar.
    if (enAlterna() || term.buffer.active.cursorY === 0) return soltarInicio()
    const { active } = term.buffer
    const tramo: Tramo = {
      inicio: sirve(inicio) ? inicio : enLoAlto(),
      salida: sirve(salida) ? salida : enLoAlto(),
      fin: term.registerMarker(0),
      columnas: active.cursorX,
      conMarcaDeZsh: acabaEnMarcaDeZsh(active),
      barra: null,
    }
    inicio = salida = undefined
    tramos.push(tramo)
    tramo.fin.onDispose(() => quitar(tramo))
    if (tramos.length > MAX_BLOQUES) quitar(tramos[0]!)
    if (!fallo) return
    const barra = document.createElement('div')
    barra.className = 'bloque-barra-fallo bloque-nuevo'
    // La entrada se anima una vez: volver a mostrarla no la repite.
    barra.addEventListener('animationend', () => barra.classList.remove('bloque-nuevo'), { once: true })
    host.append(barra)
    tramo.barra = barra
    colocarBarras()
  }

  const leerSalida = ({ salida, fin, columnas, conMarcaDeZsh }: Tramo) => {
    const leido = leerFilas(term.buffer.normal, Math.max(0, salida.line), fin.line, columnas)
    const texto = conMarcaDeZsh ? leido.trimEnd().slice(0, -1) : leido
    return { texto, lineas: texto.split('\n').length, recortada: salida.line < 0 }
  }

  /** Sin animación: con ella, dos pulsaciones seguidas partirían del mismo sitio. */
  const irA = (linea: number) => {
    const { smoothScrollDuration } = term.options
    term.options.smoothScrollDuration = 0
    term.scrollToLine(linea)
    term.options.smoothScrollDuration = smoothScrollDuration
  }

  const marcas = term.parser.registerOscHandler(133, (datos) => {
    const marca = leerMarca(datos)
    if (marca === null) return true
    const { baseY, cursorY } = term.buffer.active
    const abierto = estado.bloques.at(-1)?.lineaFin === null
    lineaEnviada = false
    reponer()
    estado = aplicarMarca(estado, { ...marca, linea: baseY + cursorY })
    if (abierto && marca.marca !== 'C') cerrarTramo(falloBloque(estado.bloques.at(-1)!))
    if (!enAlterna()) {
      if (marca.marca === 'A') soltarInicio()
      if (marca.marca === 'A') inicio = term.registerMarker(0)
      if (marca.marca === 'C') {
        inicio ??= enLaLineaDelComando()
        salida ??= term.registerMarker(0)
      }
    }
    programarPublicacion()
    return true
  })
  // Va antes que el borrado: aún se sabe qué estaba en la parte que se borra.
  const alBorrar = term.parser.registerCsiHandler({ final: 'J' }, ([modo]) => {
    if (enAlterna()) return false
    const { baseY, cursorY } = term.buffer.active
    const desde = baseY + (modo === 2 ? 0 : cursorY)
    porReponer ||= [inicio, salida].some((marcador) => marcador !== undefined && marcador.line >= desde)
    return false
  })
  const alBajar = term.onLineFeed(reponer)
  const alPintar = term.onRender(colocarBarras)

  return {
    limpiar: () => {
      quitarTodo()
      if (!estado.hayMarcas || enAlterna()) return
      inicio = term.registerMarker(0)
      if (estado.bloques.at(-1)?.lineaFin === null) salida = term.registerMarker(0)
    },
    reiniciar: () => {
      quitarTodo()
      estado = continuar(loSabido())
      lineaEnviada = false
      programarPublicacion()
    },
    lineaEnviada: () => {
      lineaEnviada = true
    },
    saltar: (hacia) => {
      if (enAlterna()) return
      const { viewportY, baseY } = term.buffer.active
      // El que empezó por encima de todo el scrollback (línea −1) se ve desde lo más alto.
      const inicios = [...tramos.map((tramo) => tramo.inicio), ...(sirve(inicio) ? [inicio] : [])]
      const linea = (marcador: IMarker) => Math.max(0, marcador.line)
      const destino =
        hacia === 'siguiente'
          ? inicios.find((marcador) => linea(marcador) > viewportY)
          : inicios.findLast((marcador) => linea(marcador) < viewportY)
      if (destino === undefined && hacia === 'anterior') return
      irA(destino === undefined ? baseY : Math.min(baseY, linea(destino)))
      elegido = destino
    },
    salida: () => {
      const { viewportY, baseY } = term.buffer.active
      // De vuelta al final ya no hay ninguno elegido.
      if (elegido !== undefined && !enAlterna() && viewportY < baseY) {
        const aLaVista = (desde: IMarker, hasta: number) => desde.line < viewportY + term.rows && hasta > viewportY
        const suyo = tramos.find((tramo) => tramo.inicio === elegido)
        if (suyo !== undefined && aLaVista(suyo.inicio, suyo.fin.line)) return leerSalida(suyo)
        if (inicio === elegido && salida !== undefined && aLaVista(inicio, Infinity)) return 'en-curso'
      }
      // La del anterior se tomaría por la del que se está viendo correr.
      if (estado.hayMarcas && !estado.enPrompt) return 'en-curso'
      const ultimo = tramos.at(-1)
      return ultimo === undefined ? null : leerSalida(ultimo)
    },
    dispose: () => {
      desechado = true
      // La próxima vista de esta terminal parte de aquí.
      publicar(loSabido())
      marcas.dispose()
      alBorrar.dispose()
      alBajar.dispose()
      alPintar.dispose()
      quitarTodo()
    },
  }
}
