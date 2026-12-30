// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { unknownApprovalContext, type ChatEvent } from '@estacion/protocol'
import { ChatView } from '../src/renderer/ChatView.js'
import { Composer } from '../src/renderer/Composer.js'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Composer', () => {
  it('recorta al enviar, bloquea dobles envíos y borra solo tras confirmación', async () => {
    let resolve!: (accepted: boolean) => void
    const onEnviar = vi.fn(
      () =>
        new Promise<boolean>((done) => {
          resolve = done
        }),
    )
    render(<Composer estado="waiting" deshabilitado={false} onEnviar={onEnviar} onDetener={vi.fn()} />)
    const textbox = screen.getByRole('textbox', { name: 'Mensaje al agente' })
    fireEvent.change(textbox, { target: { value: '  npm test  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Enviar' }))
    fireEvent.keyDown(textbox, { key: 'Enter' })

    expect(onEnviar).toHaveBeenCalledOnce()
    expect(onEnviar).toHaveBeenCalledWith('npm test')
    expect(textbox).toBeDisabled()
    resolve(false)
    await waitFor(() => expect(textbox).toBeEnabled())
    expect(textbox).toHaveValue('  npm test  ')

    fireEvent.click(screen.getByRole('button', { name: 'Enviar' }))
    resolve(true)
    await waitFor(() => expect(textbox).toHaveValue(''))
  })

  it('preserva el borrador ante rechazo y nunca envía mientras trabaja o está desconectado', async () => {
    const onEnviar = vi.fn(async () => {
      throw new Error('runtime caído')
    })
    const { rerender } = render(
      <Composer estado="waiting" deshabilitado={false} onEnviar={onEnviar} onDetener={vi.fn()} enfocarAlMontar />,
    )
    const textbox = screen.getByRole('textbox')
    expect(textbox).toHaveFocus()
    fireEvent.change(textbox, { target: { value: 'mensaje importante' } })
    fireEvent.keyDown(textbox, { key: 'Enter' })
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'No se pudo confirmar el envío: runtime caído. El mensaje se conserva para reintentarlo.',
    )
    expect(textbox).toHaveValue('mensaje importante')

    rerender(<Composer estado="working" deshabilitado={false} onEnviar={onEnviar} onDetener={vi.fn()} />)
    fireEvent.keyDown(textbox, { key: 'Enter' })
    expect(onEnviar).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: 'Detener' })).toBeEnabled()

    rerender(<Composer estado="waiting" deshabilitado onEnviar={onEnviar} onDetener={vi.fn()} />)
    expect(textbox).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Enviar' })).toBeDisabled()
  })
})

