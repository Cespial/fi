import { describe, expect, it } from 'vitest'
import type { AgentProviderSignal } from '../src/agent-runtime.js'
import { AgentTurnProjection } from '../src/agent-turn-projection.js'
import { createExactValueRedactor } from '../src/redaction.js'

function projection(): AgentTurnProjection {
  return new AgentTurnProjection(
    {
      threadId: 'thread-portable',
      providerId: 'openai',
      modelId: null,
      nativeThreadId: null,
    },
    'turn-portable',
  )
}

function beginTurn(state = projection()): AgentTurnProjection {
  state.start({ t: 'turno-usuario', texto: 'hola' })
  state.accept({ type: 'thread.ready', nativeThreadId: 'native-thread', modelId: 'gpt-test' })
  state.accept({
    type: 'turn.started',
    nativeThreadId: 'native-thread',
    nativeTurnId: 'native-turn',
    payload: {},
  })
  return state
}

function approvalRequested(
  providerRequestId: string,
  requestOrdinal: number | null = null,
  overrides: Partial<Extract<AgentProviderSignal, { type: 'approval.requested' }>> = {},
): Extract<AgentProviderSignal, { type: 'approval.requested' }> {
  return {
    type: 'approval.requested',
    nativeThreadId: 'native-thread',
    nativeTurnId: 'native-turn',
    providerRequestId,
    nativeItemId: null,
    providerQuestionId: null,
    requestOrdinal,
    itemKind: 'approval',
    status: 'waiting-approval',
    payload: { title: providerRequestId },
    ...overrides,
  }
}

function approvalResolved(
  providerRequestId: string,
  status: 'completed' | 'failed' | 'denied',
  overrides: Partial<Extract<AgentProviderSignal, { type: 'approval.resolved' }>> = {},
): Extract<AgentProviderSignal, { type: 'approval.resolved' }> {
  return {
    type: 'approval.resolved',
    nativeThreadId: 'native-thread',
    nativeTurnId: 'native-turn',
    providerRequestId,
    nativeItemId: null,
    providerQuestionId: null,
    requestOrdinal: null,
    itemKind: 'approval',
    status,
    payload: { decision: status },
    ...overrides,
  }
}

