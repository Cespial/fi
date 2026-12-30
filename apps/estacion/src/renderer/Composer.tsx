import { useEffect, useRef, useState } from 'react'
import type { EstadoChat } from '@estacion/protocol'
import { mensajeErrorEstacion } from '../shared/ipc-seguro.js'

interface Props {
  estado: EstadoChat
  deshabilitado: boolean
  bloquearEnvio?: boolean
  enfocarAlMontar?: boolean
  placeholder?: string
  onEnviar: (texto: string) => boolean | void | Promise<boolean | void>
  onDetener: () => void
}

export function Composer({
  estado,
  deshabilitado,
  bloquearEnvio = false,
  enfocarAlMontar = false,
  placeholder,
  onEnviar,
  onDetener,
}: Props) {
  const [texto, setTexto] = useState('')
  const [enviando, setEnviando] = useState(false)
  const [errorEnvio, setErrorEnvio] = useState<string | null>(null)
  const cajaRef = useRef<HTMLTextAreaElement>(null)
  const enfocarInicial = useRef(enfocarAlMontar)

  useEffect(() => {
    if (enfocarInicial.current) cajaRef.current?.focus()
  }, [])

  const enviar = async () => {
    const limpio = texto.trim()
    // Mientras el agente trabaja o espera una aprobación el botón es Detener:
    // Enter no puede colarse por detrás y mandar otro turno.
    if (limpio === '' || deshabilitado || bloquearEnvio || enviando || estado !== 'waiting') return
    setEnviando(true)
    setErrorEnvio(null)
    try {
      const enviado = await onEnviar(limpio)
      if (enviado !== false) setTexto('')
    } catch (error) {
      setErrorEnvio(mensajeErrorEstacion(error))
    } finally {
      setEnviando(false)
    }
  }

  return (
    <div className="composer">
      <textarea
        ref={cajaRef}
        className="composer-caja"
        aria-label="Mensaje al agente"
        value={texto}
        placeholder={placeholder ?? (deshabilitado ? 'sin conexión con el daemon' : 'Escribe a tu agente…')}
        disabled={deshabilitado || enviando}
        rows={3}
        onChange={(e) => setTexto(e.target.value)}
        onKeyDown={(e) => {
          // Enter envía, Shift+Enter salta de línea.
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            void enviar()
          }
        }}
      />
      <div className="composer-acciones">
        {estado !== 'waiting' ? (
          <button className="detener" disabled={deshabilitado} onClick={onDetener}>
            Detener
          </button>
        ) : (
          <button
            className="enviar"
            disabled={deshabilitado || bloquearEnvio || enviando || texto.trim() === ''}
            onClick={() => void enviar()}
          >
            {enviando ? 'Enviando…' : 'Enviar'}
          </button>
        )}
      </div>
      {errorEnvio !== null && (
        <p className="composer-error" role="alert">
          No se pudo confirmar el envío: {errorEnvio}. El mensaje se conserva para reintentarlo.
        </p>
      )}
    </div>
  )
}