describe('ChatView lifecycle', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn()
  })

  it('conserva una respuesta privada al anexar streaming y la retira al resolverse', () => {
    const question: ChatEvent = {
      t: 'pide-respuesta',
      id: 'question-1',
      pregunta: '¿Token temporal?',
      opciones: ['Cancelar'],
      secreta: true,
    }
    const props = {
      chatId: 'a1b2c3d4e5f60718',
      estado: 'needs-approval' as const,
      desconectado: false,
      visible: true,
      profile: 'managed-safe' as const,
      runtimeName: 'Runtime seguro',
      perToolApprovalGuaranteed: true,
      hasOlder: false,
      historyLimited: false,
      loadingOlder: false,
      onLoadOlder: vi.fn(async () => false),
    }
    const { rerender } = render(<ChatView {...props} eventos={[question]} />)
    const secret = screen.getByLabelText('Respuesta privada')
    fireEvent.change(secret, { target: { value: 'no-debe-perderse' } })

    rerender(<ChatView {...props} eventos={[question, { t: 'texto-parcial', delta: 'procesando' }]} />)
    expect(screen.getByLabelText('Respuesta privada')).toHaveValue('no-debe-perderse')

    rerender(
      <ChatView
        {...props}
        eventos={[question, { t: 'solicitud-resuelta', id: 'question-1', resultado: 'respondida' }]}
      />,
    )
    expect(screen.queryByLabelText('Respuesta privada')).not.toBeInTheDocument()
    expect(screen.getByText('Solicitud respondida')).toBeInTheDocument()
  })

  it('mantiene autoscroll cuando cambia un delta sin aumentar el número de eventos', () => {
    const props = {
      chatId: 'a1b2c3d4e5f60718',
      estado: 'working' as const,
      desconectado: false,
      visible: true,
      profile: 'managed-safe' as const,
      runtimeName: 'Runtime seguro',
      perToolApprovalGuaranteed: true,
      hasOlder: false,
      historyLimited: false,
      loadingOlder: false,
      onLoadOlder: vi.fn(async () => false),
    }
    const { rerender } = render(<ChatView {...props} eventos={[{ t: 'texto-parcial', delta: 'uno' }]} />)
    const calls = vi.mocked(Element.prototype.scrollIntoView).mock.calls.length
    rerender(<ChatView {...props} eventos={[{ t: 'texto-parcial', delta: 'uno dos' }]} />)
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(calls + 1)
  })

  it('no roba el scroll cuando la persona revisa mensajes anteriores', () => {
    const props = {
      chatId: 'a1b2c3d4e5f60718',
      estado: 'working' as const,
      desconectado: false,
      visible: true,
      profile: 'managed-safe' as const,
      runtimeName: 'Runtime seguro',
      perToolApprovalGuaranteed: true,
      hasOlder: false,
      historyLimited: false,
      loadingOlder: false,
      onLoadOlder: vi.fn(async () => false),
    }
    const { container, rerender } = render(<ChatView {...props} eventos={[{ t: 'texto-parcial', delta: 'uno' }]} />)
    const transcript = container.querySelector('.chat-transcript')
    if (!(transcript instanceof HTMLElement)) throw new Error('transcript ausente')
    Object.defineProperties(transcript, {
      clientHeight: { configurable: true, value: 200 },
      scrollHeight: { configurable: true, value: 1_000 },
      scrollTop: { configurable: true, value: 100, writable: true },
    })
    fireEvent.scroll(transcript)
    const calls = vi.mocked(Element.prototype.scrollIntoView).mock.calls.length

    rerender(<ChatView {...props} eventos={[{ t: 'texto-parcial', delta: 'uno dos' }]} />)
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(calls)
  })

  it('lleva el foco al resultado de una aprobación local que reemplaza sus botones', async () => {
    let complete!: () => void
    const station = window.estacion
    window.estacion = {
      ...station,
      chatAprobar: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            complete = resolve
          }),
      ),
    }
    const approval: ChatEvent = {
      t: 'pide-aprobacion',
      id: 'approval-focus',
      herramientaId: 'tool-focus',
      titulo: 'Ejecutar tests',
      descripcion: 'npm test',
      detalle: '',
      contexto: unknownApprovalContext('Bash'),
      alcance: 'once',
    }
    const props = {
      chatId: 'a1b2c3d4e5f60718',
      estado: 'needs-approval' as const,
      desconectado: false,
      visible: true,
      profile: 'managed-safe' as const,
      runtimeName: 'Runtime seguro',
      perToolApprovalGuaranteed: true,
      hasOlder: false,
      historyLimited: false,
      loadingOlder: false,
      onLoadOlder: vi.fn(async () => false),
    }
    try {
      const view = render(<ChatView {...props} eventos={[approval]} />)
      fireEvent.click(screen.getByRole('button', { name: 'Permitir una vez' }))
      complete()
      view.rerender(
        <ChatView
          {...props}
          eventos={[approval, { t: 'solicitud-resuelta', id: approval.id, resultado: 'aprobada' }]}
        />,
      )
      await waitFor(() => expect(screen.getByText('Solicitud aprobada')).toHaveFocus())
    } finally {
      window.estacion = station
    }
  })

  it('envía una aprobación una sola vez y muestra permanentemente el riesgo native-compat', () => {
    const onApproval = vi.fn()
    const station = window.estacion
    window.estacion = { ...station, chatAprobar: onApproval }
    try {
      render(
        <ChatView
          chatId="a1b2c3d4e5f60718"
          eventos={[
            {
              t: 'pide-aprobacion',
              id: 'approval-1',
              herramientaId: 'tool-1',
              titulo: 'Ejecutar tests',
              descripcion: 'npm test',
              detalle: 'cwd=/tmp/project',
              contexto: unknownApprovalContext('Bash'),
              alcance: 'once',
            },
          ]}
          estado="needs-approval"
          desconectado={false}
          visible
          profile="native-compat"
          runtimeName="Claude"
          perToolApprovalGuaranteed={false}
          hasOlder={false}
          historyLimited={false}
          loadingOlder={false}
          onLoadOlder={async () => false}
        />,
      )
      expect(screen.getByText(/no garantiza aprobación por invocación/i)).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent(/carga configuración y políticas nativas/i)
      expect(screen.getByRole('status')).toHaveTextContent(/puede heredar entorno y credenciales/i)
      const allow = screen.getByRole('button', { name: 'Permitir una vez' })
      fireEvent.click(allow)
      fireEvent.click(allow)
      expect(onApproval).toHaveBeenCalledOnce()
      expect(onApproval).toHaveBeenCalledWith('a1b2c3d4e5f60718', 'approval-1', true, null)
      expect(allow).toBeDisabled()
    } finally {
      window.estacion = station
    }
  })

  it.each([
    ['turn', 'Permitir durante este turno'],
    ['session', 'Permitir durante esta sesión'],
  ] as const)('hace visible el alcance %s antes de aprobar', (alcance, etiqueta) => {
    render(
      <ChatView
        chatId="a1b2c3d4e5f60718"
        eventos={[
          {
            t: 'pide-aprobacion',
            id: `approval-${alcance}`,
            herramientaId: 'tool-1',
            titulo: 'Ejecutar tests',
            descripcion: 'npm test',
            detalle: 'cwd=/tmp/project',
            contexto: unknownApprovalContext('Bash'),
            alcance,
          },
        ]}
        estado="needs-approval"
        desconectado={false}
        visible
        profile="managed-safe"
        runtimeName="Claude"
        perToolApprovalGuaranteed
        hasOlder={false}
        historyLimited={false}
        loadingOlder={false}
        onLoadOlder={async () => false}
      />,
    )
    expect(screen.getByRole('button', { name: etiqueta })).toBeEnabled()
  })

  it('no monta transcript ni composer cuando la vista está oculta', () => {
    render(
      <ChatView
        chatId="a1b2c3d4e5f60718"
        eventos={[{ t: 'texto-final', texto: 'secreto' }]}
        estado="waiting"
        desconectado={false}
        visible={false}
        profile="managed-safe"
        runtimeName="Claude"
        perToolApprovalGuaranteed
        hasOlder={false}
        historyLimited={false}
        loadingOlder={false}
        onLoadOlder={async () => false}
      />,
    )
    expect(screen.queryByText('secreto')).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })
})
