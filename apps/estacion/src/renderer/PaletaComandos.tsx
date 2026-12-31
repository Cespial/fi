import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { modoBucle } from '@estacion/protocol/proyectos'
import {
  expandirCarpeta,
  type AgenteConfig,
  type BucleConfig,
  type ProcesoConfig,
  type ProyectoConfig,
} from '../shared/config-tipos.js'
import { comandoDeAgente } from './agentes.js'
import { shortenPath } from './display-name.js'
import {
  claveDeRutina,
  datosDeRutina,
  filasDeBandeja,
  filasDeRutina,
  filasDeRutinas,
  nombreDeRutina,
  VERBOS,
  type PropsBandeja,
  type PropsRutinas,
} from './filas-rutinas.js'
import { filtrarComandos } from './paleta-filtro.js'
import { lineaDeProceso, textoVisible } from './proyectos.js'

export interface ComandoPaleta {
  id: string
  titulo: string
  detalle?: string
  estado?: string
  atajo?: string
  palabras?: string[]
  /** Sin consulta no sale. */
  soloAlBuscar?: boolean
  ejecutar: () => void
}

export type ModoPaleta = 'comandos' | 'agentes' | 'proyectos' | 'reanudar' | 'rutinas' | 'bandeja'
/** ↵ usa el panel con foco; ⌘↵, uno nuevo a la derecha. */
export type Destino = 'foco' | 'derecha'

/** Lo que el modo `proyectos` necesita. La paleta solo elige: abrir o enfocar lo decide App. */
export interface PropsProyectos {
  proyectos: ProyectoConfig[]
  home: string
  /** `null` = sin terminal. `texto`: `abierto`, `trabaja`, `te necesita`, `sin enviar` o `terminó`. */
  estadoDeProceso: (proyecto: ProyectoConfig, proceso: ProcesoConfig) => { sesion: string; texto: string } | null
  estadoDeBucle: (proyecto: ProyectoConfig, bucle: BucleConfig) => { sesion: string; texto: string } | null
  /** `false` con un daemon anterior: los bucles salen deshabilitados. */
  puedeIniciarBucles: boolean
  /** Abrirlo ahora le daría a su agente el encargo de arranque. */
  conInforme: (proyecto: ProyectoConfig, proceso: ProcesoConfig) => boolean
  onAbrirProceso: (proyecto: ProyectoConfig, proceso: ProcesoConfig, destino: Destino, sinInforme: boolean) => void
  /** Los procesos que aún no tienen terminal. */
  onAbrirTodo: (proyecto: ProyectoConfig) => void
  onAbrirCarpeta: (proyecto: ProyectoConfig, destino: Destino) => void
  onIniciarBucle: (proyecto: ProyectoConfig, bucle: BucleConfig, destino: Destino) => void
}

/** Lo que el modo `reanudar` pide confirmar. */
export interface PropsReanudar {
  terminales: Array<{ id: string; nombre: string; comando: string }>
  onReanudar: (ids: string[]) => void
}

interface Props {
  /** `null` = cerrada. */
  modo: ModoPaleta | null
  comandos: ComandoPaleta[]
  agentes: AgenteConfig[]
  onAbrirAgente: (agente: AgenteConfig, modelo: string | null, destino: Destino) => void
  onCerrar: () => void
  /** Obligatorio con `modo: 'proyectos'`. */
  deProyectos?: PropsProyectos
  /** Obligatorio con `modo: 'reanudar'`. */
  deReanudar?: PropsReanudar
  /** Obligatorio con `modo: 'rutinas'`. */
  deRutinas?: PropsRutinas
  /** Obligatorio con `modo: 'bandeja'`. */
  deBandeja?: PropsBandeja
}

