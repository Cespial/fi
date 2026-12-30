import { createElement, useEffect, useRef, useState, type ReactNode } from 'react'
import type { ChatEvent } from '@estacion/protocol'
import { mensajeErrorEstacion } from '../shared/ipc-seguro.js'
import { Icono } from './Icono.js'
import { parsearMarkdown, type MarkdownInline } from './markdown-simple.js'
import { etiquetaLenguaje, resaltarCodigo } from './markdown-highlight.js'
import { configDeHerramienta, recortar } from './tool-render.js'

/* eslint-disable jsx-a11y/no-noninteractive-tabindex -- Las tablas con scroll propio necesitan foco para operar con teclado. */

const LINEAS_DE_PREVIEW = 8
const ETIQUETAS_CLASIFICACION = {
  'command-execution': 'Ejecución de comando',
  'filesystem-read': 'Lectura de archivos',
  'filesystem-write': 'Modificación de archivos',
  'network-access': 'Acceso de red',
  'permission-escalation': 'Ampliación de permisos',
  'external-tool': 'Herramienta externa',
  unknown: 'No informada',
} as const
const ETIQUETAS_CAMBIO_ENTORNO = {
  set: 'establecer',
  unset: 'eliminar',
  append: 'añadir',
  prepend: 'anteponer',
  unknown: 'acción no informada',
} as const

interface Props {
  evento: ChatEvent
  resultadoHerramienta?: Extract<ChatEvent, { t: 'resultado-herramienta' }>
  resultadoSolicitud?: 'aprobada' | 'denegada' | 'respondida' | 'cancelada'
  errorTerminal?: boolean
  onAprobar: (aprobacionId: string, permitir: boolean) => Promise<void>
  onResponder: (preguntaId: string, respuesta: string) => Promise<void>
}

export type BloqueTranscript =
  | { tipo: 'evento'; evento: ChatEvent; errorTerminal?: boolean }
  | {
      tipo: 'herramienta'
      evento: Extract<ChatEvent, { t: 'uso-herramienta' }> | null
      resultado: Extract<ChatEvent, { t: 'resultado-herramienta' }> | null
    }

/**
 * Reconciliación pura para live y replay. Un resultado sin uso previo nunca se
 * descarta: queda como bloque huérfano explícito para no fingir un transcript
 * completo. IDs duplicados solo resuelven el uso pendiente más reciente.
 */
// eslint-disable-next-line react-refresh/only-export-components -- La transformación comparte el contrato del bloque y ChatView la consume sin estado global.
export function agruparBloquesTranscript(eventos: readonly ChatEvent[]): BloqueTranscript[] {
  const blocks: BloqueTranscript[] = []
  const pending = new Map<string, number>()
  for (let eventIndex = 0; eventIndex < eventos.length; eventIndex += 1) {
    const event = eventos[eventIndex]!
    if (event.t === 'uso-herramienta') {
      pending.set(event.id, blocks.length)
      blocks.push({ tipo: 'herramienta', evento: event, resultado: null })
      continue
    }
    if (event.t === 'resultado-herramienta') {
      const index = pending.get(event.id)
      const candidate = index === undefined ? undefined : blocks[index]
      if (candidate?.tipo === 'herramienta' && candidate.evento !== null && candidate.resultado === null) {
        blocks[index!] = { ...candidate, resultado: event }
        pending.delete(event.id)
      } else {
        blocks.push({ tipo: 'herramienta', evento: null, resultado: event })
      }
      continue
    }
    if (event.t === 'error' && eventos[eventIndex + 1]?.t === 'turno-completo') {
      // El contrato legacy representa failed/interrupted como error + cierre
      // adyacentes. Se proyectan como un solo terminal fallido para no afirmar
      // éxito; un runtime.error aislado conserva su naturaleza no terminal.
      blocks.push({ tipo: 'evento', evento: event, errorTerminal: true })
      eventIndex += 1
      continue
    }
    blocks.push({ tipo: 'evento', evento: event })
  }
  return blocks
}

function describirFalloSolicitud(accion: string, error: unknown): string {
  const detalle = mensajeErrorEstacion(error).trim().slice(0, 512)
  return detalle === '' ? `No se pudo ${accion}. Inténtalo de nuevo.` : `No se pudo ${accion}: ${detalle}`
}

