// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { unknownApprovalContext, type ChatEvent } from '@estacion/protocol'
import type { ComponentProps } from 'react'
import { ChatView } from '../src/renderer/ChatView.js'

const CHAT_ID = 'aaaaaaaaaaaaaaaa'

function props(overrides: Partial<ComponentProps<typeof ChatView>> = {}): ComponentProps<typeof ChatView> {
  return {
    chatId: CHAT_ID,
    eventos: [],
    estado: 'waiting',
    desconectado: false,
    visible: true,
    profile: 'managed-safe',
    runtimeName: 'Claude',
    perToolApprovalGuaranteed: true,
    hasOlder: false,
    historyLimited: false,
    loadingOlder: false,
    onLoadOlder: vi.fn(async () => true),
    ...overrides,
  }
}

beforeEach(() => {
  Object.defineProperty(window, 'estacion', {
    configurable: true,
    value: {
      chatAprobar: vi.fn(),
      chatResponder: vi.fn(),
      chatInput: vi.fn(),
      chatDetener: vi.fn(),
    },
  })
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ChatView: estados, historial y callbacks', () => {
  it('señala busy/aprobación y conecta denegar, responder y detener al chat correcto', () => {
    const approval: ChatEvent = {
      t: 'pide-aprobacion',
      id: 'approval',
      herramientaId: 'tool',
      titulo: 'Ejecutar',
      descripcion: '',
      detalle: 'npm test',
      contexto: unknownApprovalContext('Bash'),
      alcance: 'once',
    }
    const question: ChatEvent = {
      t: 'pide-respuesta',
      id: 'question',
      pregunta: '¿Continuar?',
      opciones: ['Sí'],
      secreta: false,
    }
    render(<ChatView {...props({ eventos: [approval, question], estado: 'needs-approval' })} />)

    const log = screen.getByRole('log')
    expect(log).toHaveClass('esperando-aprobacion')
    expect(log).toHaveAttribute('aria-busy', 'false')
    fireEvent.click(screen.getByRole('button', { name: 'Denegar' }))
    expect(window.estacion.chatAprobar).toHaveBeenCalledWith(CHAT_ID, 'approval', false, 'denegado por el usuario')
    fireEvent.click(screen.getByRole('button', { name: 'Sí' }))
    expect(window.estacion.chatResponder).toHaveBeenCalledWith(CHAT_ID, 'question', 'Sí')
    fireEvent.click(screen.getByRole('button', { name: 'Detener' }))
    expect(window.estacion.chatDetener).toHaveBeenCalledWith(CHAT_ID)
  })

  it('envía input en waiting y anuncia busy durante trabajo', async () => {
    const view = render(<ChatView {...props()} />)
    const textbox = screen.getByRole('textbox')
    fireEvent.change(textbox, { target: { value: '  revisar tests  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Enviar' }))
    await waitFor(() => expect(window.estacion.chatInput).toHaveBeenCalledWith(CHAT_ID, 'revisar tests'))

    view.rerender(<ChatView {...props({ estado: 'working' })} />)
    expect(screen.getByRole('log')).toHaveAttribute('aria-busy', 'true')
  })

  it('muestra el riesgo cuando managed-safe no garantiza aprobación por herramienta', () => {
    render(<ChatView {...props({ perToolApprovalGuaranteed: false, runtimeName: 'Runtime experimental' })} />)
    expect(screen.getByRole('status')).toHaveTextContent('Runtime experimental · managed-safe')
    expect(screen.getByText(/no garantiza aprobación previa para cada herramienta/i)).toBeInTheDocument()
  })

  it('explica todos los riesgos persistentes de native-compat', () => {
    render(<ChatView {...props({ profile: 'native-compat', perToolApprovalGuaranteed: false })} />)
    const warning = screen.getByRole('status')
    expect(warning).toHaveTextContent(/carga configuración y políticas nativas/i)
    expect(warning).toHaveTextContent(/puede heredar entorno y credenciales/i)
    expect(warning).toHaveTextContent(/no garantiza aprobación por invocación ni aislamiento completo/i)
  })

  it('presenta límite/loading de historial sin permitir una segunda carga', () => {
    const onLoadOlder = vi.fn(async () => true)
    const view = render(<ChatView {...props({ loadingOlder: true, hasOlder: true, onLoadOlder })} />)
    expect(screen.getByRole('button', { name: 'Cargando mensajes anteriores…' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Cargando mensajes anteriores…' }))
    expect(onLoadOlder).not.toHaveBeenCalled()

    view.rerender(<ChatView {...props({ historyLimited: true, hasOlder: true, onLoadOlder })} />)
    expect(screen.getByText('Se alcanzó el límite local de historial visible.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /mensajes anteriores/ })).not.toBeInTheDocument()
  })

  it('preserva el ancla visual al anteponer historial y limpia el intento rechazado', async () => {
    let accept = true
    const onLoadOlder = vi.fn(async () => accept)
    const first = { t: 'texto-final' as const, texto: 'mensaje nuevo' }
    const view = render(<ChatView {...props({ eventos: [first], hasOlder: true, onLoadOlder })} />)
    const log = screen.getByRole('log')
    Object.defineProperty(log, 'scrollHeight', { configurable: true, value: 500 })
    log.scrollTop = 120
    fireEvent.click(screen.getByRole('button', { name: 'Cargar mensajes anteriores' }))
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalledOnce())

    Object.defineProperty(log, 'scrollHeight', { configurable: true, value: 800 })
    view.rerender(
      <ChatView
        {...props({
          eventos: [{ t: 'texto-final', texto: 'mensaje anterior' }, first],
          hasOlder: true,
          onLoadOlder,
        })}
      />,
    )
    expect(log.scrollTop).toBe(420)

    accept = false
    fireEvent.click(screen.getByRole('button', { name: 'Cargar mensajes anteriores' }))
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(2))
  })

  it('mantiene instancias repetidas y aplica resoluciones por id sin colisionar keys', () => {
    const repeated = { t: 'texto-final' as const, texto: 'mismo objeto' }
    const approval: ChatEvent = {
      t: 'pide-aprobacion',
      id: 'approval-resolved',
      herramientaId: 'tool',
      titulo: 'Ejecutar',
      descripcion: '',
      detalle: 'true',
      contexto: unknownApprovalContext('Bash'),
      alcance: 'once',
    }
    render(
      <ChatView
        {...props({
          eventos: [
            repeated,
            repeated,
            approval,
            { t: 'solicitud-resuelta', id: 'approval-resolved', resultado: 'denegada' },
          ],
        })}
      />,
    )
    expect(screen.getAllByText('mismo objeto')).toHaveLength(2)
    expect(screen.getByRole('status')).toHaveTextContent('Solicitud denegada')
  })

  it('reconcilia uso y resultado por id en una sola tarjeta durante replay', () => {
    render(
      <ChatView
        {...props({
          eventos: [
            { t: 'uso-herramienta', id: 'tool-replay', nombre: 'Bash', resumen: 'npm test', detalle: '' },
            {
              t: 'resultado-herramienta',
              id: 'tool-replay',
              estado: 'ok',
              razon: null,
              resumen: '38 pruebas',
              detalle: 'todo verde',
            },
          ],
        })}
      />,
    )
    expect(screen.getAllByRole('region', { name: 'Bash: Completada' })).toHaveLength(1)
    expect(screen.queryByText('Resultado de herramienta sin inicio visible')).not.toBeInTheDocument()
    expect(screen.getByText('38 pruebas')).toBeInTheDocument()
  })
})