/** Lo que tiene en común una fila, sea comando, agente, modelo, proyecto o proceso. */
export interface Fila {
  id: string
  titulo: string
  detalle?: string
  /** A la derecha: `te necesita`, `2 de 3`. */
  estado?: string
  atajo?: string
  palabras?: string[]
  deshabilitado?: boolean
  /** Con ↵ y, si `conCmd` no es `false`, también con ⌘↵. Cierra la paleta. */
  ejecutar?: (cmd: boolean, alt: boolean) => void
  conCmd?: boolean
  /** Abre un agente con informe: ⌥↵ lo abre sin él. */
  conInforme?: boolean
  /** Con → y Tab lleva a otro paso; con ↵ también, si no hay nada que ejecutar. */
  entrar?: () => void
  /** Con ⌫ y el campo vacío: la quita de la lista, sin cerrar la paleta. */
  descartar?: () => void
}

const VACIAS: Partial<Record<ModoPaleta, string>> = {
  proyectos: 'Sin proyectos. Añádelos en ~/.fi/config.json',
  rutinas: 'Sin rutinas. Añádelas a un proyecto en ~/.fi/config.json',
  bandeja: 'Nada pendiente',
}
const REQUIERE_DAEMON = 'Requiere reiniciar el daemon de fi'
const agenteAusente = (id: string | null) => `El agente «${id}» ya no está en la configuración`

/** Una fila de la confirmación. `completo`: lo que dice el `title`, si no es el propio valor. */
export interface Dato {
  nombre: string
  valor: string
  /** Lo escribió el usuario; lo que dice fi va en gris. */
  suyo?: boolean
  completo?: string
  /** Se lee entero ahí mismo, con sus saltos de línea: lo que se acepta no puede quedar recortado. */
  entero?: boolean
}

/** Como `textoVisible`, sin recortar ni juntar líneas. */
const textoEntero = (texto: string) => texto.replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, ' ')

const contar = (n: number, una: string, varias: string) => `${n} ${n === 1 ? una : varias}`

/** Lo que se va a ejecutar: la confirmación no arranca nada. */
function datosDelBucle(bucle: BucleConfig, carpeta: string, agente: AgenteConfig | undefined): Dato[] {
  const comando =
    agente &&
    comandoDeAgente(
      { ...agente, remoto: false, argumentos: [...agente.argumentos, ...(modoBucle(agente) ?? [])] },
      null,
    )
  return [
    { nombre: 'Encargo', valor: bucle.encargo, suyo: true },
    { nombre: 'Carpeta', valor: carpeta },
    {
      nombre: 'Agente',
      valor: agente ? `${agente.nombre} · tus permisos` : agenteAusente(bucle.agente),
      completo: comando,
    },
    { nombre: 'Verificar', valor: bucle.verificar, suyo: true },
    {
      nombre: 'Límite',
      valor: `máx. ${contar(bucle.vueltas, 'vuelta', 'vueltas')} · ${bucle.minutosAgente} min`,
    },
  ]
}

function cerrarDialogo(dialog: HTMLDialogElement | null): void {
  if (!dialog?.open) return
  if (typeof dialog.close === 'function') dialog.close()
  else dialog.removeAttribute('open')
}