function Inline({ nodes }: { nodes: MarkdownInline[] }): ReactNode {
  return nodes.map((node, index) => {
    if (node.tipo === 'texto') return node.texto
    if (node.tipo === 'codigo') return <code key={index}>{node.texto}</code>
    if (node.tipo === 'enfasis') {
      return (
        <em key={index}>
          <Inline nodes={node.contenido} />
        </em>
      )
    }
    if (node.tipo === 'fuerte') {
      return (
        <strong key={index}>
          <Inline nodes={node.contenido} />
        </strong>
      )
    }
    return (
      <a
        key={index}
        href={node.url}
        rel="noreferrer"
        onClick={(event) => {
          event.preventDefault()
          window.estacion.abrirUrl(node.url)
        }}
      >
        <Inline nodes={node.contenido} />
      </a>
    )
  })
}

function Codigo({ texto, lenguaje }: { texto: string; lenguaje: string | null }) {
  const label = etiquetaLenguaje(lenguaje)
  const code = (
    <pre className="bloque-codigo" data-language={lenguaje ?? undefined}>
      <code>
        {resaltarCodigo(texto, lenguaje).map((token, index) =>
          token.tipo === 'texto' ? (
            token.texto
          ) : (
            <span key={index} className={`token-codigo token-${token.tipo}`}>
              {token.texto}
            </span>
          ),
        )}
      </code>
    </pre>
  )
  if (label === null) return code
  return (
    <figure className="bloque-codigo-contenedor">
      <figcaption className="bloque-codigo-lenguaje">Código · {label}</figcaption>
      {code}
    </figure>
  )
}

