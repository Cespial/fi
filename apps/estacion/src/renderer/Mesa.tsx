import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import type { SessionAttention, Vistazo } from '@estacion/protocol'
import { MAX_RESPUESTA } from '@estacion/protocol/mesa'
import type { ResultadoDeRespuesta } from '../shared/ipc-seguro.js'
import { textoParaAgente } from '../shared/pegado-seguro.js'
import { cerrarFranja } from './cerrar-franja.js'
import { DialogoFranja } from './DialogoFranja.js'
import { hace } from './filas-rutinas.js'
import { recibirDictado } from './insertar-dictado.js'
import { siguienteFila, textoDeEstado, type FilaMesa } from './filas-mesa.js'
import { conParcial, DE_LA_MESA, type Dictando } from './useDictado.js'

/** Cómo se abre: tal cual, o con una fila elegida y un texto ya puesto en su campo. Una nueva, con la mesa abierta, la empieza otra vez. */
export interface AperturaMesa {
  fila?: string
  /** Ya está en `borradores`; un Enter que venía de camino no lo manda. */
  conTexto?: boolean
}

interface Props {
  /** `null` = cerrada. */
  apertura: AperturaMesa | null
  filas: FilaMesa[]
  estados: readonly SessionAttention[]
  ahora: number
  /** `false`: el daemon es anterior; sin vistazo ni respuesta, solo se va a cada una. */
  responde: boolean
  /** Las terminales que siguen abiertas, tengan fila o no. */
  abiertas: ReadonlySet<string>
  /** Las que fi abrió de solo lectura. */
  soloLectura: ReadonlySet<string>
  dictando: Dictando | null
  /** Por fila. Sobreviven a la mesa: un dictado largo no se pierde por cerrarla. */
  borradores: Borradores
  onBorradores: (cambiar: (actuales: Borradores) => Borradores) => void
  /** Elegida si nadie te necesita ni terminó: la última que se usó. */
  preferida: string | null
  /** Lo escrito para esa fila: sale, llegó o abrió lo suyo, o no se envió. */
  onEntrega?: (fila: string, paso: 'va' | 'hecho' | 'no') => void
  onCerrar: () => void
}

const ENTRE_VISTAZOS_MS = 250
/** Lo que acaba de cambiar hay que leerlo: el segundo golpe de un doble Enter no lo manda. */
const TRAS_CAMBIO_MS = 600

/** Abierta con un texto ya puesto, un Enter que venía de camino lo mandaría sin leer. */
const TRAS_ABRIR_MS = 600

const NO_SE_ENVIO: Record<NonNullable<ResultadoDeRespuesta>, string> = {
  cambio: 'cambió mientras escribías',
  'aqui-no': 'ahora no se le puede escribir',
  'no-llego': 'no llegó; mira su terminal',
  'sin-conexion': 'se perdió la conexión; no se sabe si llegó',
}

const NO_HAY_CAMPO: Record<NonNullable<Vistazo['porque']>, string> = {
  trabaja: 'está trabajando',
  escrito: 'tiene algo escrito',
}

/** Lo escrito para una fila. */
export interface Borrador {
  texto: string
  /** La que se veía al empezar a escribirlo. */
  seq: number | null
  /** Se mandó y no se supo si llegó: otra vez, solo después de ir a mirar. */
  dudoso?: boolean
}
export type Borradores = Readonly<Record<string, Borrador>>
const VACIO: Borrador = { texto: '', seq: null }

/** Todos los agentes en la franja: qué hacen, lo último que dijeron, y responderles sin ir a su terminal. */
export function Mesa({ apertura, onCerrar, ...resto }: Props) {
  const idTitulo = useId()
  const cerrar = () => {
    cerrarFranja()
    onCerrar()
  }
  return (
    <DialogoFranja contenido={apertura} clase="paleta mesa" idTitulo={idTitulo} onCerrar={onCerrar}>
      {(como, vez) => (
        <Contenido key={vez} {...resto} como={como} abierta={apertura !== null} idTitulo={idTitulo} onCerrar={cerrar} />
      )}
    </DialogoFranja>
  )
}

