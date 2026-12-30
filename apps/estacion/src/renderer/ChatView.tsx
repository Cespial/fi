import { useLayoutEffect, useRef } from 'react'
import type { ChatEvent, EstadoChat, ExecutionProfile } from '@estacion/protocol'
import { agruparBloquesTranscript, ChatBloque } from './ChatBloque.js'
import { Composer } from './Composer.js'

interface Props {
  chatId: string
  eventos: ChatEvent[]
  estado: EstadoChat
  desconectado: boolean
  visible: boolean
  profile: ExecutionProfile
  runtimeName: string
  perToolApprovalGuaranteed: boolean
  hasOlder: boolean
  historyLimited: boolean
  loadingOlder: boolean
  onLoadOlder: () => Promise<boolean>
  onReviewDiff?: () => void
}

const eventIds = new WeakMap<ChatEvent, number>()
let nextEventId = 1

function eventKey(event: ChatEvent): number {
  const known = eventIds.get(event)
  if (known !== undefined) return known
  const id = nextEventId++
  eventIds.set(event, id)
  return id
}

export function ChatView({
  chatId,
  eventos,
  estado,
  desconectado,
  visible,
  profile,
  runtimeName,
  perToolApprovalGuaranteed,
  hasOlder,
  historyLimited,
  loadingOlder,
  onLoadOlder,
  onReviewDiff,
}: Props) {
  const finRef = useRef<HTMLDivElement>(null)
  const transcriptRef = useRef<HTMLDivElement>(null)
  const ancladoAlFinalRef = useRef(true)
  const prependAnchor = useRef<{ height: number; top: number } | null>(null)
  const solicitudesResueltas = new Map(
    eventos
      .filter((evento) => evento.t === 'solicitud-resuelta')
      .map((evento) => [evento.id, evento.resultado] as const),
  )
  const occurrences = new Map<number, number>()
  const ultimoEvento = eventos.at(-1)
  const bloquesTranscript = agruparBloquesTranscript(eventos)

  // Autoscroll al final mientras llegan eventos.
  useLayoutEffect(() => {
    const container = transcriptRef.current
    const anchor = prependAnchor.current
    if (container !== null && anchor !== null) {
      container.scrollTop = anchor.top + (container.scrollHeight - anchor.height)
      prependAnchor.current = null
      return
    }
    if (visible && ancladoAlFinalRef.current) finRef.current?.scrollIntoView({ block: 'end' })
  }, [eventos.length, ultimoEvento, visible])

  if (!visible) return null

  return (
    <div className="chat" aria-label="Chat de agente">
      {(profile === 'native-compat' || !perToolApprovalGuaranteed) && (
        <div className="advertencia-sesion" role="status">
          <strong>
            {runtimeName} · {profile}
          </strong>
          <span>
            {profile === 'native-compat'
              ? 'Carga configuración y políticas nativas, y puede heredar entorno y credenciales; fi no garantiza aprobación por invocación ni aislamiento completo.'
              : 'Este runtime no garantiza aprobación previa para cada herramienta.'}
          </span>
        </div>
      )}
      {onReviewDiff !== undefined && (
        <div className="acciones-worktree">
          <button type="button" onClick={onReviewDiff}>
            Revisar cambios del worktree
          </button>
        </div>
      )}
      <div
        ref={transcriptRef}
        className={`chat-transcript ${estado === 'needs-approval' ? 'esperando-aprobacion' : ''}`}
        role="log"
        aria-live="polite"
        aria-busy={estado === 'working'}
        onScroll={(event) => {
          const container = event.currentTarget
          ancladoAlFinalRef.current = container.scrollHeight - container.scrollTop - container.clientHeight <= 48
        }}
      >
        {(hasOlder || loadingOlder || historyLimited) && (
          <div className="historial-anterior" role="status">
            {historyLimited ? (
              <span>Se alcanzó el límite local de historial visible.</span>
            ) : (
              <button
                disabled={loadingOlder}
                onClick={() => {
                  const container = transcriptRef.current
                  if (container !== null) {
                    prependAnchor.current = { height: container.scrollHeight, top: container.scrollTop }
                  }
                  void onLoadOlder().then((loaded) => {
                    if (!loaded) prependAnchor.current = null
                  })
                }}
              >
                {loadingOlder ? 'Cargando mensajes anteriores…' : 'Cargar mensajes anteriores'}
              </button>
            )}
          </div>
        )}
        {bloquesTranscript.map((bloque) => {
          const evento = bloque.tipo === 'evento' ? bloque.evento : (bloque.evento ?? bloque.resultado)!
          const id = eventKey(evento)
          const occurrence = (occurrences.get(id) ?? 0) + 1
          occurrences.set(id, occurrence)
          return (
            <ChatBloque
              key={`${id}:${occurrence}`}
              evento={evento}
              resultadoHerramienta={bloque.tipo === 'herramienta' ? (bloque.resultado ?? undefined) : undefined}
              errorTerminal={bloque.tipo === 'evento' ? bloque.errorTerminal : false}
              resultadoSolicitud={
                evento.t === 'pide-aprobacion' || evento.t === 'pide-respuesta'
                  ? solicitudesResueltas.get(evento.id)
                  : undefined
              }
              onAprobar={(aprobacionId, permitir) =>
                window.estacion.chatAprobar(chatId, aprobacionId, permitir, permitir ? null : 'denegado por el usuario')
              }
              onResponder={(preguntaId, respuesta) => window.estacion.chatResponder(chatId, preguntaId, respuesta)}
            />
          )
        })}
        <div ref={finRef} />
      </div>
      <Composer
        estado={estado}
        deshabilitado={desconectado}
        onEnviar={(texto) => window.estacion.chatInput(chatId, texto)}
        onDetener={() => window.estacion.chatDetener(chatId)}
      />
    </div>
  )
}