function Texto({ texto }: { texto: string }) {
  return (
    <>
      {parsearMarkdown(texto).map((block, index) => {
        if (block.tipo === 'codigo') return <Codigo key={index} texto={block.texto} lenguaje={block.lenguaje} />
        if (block.tipo === 'titulo') {
          return createElement(
            `h${block.nivel}`,
            { key: index, className: `markdown-titulo markdown-titulo-${block.nivel}` },
            <Inline nodes={block.contenido} />,
          )
        }
        if (block.tipo === 'parrafo') {
          return (
            <p key={index} className="bloque-prosa">
              <Inline nodes={block.contenido} />
            </p>
          )
        }
        if (block.tipo === 'lista') {
          const List = block.ordenada ? 'ol' : 'ul'
          return (
            <List key={index} className="markdown-lista">
              {block.elementos.map((item, itemIndex) => (
                <li key={itemIndex}>
                  <Inline nodes={item} />
                </li>
              ))}
            </List>
          )
        }
        return (
          <div
            key={index}
            className="markdown-tabla-wrap"
            role="region"
            aria-label="Tabla en la respuesta"
            tabIndex={0}
          >
            <table className="markdown-tabla">
              <thead>
                <tr>
                  {block.encabezados.map((header, cellIndex) => (
                    <th key={cellIndex} scope="col">
                      <Inline nodes={header} />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.filas.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {row.map((cell, cellIndex) => (
                      <td key={cellIndex}>
                        <Inline nodes={cell} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      })}
    </>
  )
}

function Detalle({ texto }: { texto: string }) {
  const [abierto, setAbierto] = useState(false)
  const { visible, restantes } = recortar(texto, LINEAS_DE_PREVIEW)
  if (restantes === 0) return <pre className="detalle">{texto}</pre>
  return (
    <div>
      <pre className="detalle">{abierto ? texto : visible}</pre>
      <button type="button" className="mas" aria-expanded={abierto} onClick={() => setAbierto((a) => !a)}>
        {abierto ? 'ver menos' : `+${restantes} líneas más`}
      </button>
    </div>
  )
}

function ValorContexto({ value, code = false }: { value: string | null; code?: boolean }) {
  if (value === null) return <span className="contexto-no-informado">no informado</span>
  return code ? <pre className="contexto-codigo">{value}</pre> : <span>{value}</span>
}

function ListaContexto({ value }: { value: string[] | null }) {
  if (value === null) return <span className="contexto-no-informado">no informado</span>
  if (value.length === 0) return <span>ninguno</span>
  return (
    <ul>
      {value.map((entry, index) => (
        <li key={`${entry}-${index}`}>{entry}</li>
      ))}
    </ul>
  )
}

function Aprobacion({
  evento,
  resultado,
  onAprobar,
}: {
  evento: Extract<ChatEvent, { t: 'pide-aprobacion' }>
  resultado?: Props['resultadoSolicitud']
  onAprobar: Props['onAprobar']
}) {
  const [enviando, setEnviando] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const envioEnCurso = useRef(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const resultadoRef = useRef<HTMLDivElement>(null)
  const disabled = enviando || resultado !== undefined
  const etiquetaPermitir =
    evento.alcance === 'session'
      ? 'Permitir durante esta sesión'
      : evento.alcance === 'turn'
        ? 'Permitir durante este turno'
        : 'Permitir una vez'
  const cambiosEntorno = evento.contexto.cambiosEntorno
  useEffect(() => {
    if (resultado !== undefined && envioEnCurso.current) resultadoRef.current?.focus()
  }, [resultado])
  useEffect(() => {
    if (error !== null) triggerRef.current?.focus()
  }, [error])
  const decidir = async (permitir: boolean, trigger: HTMLButtonElement) => {
    if (envioEnCurso.current || resultado !== undefined) return
    envioEnCurso.current = true
    triggerRef.current = trigger
    setEnviando(true)
    setError(null)
    try {
      await onAprobar(evento.id, permitir)
    } catch (cause) {
      envioEnCurso.current = false
      setEnviando(false)
      setError(describirFalloSolicitud('registrar la decisión', cause))
    }
  }
  return (
    <div className="aprobacion" role="group" aria-label={`Solicitud de aprobación: ${evento.titulo}`}>
      <div className="aprobacion-titulo">{evento.titulo}</div>
      {evento.descripcion !== '' && <div className="aprobacion-descripcion">{evento.descripcion}</div>}
      <dl className="aprobacion-contexto">
        <div>
          <dt>Clasificación</dt>
          <dd>{ETIQUETAS_CLASIFICACION[evento.contexto.clasificacion]}</dd>
        </div>
        <div>
          <dt>Herramienta</dt>
          <dd>{evento.contexto.herramienta}</dd>
        </div>
        <div>
          <dt>Directorio de trabajo</dt>
          <dd>
            <ValorContexto value={evento.contexto.cwd} code />
          </dd>
        </div>
        <div>
          <dt>Comando</dt>
          <dd>
            <ValorContexto value={evento.contexto.comando} code />
          </dd>
        </div>
        <div>
          <dt>Diff</dt>
          <dd>
            <ValorContexto value={evento.contexto.diff} code />
          </dd>
        </div>
        <div>
          <dt>Rutas</dt>
          <dd>
            <ListaContexto value={evento.contexto.rutas} />
          </dd>
        </div>
        <div>
          <dt>Dominios</dt>
          <dd>
            <ListaContexto value={evento.contexto.dominios} />
          </dd>
        </div>
        <div>
          <dt>Cambios de entorno</dt>
          <dd>
            {cambiosEntorno === null ? (
              <span className="contexto-no-informado">no informado</span>
            ) : cambiosEntorno.length === 0 ? (
              <span>ninguno</span>
            ) : (
              <ul>
                {cambiosEntorno.map((change, index) => (
                  <li key={`${change.nombre}-${change.accion}-${index}`}>
                    <code>{change.nombre}</code> · {ETIQUETAS_CAMBIO_ENTORNO[change.accion]}
                  </li>
                ))}
              </ul>
            )}
          </dd>
        </div>
        <div>
          <dt>Regla aplicada</dt>
          <dd>
            <ValorContexto value={evento.contexto.reglaAplicada} />
          </dd>
        </div>
        <div>
          <dt>Alcance</dt>
          <dd>{etiquetaPermitir}</dd>
        </div>
      </dl>
      {evento.detalle !== '' && (
        <details className="aprobacion-detalle-provider">
          <summary>Detalle del provider</summary>
          <Detalle texto={evento.detalle} />
        </details>
      )}
      {resultado === undefined ? (
        <div className="aprobacion-botones">
          <button
            type="button"
            className="denegar"
            disabled={disabled}
            onClick={(event) => {
              void decidir(false, event.currentTarget)
            }}
          >
            Denegar
          </button>
          <button
            type="button"
            className="permitir"
            disabled={disabled}
            onClick={(event) => {
              void decidir(true, event.currentTarget)
            }}
          >
            {etiquetaPermitir}
          </button>
          {error !== null && <div role="alert">{error}</div>}
        </div>
      ) : (
        <div ref={resultadoRef} className="solicitud-resultado" role="status" tabIndex={-1}>
          Solicitud {resultado}
        </div>
      )}
    </div>
  )
}

function Pregunta({
  evento,
  resultado,
  onResponder,
}: {
  evento: Extract<ChatEvent, { t: 'pide-respuesta' }>
  resultado?: Props['resultadoSolicitud']
  onResponder: Props['onResponder']
}) {
  const [respuesta, setRespuesta] = useState('')
  const [enviando, setEnviando] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const envioEnCurso = useRef(false)
  const triggerRef = useRef<HTMLElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const resultadoRef = useRef<HTMLDivElement>(null)
  const disabled = enviando || resultado !== undefined
  useEffect(() => {
    if (resultado !== undefined && envioEnCurso.current) resultadoRef.current?.focus()
  }, [resultado])
  useEffect(() => {
    if (error === null) return
    const target = triggerRef.current
    if (target?.isConnected) target.focus()
    else inputRef.current?.focus()
  }, [error])
  const enviar = async (value: string, trigger: HTMLElement | null) => {
    const final = value.trim()
    if (final === '' || envioEnCurso.current || resultado !== undefined) return
    envioEnCurso.current = true
    triggerRef.current = trigger
    setEnviando(true)
    setError(null)
    if (evento.secreta) setRespuesta('')
    try {
      await onResponder(evento.id, final)
    } catch (cause) {
      envioEnCurso.current = false
      setEnviando(false)
      setError(describirFalloSolicitud('enviar la respuesta', cause))
    }
  }
  return (
    <div className="pregunta" role="group" aria-label={`Pregunta del agente: ${evento.pregunta}`}>
      <div className="pregunta-texto">{evento.pregunta}</div>
      {resultado === undefined ? (
        <>
          <div className="pregunta-opciones">
            {evento.opciones.map((opcion) => (
              <button
                type="button"
                key={opcion}
                disabled={disabled}
                onClick={(event) => {
                  void enviar(opcion, event.currentTarget)
                }}
              >
                {opcion}
              </button>
            ))}
          </div>
          <form
            className="pregunta-libre"
            onSubmit={(event) => {
              event.preventDefault()
              const active = document.activeElement
              void enviar(respuesta, active instanceof HTMLElement ? active : inputRef.current)
            }}
          >
            <label>
              <span>{evento.secreta ? 'Respuesta privada' : 'Otra respuesta'}</span>
              <input
                ref={inputRef}
                type={evento.secreta ? 'password' : 'text'}
                autoComplete="off"
                value={respuesta}
                disabled={disabled}
                onChange={(event) => setRespuesta(event.target.value)}
              />
            </label>
            <button type="submit" disabled={disabled || respuesta.trim() === ''}>
              Responder
            </button>
            {error !== null && <div role="alert">{error}</div>}
          </form>
        </>
      ) : (
        <div ref={resultadoRef} className="solicitud-resultado" role="status" tabIndex={-1}>
          Solicitud {resultado}
        </div>
      )}
    </div>
  )
}

const ESTADO_HERRAMIENTA = {
  running: 'En curso',
  ok: 'Completada',
  fallo: 'Falló',
  denegado: 'Denegada',
  timeout: 'Sin respuesta',
  respondido: 'Respondida',
} as const

function Herramienta({
  evento,
  resultado,
}: {
  evento: Extract<ChatEvent, { t: 'uso-herramienta' }> | null
  resultado: Extract<ChatEvent, { t: 'resultado-herramienta' }> | null
}) {
  const config = evento === null ? null : configDeHerramienta(evento.nombre)
  if (config?.presentacion === 'oculta' && (resultado === null || resultado.estado === 'ok')) return null
  const state = resultado?.estado ?? 'running'
  const label = ESTADO_HERRAMIENTA[state]
  const title = evento?.nombre ?? 'Resultado de herramienta sin inicio visible'
  const summary = resultado?.resumen.trim() || evento?.resumen.trim() || ''
  const detail = resultado?.detalle.trim() ?? ''
  return (
    <section
      className={`herramienta herramienta-estado-${state} ${evento === null ? 'herramienta-huerfana' : ''}`.trim()}
      aria-label={`${title}: ${label}`}
    >
      <div className="herramienta-cabecera">
        {config?.icono && <Icono nombre={config.icono} className="herramienta-icono" />}
        <span className="herramienta-nombre">{title}</span>
        {summary !== '' && <span className="herramienta-resumen">{summary}</span>}
        <span className="herramienta-estado" role="status">
          {label}
        </span>
      </div>
      {evento === null && (
        <p className="herramienta-aviso">
          Falta el evento de inicio en la ventana visible. Este resultado no se atribuye a una acción inventada.
        </p>
      )}
      {resultado === null &&
        evento !== null &&
        config?.presentacion === 'colapsable' &&
        evento.detalle.trim() !== '' && <Detalle texto={evento.detalle} />}
      {resultado !== null && resultado.razon !== null && resultado.razon.trim() !== '' && (
        <p className="resultado-razon">{resultado.razon}</p>
      )}
      {resultado !== null && detail !== '' && (
        <details className="herramienta-resultado-detalle">
          <summary>Ver detalle del resultado</summary>
          <Detalle texto={detail} />
        </details>
      )}
    </section>
  )
}

const FORMATO_USD = new Intl.NumberFormat('es-CO', {
  style: 'currency',
  currency: 'USD',
  currencyDisplay: 'code',
  maximumFractionDigits: 4,
})

export function ChatBloque({
  evento,
  resultadoHerramienta,
  resultadoSolicitud,
  errorTerminal = false,
  onAprobar,
  onResponder,
}: Props) {
  if (evento.t === 'turno-usuario') {
    return (
      <div className="turno-usuario">
        <Texto texto={evento.texto} />
      </div>
    )
  }

  if (evento.t === 'texto-final' || evento.t === 'texto-parcial') {
    const texto = evento.t === 'texto-final' ? evento.texto : evento.delta
    return (
      <div className="turno-agente">
        <Texto texto={texto} />
      </div>
    )
  }

  if (evento.t === 'uso-herramienta') {
    return <Herramienta evento={evento} resultado={resultadoHerramienta ?? null} />
  }

  if (evento.t === 'resultado-herramienta') {
    return <Herramienta evento={null} resultado={evento} />
  }

  if (evento.t === 'pide-aprobacion') {
    return <Aprobacion evento={evento} resultado={resultadoSolicitud} onAprobar={onAprobar} />
  }

  if (evento.t === 'pide-respuesta') {
    return <Pregunta evento={evento} resultado={resultadoSolicitud} onResponder={onResponder} />
  }

  if (evento.t === 'solicitud-resuelta') return null

  if (evento.t === 'error') {
    if (!errorTerminal) {
      return (
        <div className="error-chat" role="alert">
          <strong>Error del runtime.</strong> {evento.mensaje}
        </div>
      )
    }
    return (
      <div className="error-chat turno-terminal turno-terminal-fallo" role="alert">
        <strong>Turno fallido.</strong> {evento.mensaje}
      </div>
    )
  }

  if (evento.t === 'uso-tokens') {
    return (
      <div className="turno-meta" aria-label="Uso del turno">
        Uso: {evento.totales.toLocaleString('es-CO')} de {evento.ventana.toLocaleString('es-CO')} tokens
      </div>
    )
  }

  if (evento.t === 'turno-completo') {
    return (
      <div className="turno-terminal turno-terminal-completado" role="status">
        <strong>Turno completado.</strong>
        {evento.costoUsd !== null && ` Costo informado por el runtime: ${FORMATO_USD.format(evento.costoUsd)}.`}
      </div>
    )
  }

  if (evento.t === 'sesion-agente') {
    return (
      <details className="turno-proveniencia">
        <summary>Referencia del proveedor</summary>
        <dl>
          <div>
            <dt>Identificador de sesión</dt>
            <dd>
              <code>{evento.sessionId}</code>
            </dd>
          </div>
        </dl>
      </details>
    )
  }

  // El pensamiento es efímero y no se expone sin una preferencia explícita.
  return null
}