export function PaletaComandos({ modo, onCerrar, ...resto }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const idTitulo = useId()
  // Lo que se pinta sobrevive a `modo = null` mientras dura el fundido de salida.
  const [pintado, setPintado] = useState<ModoPaleta | null>(modo)
  const [apertura, setApertura] = useState(0)
  const [modoPrevio, setModoPrevio] = useState(modo)
  if (modo !== modoPrevio) {
    setModoPrevio(modo)
    if (modo !== null) {
      setPintado(modo)
      setApertura(apertura + 1)
    }
  }
  const montada = pintado !== null

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) return
    if (modo !== null) {
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') dialog.showModal()
        else dialog.setAttribute('open', '')
      }
      dialog.querySelector('input')?.focus()
      return
    }
    cerrarDialogo(dialog)
    let vigente = true
    // La salida la anima el CSS: aquí solo se espera a que termine, dure lo que dure.
    const animaciones = typeof dialog.getAnimations === 'function' ? dialog.getAnimations() : []
    void Promise.allSettled(animaciones.map((animacion) => animacion.finished)).then(() => {
      if (vigente) setPintado(null)
    })
    return () => {
      vigente = false
    }
  }, [modo, apertura])

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    return () => cerrarDialogo(dialog)
  }, [montada])

  if (pintado === null) return null

  const cerrar = () => {
    // Cerrar ya, no en el siguiente render: `close()` devuelve el foco a la
    // terminal y retira el `inert` del modal. Si la acción se ejecutara antes,
    // lo que ella enfoque (búsqueda, renombre) lo perdería.
    cerrarDialogo(dialogRef.current)
    onCerrar()
  }
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Es el clic fuera; con teclado cierra Esc.
    <dialog
      ref={dialogRef}
      className="franja paleta"
      aria-labelledby={idTitulo}
      onCancel={(event) => {
        event.preventDefault()
        cerrar()
      }}
      // Chromium puede cerrarla sin preguntar; el padre no se quedaría creyéndola abierta.
      onClose={() => {
        if (dialogRef.current?.open === false) onCerrar()
      }}
      onMouseDown={(event) => {
        // El contenido cubre toda la caja: pulsar el propio diálogo es pulsar su fondo.
        if (event.target === event.currentTarget) cerrar()
        // Pulsar una fila o una pista no le quita el foco al campo.
        if (!(event.target instanceof HTMLInputElement)) event.preventDefault()
      }}
    >
      <Contenido key={apertura} {...resto} modo={pintado} idTitulo={idTitulo} onCerrar={cerrar} />
    </dialog>
  )
}

