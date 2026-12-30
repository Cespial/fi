// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { unknownApprovalContext, type ApprovalContext, type ChatEvent } from '@estacion/protocol'
import { agruparBloquesTranscript, ChatBloque } from '../src/renderer/ChatBloque.js'

const callbacks = () => ({ onAprobar: vi.fn(), onResponder: vi.fn() })
const approvalContext = (overrides: Partial<ApprovalContext> = {}): ApprovalContext => ({
  ...unknownApprovalContext('Bash'),
  ...overrides,
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ChatBloque: representación semántica del transcript', () => {
  it('renderiza prosa/código del usuario y texto final/parcial sin interpretar HTML', () => {
    const handlers = callbacks()
    const { rerender } = render(
      <ChatBloque
        {...handlers}
        evento={{ t: 'turno-usuario', texto: 'Explica\n```ts\nconst seguro = "<script>"\n```\nFin' }}
      />,
    )
    expect(screen.getByText('Explica')).toHaveClass('bloque-prosa')
    expect(document.querySelector('.bloque-codigo')).toHaveTextContent('const seguro = "<script>"')
    expect(document.querySelector('script')).toBeNull()

    rerender(<ChatBloque {...handlers} evento={{ t: 'texto-final', texto: 'respuesta final' }} />)
    expect(screen.getByText('respuesta final').closest('.turno-agente')).toBeInTheDocument()
    rerender(<ChatBloque {...handlers} evento={{ t: 'texto-parcial', delta: 'streaming' }} />)
    expect(screen.getByText('streaming')).toBeInTheDocument()
  })

  it('oculta herramientas internas, resume lecturas y permite inspeccionar detalles largos', () => {
    const handlers = callbacks()
    const { container, rerender } = render(
      <ChatBloque
        {...handlers}
        evento={{ t: 'uso-herramienta', id: 'todo', nombre: 'TodoWrite', resumen: 'interno', detalle: 'secreto' }}
      />,
    )
    expect(container).toBeEmptyDOMElement()

    rerender(
      <ChatBloque
        {...handlers}
        evento={{ t: 'uso-herramienta', id: 'read', nombre: 'Read', resumen: 'src/App.tsx', detalle: 'detalle' }}
      />,
    )
    expect(screen.getByText('Read')).toBeInTheDocument()
    expect(screen.getByText('src/App.tsx')).toBeInTheDocument()
    expect(screen.getByText('En curso')).toBeInTheDocument()
    expect(screen.queryByText('detalle')).not.toBeInTheDocument()

    const longDetail = Array.from({ length: 11 }, (_, index) => `línea-${index + 1}`).join('\n')
    rerender(
      <ChatBloque
        {...handlers}
        evento={{ t: 'uso-herramienta', id: 'bash', nombre: 'Bash', resumen: 'npm test', detalle: longDetail }}
      />,
    )
    expect(screen.getByText('+3 líneas más')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('línea-11')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '+3 líneas más' }))
    expect(screen.getByText('ver menos')).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText(/línea-11/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'ver menos' }))
    expect(screen.queryByText('línea-11')).not.toBeInTheDocument()

    rerender(
      <ChatBloque
        {...handlers}
        evento={{ t: 'uso-herramienta', id: 'custom', nombre: 'CustomTool', resumen: 'acción', detalle: 'corto' }}
      />,
    )
    // Una herramienta desconocida no lleva icono: no se le inventa un significado.
    expect(container.querySelector('.herramienta-icono')).not.toBeInTheDocument()
    expect(screen.getByText('corto')).toHaveClass('detalle')
  })

  it.each([
    ['respondido', 'Respondida'],
    ['denegado', 'Denegada'],
    ['timeout', 'Sin respuesta'],
    ['fallo', 'Falló'],
  ] as const)('explica el resultado %s y conserva su razón', (estado, label) => {
    render(
      <ChatBloque
        {...callbacks()}
        evento={{
          t: 'resultado-herramienta',
          id: `result-${estado}`,
          estado,
          razon: 'política aplicada',
          resumen: 'resultado',
          detalle: 'detalle del resultado',
        }}
      />,
    )
    expect(screen.getByText(label)).toBeInTheDocument()
    expect(screen.getByText('política aplicada')).toBeInTheDocument()
    expect(screen.getByText('detalle del resultado')).toBeInTheDocument()
  })

  it('hace visibles resultados exitosos huérfanos y admite fallo sin razón', () => {
    const handlers = callbacks()
    const { container, rerender } = render(
      <ChatBloque
        {...handlers}
        evento={{ t: 'resultado-herramienta', id: 'ok', estado: 'ok', razon: null, resumen: '', detalle: '' }}
      />,
    )
    expect(container).toHaveTextContent('Resultado de herramienta sin inicio visible')
    expect(container).toHaveTextContent('Completada')
    expect(container).toHaveTextContent('Falta el evento de inicio')
    rerender(
      <ChatBloque
        {...handlers}
        evento={{ t: 'resultado-herramienta', id: 'fail', estado: 'fallo', razon: null, resumen: '', detalle: 'x' }}
      />,
    )
    expect(screen.getByText('Falló')).toBeInTheDocument()
    expect(document.querySelector('.resultado-razon')).toBeNull()
  })

  it.each([
    ['once', 'Permitir una vez'],
    ['turn', 'Permitir durante este turno'],
    ['session', 'Permitir durante esta sesión'],
  ] as const)('expone y ejecuta la aprobación de alcance %s una sola vez', (alcance, allowLabel) => {
    const handlers = callbacks()
    render(
      <ChatBloque
        {...handlers}
        evento={{
          t: 'pide-aprobacion',
          id: `approval-${alcance}`,
          herramientaId: 'tool',
          titulo: 'Ejecutar comando',
          descripcion: alcance === 'once' ? '' : 'Modifica archivos',
          detalle: 'npm test',
          contexto: approvalContext({
            clasificacion: 'command-execution',
            cwd: '/workspace',
            comando: 'npm test',
            rutas: [],
            reglaAplicada: 'managed-safe',
          }),
          alcance,
        }}
      />,
    )
    expect(screen.getByRole('group', { name: /Solicitud de aprobación/ })).toBeInTheDocument()
    if (alcance === 'once') expect(screen.queryByText('Modifica archivos')).not.toBeInTheDocument()
    else expect(screen.getByText('Modifica archivos')).toBeInTheDocument()

    const deny = screen.getByRole('button', { name: 'Denegar' })
    fireEvent.click(deny)
    fireEvent.click(deny)
    expect(handlers.onAprobar).toHaveBeenCalledOnce()
    expect(handlers.onAprobar).toHaveBeenCalledWith(`approval-${alcance}`, false)
    expect(screen.getByRole('button', { name: allowLabel })).toBeDisabled()
  })

  it('muestra la resolución durable en vez de controles de aprobación', () => {
    render(
      <ChatBloque
        {...callbacks()}
        resultadoSolicitud="cancelada"
        evento={{
          t: 'pide-aprobacion',
          id: 'approval',
          herramientaId: 'tool',
          titulo: 'Ejecutar comando',
          descripcion: '',
          detalle: 'npm test',
          contexto: approvalContext(),
          alcance: 'once',
        }}
      />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Solicitud cancelada')
    expect(screen.queryByRole('button', { name: 'Denegar' })).not.toBeInTheDocument()
  })

  it('muestra todo el contexto auditable y hace explícitos los campos no informados', () => {
    render(
      <ChatBloque
        {...callbacks()}
        evento={{
          t: 'pide-aprobacion',
          id: 'approval-context',
          herramientaId: 'tool-context',
          titulo: 'Aplicar un cambio',
          descripcion: 'contexto completo',
          detalle: 'payload nativo',
          alcance: 'turn',
          contexto: approvalContext({
            clasificacion: 'filesystem-write',
            herramienta: 'Edit',
            cwd: '/workspace',
            comando: null,
            diff: '@@ -1 +1 @@',
            rutas: ['src/app.ts'],
            dominios: ['api.example.test'],
            cambiosEntorno: [
              { nombre: 'NODE_ENV', accion: 'set' },
              { nombre: 'OLD_TOKEN', accion: 'unset' },
            ],
            reglaAplicada: 'Codex approvalPolicy=untrusted',
          }),
        }}
      />,
    )

    for (const label of [
      'Clasificación',
      'Herramienta',
      'Directorio de trabajo',
      'Comando',
      'Diff',
      'Rutas',
      'Dominios',
      'Cambios de entorno',
      'Regla aplicada',
      'Alcance',
    ]) {
      expect(screen.getByText(label)).toBeInTheDocument()
    }
    expect(screen.getByText('Modificación de archivos')).toBeInTheDocument()
    expect(screen.getByText('/workspace')).toBeInTheDocument()
    expect(screen.getByText('@@ -1 +1 @@')).toBeInTheDocument()
    expect(screen.getByText('src/app.ts')).toBeInTheDocument()
    expect(screen.getByText('api.example.test')).toBeInTheDocument()
    expect(screen.getByText('NODE_ENV').closest('li')).toHaveTextContent('establecer')
    expect(screen.getByText('OLD_TOKEN').closest('li')).toHaveTextContent('eliminar')
    expect(screen.getByText('Codex approvalPolicy=untrusted')).toBeInTheDocument()
    expect(screen.getAllByText('no informado')).not.toHaveLength(0)
    expect(screen.getByText('Detalle del provider')).toBeInTheDocument()
  })

  it('responde por opción o texto libre normalizado, bloqueando vacíos y duplicados', () => {
    const handlers = callbacks()
    render(
      <ChatBloque
        {...handlers}
        evento={{
          t: 'pide-respuesta',
          id: 'question',
          pregunta: '¿Base de datos?',
          opciones: ['SQLite'],
          secreta: false,
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'SQLite' }))
    fireEvent.click(screen.getByRole('button', { name: 'SQLite' }))
    expect(handlers.onResponder).toHaveBeenCalledOnce()
    expect(handlers.onResponder).toHaveBeenCalledWith('question', 'SQLite')

    cleanup()
    render(
      <ChatBloque
        {...handlers}
        evento={{ t: 'pide-respuesta', id: 'secret', pregunta: '¿Token?', opciones: [], secreta: true }}
      />,
    )
    const secret = screen.getByLabelText('Respuesta privada')
    expect(secret).toHaveAttribute('type', 'password')
    const submit = screen.getByRole('button', { name: 'Responder' })
    expect(submit).toBeDisabled()
    fireEvent.change(secret, { target: { value: '   valor privado   ' } })
    fireEvent.submit(secret.closest('form')!)
    expect(handlers.onResponder).toHaveBeenLastCalledWith('secret', 'valor privado')
    expect(secret).toBeDisabled()
  })

  it('rehabilita ambas decisiones tras UNKNOWN_RESOURCE y evita decisiones opuestas en vuelo', async () => {
    const failure = Object.assign(new Error('la aprobación ya venció'), { code: 'UNKNOWN_RESOURCE' })
    const onAprobar = vi.fn().mockRejectedValue(failure)
    render(
      <ChatBloque
        onAprobar={onAprobar}
        onResponder={vi.fn()}
        evento={{
          t: 'pide-aprobacion',
          id: 'approval-expired',
          herramientaId: 'tool',
          titulo: 'Ejecutar comando',
          descripcion: '',
          detalle: 'npm test',
          contexto: approvalContext(),
          alcance: 'once',
        }}
      />,
    )

    const allow = screen.getByRole('button', { name: 'Permitir una vez' })
    const deny = screen.getByRole('button', { name: 'Denegar' })
    fireEvent.click(allow)
    fireEvent.click(deny)
    expect(onAprobar).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('la aprobación ya venció'))
    expect(allow).toBeEnabled()
    expect(deny).toBeEnabled()

    fireEvent.click(deny)
    expect(onAprobar).toHaveBeenCalledTimes(2)
  })

  it('borra una respuesta privada antes de esperar y nunca la repone tras el rechazo', async () => {
    let reject!: (error: Error) => void
    const onResponder = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, rejectPromise) => {
            reject = rejectPromise
          }),
      )
      .mockResolvedValue(undefined)
    render(
      <ChatBloque
        onAprobar={vi.fn()}
        onResponder={onResponder}
        evento={{ t: 'pide-respuesta', id: 'secret-retry', pregunta: '¿Token?', opciones: [], secreta: true }}
      />,
    )

    const secret = screen.getByLabelText('Respuesta privada')
    fireEvent.change(secret, { target: { value: 'token-que-no-se-debe-reponer' } })
    fireEvent.submit(secret.closest('form')!)
    expect(secret).toHaveValue('')
    expect(secret).toBeDisabled()

    reject(new Error('daemon desconectado'))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('daemon desconectado'))
    expect(secret).toHaveValue('')
    expect(secret).toBeEnabled()

    fireEvent.change(secret, { target: { value: 'token-nuevo' } })
    fireEvent.submit(secret.closest('form')!)
    expect(onResponder).toHaveBeenLastCalledWith('secret-retry', 'token-nuevo')
    expect(secret).toHaveValue('')
  })

  it('reemplaza una pregunta resuelta por estado y pinta errores accionables', () => {
    const handlers = callbacks()
    const { rerender } = render(
      <ChatBloque
        {...handlers}
        resultadoSolicitud="respondida"
        evento={{ t: 'pide-respuesta', id: 'q', pregunta: '¿seguir?', opciones: [], secreta: false }}
      />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Solicitud respondida')
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()

    rerender(<ChatBloque {...handlers} evento={{ t: 'error', mensaje: 'runtime incompatible' }} />)
    expect(screen.getByRole('alert')).toHaveClass('error-chat')
    expect(screen.getByRole('alert')).toHaveTextContent('Error del runtime. runtime incompatible')

    rerender(<ChatBloque {...handlers} errorTerminal evento={{ t: 'error', mensaje: 'provider interrumpido' }} />)
    expect(screen.getByRole('alert')).toHaveTextContent('Turno fallido. provider interrumpido')
  })

  it.each<ChatEvent>([
    { t: 'solicitud-resuelta', id: 'x', resultado: 'aprobada' },
    { t: 'pensamiento', texto: 'interno' },
  ])('no pinta eventos internos $t', (evento) => {
    const { container } = render(<ChatBloque {...callbacks()} evento={evento} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('muestra solo proveniencia, uso y costo que el contrato realmente entrega', () => {
    const handlers = callbacks()
    const { rerender } = render(
      <ChatBloque {...handlers} evento={{ t: 'sesion-agente', sessionId: 'provider-session-7' }} />,
    )
    expect(screen.getByText('Referencia del proveedor')).toBeInTheDocument()
    expect(screen.getByText('provider-session-7')).toBeInTheDocument()

    rerender(<ChatBloque {...handlers} evento={{ t: 'uso-tokens', totales: 1_250, ventana: 8_000 }} />)
    expect(screen.getByLabelText('Uso del turno')).toHaveTextContent(/1[.,]250 de 8[.,]000 tokens/)

    rerender(<ChatBloque {...handlers} evento={{ t: 'turno-completo', costoUsd: 0.0123 }} />)
    expect(screen.getByRole('status')).toHaveTextContent('Turno completado')
    expect(screen.getByRole('status')).toHaveTextContent('USD')
  })

  it('reconcilia cada resultado con su uso y deja huérfanos fail-visible en live y replay', () => {
    const use: ChatEvent = { t: 'uso-herramienta', id: 'tool-1', nombre: 'Bash', resumen: 'npm test', detalle: '' }
    const result: ChatEvent = {
      t: 'resultado-herramienta',
      id: 'tool-1',
      estado: 'ok',
      razon: null,
      resumen: '42 pruebas',
      detalle: 'ok',
    }
    expect(agruparBloquesTranscript([use])).toEqual([{ tipo: 'herramienta', evento: use, resultado: null }])
    expect(agruparBloquesTranscript([use, result])).toEqual([{ tipo: 'herramienta', evento: use, resultado: result }])
    expect(agruparBloquesTranscript([result])).toEqual([{ tipo: 'herramienta', evento: null, resultado: result }])

    render(
      <ChatBloque
        {...callbacks()}
        evento={use}
        resultadoHerramienta={result as Extract<ChatEvent, { t: 'resultado-herramienta' }>}
      />,
    )
    expect(screen.getByRole('region', { name: 'Bash: Completada' })).toHaveTextContent('42 pruebas')
    expect(screen.getAllByText('Bash')).toHaveLength(1)
    expect(screen.getByText('Ver detalle del resultado')).toBeInTheDocument()
  })

  it('colapsa error + cierre adyacentes como un solo terminal fallido sin ocultar errores recuperables', () => {
    const transient: ChatEvent = { t: 'error', mensaje: 'fallo temporal; reintentando' }
    const answer: ChatEvent = { t: 'texto-final', texto: 'recuperado' }
    const failed: ChatEvent = { t: 'error', mensaje: 'el turno fue interrumpido' }
    const completion: ChatEvent = { t: 'turno-completo', costoUsd: null }

    expect(agruparBloquesTranscript([transient, answer, completion])).toEqual([
      { tipo: 'evento', evento: transient },
      { tipo: 'evento', evento: answer },
      { tipo: 'evento', evento: completion },
    ])
    expect(agruparBloquesTranscript([failed, completion])).toEqual([
      { tipo: 'evento', evento: failed, errorTerminal: true },
    ])
    expect(agruparBloquesTranscript([failed])).toEqual([{ tipo: 'evento', evento: failed }])
  })

  it('renderiza Markdown semántico y abre solo enlaces HTTPS mediante el bridge', () => {
    const abrirUrl = vi.fn()
    Object.defineProperty(window, 'estacion', {
      configurable: true,
      value: { ...(window.estacion ?? {}), abrirUrl },
    })
    render(
      <ChatBloque
        {...callbacks()}
        evento={{
          t: 'texto-final',
          texto:
            '# Informe\n\n- **seguro**\n- `código`\n\n| Fuente | Estado |\n| --- | --- |\n| [Oficial](https://example.com) | lista |\n\n<script>alert(1)</script>',
        }}
      />,
    )
    expect(screen.getByRole('heading', { level: 1, name: 'Informe' })).toBeInTheDocument()
    expect(screen.getByRole('list')).toHaveTextContent('seguro')
    expect(screen.getByRole('table')).toHaveTextContent('Fuente')
    expect(document.querySelector('script')).toBeNull()
    fireEvent.click(screen.getByRole('link', { name: 'Oficial' }))
    expect(abrirUrl).toHaveBeenCalledWith('https://example.com/')
  })
})