function Contenido({
  como,
  abierta,
  filas,
  estados,
  ahora,
  responde,
  abiertas,
  soloLectura,
  dictando,
  borradores,
  onBorradores: setBorradores,
  preferida,
  onEntrega,
  idTitulo,
  onCerrar,
}: Omit<Props, 'apertura'> & { como: AperturaMesa; abierta: boolean; idTitulo: string }) {
  const idLista = useId()
  const [orden, setOrden] = useState(() => filas.map(({ id }) => id))
  const [elegidaId, setElegidaId] = useState(
    () => como.fila ?? (filas.some(({ urge }) => urge) ? null : (filas.find(({ id }) => id === preferida)?.id ?? null)),
  )
  // Con la mesa abierta nada se mueve: solo entra, al final, quien te necesita o lo que acaba de llegar.
  const nuevas = filas.filter(
    ({ id, necesita, sesion }) => !orden.includes(id) && (necesita || sesion === null || id === como.fila),
  )
  if (nuevas.length > 0) setOrden([...orden, ...nuevas.map(({ id }) => id)])
  // La que se está mirando no se cambia por otra aunque desaparezca: lo que se siga tecleando iría a un tercero.
  const [vista, setVista] = useState<FilaMesa | null>(null)
  const suya = filas.find(({ id }) => id === elegidaId)
  if (suya !== undefined && (vista?.id !== suya.id || vista.titulo !== suya.titulo)) setVista(suya)
  const perdida = abierta && suya === undefined && vista !== null && vista.id === elegidaId ? vista : null
  const cerrada = perdida !== null && (perdida.sesion === null || !abiertas.has(perdida.sesion))
  const visibles = orden.flatMap((id): FilaMesa[] => {
    const viva = filas.find((fila) => fila.id === id)
    if (viva !== undefined) return [viva]
    if (perdida === null || id !== elegidaId) return []
    const estado = estados.find((uno) => uno.id === perdida.sesion)
    const detalle =
      perdida.sesion === null ? 'ya no está' : cerrada || !estado ? 'se cerró' : textoDeEstado(estado, false)
    return [{ ...perdida, detalle, necesita: false, urge: false, vistazo: [], descartar: undefined }]
  })
  const elegida = visibles.find(({ id }) => id === elegidaId) ?? visibles[0]
  // Si llega otra antes, la que se está mirando sigue siendo la elegida.
  if (elegida !== undefined && elegidaId !== elegida.id) setElegidaId(elegida.id)
  /** La que se dio por vista: si con eso se va de la lista, se pasa a la de al lado. */
  const [quitada, setQuitada] = useState<string | null>(null)
  if (perdida !== null && quitada === perdida.id) {
    const donde = visibles.findIndex(({ id }) => id === quitada)
    const vecina = visibles[donde + 1] ?? visibles[donde - 1]
    setQuitada(null)
    if (vecina !== undefined) setElegidaId(vecina.id)
    else {
      setVista(null)
      setElegidaId(null)
    }
  }

  const [mirada, setMirada] = useState<{ sesion: string; vistazo: Vistazo } | null>(null)
  const [aviso, setAviso] = useState<string | null>(null)
  /** Hasta que se sepa si llegó y, si no, hasta que dé tiempo a leer por qué. */
  const [enviando, setEnviando] = useState(como.conTexto === true)
  useEffect(() => {
    if (!como.conTexto) return
    const lista = setTimeout(() => setEnviando(false), TRAS_ABRIR_MS)
    return () => clearTimeout(lista)
  }, [como])
  const montada = useRef(true)
  useEffect(() => {
    montada.current = true
    return () => {
      montada.current = false
    }
  }, [])

  const sesion = responde && !cerrada ? (elegida?.sesion ?? null) : null
  const filaId = elegida?.id
  const vistazo = mirada !== null && mirada.sesion === sesion ? mirada.vistazo : null
  const admite = sesion !== null && !soloLectura.has(sesion) && vistazo?.responde === true
  const borrador = (filaId !== undefined && borradores[filaId]) || VACIO
  /** Lo que se escribiera no iría a ninguna parte: ahí `↵` solo lleva a ella. */
  const sinCampo =
    elegida !== undefined &&
    (elegida.sesion === null
      ? !elegida.admiteTexto
      : elegida.necesita || !responde || soloLectura.has(elegida.sesion) || (vistazo !== null && !admite))
  // Con algo escrito no se cierra el campo: un vistazo a destiempo se comería las teclas. Ya se decide al enviar.
  const bloqueado = cerrada || (sinCampo && borrador.texto === '')

  useEffect(() => {
    if (sesion === null || filaId === undefined) return
    let vigente = true
    let espera: ReturnType<typeof setTimeout>
    const mirar = async () => {
      const visto = await window.estacion.vistazo(sesion).catch(() => null)
      if (!vigente) return
      if (visto !== null) {
        setMirada((previa) =>
          previa?.sesion === sesion && JSON.stringify(previa.vistazo) === JSON.stringify(visto)
            ? previa
            : { sesion, vistazo: visto },
        )
        // Lo que se escribe responde a lo que se veía al empezar, no a lo que haya al enviar.
        setBorradores((actuales) => {
          const suyo = actuales[filaId]
          if (suyo === undefined || suyo.texto === '' || suyo.seq !== null) return actuales
          return { ...actuales, [filaId]: { ...suyo, seq: visto.seq } }
        })
      }
      espera = setTimeout(() => void mirar(), ENTRE_VISTAZOS_MS)
    }
    void mirar()
    return () => {
      vigente = false
      clearTimeout(espera)
    }
  }, [filaId, sesion, setBorradores])

  const escribir = (id: string, cambiar: (texto: string) => string) => {
    setAviso(null)
    setBorradores((actuales) => {
      const previo = actuales[id] ?? VACIO
      const texto = cambiar(previo.texto)
      const alEmpezar = id === filaId && vistazo !== null ? vistazo.seq : null
      const seq = texto === '' ? null : previo.texto === '' ? alEmpezar : previo.seq
      return { ...actuales, [id]: texto === '' ? VACIO : { ...previo, texto, seq } }
    })
  }

  // Cada fila recibe lo que se empezó a dictar en ella, aunque luego se mire otra.
  const alDictar = useRef(escribir)
  useEffect(() => {
    alDictar.current = escribir
  })
  const claveFilas = visibles.map(({ id }) => id).join()
  useEffect(() => {
    const bajas = claveFilas.split(',').map((id) =>
      recibirDictado(DE_LA_MESA + id, (dictado) => {
        alDictar.current(id, (texto) => (/\S$/.test(texto) ? `${texto} ${dictado}` : texto + dictado))
        return true
      }),
    )
    return () => {
      for (const baja of bajas) baja()
    }
  }, [claveFilas])

  const elegir = (id: string, conTeclado = false) => {
    if (id === filaId) return
    setAviso(null)
    setElegidaId(id)
    // Con el puntero la fila ya está a la vista.
    if (conTeclado) document.getElementById(`${idLista}-${id}`)?.scrollIntoView?.({ block: 'nearest' })
  }
  const vistazoRef = useRef<HTMLDivElement>(null)
  /** Por lo que dice y no por identidad: cada repintado trae otra lista, y se perdería por dónde se iba leyendo. */
  const suTexto = elegida?.vistazo.join('\n')
  const [noCabe, setNoCabe] = useState(false)
  useLayoutEffect(() => {
    const caja = vistazoRef.current
    if (caja === null) return
    const medir = () => setNoCabe(caja.scrollHeight > caja.clientHeight)
    caja.scrollTop = 0
    medir()
    window.addEventListener('resize', medir)
    return () => window.removeEventListener('resize', medir)
  }, [filaId, suTexto])
  const leerMas = (paso: 1 | -1) => {
    const caja = vistazoRef.current
    // Algo de la página anterior queda a la vista.
    if (caja) caja.scrollTop += paso * 0.8 * caja.clientHeight
  }
  const mover = (paso: 1 | -1) => {
    if (elegida === undefined) return
    elegir(visibles.at((visibles.indexOf(elegida) + paso) % visibles.length)!.id, true)
  }
  const ir = (fila: FilaMesa | undefined) => {
    if (fila === undefined || (cerrada && fila === elegida)) return
    const suyo = borradores[fila.id]
    if (fila.sesion === null) onEntrega?.(fila.id, 'hecho')
    // Va a verla: si ya había llegado, lo sabrá.
    if (suyo !== undefined) {
      const { texto } = fila.sesion === null ? VACIO : suyo
      setBorradores((actuales) => ({ ...actuales, [fila.id]: { texto, seq: null } }))
    }
    onCerrar()
    fila.abrir(suyo?.texto ?? '')
  }

  const enviar = async (terminal: string) => {
    // Sin saber qué hay delante no se manda nada.
    if (vistazo === null || borrador.seq === null) return
    const texto = textoParaAgente(borrador.texto)
    if (texto.trimStart().startsWith('!')) return setAviso('«!» es una orden para el shell: escríbela allí')
    if (texto.length > MAX_RESPUESTA) return setAviso('pasa de 8.000 caracteres')
    setEnviando(true)
    onEntrega?.(filaId!, 'va')
    const resultado = await window.estacion
      .responder(terminal, { seq: borrador.seq, texto })
      .catch(() => 'sin-conexion' as const)
    onEntrega?.(filaId!, resultado === null ? 'hecho' : 'no')
    setBorradores((actuales) => {
      const suyo = actuales[filaId!] ?? borrador
      if (resultado !== null)
        return {
          ...actuales,
          [filaId!]: { ...suyo, seq: null, dudoso: resultado === 'sin-conexion' && suyo.texto !== '' },
        }
      return suyo.texto === borrador.texto ? { ...actuales, [filaId!]: VACIO } : actuales
    })
    if (!montada.current) return
    // El segundo golpe de un doble Enter tampoco es para la fila siguiente.
    setTimeout(() => setEnviando(false), TRAS_CAMBIO_MS)
    if (resultado === null) {
      const siguiente = siguienteFila(visibles, estados, terminal)
      if (siguiente === null) onCerrar()
      else elegir(siguiente, true)
      return
    }
    setAviso(NO_SE_ENVIO[resultado])
    // El siguiente vistazo es el que se está leyendo ahora.
    setMirada(null)
  }

  const dictado = dictando?.sesion === DE_LA_MESA + filaId ? dictando : null
  const hayTexto = textoParaAgente(borrador.texto).trim() !== ''
  const aceptar = () => {
    // Con lo dictado a medio llegar, se enviaría sin ello.
    if (enviando || dictado !== null || cerrada) return
    if (!hayTexto || sesion === null) ir(elegida)
    else if (borrador.dudoso) setAviso('quizá ya llegó: ve a mirar antes (⌘↵)')
    else if (admite || vistazo === null) void enviar(sesion)
    // Dejó de admitirlo a mitad: ir allá perdería lo escrito, y puede haber un permiso esperando esa tecla.
    else setAviso(NO_SE_ENVIO['aqui-no'])
  }

  const quitar = () => {
    if (elegida?.descartar === undefined) return
    setQuitada(elegida.id)
    elegida.descartar()
  }

  const alTeclear = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'ArrowDown') mover(1)
    else if (event.key === 'ArrowUp') mover(-1)
    else if (event.key === 'PageDown') leerMas(1)
    else if (event.key === 'PageUp') leerMas(-1)
    else if (event.key === 'Enter' && !event.shiftKey) {
      // Mantenerlo no pasa a la siguiente fila ni la abre.
      if (event.repeat) return event.preventDefault()
      if (event.metaKey) ir(elegida)
      else aceptar()
    } else if (event.key === 'Backspace' && event.currentTarget.value === '' && elegida?.descartar) {
      if (!event.repeat) quitar()
    } else if (event.key === 'Escape') onCerrar()
    else if (event.key !== 'Tab') return
    event.preventDefault()
  }

  const pistas: Array<[texto: string, hace: 'aceptar' | 'ir' | 'visto' | 'leer' | 'cerrar']> = []
  if (elegida !== undefined && !cerrada) {
    if (!admite) pistas.push([elegida.sesion === null ? '↵ abrir' : '↵ ir', 'ir'])
    else pistas.push(['↵ responder', 'aceptar'], ['⌘↵ ir', 'ir'])
    if (elegida.descartar) pistas.push(['⌫ visto', 'visto'])
  }
  if (elegida?.entero && noCabe) pistas.push(['fn↓ leer más', 'leer'])
  pistas.push(['esc', 'cerrar'])

  const lineas = elegida === undefined || elegida.sesion === null ? elegida?.vistazo : vistazo?.lineas
  const detalleDe = (fila: FilaMesa) =>
    borradores[fila.id]?.texto.trim() ? `${fila.detalle} · sin enviar` : fila.detalle
  const ancho = (de: (fila: FilaMesa) => string, minimo: number, maximo: number) =>
    `${Math.min(maximo, Math.max(minimo, ...visibles.map((fila) => Array.from(de(fila)).length)))}ch`
  const columnas = {
    '--ancho-titulo': ancho(({ titulo }) => titulo, 30, 44),
    '--ancho-detalle': ancho(detalleDe, 22, 48),
  } as CSSProperties

  return (
    <>
      <h2 id={idTitulo} className="solo-lector">
        Mesa
      </h2>
      <div className="franja-campo">
        <span className="franja-barra" aria-hidden="true" />
        <span className="franja-linea franja-prefijo" aria-hidden="true">
          {elegida === undefined ? 'mesa' : `${admite ? 'responder a ' : ''}${elegida.titulo}`}
        </span>
        <textarea
          rows={1}
          aria-labelledby={idTitulo}
          aria-controls={idLista}
          aria-activedescendant={elegida === undefined ? undefined : `${idLista}-${elegida.id}`}
          aria-describedby={`${idLista}-vistazo`}
          autoComplete="off"
          spellCheck={false}
          data-dictado={filaId === undefined || bloqueado ? undefined : DE_LA_MESA + filaId}
          placeholder={bloqueado && !cerrada && vistazo?.porque ? NO_HAY_CAMPO[vistazo.porque] : undefined}
          readOnly={dictado !== null || bloqueado}
          value={dictado === null ? borrador.texto : conParcial(borrador.texto, dictado)}
          onChange={(event) => {
            const { value } = event.target
            if (filaId !== undefined) escribir(filaId, () => value)
          }}
          onKeyDown={alTeclear}
        />
      </div>
      <div id={`${idLista}-vistazo`} className="mesa-vistazo" ref={vistazoRef} data-entero={elegida?.entero}>
        {lineas?.map((linea, indice) => (
          <div key={indice}>{linea}</div>
        ))}
      </div>
      {visibles.length === 0 ? (
        <p className="paleta-vacia" role="status">
          Ningún agente abierto · ⌘J abre uno
        </p>
      ) : (
        <div id={idLista} className="paleta-lista" role="listbox" aria-labelledby={idTitulo} style={columnas}>
          {visibles.map((fila) => (
            <button
              key={fila.id}
              id={`${idLista}-${fila.id}`}
              type="button"
              role="option"
              className="paleta-item"
              tabIndex={-1}
              aria-label={[fila.titulo, detalleDe(fila), fila.cuando !== null && hace(fila.cuando, ahora)]
                .filter(Boolean)
                .join(', ')}
              aria-selected={fila === elegida}
              // Un clic la mira; dos van a ella.
              onClick={() => elegir(fila.id)}
              onDoubleClick={() => ir(fila)}
            >
              <span className="paleta-item-titulo">{fila.titulo}</span>
              <span className="paleta-item-detalle" data-necesita={fila.necesita || undefined}>
                {detalleDe(fila)}
              </span>
              {fila.cuando !== null && <span className="paleta-item-estado">{hace(fila.cuando, ahora)}</span>}
            </button>
          ))}
        </div>
      )}
      <div className="franja-pie">
        <span className="mesa-aviso" role="status">
          {aviso}
        </span>
        {pistas.map(([texto, accion]) => (
          <button
            key={texto}
            type="button"
            tabIndex={-1}
            onClick={() => {
              if (accion === 'aceptar') aceptar()
              else if (accion === 'ir') ir(elegida)
              else if (accion === 'leer') leerMas(1)
              else if (accion === 'visto') quitar()
              else onCerrar()
            }}
          >
            {texto}
          </button>
        ))}
      </div>
    </>
  )
}