function Contenido({
  modo,
  comandos,
  agentes,
  onAbrirAgente,
  onCerrar,
  idTitulo,
  deProyectos,
  deReanudar,
  deRutinas,
  deBandeja,
}: Omit<Props, 'modo'> & { modo: ModoPaleta; idTitulo: string }) {
  const idLista = useId()
  const [consulta, setConsulta] = useState('')
  const [elegidoId, setElegidoId] = useState<string | null>(null)
  // Segundo paso del selector: el agente cuyo modelo se está eligiendo.
  const [agente, setAgente] = useState<AgenteConfig | null>(null)
  // En el modo de proyectos, el paso actual. Son ids: la configuración puede recargarse con la paleta abierta.
  const [dentro, setDentro] = useState<{ proyecto: string; bucle: string | null } | null>(null)
  // En el modo de rutinas, la que se está leyendo y su definición de entonces: es la que se acepta.
  const [leida, setLeida] = useState<{ clave: string; huella: string } | null>(null)
  const [sentido, setSentido] = useState<'avanza' | 'vuelve' | null>(null)
  const listaRef = useRef<HTMLDivElement>(null)
  const idDatos = `${idLista}-datos`
  const [noCabe, setNoCabe] = useState(false)
  useEffect(() => {
    const medir = requestAnimationFrame(() => {
      const caja = document.getElementById(idDatos)
      setNoCabe(caja !== null && caja.scrollHeight > caja.clientHeight)
    })
    return () => cancelAnimationFrame(medir)
  }, [idDatos, leida])
  const leerMas = (paso: 1 | -1) => {
    const caja = document.getElementById(idDatos)
    // Algo de la página anterior queda a la vista.
    if (caja) caja.scrollTop += paso * 0.8 * caja.clientHeight
  }

  const proyecto = deProyectos?.proyectos.find(({ id }) => id === dentro?.proyecto)
  const rutina = deRutinas?.vistas.find((vista) => claveDeRutina(vista) === leida?.clave)
  const bucle = proyecto?.bucles.find(({ id }) => id === dentro?.bucle)
  const carpetaDe = ({ carpeta }: ProyectoConfig, home: string) =>
    textoVisible(shortenPath(expandirCarpeta(carpeta, home), home), 120)
  let datos: Dato[] | undefined
  if (deProyectos && proyecto && bucle) {
    const suAgente = agentes.find(({ id }) => id === bucle.agente)
    datos = datosDelBucle(bucle, carpetaDe(proyecto, deProyectos.home), suAgente)
  } else if (deRutinas && rutina) datos = datosDeRutina(rutina, deRutinas.home)
  else if (modo === 'reanudar') {
    datos = deReanudar?.terminales.map(({ nombre, comando }) => ({
      nombre: textoVisible(nombre, 64),
      valor: comando,
      suyo: true,
    }))
  }

  /** Cambia de paso; al volver queda marcada la fila de la que se venía. */
  const cambiarPaso = (haciaDonde: 'avanza' | 'vuelve', cambiar: () => void, marcada: string | null = null) => {
    setSentido(haciaDonde)
    setElegidoId(marcada)
    setConsulta('')
    cambiar()
  }
  let volver: (() => void) | undefined
  if (rutina) volver = () => cambiarPaso('vuelve', () => setLeida(null), claveDeRutina(rutina))
  else if (agente !== null) volver = () => cambiarPaso('vuelve', () => setAgente(null), agente.id)
  else if (proyecto && bucle) {
    volver = () => cambiarPaso('vuelve', () => setDentro({ proyecto: proyecto.id, bucle: null }), `bucle-${bucle.id}`)
  } else if (proyecto) volver = () => cambiarPaso('vuelve', () => setDentro(null), proyecto.id)

  const filasDeProyectos = (props: PropsProyectos): Fila[] =>
    props.proyectos.map((candidato) => {
      const abiertos = candidato.procesos.filter((proceso) => props.estadoDeProceso(candidato, proceso) !== null).length
      return {
        id: candidato.id,
        titulo: textoVisible(candidato.nombre, 64),
        detalle: carpetaDe(candidato, props.home),
        estado: abiertos === 0 ? undefined : `${abiertos} de ${candidato.procesos.length}`,
        entrar: () => cambiarPaso('avanza', () => setDentro({ proyecto: candidato.id, bucle: null })),
      }
    })
  const filasDeProyecto = (props: PropsProyectos, actual: ProyectoConfig): Fila[] => {
    const estados = actual.procesos.map((proceso) => props.estadoDeProceso(actual, proceso))
    const destino = (cmd: boolean): Destino => (cmd ? 'derecha' : 'foco')
    const lineas = actual.procesos.map((proceso) => lineaDeProceso(proceso, agentes))
    const faltan = estados.filter((estado, indice) => estado === null && lineas[indice] !== null).length
    // Al final: entrar y volver a pulsar ↵ no puede abrirlo todo.
    const abrirTodo: Fila = {
      id: 'todo',
      titulo: 'Abrir todo',
      detalle: `abre ${contar(faltan, 'terminal', 'terminales')}`,
      conCmd: false,
      ejecutar: () => props.onAbrirTodo(actual),
    }
    return [
      ...actual.procesos.map((proceso, indice): Fila => {
        const linea = lineas[indice]!
        const estado = estados[indice]?.texto
        const conInforme = props.conInforme(actual, proceso)
        const detalle = textoVisible(linea ?? agenteAusente(proceso.agente), 120)
        return {
          id: `proceso-${proceso.id}`,
          titulo: textoVisible(proceso.nombre, 64),
          detalle: estado === undefined ? `${detalle}${conInforme ? ' · con informe' : ''}` : undefined,
          estado,
          deshabilitado: linea === null,
          conInforme,
          ejecutar: (cmd, alt) => props.onAbrirProceso(actual, proceso, destino(cmd), alt),
        }
      }),
      {
        id: 'carpeta',
        titulo: 'Terminal en la carpeta',
        ejecutar: (cmd) => props.onAbrirCarpeta(actual, destino(cmd)),
      },
      ...actual.bucles.map((candidato): Fila => {
        const estado = props.estadoDeBucle(actual, candidato)?.texto
        const comando = estado === undefined ? textoVisible(candidato.verificar, 120) : undefined
        return {
          id: `bucle-${candidato.id}`,
          titulo: `Bucle: ${textoVisible(candidato.nombre, 64)}`,
          detalle: props.puedeIniciarBucles ? comando : REQUIERE_DAEMON,
          estado,
          deshabilitado: !props.puedeIniciarBucles,
          entrar: () => cambiarPaso('avanza', () => setDentro({ proyecto: actual.id, bucle: candidato.id })),
        }
      }),
      ...(actual.procesos.length > 1 && faltan > 0 ? [abrirTodo] : []),
    ]
  }

  let todas: Fila[] = []
  let titulo: string
  /** Dónde se está, en gris antes del cursor. */
  let prefijo: string | undefined
  if (modo === 'comandos') {
    todas = consulta.trim() === '' ? comandos.filter(({ soloAlBuscar }) => !soloAlBuscar) : comandos
    titulo = 'Paleta de comandos'
  } else if (modo === 'reanudar') {
    titulo = 'Reanudar agentes'
    prefijo = 'reanudar'
    const ids = deReanudar?.terminales.map(({ id }) => id) ?? []
    todas = [
      {
        id: 'reanudar',
        titulo: ids.length === 0 ? titulo : `Reanudar ${contar(ids.length, 'agente', 'agentes')}`,
        detalle: ids.length === 0 ? 'Ya no queda ninguno por reanudar' : undefined,
        deshabilitado: ids.length === 0,
        conCmd: false,
        ejecutar: () => deReanudar?.onReanudar(ids),
      },
    ]
  } else if (modo === 'bandeja') {
    titulo = 'Bandeja'
    prefijo = 'bandeja'
    todas = deBandeja ? filasDeBandeja(deBandeja) : []
  } else if (modo === 'rutinas') {
    titulo = 'Rutinas'
    prefijo = 'rutinas'
    if (deRutinas && rutina && leida) {
      titulo = nombreDeRutina(rutina)
      prefijo = titulo
      todas = filasDeRutina(deRutinas, rutina, leida.huella)
    } else if (deRutinas) {
      todas = filasDeRutinas(deRutinas, (vista) =>
        cambiarPaso('avanza', () => setLeida({ clave: claveDeRutina(vista), huella: vista.huella })),
      )
    }
  } else if (modo === 'proyectos') {
    titulo = 'Proyectos'
    prefijo = 'proyectos'
    if (deProyectos && proyecto && bucle) {
      titulo = `${textoVisible(proyecto.nombre, 64)} · bucle «${textoVisible(bucle.nombre, 64)}»`
      prefijo = `${textoVisible(proyecto.nombre, 64)} · ${textoVisible(bucle.nombre, 64)}`
      const conAgente = agentes.some(({ id }) => id === bucle.agente)
      todas = [
        {
          id: 'iniciar',
          titulo: 'Iniciar bucle',
          detalle: deProyectos.puedeIniciarBucles ? undefined : REQUIERE_DAEMON,
          deshabilitado: !deProyectos.puedeIniciarBucles || !conAgente,
          ejecutar: (cmd) => deProyectos.onIniciarBucle(proyecto, bucle, cmd ? 'derecha' : 'foco'),
        },
      ]
    } else if (deProyectos && proyecto) {
      titulo = textoVisible(proyecto.nombre, 64)
      prefijo = titulo
      todas = filasDeProyecto(deProyectos, proyecto)
    } else if (deProyectos) todas = filasDeProyectos(deProyectos)
  } else if (agente === null) {
    todas = agentes.map((candidato) => ({
      id: candidato.id,
      titulo: candidato.nombre,
      detalle: comandoDeAgente(candidato, null),
      palabras: [candidato.comando],
      ejecutar: (cmd) => onAbrirAgente(candidato, null, cmd ? 'derecha' : 'foco'),
      entrar:
        candidato.flagModelo !== null && candidato.modelos.length > 0
          ? () => cambiarPaso('avanza', () => setAgente(candidato))
          : undefined,
    }))
    titulo = 'Abrir agente'
    prefijo = 'agente'
  } else {
    todas = [null, ...agente.modelos].map((modelo) => ({
      id: modelo === null ? 'predeterminado' : `modelo-${modelo}`,
      titulo: modelo ?? 'por defecto',
      ejecutar: (cmd) => onAbrirAgente(agente, modelo, cmd ? 'derecha' : 'foco'),
    }))
    titulo = `Modelo de ${agente.nombre}`
    prefijo = `${agente.nombre} · modelo`
  }

  const filas = filtrarComandos(todas, consulta)
  const elegibles = filas.filter((fila) => !fila.deshabilitado)
  // Si la elegida desaparece (se cerró esa sesión), la primera ocupa su lugar.
  const elegida = elegibles.find((fila) => fila.id === elegidoId) ?? elegibles[0]
  const idFila = (fila: Fila) => `${idLista}-${fila.id}`
  const entrar = elegida?.entrar

  const ejecutar = (fila: Fila | undefined, cmd: boolean, alt = false) => {
    if (fila === undefined || fila.deshabilitado) return
    if (fila.ejecutar === undefined) {
      if (!cmd) fila.entrar?.()
      return
    }
    if (cmd && (modo === 'comandos' || fila.conCmd === false)) return
    onCerrar()
    fila.ejecutar(cmd, alt)
  }
  const mover = (paso: 1 | -1) => {
    if (elegida === undefined) return
    const siguiente = elegibles.at((elegibles.indexOf(elegida) + paso) % elegibles.length)!
    setElegidoId(siguiente.id)
    // Solo al mover con teclado: con el puntero la fila ya está a la vista.
    document.getElementById(idFila(siguiente))?.scrollIntoView?.({ block: 'nearest' })
  }

  const alTeclear = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    const { selectionStart, selectionEnd, value } = event.currentTarget
    const sinModificador = !event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey
    const cursorEn = (posicion: number) => sinModificador && selectionStart === posicion && selectionEnd === posicion

    if (event.key === 'ArrowDown') mover(1)
    else if (event.key === 'ArrowUp') mover(-1)
    else if (event.key === 'PageDown' && datos) leerMas(1)
    else if (event.key === 'PageUp' && datos) leerMas(-1)
    else if (event.key === 'Enter') {
      // Mantener ↵ no atraviesa pasos: el siguiente puede ser arrancar un bucle.
      if (!event.repeat) ejecutar(elegida, event.metaKey, event.altKey)
    } else if (event.key === 'Backspace' && value === '' && elegida?.descartar) {
      // Mantenerla vaciaría la bandeja sin leerla.
      if (!event.repeat) elegida.descartar()
    } else if (event.key === 'Escape') (volver ?? onCerrar)()
    else if (event.key === 'Tab') {
      if (!event.shiftKey) entrar?.()
    } else if (event.key === 'ArrowRight' && entrar !== undefined && cursorEn(value.length)) entrar()
    else if (event.key === 'ArrowLeft' && volver !== undefined && cursorEn(0)) volver()
    else return
    event.preventDefault()
  }

  const pistas: Array<[texto: string, pulsar: () => void]> = []
  if (elegida !== undefined) {
    const { ejecutar: accion, conCmd, conInforme } = elegida
    const deRutina = rutina && VERBOS[elegida.id]
    const verbo = deRutina ?? (modo === 'reanudar' ? 'reanudar' : bucle ? 'iniciar' : 'abrir')
    pistas.push([`↵ ${verbo}`, () => ejecutar(elegida, false)])
    if (accion && conCmd !== false) pistas.push(['⌘↵ al lado', () => ejecutar(elegida, true)])
    if (conInforme) pistas.push(['⌥↵ sin informe', () => ejecutar(elegida, false, true)])
    if (elegida.descartar) pistas.push(['⌫ visto', elegida.descartar])
    // Donde ↵ ya entra, no hace falta decirlo dos veces.
    if (accion && entrar) pistas.push(['→ modelo', entrar])
  }
  if (rutina && noCabe) pistas.push(['fn↓ leer más', () => leerMas(1)])
  if (volver !== undefined) pistas.push(['← volver', volver])

  const pintarFila = (fila: Fila) => {
    const esElegida = fila === elegida
    return (
      <button
        key={fila.id}
        id={idFila(fila)}
        type="button"
        role="option"
        className="paleta-item"
        tabIndex={-1}
        aria-label={[fila.titulo, fila.detalle, fila.estado].filter((parte) => parte !== undefined).join(', ')}
        aria-describedby={datos && idDatos}
        aria-selected={esElegida}
        aria-disabled={fila.deshabilitado || undefined}
        onMouseMove={() => {
          if (!fila.deshabilitado && !esElegida) setElegidoId(fila.id)
        }}
        onClick={(event) => {
          // El segundo clic de un doble clic cae en el paso siguiente: no puede confirmar nada.
          if (datos === undefined || event.detail < 2) ejecutar(fila, false)
        }}
      >
        <span className="paleta-item-titulo">{fila.titulo}</span>
        {fila.detalle !== undefined && <span className="paleta-item-detalle">{fila.detalle}</span>}
        {fila.estado !== undefined && (
          <span className="paleta-item-estado" data-estado={fila.estado}>
            {fila.estado}
          </span>
        )}
        {fila.atajo !== undefined && <kbd className="fi-kbd">{fila.atajo}</kbd>}
      </button>
    )
  }

  return (
    <>
      <h2 id={idTitulo} className="solo-lector">
        {titulo}
      </h2>
      <div className="franja-campo">
        <span className="franja-barra" aria-hidden="true" />
        {prefijo !== undefined && (
          <span className="franja-linea franja-prefijo" aria-hidden="true">
            {prefijo}
          </span>
        )}
        <input
          type="text"
          role="combobox"
          aria-labelledby={idTitulo}
          aria-autocomplete="list"
          aria-expanded={filas.length > 0}
          aria-controls={idLista}
          aria-activedescendant={elegida === undefined ? undefined : idFila(elegida)}
          autoComplete="off"
          spellCheck={false}
          value={consulta}
          onChange={(event) => {
            setConsulta(event.target.value)
            setElegidoId(null)
            if (listaRef.current !== null) listaRef.current.scrollTop = 0
          }}
          onKeyDown={alTeclear}
        />
      </div>
      {todas.length === 0 && modo in VACIAS ? (
        <p className="paleta-vacia" role="status">
          {VACIAS[modo]}
        </p>
      ) : filas.length === 0 ? (
        <p className="paleta-vacia" role="status">
          Sin resultados para «{consulta.trim()}»
        </p>
      ) : (
        <div
          key={titulo}
          ref={listaRef}
          id={idLista}
          className="paleta-lista"
          role="listbox"
          aria-labelledby={idTitulo}
          data-sentido={sentido ?? undefined}
        >
          {filas.map(pintarFila)}
        </div>
      )}
      {datos !== undefined && (
        <dl id={idDatos} className="paleta-datos">
          {datos.map(({ nombre, valor, completo = valor, suyo, entero }, indice) => (
            <div key={indice}>
              <dt>{nombre}</dt>
              <dd
                className={[suyo && 'suyo', entero && 'entero'].filter(Boolean).join(' ') || undefined}
                title={entero ? undefined : textoVisible(completo, 2_048)}
              >
                {entero ? textoEntero(valor) : textoVisible(valor, 400)}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {modo !== 'comandos' && todas.length > 0 && pistas.length > 0 && (
        <div className="franja-pie">
          {pistas.map(([texto, pulsar]) => (
            <button key={texto} type="button" tabIndex={-1} onClick={pulsar}>
              {texto}
            </button>
          ))}
        </div>
      )}
    </>
  )
}