describe('AgentTurnProjection', () => {
  it('materializa input e items nativos sin persistir deltas', () => {
    const state = projection()
    const start = state.start({ t: 'turno-usuario', texto: 'hola' })
    expect(start.map((mutation) => mutation.type)).toEqual(['turn.started', 'item.started', 'item.completed'])
    expect(start[0]?.legacyEvent).toEqual({ t: 'turno-usuario', texto: 'hola' })
    expect(start[2]?.payload).toEqual({ status: 'completed', payload: { role: 'user', text: 'hola' } })

    expect(state.accept({ type: 'thread.ready', nativeThreadId: 'native-thread', modelId: null })).toMatchObject({
      bindThread: { nativeThreadId: 'native-thread', modelId: null },
    })
    expect(
      state.accept({
        type: 'turn.started',
        nativeThreadId: 'native-thread',
        nativeTurnId: 'native-turn',
        payload: {},
      }),
    ).toMatchObject({ mutations: [] })
    const itemStarted = state.accept({
      type: 'item.started',
      nativeThreadId: 'native-thread',
      nativeTurnId: 'native-turn',
      nativeItemId: 'native-item',
      itemKind: 'agent-message',
      status: 'streaming',
      payload: { providerType: 'agentMessage' },
    })
    expect(itemStarted.mutations[0]).toMatchObject({
      type: 'item.started',
      item: { kind: 'agent-message', status: 'streaming' },
    })

    const delta = state.accept({
      type: 'item.delta',
      nativeThreadId: 'native-thread',
      nativeTurnId: 'native-turn',
      nativeItemId: 'native-item',
      itemKind: 'agent-message',
      payload: { text: 'ho' },
      legacyEvent: { t: 'texto-parcial', delta: 'ho' },
    })
    expect(delta.mutations).toEqual([])
    expect(delta.ephemeralEvents).toEqual([{ t: 'texto-parcial', delta: 'ho' }])

    const completed = state.accept({
      type: 'item.completed',
      nativeThreadId: 'native-thread',
      nativeTurnId: 'native-turn',
      nativeItemId: 'native-item',
      itemKind: 'agent-message',
      status: 'completed',
      payload: { text: 'hola' },
      legacyEvent: { t: 'texto-final', texto: 'hola' },
    })
    expect(completed.mutations[0]).toMatchObject({
      type: 'item.completed',
      item: { id: itemStarted.mutations[0]?.item?.id, status: 'completed', payload: { text: 'hola' } },
      payload: { status: 'completed', payload: { text: 'hola' } },
      legacyEvent: { t: 'texto-final', texto: 'hola' },
    })

    const terminal = state.accept({
      type: 'turn.completed',
      nativeThreadId: 'native-thread',
      nativeTurnId: 'native-turn',
      payload: { providerStatus: 'completed' },
    })
    expect(terminal).toMatchObject({
      terminal: true,
      mutations: [{ type: 'turn.completed', legacyEvent: { t: 'turno-completo', costoUsd: null } }],
    })
    expect(() =>
      state.accept({
        type: 'runtime.error',
        nativeThreadId: 'native-thread',
        nativeTurnId: 'native-turn',
        message: 'tarde',
        willRetry: false,
        payload: {},
      }),
    ).toThrow(/después del terminal/)
  })

  it('correlaciona approvals con ID público y omite respuestas privadas', () => {
    const state = projection()
    state.start({ t: 'turno-usuario', texto: 'hola' })
    state.accept({ type: 'thread.ready', nativeThreadId: 'native-thread', modelId: null })
    state.accept({
      type: 'turn.started',
      nativeThreadId: 'native-thread',
      nativeTurnId: 'native-turn',
      payload: {},
    })
    state.accept({
      type: 'approval.requested',
      nativeThreadId: 'native-thread',
      nativeTurnId: 'native-turn',
      providerRequestId: 'rpc-7',
      nativeItemId: 'native-tool',
      providerQuestionId: 'question-a',
      requestOrdinal: 0,
      itemKind: 'approval',
      status: 'waiting-approval',
      payload: { title: 'Pregunta', secretAnswer: true },
    })
    const publicId = 'a'.repeat(32)
    const request = state.claimApproval('rpc-7-0', publicId, {
      t: 'pide-respuesta',
      id: publicId,
      pregunta: 'Pregunta',
      opciones: [],
      secreta: true,
    })
    expect(request).toMatchObject({
      type: 'approval.requested',
      item: { id: publicId, status: 'waiting-approval' },
      approval: { kind: 'request', approvalId: publicId },
    })

    const resolution = state.resolveApproval(publicId, 'answered', {
      t: 'solicitud-resuelta',
      id: publicId,
      resultado: 'respondida',
    })
    expect(resolution).toMatchObject({
      type: 'approval.resolved',
      payload: {
        approvalId: publicId,
        decision: 'answered',
        providerRequestId: 'rpc-7',
        nativeTurnId: 'native-turn',
        nativeItemId: 'native-tool',
      },
      item: { id: publicId, status: 'completed' },
    })
    expect(JSON.stringify(resolution)).not.toContain('respuesta privada')
    expect(() =>
      state.accept({
        type: 'approval.resolved',
        nativeThreadId: 'native-thread',
        nativeTurnId: 'native-turn',
        providerRequestId: 'rpc-7',
        nativeItemId: 'native-tool',
        providerQuestionId: 'question-a',
        requestOrdinal: 0,
        itemKind: 'approval',
        status: 'completed',
        payload: { decision: 'answered', reason: null },
      }),
    ).not.toThrow()
  })

  it('conserva errores retry como items y valida correlación nativa', () => {
    const state = projection()
    state.start({ t: 'turno-usuario', texto: 'hola' })
    state.accept({ type: 'thread.ready', nativeThreadId: 'native-thread', modelId: null })
    state.accept({
      type: 'turn.started',
      nativeThreadId: 'native-thread',
      nativeTurnId: 'native-turn',
      payload: {},
    })
    const retry = state.accept({
      type: 'runtime.error',
      nativeThreadId: 'native-thread',
      nativeTurnId: 'native-turn',
      message: 'fallo temporal · Codex reintentará',
      willRetry: true,
      payload: { message: 'fallo temporal', willRetry: true },
    })
    expect(retry.terminal).toBe(false)
    expect(retry.mutations.map((mutation) => mutation.type)).toEqual(['item.started', 'item.completed'])
    expect(retry.mutations[1]?.legacyEvent).toEqual({
      t: 'error',
      mensaje: 'fallo temporal · Codex reintentará',
    })
    expect(() =>
      state.accept({
        type: 'usage.updated',
        nativeThreadId: 'otro-thread',
        nativeTurnId: 'native-turn',
        totalTokens: 1,
        contextWindow: 10,
        payload: {},
      }),
    ).toThrow(/otro nativeThreadId/)
  })

  it('materializa un snapshot item.completed aunque el provider no haya anunciado item.started', () => {
    const state = projection()
    state.start({ t: 'turno-usuario', texto: 'hola' })
    state.accept({ type: 'thread.ready', nativeThreadId: 'native-thread', modelId: null })
    state.accept({
      type: 'turn.started',
      nativeThreadId: 'native-thread',
      nativeTurnId: 'native-turn',
      payload: {},
    })

    const completed = state.accept({
      type: 'item.completed',
      nativeThreadId: 'native-thread',
      nativeTurnId: 'native-turn',
      nativeItemId: 'answer-only',
      itemKind: 'agent-message',
      status: 'completed',
      payload: { text: 'respuesta' },
      legacyEvent: { t: 'texto-final', texto: 'respuesta' },
    })

    expect(completed.mutations).toEqual([
      expect.objectContaining({
        type: 'item.completed',
        item: expect.objectContaining({ kind: 'agent-message', status: 'completed' }),
        legacyEvent: { t: 'texto-final', texto: 'respuesta' },
      }),
    ])
    expect(
      state.accept({
        type: 'turn.completed',
        nativeThreadId: 'native-thread',
        nativeTurnId: 'native-turn',
        payload: { providerStatus: 'completed' },
      }),
    ).toMatchObject({ terminal: true, mutations: [{ type: 'turn.completed' }] })
  })

  it('convierte completed con items vivos en failed recuperable antes del commit', () => {
    const state = projection()
    state.start({ t: 'turno-usuario', texto: 'hola' })
    state.accept({ type: 'thread.ready', nativeThreadId: 'native-thread', modelId: null })
    state.accept({
      type: 'turn.started',
      nativeThreadId: 'native-thread',
      nativeTurnId: 'native-turn',
      payload: {},
    })
    state.accept({
      type: 'item.started',
      nativeThreadId: 'native-thread',
      nativeTurnId: 'native-turn',
      nativeItemId: 'still-live',
      itemKind: 'agent-message',
      status: 'streaming',
      payload: {},
    })

    const terminal = state.accept({
      type: 'turn.completed',
      nativeThreadId: 'native-thread',
      nativeTurnId: 'native-turn',
      payload: { providerStatus: 'completed' },
    })

    expect(terminal.terminal).toBe(true)
    expect(terminal.mutations.at(-1)).toMatchObject({
      type: 'turn.failed',
      payload: {
        source: 'host',
        providerStatus: 'completed',
        contractError: 'el provider terminó el turno con AgentItems vivos',
      },
      legacyEvent: { t: 'turno-completo', costoUsd: null },
    })
    expect(terminal.mutations.some((mutation) => mutation.legacyEvent?.t === 'error')).toBe(true)
  })

  it('fija una sola identidad nativa y rechaza correlaciones de thread o turn divergentes', () => {
    const resumed = new AgentTurnProjection(
      {
        threadId: 'thread-portable',
        providerId: 'openai',
        modelId: null,
        nativeThreadId: 'native-thread',
      },
      'turn-portable',
    )
    expect(
      resumed.accept({ type: 'thread.ready', nativeThreadId: 'native-thread', modelId: 'gpt-test' }),
    ).toMatchObject({
      bindThread: { nativeThreadId: 'native-thread', modelId: 'gpt-test' },
    })
    expect(() => resumed.accept({ type: 'thread.ready', nativeThreadId: 'other-thread', modelId: null })).toThrow(
      /cambió el nativeThreadId/,
    )

    const inferred = projection()
    expect(
      inferred.accept({
        type: 'turn.started',
        nativeThreadId: 'native-thread',
        nativeTurnId: 'native-turn',
        payload: {},
      }),
    ).toMatchObject({ mutations: [], terminal: false })
    expect(() =>
      inferred.accept({
        type: 'usage.updated',
        nativeThreadId: 'native-thread',
        nativeTurnId: 'other-turn',
        totalTokens: 1,
        contextWindow: 2,
        payload: {},
      }),
    ).toThrow(/otro nativeTurnId/)
    expect(() =>
      inferred.accept({
        type: 'runtime.error',
        nativeThreadId: 'other-thread',
        nativeTurnId: 'native-turn',
        message: 'ajeno',
        willRetry: false,
        payload: {},
      }),
    ).toThrow(/otro nativeThreadId/)
  })

  it('hace reintentos de items deterministas y rechaza cambios de kind o deltas fuera de ciclo', () => {
    const state = beginTurn()
    const startedSignal = {
      type: 'item.started' as const,
      nativeThreadId: 'native-thread',
      nativeTurnId: 'native-turn',
      nativeItemId: 'retry-item',
      itemKind: 'tool-call' as const,
      status: 'streaming' as const,
      payload: { command: 'pwd' },
      // Un delta no tiene representación durable honesta.
      legacyEvent: { t: 'pensamiento' as const, texto: 'efímero' },
    }
    const firstStart = state.accept(startedSignal)
    const retriedStart = state.accept(startedSignal)
    expect(retriedStart.mutations).toEqual(firstStart.mutations)
    expect(firstStart.mutations[0]?.legacyEvent).toBeUndefined()

    expect(() =>
      state.accept({
        ...startedSignal,
        itemKind: 'reasoning',
      }),
    ).toThrow(/cambió de kind/)
    expect(() =>
      state.accept({
        type: 'item.delta',
        nativeThreadId: 'native-thread',
        nativeTurnId: 'native-turn',
        nativeItemId: 'missing-item',
        itemKind: 'tool-call',
        payload: { text: 'x' },
      }),
    ).toThrow(/desconocido o divergente/)
    expect(() =>
      state.accept({
        type: 'item.delta',
        nativeThreadId: 'native-thread',
        nativeTurnId: 'native-turn',
        nativeItemId: 'retry-item',
        itemKind: 'reasoning',
        payload: { text: 'x' },
      }),
    ).toThrow(/desconocido o divergente/)
    expect(
      state.accept({
        type: 'item.delta',
        nativeThreadId: 'native-thread',
        nativeTurnId: 'native-turn',
        nativeItemId: 'retry-item',
        itemKind: 'tool-call',
        payload: { text: 'sin proyección' },
      }),
    ).toMatchObject({ mutations: [], ephemeralEvents: [] })

    const completedSignal = {
      type: 'item.completed' as const,
      nativeThreadId: 'native-thread',
      nativeTurnId: 'native-turn',
      nativeItemId: 'retry-item',
      itemKind: 'tool-call' as const,
      status: 'failed' as const,
      payload: { exitCode: 1 },
    }
    const firstCompletion = state.accept(completedSignal)
    expect(state.accept(completedSignal).mutations).toEqual(firstCompletion.mutations)
    expect(() => state.accept(startedSignal)).toThrow(/estado terminal/)
    expect(() =>
      state.accept({
        type: 'item.delta',
        nativeThreadId: 'native-thread',
        nativeTurnId: 'native-turn',
        nativeItemId: 'retry-item',
        itemKind: 'tool-call',
        payload: { text: 'tarde' },
      }),
    ).toThrow(/desconocido o divergente/)
    expect(() => state.accept({ ...completedSignal, itemKind: 'tool-result' })).toThrow(/terminal.*divergente/)
  })

  it('materializa usage en orden, descarta legacy efímero y redacta payloads y prompts', () => {
    const state = beginTurn()
    const redactor = createExactValueRedactor()
    redactor.add('respuesta-ultrasecreta')

    const prompt = projection().start({ t: 'turno-usuario', texto: 'respuesta-ultrasecreta' }, redactor)
    expect(JSON.stringify(prompt)).not.toContain('respuesta-ultrasecreta')

    const first = state.accept(
      {
        type: 'usage.updated',
        nativeThreadId: 'native-thread',
        nativeTurnId: 'native-turn',
        totalTokens: 12,
        contextWindow: 100,
        payload: { note: 'respuesta-ultrasecreta' },
        legacyEvent: { t: 'uso-tokens', totales: 12, ventana: 100 },
      },
      redactor,
    )
    const second = state.accept({
      type: 'usage.updated',
      nativeThreadId: 'native-thread',
      nativeTurnId: 'native-turn',
      totalTokens: 14,
      contextWindow: 100,
      payload: {},
      legacyEvent: { t: 'texto-parcial', delta: 'solo live' },
    })
    expect(first.mutations[0]).toMatchObject({
      mutationId: 'usage-turn-portable-1',
      payload: {
        note: '[REDACTADO POR ESTACIÓN]',
        nativeThreadId: 'native-thread',
        nativeTurnId: 'native-turn',
      },
      legacyEvent: { t: 'uso-tokens', totales: 12, ventana: 100 },
    })
    expect(second.mutations[0]).toMatchObject({ mutationId: 'usage-turn-portable-2' })
    expect(second.mutations[0]?.legacyEvent).toBeUndefined()
  })

  it('rechaza anuncios y claims de aprobación ambiguos sin fabricar correlaciones', () => {
    const state = beginTurn()
    const announced = approvalRequested('rpc-null')
    expect(state.accept(announced)).toMatchObject({ mutations: [], terminal: false })
    // Un replay idéntico es inocuo, pero uno divergente bajo el mismo callback no lo es.
    expect(state.accept(announced)).toMatchObject({ mutations: [] })
    expect(() => state.accept({ ...announced, payload: { title: 'otro' } })).toThrow(/approval nativa divergente/)
    expect(() =>
      state.claimApproval('inexistente', 'public-missing', {
        t: 'pide-respuesta',
        id: 'public-missing',
        pregunta: '¿Continuar?',
        opciones: [],
        secreta: false,
      }),
    ).toThrow(/no anunció/)

    const request = state.claimApproval('rpc-null', 'public-a', {
      t: 'pide-respuesta',
      id: 'public-a',
      pregunta: '¿Continuar?',
      opciones: [],
      secreta: false,
    })
    expect(request.payload).not.toHaveProperty('nativeItemId')
    expect(request.payload).not.toHaveProperty('providerQuestionId')
    expect(
      state.claimApproval('rpc-null', 'public-a', {
        t: 'pide-respuesta',
        id: 'public-a',
        pregunta: '¿Continuar?',
        opciones: [],
        secreta: false,
      }),
    ).toMatchObject({ mutationId: 'approval-request-public-a' })
    expect(() =>
      state.claimApproval('rpc-null', 'public-b', {
        t: 'pide-respuesta',
        id: 'public-b',
        pregunta: '¿Continuar?',
        opciones: [],
        secreta: false,
      }),
    ).toThrow(/otro ID público/)
    expect(() =>
      state.resolveApproval('public-missing', 'approved', {
        t: 'solicitud-resuelta',
        id: 'public-missing',
        resultado: 'aprobada',
      }),
    ).toThrow(/no tiene correlación/)
  })

  it('mapea todas las decisiones de aprobación y exige confirmación coherente del provider', () => {
    const state = beginTurn()

    const register = (id: string): void => {
      state.accept(approvalRequested(id))
      state.claimApproval(id, `public-${id}`, {
        t: 'pide-respuesta',
        id: `public-${id}`,
        pregunta: id,
        opciones: [],
        secreta: false,
      })
    }

    state.accept(approvalRequested('unclaimed'))
    expect(() => state.accept(approvalResolved('unclaimed', 'completed'))).toThrow(/no confirmada/)

    register('unresolved')
    expect(() => state.accept(approvalResolved('unresolved', 'completed'))).toThrow(/no confirmada/)

    register('approved')
    expect(
      state.resolveApproval('public-approved', 'approved', {
        t: 'solicitud-resuelta',
        id: 'public-approved',
        resultado: 'aprobada',
      }),
    ).toMatchObject({ item: { status: 'completed' }, approval: { kind: 'resolve', decision: 'approved' } })
    expect(() => state.accept(approvalResolved('approved', 'completed'))).not.toThrow()

    register('denied')
    expect(
      state.resolveApproval('public-denied', 'denied', {
        t: 'solicitud-resuelta',
        id: 'public-denied',
        resultado: 'denegada',
      }),
    ).toMatchObject({ item: { status: 'denied' }, approval: { kind: 'resolve', decision: 'denied' } })
    expect(() => state.accept(approvalResolved('denied', 'denied'))).not.toThrow()

    register('provider-failed')
    state.resolveApproval('public-provider-failed', 'denied', {
      t: 'solicitud-resuelta',
      id: 'public-provider-failed',
      resultado: 'denegada',
    })
    expect(() => state.accept(approvalResolved('provider-failed', 'failed'))).not.toThrow()

    register('answered')
    state.resolveApproval('public-answered', 'answered', {
      t: 'solicitud-resuelta',
      id: 'public-answered',
      resultado: 'respondida',
    })
    expect(() =>
      state.accept(approvalResolved('answered', 'completed', { payload: { decision: 'answered' } })),
    ).not.toThrow()

    register('cancelled')
    expect(
      state.resolveApproval('public-cancelled', 'cancelled', {
        t: 'solicitud-resuelta',
        id: 'public-cancelled',
        resultado: 'cancelada',
      }),
    ).toMatchObject({
      item: { status: 'interrupted' },
      approval: { kind: 'cancel', reason: 'host-cancelled' },
    })
    expect(() => state.accept(approvalResolved('cancelled', 'completed'))).not.toThrow()

    register('custom-cancel')
    expect(
      state.resolveApproval(
        'public-custom-cancel',
        'cancelled',
        { t: 'solicitud-resuelta', id: 'public-custom-cancel', resultado: 'cancelada' },
        'stop-button',
      ),
    ).toMatchObject({ approval: { kind: 'cancel', reason: 'stop-button' } })

    register('mismatch')
    state.resolveApproval('public-mismatch', 'approved', {
      t: 'solicitud-resuelta',
      id: 'public-mismatch',
      resultado: 'aprobada',
    })
    expect(() => state.accept(approvalResolved('mismatch', 'denied'))).toThrow(/host persistió approved/)
  })

  it('preserva correlaciones opcionales y ordinales al reclamar approvals', () => {
    const state = beginTurn()
    state.accept(
      approvalRequested('rpc-question', 2, {
        nativeItemId: 'native-tool',
        providerQuestionId: 'native-question',
      }),
    )
    const claimed = state.claimApproval('rpc-question-2', 'public-question', {
      t: 'pide-respuesta',
      id: 'public-question',
      pregunta: '¿Qué opción?',
      opciones: ['A'],
      secreta: false,
    })
    expect(claimed.payload).toMatchObject({
      nativeItemId: 'native-tool',
      providerQuestionId: 'native-question',
      requestOrdinal: 2,
    })
    expect(
      state.resolveApproval('public-question', 'approved', {
        t: 'solicitud-resuelta',
        id: 'public-question',
        resultado: 'aprobada',
      }).payload,
    ).toMatchObject({ nativeItemId: 'native-tool' })
  })

  it('cierra con failed e interrupted del provider y mantiene el error antes del terminal', () => {
    for (const [type, message] of [
      ['turn.failed', 'fallo definitivo'],
      ['turn.interrupted', 'interrumpido por provider'],
    ] as const) {
      const state = beginTurn()
      const result = state.accept({
        type,
        nativeThreadId: 'native-thread',
        nativeTurnId: 'native-turn',
        message,
        payload: { providerStatus: type },
      })
      expect(result.terminal).toBe(true)
      expect(result.mutations.map((mutation) => mutation.type)).toEqual(['item.started', 'item.completed', type])
      expect(result.mutations[1]?.legacyEvent).toEqual({ t: 'error', mensaje: message })
      expect(result.mutations[2]?.legacyEvent).toEqual({ t: 'turno-completo', costoUsd: null })
    }
  })

  it('genera terminales sintéticos fail-closed, redactados e idempotentes', () => {
    const redactor = createExactValueRedactor()
    redactor.add('detalle-privado')
    const beforeProvider = projection()
    const failed = beforeProvider.syntheticTerminal('failed', 'falló detalle-privado', redactor)
    expect(failed).toMatchObject({ terminal: true })
    expect(failed.mutations.map((mutation) => mutation.type)).toEqual(['item.started', 'item.completed', 'turn.failed'])
    expect(JSON.stringify(failed)).not.toContain('detalle-privado')
    expect(failed.mutations.at(-1)?.payload).not.toHaveProperty('nativeThreadId')
    expect(failed.mutations.at(-1)?.payload).not.toHaveProperty('nativeTurnId')
    expect(beforeProvider.syntheticTerminal('interrupted', 'ya cerrado')).toEqual({
      mutations: [],
      ephemeralEvents: [],
      terminal: true,
    })

    const resumedWithoutTurn = new AgentTurnProjection(
      {
        threadId: 'thread-portable',
        providerId: 'openai',
        modelId: null,
        nativeThreadId: 'native-resumed',
      },
      'turn-portable',
    )
    expect(resumedWithoutTurn.syntheticTerminal('failed', 'fallo temprano').mutations.at(-1)?.payload).toEqual({
      source: 'host',
      message: 'fallo temprano',
      nativeThreadId: 'native-resumed',
    })

    const active = beginTurn()
    const interrupted = active.syntheticTerminal('interrupted', 'stop')
    expect(interrupted.mutations.at(-1)).toMatchObject({
      type: 'turn.interrupted',
      payload: { nativeThreadId: 'native-thread', nativeTurnId: 'native-turn' },
    })
  })
})
