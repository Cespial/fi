import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { unknownApprovalContext, type ChatEvent } from '@estacion/protocol'
import type { AgentAdapter, RespuestaAprobacion } from '../src/agent-adapter.js'
import { AgentHost, type AgentProviderSignal, type AgentRuntime, type AgentTurnOptions } from '../src/agent-runtime.js'
import { ChatManager } from '../src/chat-manager.js'
import { ChatSession, type ChatSessionOptions } from '../src/chat-session.js'
import { ChatStore } from '../src/chat-store.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function sessionWithAgent(
  execute: (options: AgentTurnOptions) => AsyncIterable<AgentProviderSignal>,
  limits: Partial<
    Pick<
      ChatSessionOptions,
      'maxTurnDurableEvents' | 'maxTurnDurableBytes' | 'maxTurnStreamingEvents' | 'maxTurnStreamingBytes' | 'onFatal'
    >
  > = {},
): Promise<{ session: ChatSession; store: ChatStore; root: string; legacyCalls: () => number }> {
  const root = await mkdtemp(join(tmpdir(), 'estacion-chat-agent-'))
  roots.push(root)
  const store = new ChatStore(root)
  let calls = 0
  const adapter: AgentAdapter = {
    async *ejecutarTurno() {
      calls++
      yield { t: 'error', mensaje: 'el adapter legacy no debía ejecutarse' }
    },
  }
  const session = new ChatSession({
    cwd: '/proyecto',
    sourceCwd: '/proyecto',
    runtimeId: 'codex-app-server',
    profile: 'native-compat',
    worktree: null,
    adapter,
    agentTurn: { providerId: 'openai', ejecutarTurno: execute },
    store,
    env: {},
    ...limits,
  })
  await store.guardarInfo(session.info())
  return { session, store, root, legacyCalls: () => calls }
}

function signalStream(
  signals: AgentProviderSignal[],
): (options: AgentTurnOptions) => AsyncIterable<AgentProviderSignal> {
  return async function* () {
    yield* signals
  }
}

describe('ChatSession Agent domain cutover', () => {
  it('confirma el agregado Agent y proyecta el transcript legacy sin persistir deltas', async () => {
    const { session, store, legacyCalls } = await sessionWithAgent(
      signalStream([
        { type: 'thread.ready', nativeThreadId: 'native-thread-1', modelId: 'gpt-agent' },
        {
          type: 'turn.started',
          nativeThreadId: 'native-thread-1',
          nativeTurnId: 'native-turn-1',
          payload: { modelId: 'gpt-agent' },
        },
        {
          type: 'runtime.error',
          nativeThreadId: 'native-thread-1',
          nativeTurnId: 'native-turn-1',
          message: 'fallo temporal · Codex reintentará',
          willRetry: true,
          payload: { willRetry: true },
        },
        {
          type: 'item.started',
          nativeThreadId: 'native-thread-1',
          nativeTurnId: 'native-turn-1',
          nativeItemId: 'native-item-1',
          itemKind: 'agent-message',
          status: 'streaming',
          payload: { providerType: 'agentMessage' },
        },
        {
          type: 'item.delta',
          nativeThreadId: 'native-thread-1',
          nativeTurnId: 'native-turn-1',
          nativeItemId: 'native-item-1',
          itemKind: 'agent-message',
          payload: { text: 'ho' },
          legacyEvent: { t: 'texto-parcial', delta: 'ho' },
        },
        {
          type: 'item.completed',
          nativeThreadId: 'native-thread-1',
          nativeTurnId: 'native-turn-1',
          nativeItemId: 'native-item-1',
          itemKind: 'agent-message',
          status: 'completed',
          payload: { text: 'hola' },
          legacyEvent: { t: 'texto-final', texto: 'hola' },
        },
        {
          type: 'turn.completed',
          nativeThreadId: 'native-thread-1',
          nativeTurnId: 'native-turn-1',
          payload: { providerStatus: 'completed' },
        },
      ]),
    )
    const observed: Array<{ event: ChatEvent; seq: number | null }> = []
    session.onEvento((event, seq) => observed.push({ event, seq }))

    await session.enviar('hola')

    expect(legacyCalls()).toBe(0)
    expect(session.info()).toMatchObject({ sessionId: 'native-thread-1', ultimoMensaje: 'hola', estado: 'waiting' })
    expect(await store.leer(session.id)).toEqual([
      { t: 'turno-usuario', texto: 'hola' },
      { t: 'sesion-agente', sessionId: 'native-thread-1' },
      { t: 'error', mensaje: 'fallo temporal · Codex reintentará' },
      { t: 'texto-final', texto: 'hola' },
      { t: 'turno-completo', costoUsd: null },
    ])
    expect(observed).toContainEqual({ event: { t: 'texto-parcial', delta: 'ho' }, seq: null })

    const thread = await store.leerAgentThread(session.id)
    expect(thread).toMatchObject({
      id: session.id,
      nativeThreadId: 'native-thread-1',
      selection: { runtimeId: 'codex-app-server', providerId: 'openai', modelId: 'gpt-agent' },
    })
    const events = await store.leerAgentEvents(session.id)
    expect(events.map((event) => event.type)).toEqual([
      'turn.started',
      'item.started',
      'item.completed',
      'item.started',
      'item.completed',
      'item.started',
      'item.completed',
      'turn.completed',
    ])
    expect(events.some((event) => event.type === 'item.delta')).toBe(false)
    expect(
      events.filter((event) => event.itemId !== undefined).every((event) => event.itemId !== 'native-item-1'),
    ).toBe(true)
    await expect(store.leerAgentTurn(events[0]!.turnId)).resolves.toMatchObject({ status: 'completed' })
    await store.close()
  })

  it('conserva una respuesta item.completed que Codex entrega sin item.started', async () => {
    const { session, store } = await sessionWithAgent(
      signalStream([
        { type: 'thread.ready', nativeThreadId: 'native-direct-thread', modelId: null },
        {
          type: 'turn.started',
          nativeThreadId: 'native-direct-thread',
          nativeTurnId: 'native-direct-turn',
          payload: {},
        },
        {
          type: 'item.completed',
          nativeThreadId: 'native-direct-thread',
          nativeTurnId: 'native-direct-turn',
          nativeItemId: 'native-direct-answer',
          itemKind: 'agent-message',
          status: 'completed',
          payload: { text: 'respuesta directa' },
          legacyEvent: { t: 'texto-final', texto: 'respuesta directa' },
        },
        {
          type: 'turn.completed',
          nativeThreadId: 'native-direct-thread',
          nativeTurnId: 'native-direct-turn',
          payload: { providerStatus: 'completed' },
        },
      ]),
    )

    await expect(session.enviar('directo')).resolves.toBeUndefined()
    expect(await store.leer(session.id)).toEqual([
      { t: 'turno-usuario', texto: 'directo' },
      { t: 'sesion-agente', sessionId: 'native-direct-thread' },
      { t: 'texto-final', texto: 'respuesta directa' },
      { t: 'turno-completo', costoUsd: null },
    ])
    const events = await store.leerAgentEvents(session.id)
    expect(events.map((event) => event.type)).toEqual([
      'turn.started',
      'item.started',
      'item.completed',
      'item.completed',
      'turn.completed',
    ])
    const answer = await store.leerAgentItem(events[3]!.itemId!)
    expect(answer).toMatchObject({
      status: 'completed',
      createdAt: events[3]!.timestamp,
      completedAt: events[3]!.timestamp,
      payload: { text: 'respuesta directa' },
    })
    await store.close()
  })

  it('falla el turno de forma durable si el provider completa con un item vivo', async () => {
    const onFatal = vi.fn()
    const { session, store } = await sessionWithAgent(
      signalStream([
        { type: 'thread.ready', nativeThreadId: 'native-live-thread', modelId: null },
        {
          type: 'turn.started',
          nativeThreadId: 'native-live-thread',
          nativeTurnId: 'native-live-turn',
          payload: {},
        },
        {
          type: 'item.started',
          nativeThreadId: 'native-live-thread',
          nativeTurnId: 'native-live-turn',
          nativeItemId: 'native-live-item',
          itemKind: 'agent-message',
          status: 'streaming',
          payload: {},
        },
        {
          type: 'turn.completed',
          nativeThreadId: 'native-live-thread',
          nativeTurnId: 'native-live-turn',
          payload: { providerStatus: 'completed' },
        },
      ]),
      { onFatal },
    )

    await expect(session.enviar('inconsistente')).resolves.toBeUndefined()
    expect(onFatal).not.toHaveBeenCalled()
    const events = await store.leerAgentEvents(session.id)
    expect(events.at(-1)).toMatchObject({ type: 'turn.failed', payload: { source: 'host' } })
    const startedItem = events.find(
      (event) => event.type === 'item.started' && event.payload.nativeItemId === 'native-live-item',
    )
    expect(await store.leerAgentItem(startedItem!.itemId!)).toMatchObject({ status: 'failed' })
    expect(await store.leerAgentTurn(events[0]!.turnId)).toMatchObject({ status: 'failed' })
    expect(await store.leer(session.id)).toEqual([
      { t: 'turno-usuario', texto: 'inconsistente' },
      { t: 'sesion-agente', sessionId: 'native-live-thread' },
      { t: 'error', mensaje: 'el provider terminó el turno con AgentItems vivos' },
      { t: 'turno-completo', costoUsd: null },
    ])
    await store.close()
  })

  it('confirma pregunta y respuesta de forma atómica sin persistir el secreto', async () => {
    const secret = 'secreto-arbitrario-7f56b918'
    let providerResponse: RespuestaAprobacion | undefined
    const { session, store, root } = await sessionWithAgent(
      async function* (options): AsyncGenerator<AgentProviderSignal> {
        yield { type: 'thread.ready', nativeThreadId: 'native-question-thread', modelId: null }
        yield {
          type: 'turn.started',
          nativeThreadId: 'native-question-thread',
          nativeTurnId: 'native-question-turn',
          payload: {},
        }
        yield {
          type: 'approval.requested',
          nativeThreadId: 'native-question-thread',
          nativeTurnId: 'native-question-turn',
          providerRequestId: 'rpc-question',
          nativeItemId: 'tool-question',
          providerQuestionId: 'question-1',
          requestOrdinal: 0,
          itemKind: 'approval',
          status: 'waiting-approval',
          payload: { secret: true },
        }
        providerResponse = await options.pedirAprobacion({
          id: 'rpc-question-0',
          herramientaId: 'tool-question',
          nombre: 'AskUserQuestion',
          titulo: 'Token',
          descripcion: '',
          detalle: '{}',
          contexto: unknownApprovalContext('AskUserQuestion'),
          esPregunta: true,
          opciones: [],
          respuestaSecreta: true,
        })
        yield {
          type: 'approval.resolved',
          nativeThreadId: 'native-question-thread',
          nativeTurnId: 'native-question-turn',
          providerRequestId: 'rpc-question',
          nativeItemId: 'tool-question',
          providerQuestionId: 'question-1',
          requestOrdinal: 0,
          itemKind: 'approval',
          status: 'completed',
          payload: { decision: 'answered' },
        }
        yield {
          type: 'item.started',
          nativeThreadId: 'native-question-thread',
          nativeTurnId: 'native-question-turn',
          nativeItemId: 'tool-question',
          itemKind: 'tool-call',
          status: 'streaming',
          payload: { name: 'AskUserQuestion' },
          legacyEvent: {
            t: 'uso-herramienta',
            id: 'tool-question',
            nombre: 'AskUserQuestion',
            resumen: 'pregunta',
            detalle: '{}',
          },
        }
        yield {
          type: 'item.completed',
          nativeThreadId: 'native-question-thread',
          nativeTurnId: 'native-question-turn',
          nativeItemId: 'tool-question',
          itemKind: 'tool-call',
          status: 'completed',
          payload: { answer: secret },
          legacyEvent: {
            t: 'resultado-herramienta',
            id: 'tool-question',
            estado: 'ok',
            razon: null,
            resumen: secret,
            detalle: secret,
          },
        }
        yield {
          type: 'item.started',
          nativeThreadId: 'native-question-thread',
          nativeTurnId: 'native-question-turn',
          nativeItemId: 'private-answer',
          itemKind: 'agent-message',
          status: 'streaming',
          payload: {},
        }
        yield {
          type: 'item.delta',
          nativeThreadId: 'native-question-thread',
          nativeTurnId: 'native-question-turn',
          nativeItemId: 'private-answer',
          itemKind: 'agent-message',
          payload: { text: secret },
          legacyEvent: { t: 'texto-parcial', delta: secret },
        }
        yield {
          type: 'item.completed',
          nativeThreadId: 'native-question-thread',
          nativeTurnId: 'native-question-turn',
          nativeItemId: 'private-answer',
          itemKind: 'agent-message',
          status: 'completed',
          payload: { text: secret },
          legacyEvent: { t: 'texto-final', texto: secret },
        }
        yield {
          type: 'turn.completed',
          nativeThreadId: 'native-question-thread',
          nativeTurnId: 'native-question-turn',
          payload: { providerStatus: 'completed' },
        }
      },
    )
    let requestId: string | null = null
    const privateDeltas: ChatEvent[] = []
    session.onEvento((event) => {
      if (event.t === 'pide-respuesta') requestId = event.id
      if (event.t === 'texto-parcial') privateDeltas.push(event)
    })

    const sending = session.enviar('pregunta')
    await vi.waitFor(() => expect(requestId).not.toBeNull())
    await expect(session.responder(requestId!, { permitir: true, respuesta: secret, esRespuesta: true })).resolves.toBe(
      true,
    )
    await sending

    expect(providerResponse).toEqual({ permitir: true, respuesta: secret, esRespuesta: true })
    const transcript = await store.leer(session.id)
    expect(JSON.stringify(transcript)).not.toContain(secret)
    expect(privateDeltas).toEqual([])
    expect(transcript).toContainEqual({
      t: 'resultado-herramienta',
      id: 'tool-question',
      estado: 'respondido',
      razon: 'respuesta privada proporcionada',
      resumen: 'respuesta proporcionada',
      detalle: 'contenido de la respuesta no persistido',
    })
    expect(JSON.stringify(await store.leerAgentEvents(session.id))).not.toContain(secret)

    await store.drenar()
    const inspector = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
    const durableRows = [
      ...inspector.prepare('SELECT payload FROM approvals').all(),
      ...inspector.prepare('SELECT payload FROM audit').all(),
      ...inspector.prepare('SELECT payload FROM agent_events').all(),
      ...inspector.prepare('SELECT payload FROM chat_events').all(),
    ]
    inspector.close()
    expect(JSON.stringify(durableRows)).not.toContain(secret)
    const bytes = Buffer.concat(
      await Promise.all(
        (await readdir(root))
          .filter((name) => name.startsWith('chats.sqlite'))
          .map((name) => readFile(join(root, name))),
      ),
    ).toString('utf8')
    expect(bytes).not.toContain(secret)
    await store.close()
  })

  it('crea un terminal failed host-owned si el provider termina sin terminal ni IDs inventados', async () => {
    const { session, store } = await sessionWithAgent(
      signalStream([
        { type: 'thread.ready', nativeThreadId: 'native-short', modelId: null },
        {
          type: 'turn.started',
          nativeThreadId: 'native-short',
          nativeTurnId: 'native-turn-short',
          payload: {},
        },
      ]),
    )

    await session.enviar('incompleto')

    const events = await store.leerAgentEvents(session.id)
    expect(events.at(-1)).toMatchObject({ type: 'turn.failed', payload: { source: 'host' } })
    expect(JSON.stringify(events)).not.toContain('unavailable')
    expect(await store.leer(session.id)).toEqual([
      { t: 'turno-usuario', texto: 'incompleto' },
      { t: 'sesion-agente', sessionId: 'native-short' },
      { t: 'error', mensaje: 'el runtime terminó el turno sin un evento terminal' },
      { t: 'turno-completo', costoUsd: null },
    ])
    await store.close()
  })

  it('cancela durablemente una approval Agent antes de interrumpir el turno', async () => {
    let providerResponse: RespuestaAprobacion | undefined
    const { session, store } = await sessionWithAgent(async function* (options): AsyncGenerator<AgentProviderSignal> {
      yield { type: 'thread.ready', nativeThreadId: 'native-stop-thread', modelId: null }
      yield {
        type: 'turn.started',
        nativeThreadId: 'native-stop-thread',
        nativeTurnId: 'native-stop-turn',
        payload: {},
      }
      yield {
        type: 'approval.requested',
        nativeThreadId: 'native-stop-thread',
        nativeTurnId: 'native-stop-turn',
        providerRequestId: 'rpc-stop',
        nativeItemId: 'native-stop-item',
        providerQuestionId: null,
        requestOrdinal: null,
        itemKind: 'approval',
        status: 'waiting-approval',
        payload: { command: 'echo' },
      }
      providerResponse = await options.pedirAprobacion({
        id: 'rpc-stop',
        herramientaId: 'native-stop-item',
        nombre: 'Bash',
        titulo: 'Ejecutar',
        descripcion: '',
        detalle: '{}',
        contexto: unknownApprovalContext('Bash'),
        esPregunta: false,
        opciones: [],
      })
      yield {
        type: 'approval.resolved',
        nativeThreadId: 'native-stop-thread',
        nativeTurnId: 'native-stop-turn',
        providerRequestId: 'rpc-stop',
        nativeItemId: 'native-stop-item',
        providerQuestionId: null,
        requestOrdinal: null,
        itemKind: 'approval',
        status: 'denied',
        payload: { decision: 'denied' },
      }
    })
    let requestId: string | null = null
    session.onEvento((event) => {
      if (event.t === 'pide-aprobacion') requestId = event.id
    })

    const sending = session.enviar('detener')
    await vi.waitFor(() => expect(requestId).not.toBeNull())
    session.detener()
    await sending

    expect(providerResponse).toEqual({ permitir: false, razon: 'el usuario detuvo el turno' })
    const events = await store.leerAgentEvents(session.id)
    expect(events.map((event) => event.type)).toContain('approval.resolved')
    expect(events.at(-1)?.type).toBe('turn.interrupted')
    const inspector = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
    expect(inspector.prepare('SELECT decision FROM approvals WHERE id = ?').get(requestId!)).toEqual({
      decision: 'cancelled',
    })
    inspector.close()
    await store.close()
  })

  it('reserva el cierre durable de una approval aunque el request consuma la cuota', async () => {
    let providerResponse: RespuestaAprobacion | undefined
    const onFatal = vi.fn()
    const { session, store } = await sessionWithAgent(
      async function* (options): AsyncGenerator<AgentProviderSignal> {
        yield { type: 'thread.ready', nativeThreadId: 'native-budget-approval-thread', modelId: null }
        yield {
          type: 'turn.started',
          nativeThreadId: 'native-budget-approval-thread',
          nativeTurnId: 'native-budget-approval-turn',
          payload: {},
        }
        yield {
          type: 'approval.requested',
          nativeThreadId: 'native-budget-approval-thread',
          nativeTurnId: 'native-budget-approval-turn',
          providerRequestId: 'rpc-budget',
          nativeItemId: 'native-budget-tool',
          providerQuestionId: null,
          requestOrdinal: null,
          itemKind: 'approval',
          status: 'waiting-approval',
          payload: { command: 'echo seguro' },
        }
        providerResponse = await options.pedirAprobacion({
          id: 'rpc-budget',
          herramientaId: 'native-budget-tool',
          nombre: 'Bash',
          titulo: 'Ejecutar',
          descripcion: '',
          detalle: '{}',
          contexto: unknownApprovalContext('Bash'),
          esPregunta: false,
          opciones: [],
        })
        yield {
          type: 'approval.resolved',
          nativeThreadId: 'native-budget-approval-thread',
          nativeTurnId: 'native-budget-approval-turn',
          providerRequestId: 'rpc-budget',
          nativeItemId: 'native-budget-tool',
          providerQuestionId: null,
          requestOrdinal: null,
          itemKind: 'approval',
          status: 'completed',
          payload: { decision: 'approved' },
        }
        yield {
          type: 'turn.completed',
          nativeThreadId: 'native-budget-approval-thread',
          nativeTurnId: 'native-budget-approval-turn',
          payload: { providerStatus: 'completed' },
        }
      },
      { maxTurnDurableEvents: 5, onFatal },
    )
    let requestId: string | null = null
    session.onEvento((event) => {
      if (event.t === 'pide-aprobacion') requestId = event.id
    })

    const sending = session.enviar('cuota approval')
    await vi.waitFor(() => expect(requestId).not.toBeNull())
    await expect(session.responder(requestId!, { permitir: true })).resolves.toBe(true)
    await expect(sending).resolves.toBeUndefined()

    expect(providerResponse).toEqual({ permitir: true })
    expect(onFatal).not.toHaveBeenCalled()
    const events = await store.leerAgentEvents(session.id)
    expect(events.map((event) => event.type)).toContain('approval.resolved')
    expect(events.at(-1)?.type).toBe('turn.completed')
    const inspector = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
    expect(inspector.prepare('SELECT decision FROM approvals WHERE id = ?').get(requestId!)).toEqual({
      decision: 'approved',
    })
    inspector.close()
    await store.close()
  })

  it('no entrega una approval hasta persistir el estado post-decisión del chat', async () => {
    const { session, store } = await sessionWithAgent(async function* (options): AsyncGenerator<AgentProviderSignal> {
      yield { type: 'thread.ready', nativeThreadId: 'native-state-thread', modelId: null }
      yield {
        type: 'turn.started',
        nativeThreadId: 'native-state-thread',
        nativeTurnId: 'native-state-turn',
        payload: {},
      }
      yield {
        type: 'approval.requested',
        nativeThreadId: 'native-state-thread',
        nativeTurnId: 'native-state-turn',
        providerRequestId: 'rpc-state',
        nativeItemId: 'native-state-tool',
        providerQuestionId: null,
        requestOrdinal: null,
        itemKind: 'approval',
        status: 'waiting-approval',
        payload: { command: 'echo' },
      }
      await options.pedirAprobacion({
        id: 'rpc-state',
        herramientaId: 'native-state-tool',
        nombre: 'Bash',
        titulo: 'Ejecutar',
        descripcion: '',
        detalle: '{}',
        contexto: unknownApprovalContext('Bash'),
        esPregunta: false,
        opciones: [],
      })
      yield {
        type: 'approval.resolved',
        nativeThreadId: 'native-state-thread',
        nativeTurnId: 'native-state-turn',
        providerRequestId: 'rpc-state',
        nativeItemId: 'native-state-tool',
        providerQuestionId: null,
        requestOrdinal: null,
        itemKind: 'approval',
        status: 'completed',
        payload: { decision: 'approved' },
      }
      yield {
        type: 'turn.completed',
        nativeThreadId: 'native-state-thread',
        nativeTurnId: 'native-state-turn',
        payload: {},
      }
    })
    let requestId: string | null = null
    session.onEvento((event) => {
      if (event.t === 'pide-aprobacion') requestId = event.id
    })
    const sending = session.enviar('estado durable')
    await vi.waitFor(() => expect(requestId).not.toBeNull())

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let blocked = false
    const originalGuardarInfo = store.guardarInfo.bind(store)
    vi.spyOn(store, 'guardarInfo').mockImplementation(async (chat) => {
      if (!blocked && chat.estado === 'working') {
        blocked = true
        await gate
      }
      return originalGuardarInfo(chat)
    })
    let settled = false
    const response = session.responder(requestId!, { permitir: true }).finally(() => {
      settled = true
    })
    await vi.waitFor(() => expect(blocked).toBe(true))

    const inspector = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
    expect(inspector.prepare('SELECT estado FROM chats WHERE id = ?').get(session.id)).toEqual({ estado: 'working' })
    expect(inspector.prepare('SELECT decision FROM approvals WHERE id = ?').get(requestId!)).toEqual({
      decision: 'approved',
    })
    inspector.close()
    expect(settled).toBe(false)

    release()
    await expect(response).resolves.toBe(true)
    await sending
    await store.close()
  })

  it('publica la resolución durable al reintentar tras fallar guardarInfo post-decisión', async () => {
    let providerResponse: RespuestaAprobacion | undefined
    const { session, store } = await sessionWithAgent(async function* (options): AsyncGenerator<AgentProviderSignal> {
      yield { type: 'thread.ready', nativeThreadId: 'native-resolution-retry-thread', modelId: null }
      yield {
        type: 'turn.started',
        nativeThreadId: 'native-resolution-retry-thread',
        nativeTurnId: 'native-resolution-retry-turn',
        payload: {},
      }
      yield {
        type: 'approval.requested',
        nativeThreadId: 'native-resolution-retry-thread',
        nativeTurnId: 'native-resolution-retry-turn',
        providerRequestId: 'rpc-resolution-retry',
        nativeItemId: 'native-resolution-retry-tool',
        providerQuestionId: null,
        requestOrdinal: null,
        itemKind: 'approval',
        status: 'waiting-approval',
        payload: { command: 'echo seguro' },
      }
      providerResponse = await options.pedirAprobacion({
        id: 'rpc-resolution-retry',
        herramientaId: 'native-resolution-retry-tool',
        nombre: 'Bash',
        titulo: 'Ejecutar',
        descripcion: '',
        detalle: '{}',
        contexto: unknownApprovalContext('Bash'),
        esPregunta: false,
        opciones: [],
      })
      yield {
        type: 'approval.resolved',
        nativeThreadId: 'native-resolution-retry-thread',
        nativeTurnId: 'native-resolution-retry-turn',
        providerRequestId: 'rpc-resolution-retry',
        nativeItemId: 'native-resolution-retry-tool',
        providerQuestionId: null,
        requestOrdinal: null,
        itemKind: 'approval',
        status: 'completed',
        payload: { decision: 'approved' },
      }
      yield {
        type: 'turn.completed',
        nativeThreadId: 'native-resolution-retry-thread',
        nativeTurnId: 'native-resolution-retry-turn',
        payload: {},
      }
    })
    let requestId: string | null = null
    const resolutions: Array<{ event: ChatEvent; seq: number | null }> = []
    session.onEvento((event, seq) => {
      if (event.t === 'pide-aprobacion') requestId = event.id
      if (event.t === 'solicitud-resuelta') resolutions.push({ event, seq })
    })
    const sending = session.enviar('reintento de resolución')
    await vi.waitFor(() => expect(requestId).not.toBeNull())

    const originalGuardarInfo = store.guardarInfo.bind(store)
    const transientError = new Error('guardarInfo post-decisión transitorio')
    let failWorkingWrite = true
    vi.spyOn(store, 'guardarInfo').mockImplementation((chat) => {
      if (failWorkingWrite && chat.estado === 'working') {
        failWorkingWrite = false
        return Promise.reject(transientError)
      }
      return originalGuardarInfo(chat)
    })

    await expect(session.responder(requestId!, { permitir: true })).rejects.toThrow(transientError.message)
    expect(providerResponse).toBeUndefined()
    expect(resolutions).toEqual([])

    await expect(session.responder(requestId!, { permitir: true })).resolves.toBe(true)
    await expect(sending).resolves.toBeUndefined()

    expect(providerResponse).toEqual({ permitir: true })
    expect(resolutions).toHaveLength(1)
    expect(resolutions[0]?.event).toEqual({ t: 'solicitud-resuelta', id: requestId, resultado: 'aprobada' })
    expect(resolutions[0]?.seq).toBeTypeOf('number')
    await store.close()
  })

  it('deja waiting durable cuando cerrar interrumpe un turno Agent activo', async () => {
    let running!: () => void
    const entered = new Promise<void>((resolve) => {
      running = resolve
    })
    const { session, store } = await sessionWithAgent(async function* (options): AsyncGenerator<AgentProviderSignal> {
      yield { type: 'thread.ready', nativeThreadId: 'native-close-thread', modelId: null }
      yield {
        type: 'turn.started',
        nativeThreadId: 'native-close-thread',
        nativeTurnId: 'native-close-turn',
        payload: {},
      }
      running()
      await new Promise<void>((resolve) => options.abort.addEventListener('abort', () => resolve(), { once: true }))
    })

    const sending = session.enviar('cerrar activo')
    await entered
    await session.cerrar()
    await sending

    expect((await store.listar()).find((chat) => chat.id === session.id)?.estado).toBe('waiting')
    const events = await store.leerAgentEvents(session.id)
    expect(events.at(-1)?.type).toBe('turn.interrupted')
    expect(await store.leerAgentTurn(events[0]!.turnId)).toMatchObject({ status: 'interrupted' })
    await store.close()
  })

  it('espera la persistencia final waiting antes de resolver enviar', async () => {
    const { session, store } = await sessionWithAgent(
      signalStream([
        { type: 'thread.ready', nativeThreadId: 'native-final-state-thread', modelId: null },
        {
          type: 'turn.started',
          nativeThreadId: 'native-final-state-thread',
          nativeTurnId: 'native-final-state-turn',
          payload: {},
        },
        {
          type: 'turn.completed',
          nativeThreadId: 'native-final-state-thread',
          nativeTurnId: 'native-final-state-turn',
          payload: {},
        },
      ]),
    )
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let blocked = false
    const originalGuardarInfo = store.guardarInfo.bind(store)
    vi.spyOn(store, 'guardarInfo').mockImplementation(async (chat) => {
      if (!blocked && chat.estado === 'waiting') {
        blocked = true
        await gate
      }
      return originalGuardarInfo(chat)
    })
    let settled = false
    const sending = session.enviar('esperar final').finally(() => {
      settled = true
    })

    await vi.waitFor(() => expect(blocked).toBe(true))
    expect(settled).toBe(false)
    release()
    await expect(sending).resolves.toBeUndefined()
    expect((await store.listar()).find((chat) => chat.id === session.id)?.estado).toBe('waiting')
    await store.close()
  })

  it('persiste un terminal mínimo aunque la cuota durable se agote', async () => {
    const { session, store } = await sessionWithAgent(
      signalStream([{ type: 'thread.ready', nativeThreadId: 'native-budget-thread', modelId: null }]),
      { maxTurnDurableEvents: 3 },
    )

    await session.enviar('presupuesto')

    const events = await store.leerAgentEvents(session.id)
    expect(events.at(-1)?.type).toBe('turn.failed')
    expect(await store.leerAgentTurn(events[0]!.turnId)).toMatchObject({ status: 'failed' })
    expect(await store.leer(session.id)).toEqual([
      { t: 'turno-usuario', texto: 'presupuesto' },
      { t: 'error', mensaje: 'el runtime excedió el presupuesto de eventos del turno (durable)' },
      { t: 'turno-completo', costoUsd: null },
    ])
    await store.close()
  })

  it('deduplica un replay Agent y devuelve su reserva de cuota antes del siguiente evento', async () => {
    const repeatedStart: AgentProviderSignal = {
      type: 'item.started',
      nativeThreadId: 'native-replay-thread',
      nativeTurnId: 'native-replay-turn',
      nativeItemId: 'native-replay-tool',
      itemKind: 'tool-call',
      status: 'streaming',
      payload: { name: 'Read' },
      legacyEvent: {
        t: 'uso-herramienta',
        id: 'native-replay-tool',
        nombre: 'Read',
        resumen: 'leer',
        detalle: '{}',
      },
    }
    const { session, store } = await sessionWithAgent(
      signalStream([
        { type: 'thread.ready', nativeThreadId: 'native-replay-thread', modelId: 'gpt-replay' },
        {
          type: 'turn.started',
          nativeThreadId: 'native-replay-thread',
          nativeTurnId: 'native-replay-turn',
          payload: {},
        },
        repeatedStart,
        repeatedStart,
        {
          type: 'item.completed',
          nativeThreadId: 'native-replay-thread',
          nativeTurnId: 'native-replay-turn',
          nativeItemId: 'native-replay-tool',
          itemKind: 'tool-call',
          status: 'completed',
          payload: { ok: true },
          legacyEvent: {
            t: 'resultado-herramienta',
            id: 'native-replay-tool',
            estado: 'ok',
            razon: null,
            resumen: 'listo',
            detalle: '{}',
          },
        },
        {
          type: 'turn.completed',
          nativeThreadId: 'native-replay-thread',
          nativeTurnId: 'native-replay-turn',
          payload: {},
        },
      ]),
      { maxTurnDurableEvents: 6 },
    )

    await expect(session.enviar('replay')).resolves.toBeUndefined()

    const transcript = await store.leer(session.id)
    expect(transcript.filter((event) => event.t === 'uso-herramienta')).toHaveLength(1)
    expect(transcript.filter((event) => event.t === 'resultado-herramienta')).toHaveLength(1)
    const events = await store.leerAgentEvents(session.id)
    expect(events.filter((event) => event.type === 'item.started')).toHaveLength(2)
    expect(events.filter((event) => event.type === 'item.completed')).toHaveLength(2)
    expect(events.at(-1)?.type).toBe('turn.completed')
    await store.close()
  })

  it('recupera con turn.failed si desaparece el AgentThread durante el bind nativo', async () => {
    const onFatal = vi.fn()
    const { session, store } = await sessionWithAgent(
      signalStream([{ type: 'thread.ready', nativeThreadId: 'native-lost-bind', modelId: null }]),
      { onFatal },
    )
    vi.spyOn(store, 'leerAgentThread')
      .mockResolvedValueOnce((await store.leerAgentThread(session.id))!)
      .mockResolvedValueOnce(null)

    await expect(session.enviar('bind perdido')).resolves.toBeUndefined()

    expect(onFatal).not.toHaveBeenCalled()
    expect(session.info().sessionId).toBeNull()
    expect(await store.leer(session.id)).toEqual([
      { t: 'turno-usuario', texto: 'bind perdido' },
      { t: 'error', mensaje: expect.stringContaining('desapareció antes de vincular') },
      { t: 'turno-completo', costoUsd: null },
    ])
    expect((await store.leerAgentEvents(session.id)).at(-1)?.type).toBe('turn.failed')
    await store.close()
  })

  it('revierte la reserva y persiste recuperación si Store rechaza una mutación no terminal', async () => {
    const onFatal = vi.fn()
    const { session, store } = await sessionWithAgent(
      signalStream([
        { type: 'thread.ready', nativeThreadId: 'native-store-error', modelId: null },
        {
          type: 'turn.started',
          nativeThreadId: 'native-store-error',
          nativeTurnId: 'native-store-error-turn',
          payload: {},
        },
        {
          type: 'item.started',
          nativeThreadId: 'native-store-error',
          nativeTurnId: 'native-store-error-turn',
          nativeItemId: 'rejected-provider-item',
          itemKind: 'agent-message',
          status: 'streaming',
          payload: { text: 'no commit' },
        },
      ]),
      { maxTurnDurableEvents: 5, onFatal },
    )
    const apply = store.applyAgentMutation.bind(store)
    let rejected = false
    vi.spyOn(store, 'applyAgentMutation').mockImplementation(async (mutation) => {
      if (!rejected && mutation.type === 'item.started' && mutation.item?.kind === 'agent-message') {
        rejected = true
        throw new Error('fallo Store controlado')
      }
      return apply(mutation)
    })

    await expect(session.enviar('fallo transaccional')).resolves.toBeUndefined()

    expect(rejected).toBe(true)
    expect(onFatal).not.toHaveBeenCalled()
    expect(await store.leer(session.id)).toEqual([
      { t: 'turno-usuario', texto: 'fallo transaccional' },
      { t: 'sesion-agente', sessionId: 'native-store-error' },
      { t: 'error', mensaje: 'fallo Store controlado' },
      { t: 'turno-completo', costoUsd: null },
    ])
    expect((await store.leerAgentEvents(session.id)).at(-1)?.type).toBe('turn.failed')
    await store.close()
  })

  it('falla el turno si Store devuelve una proyección legacy incoherente después del commit', async () => {
    const onFatal = vi.fn()
    const { session, store } = await sessionWithAgent(
      signalStream([
        { type: 'thread.ready', nativeThreadId: 'native-incoherent-store', modelId: null },
        {
          type: 'turn.started',
          nativeThreadId: 'native-incoherent-store',
          nativeTurnId: 'native-incoherent-store-turn',
          payload: {},
        },
        {
          type: 'item.started',
          nativeThreadId: 'native-incoherent-store',
          nativeTurnId: 'native-incoherent-store-turn',
          nativeItemId: 'incoherent-tool',
          itemKind: 'tool-call',
          status: 'streaming',
          payload: { name: 'Read' },
          legacyEvent: {
            t: 'uso-herramienta',
            id: 'incoherent-tool',
            nombre: 'Read',
            resumen: 'leer',
            detalle: '{}',
          },
        },
      ]),
      { onFatal },
    )
    const apply = store.applyAgentMutation.bind(store)
    let corrupted = false
    vi.spyOn(store, 'applyAgentMutation').mockImplementation(async (mutation) => {
      const result = await apply(mutation)
      if (!corrupted && mutation.item?.kind === 'tool-call') {
        corrupted = true
        return { ...result, legacyEventSeq: null }
      }
      return result
    })

    await expect(session.enviar('Store incoherente')).resolves.toBeUndefined()

    expect(corrupted).toBe(true)
    expect(onFatal).not.toHaveBeenCalled()
    expect(await store.leer(session.id)).toContainEqual({
      t: 'error',
      mensaje: expect.stringContaining('devolvió una proyección legacy incoherente'),
    })
    const events = await store.leerAgentEvents(session.id)
    expect(events.at(-1)?.type).toBe('turn.failed')
    const tool = events.find((event) => event.itemId !== undefined && event.payload.nativeItemId === 'incoherent-tool')
    expect(await store.leerAgentItem(tool!.itemId!)).toMatchObject({ status: 'failed' })
    await store.close()
  })

  it('fataliza si falla el commit de un terminal que el proyector ya aceptó', async () => {
    const onFatal = vi.fn()
    const { session, store } = await sessionWithAgent(
      signalStream([
        { type: 'thread.ready', nativeThreadId: 'native-terminal-error', modelId: null },
        {
          type: 'turn.started',
          nativeThreadId: 'native-terminal-error',
          nativeTurnId: 'native-terminal-error-turn',
          payload: {},
        },
        {
          type: 'turn.completed',
          nativeThreadId: 'native-terminal-error',
          nativeTurnId: 'native-terminal-error-turn',
          payload: {},
        },
      ]),
      { onFatal },
    )
    const apply = store.applyAgentMutation.bind(store)
    vi.spyOn(store, 'applyAgentMutation').mockImplementation((mutation) => {
      if (mutation.type === 'turn.completed') return Promise.reject(new Error('terminal no escrito'))
      return apply(mutation)
    })

    await expect(session.enviar('terminal roto')).rejects.toThrow(
      'falló el commit del terminal Agent después de aceptar su señal',
    )

    expect(onFatal).toHaveBeenCalledOnce()
    expect(onFatal.mock.calls[0]![0]).toMatchObject({
      message: 'falló el commit del terminal Agent después de aceptar su señal',
    })
    const events = await store.leerAgentEvents(session.id)
    expect(events.some((event) => event.type.startsWith('turn.') && event.type !== 'turn.started')).toBe(false)
    expect(await store.leerAgentTurn(events[0]!.turnId)).toMatchObject({ status: 'running' })
    await store.close()
  })

  it('fataliza si también falla el terminal Agent de recuperación', async () => {
    const onFatal = vi.fn()
    const { session, store } = await sessionWithAgent(
      signalStream([
        { type: 'thread.ready', nativeThreadId: 'native-recovery-error', modelId: null },
        {
          type: 'turn.started',
          nativeThreadId: 'native-recovery-error',
          nativeTurnId: 'native-recovery-error-turn',
          payload: {},
        },
        {
          type: 'item.delta',
          nativeThreadId: 'native-recovery-error',
          nativeTurnId: 'native-recovery-error-turn',
          nativeItemId: 'unknown-item',
          itemKind: 'agent-message',
          payload: { text: 'delta inválido' },
          legacyEvent: { t: 'texto-parcial', delta: 'delta inválido' },
        },
      ]),
      { onFatal },
    )
    const apply = store.applyAgentMutation.bind(store)
    vi.spyOn(store, 'applyAgentMutation').mockImplementation((mutation) => {
      if (mutation.type === 'turn.failed') return Promise.reject(new Error('recovery terminal no escrito'))
      return apply(mutation)
    })

    await expect(session.enviar('recovery roto')).rejects.toThrow(
      'no se pudo persistir el terminal Agent de recuperación',
    )

    expect(onFatal).toHaveBeenCalledOnce()
    expect(onFatal.mock.calls[0]![0]).toMatchObject({
      message: 'no se pudo persistir el terminal Agent de recuperación',
    })
    expect((await store.leerAgentEvents(session.id)).some((event) => event.type === 'turn.failed')).toBe(false)
    await store.close()
  })

  it('serializa dos approvals y rechaza una decisión UI opuesta en vuelo', async () => {
    let providerResponses: RespuestaAprobacion[] = []
    const { session, store } = await sessionWithAgent(async function* (options): AsyncGenerator<AgentProviderSignal> {
      yield { type: 'thread.ready', nativeThreadId: 'native-multi-approval', modelId: null }
      yield {
        type: 'turn.started',
        nativeThreadId: 'native-multi-approval',
        nativeTurnId: 'native-multi-turn',
        payload: {},
      }
      yield {
        type: 'approval.requested',
        nativeThreadId: 'native-multi-approval',
        nativeTurnId: 'native-multi-turn',
        providerRequestId: 'rpc-multi-a',
        nativeItemId: 'tool-multi-a',
        providerQuestionId: null,
        requestOrdinal: null,
        itemKind: 'approval',
        status: 'waiting-approval',
        payload: { command: 'echo a' },
      }
      const first = options.pedirAprobacion({
        id: 'rpc-multi-a',
        herramientaId: 'tool-multi-a',
        nombre: 'Bash',
        titulo: 'A',
        descripcion: '',
        detalle: '{}',
        contexto: unknownApprovalContext('Bash'),
        esPregunta: false,
        opciones: [],
      })
      yield {
        type: 'approval.requested',
        nativeThreadId: 'native-multi-approval',
        nativeTurnId: 'native-multi-turn',
        providerRequestId: 'rpc-multi-b',
        nativeItemId: 'tool-multi-b',
        providerQuestionId: null,
        requestOrdinal: null,
        itemKind: 'approval',
        status: 'waiting-approval',
        payload: { command: 'echo b' },
      }
      const second = options.pedirAprobacion({
        id: 'rpc-multi-b',
        herramientaId: 'tool-multi-b',
        nombre: 'Bash',
        titulo: 'B',
        descripcion: '',
        detalle: '{}',
        contexto: unknownApprovalContext('Bash'),
        esPregunta: false,
        opciones: [],
      })
      providerResponses = await Promise.all([first, second])
      yield {
        type: 'approval.resolved',
        nativeThreadId: 'native-multi-approval',
        nativeTurnId: 'native-multi-turn',
        providerRequestId: 'rpc-multi-a',
        nativeItemId: 'tool-multi-a',
        providerQuestionId: null,
        requestOrdinal: null,
        itemKind: 'approval',
        status: 'completed',
        payload: { decision: 'approved' },
      }
      yield {
        type: 'approval.resolved',
        nativeThreadId: 'native-multi-approval',
        nativeTurnId: 'native-multi-turn',
        providerRequestId: 'rpc-multi-b',
        nativeItemId: 'tool-multi-b',
        providerQuestionId: null,
        requestOrdinal: null,
        itemKind: 'approval',
        status: 'denied',
        payload: { decision: 'denied' },
      }
      yield {
        type: 'turn.completed',
        nativeThreadId: 'native-multi-approval',
        nativeTurnId: 'native-multi-turn',
        payload: {},
      }
    })
    const approvals = new Map<string, string>()
    session.onEvento((event) => {
      if (event.t === 'pide-aprobacion') approvals.set(event.herramientaId, event.id)
    })

    const sending = session.enviar('dos approvals')
    await vi.waitFor(() => expect(approvals.size).toBe(2))
    const firstId = approvals.get('tool-multi-a')!
    const secondId = approvals.get('tool-multi-b')!
    const firstDecision = session.responder(firstId, { permitir: true })
    const sameDecision = session.responder(firstId, { permitir: true })
    await expect(session.responder(firstId, { permitir: false, razon: 'opuesto' })).resolves.toBe(false)
    await expect(Promise.all([firstDecision, sameDecision])).resolves.toEqual([true, true])
    expect(session.info().estado).toBe('needs-approval')
    await expect(session.responder(secondId, { permitir: false, razon: 'denegado por prueba' })).resolves.toBe(true)
    await sending

    expect(providerResponses).toEqual([{ permitir: true }, { permitir: false, razon: 'denegado por prueba' }])
    const inspector = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
    expect(inspector.prepare('SELECT decision FROM approvals WHERE id = ?').get(firstId)).toEqual({
      decision: 'approved',
    })
    expect(inspector.prepare('SELECT decision FROM approvals WHERE id = ?').get(secondId)).toEqual({
      decision: 'denied',
    })
    inspector.close()
    expect((await store.leerAgentEvents(session.id)).at(-1)?.type).toBe('turn.completed')
    await store.close()
  })

  it('revoca durablemente un approve si stop gana después del commit y antes del efecto', async () => {
    let providerResponse: RespuestaAprobacion | undefined
    const { session, store } = await sessionWithAgent(async function* (options): AsyncGenerator<AgentProviderSignal> {
      yield { type: 'thread.ready', nativeThreadId: 'native-approval-race', modelId: null }
      yield {
        type: 'turn.started',
        nativeThreadId: 'native-approval-race',
        nativeTurnId: 'native-approval-race-turn',
        payload: {},
      }
      yield {
        type: 'approval.requested',
        nativeThreadId: 'native-approval-race',
        nativeTurnId: 'native-approval-race-turn',
        providerRequestId: 'rpc-approval-race',
        nativeItemId: 'tool-approval-race',
        providerQuestionId: null,
        requestOrdinal: null,
        itemKind: 'approval',
        status: 'waiting-approval',
        payload: {},
      }
      providerResponse = await options.pedirAprobacion({
        id: 'rpc-approval-race',
        herramientaId: 'tool-approval-race',
        nombre: 'Bash',
        titulo: 'Carrera',
        descripcion: '',
        detalle: '{}',
        contexto: unknownApprovalContext('Bash'),
        esPregunta: false,
        opciones: [],
      })
    })
    let publicId: string | null = null
    session.onEvento((event) => {
      if (event.t === 'pide-aprobacion') publicId = event.id
    })
    let notifyCommitted!: () => void
    const committed = new Promise<void>((resolve) => {
      notifyCommitted = resolve
    })
    let releaseCommit!: () => void
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve
    })
    const apply = store.applyAgentMutation.bind(store)
    vi.spyOn(store, 'applyAgentMutation').mockImplementation(async (mutation) => {
      const result = await apply(mutation)
      if (mutation.approval?.kind === 'resolve' && mutation.approval.decision === 'approved') {
        notifyCommitted()
        await commitGate
      }
      return result
    })

    const sending = session.enviar('carrera stop')
    await vi.waitFor(() => expect(publicId).not.toBeNull())
    const response = session.responder(publicId!, { permitir: true })
    await committed
    session.detener()
    releaseCommit()
    await expect(response).resolves.toBe(true)
    await sending

    expect(providerResponse).toEqual({ permitir: false, razon: 'el usuario detuvo el turno' })
    const inspector = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
    expect(inspector.prepare('SELECT decision FROM approvals WHERE id = ?').get(publicId!)).toEqual({
      decision: 'cancelled',
    })
    inspector.close()
    expect(
      (await store.leerAgentEvents(session.id)).filter((event) => event.type === 'approval.resolved'),
    ).toHaveLength(2)
    expect((await store.leerAgentEvents(session.id)).at(-1)?.type).toBe('turn.interrupted')
    await store.close()
  })

  it('no publica una approval si stop entra mientras su request ya committed sigue en vuelo', async () => {
    let providerResponse: RespuestaAprobacion | undefined
    const { session, store } = await sessionWithAgent(async function* (options): AsyncGenerator<AgentProviderSignal> {
      yield { type: 'thread.ready', nativeThreadId: 'native-request-race', modelId: null }
      yield {
        type: 'turn.started',
        nativeThreadId: 'native-request-race',
        nativeTurnId: 'native-request-race-turn',
        payload: {},
      }
      yield {
        type: 'approval.requested',
        nativeThreadId: 'native-request-race',
        nativeTurnId: 'native-request-race-turn',
        providerRequestId: 'rpc-request-race',
        nativeItemId: 'tool-request-race',
        providerQuestionId: null,
        requestOrdinal: null,
        itemKind: 'approval',
        status: 'waiting-approval',
        payload: {},
      }
      providerResponse = await options.pedirAprobacion({
        id: 'rpc-request-race',
        herramientaId: 'tool-request-race',
        nombre: 'Bash',
        titulo: 'No publicar tarde',
        descripcion: '',
        detalle: '{}',
        contexto: unknownApprovalContext('Bash'),
        esPregunta: false,
        opciones: [],
      })
    })
    const publishedRequests: ChatEvent[] = []
    session.onEvento((event) => {
      if (event.t === 'pide-aprobacion') publishedRequests.push(event)
    })
    let notifyCommitted!: () => void
    const committed = new Promise<void>((resolve) => {
      notifyCommitted = resolve
    })
    let releaseRequest!: () => void
    const requestGate = new Promise<void>((resolve) => {
      releaseRequest = resolve
    })
    const apply = store.applyAgentMutation.bind(store)
    let publicId: string | null = null
    vi.spyOn(store, 'applyAgentMutation').mockImplementation(async (mutation) => {
      const result = await apply(mutation)
      if (mutation.approval?.kind === 'request') {
        publicId = mutation.approval.approvalId
        notifyCommitted()
        await requestGate
      }
      return result
    })

    const sending = session.enviar('stop durante request')
    await committed
    session.detener()
    releaseRequest()
    await sending

    expect(publishedRequests).toEqual([])
    expect(providerResponse).toEqual({ permitir: false, razon: 'el usuario detuvo el turno' })
    const inspector = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
    expect(inspector.prepare('SELECT decision FROM approvals WHERE id = ?').get(publicId!)).toEqual({
      decision: 'cancelled',
    })
    inspector.close()
    expect((await store.leerAgentEvents(session.id)).at(-1)?.type).toBe('turn.interrupted')
    await store.close()
  })

  it('aísla listeners durables rotos y convierte una excepción efímera en turn.failed', async () => {
    const onFatal = vi.fn()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { session, store } = await sessionWithAgent(
      signalStream([
        { type: 'thread.ready', nativeThreadId: 'native-listener-error', modelId: null },
        {
          type: 'turn.started',
          nativeThreadId: 'native-listener-error',
          nativeTurnId: 'native-listener-error-turn',
          payload: {},
        },
        {
          type: 'item.started',
          nativeThreadId: 'native-listener-error',
          nativeTurnId: 'native-listener-error-turn',
          nativeItemId: 'listener-item',
          itemKind: 'agent-message',
          status: 'streaming',
          payload: {},
        },
        {
          type: 'item.delta',
          nativeThreadId: 'native-listener-error',
          nativeTurnId: 'native-listener-error-turn',
          nativeItemId: 'listener-item',
          itemKind: 'agent-message',
          payload: { text: 'x' },
          legacyEvent: { t: 'texto-parcial', delta: 'x' },
        },
      ]),
      { onFatal },
    )
    session.onEvento((_event, seq) => {
      throw new Error(seq === null ? 'listener efímero roto' : 'listener durable roto')
    })

    await expect(session.enviar('listener roto')).resolves.toBeUndefined()

    expect(warning).toHaveBeenCalled()
    expect(onFatal).not.toHaveBeenCalled()
    expect((await store.leerAgentEvents(session.id)).at(-1)?.type).toBe('turn.failed')
    expect(await store.leer(session.id)).toContainEqual({ t: 'error', mensaje: 'listener efímero roto' })
    warning.mockRestore()
    await store.close()
  })

  it('corta deltas Agent al exceder la cuota streaming y conserva un terminal durable', async () => {
    const { session, store } = await sessionWithAgent(
      signalStream([
        { type: 'thread.ready', nativeThreadId: 'native-stream-budget', modelId: null },
        {
          type: 'turn.started',
          nativeThreadId: 'native-stream-budget',
          nativeTurnId: 'native-stream-budget-turn',
          payload: {},
        },
        {
          type: 'item.started',
          nativeThreadId: 'native-stream-budget',
          nativeTurnId: 'native-stream-budget-turn',
          nativeItemId: 'stream-budget-item',
          itemKind: 'agent-message',
          status: 'streaming',
          payload: {},
        },
        {
          type: 'item.delta',
          nativeThreadId: 'native-stream-budget',
          nativeTurnId: 'native-stream-budget-turn',
          nativeItemId: 'stream-budget-item',
          itemKind: 'agent-message',
          payload: { text: 'a' },
          legacyEvent: { t: 'texto-parcial', delta: 'a' },
        },
        {
          type: 'item.delta',
          nativeThreadId: 'native-stream-budget',
          nativeTurnId: 'native-stream-budget-turn',
          nativeItemId: 'stream-budget-item',
          itemKind: 'agent-message',
          payload: { text: 'b' },
          legacyEvent: { t: 'texto-parcial', delta: 'b' },
        },
      ]),
      { maxTurnStreamingEvents: 1 },
    )
    const deltas: string[] = []
    session.onEvento((event) => {
      if (event.t === 'texto-parcial') deltas.push(event.delta)
    })

    await expect(session.enviar('cuota streaming')).resolves.toBeUndefined()

    expect(deltas).toEqual(['a'])
    expect(await store.leer(session.id)).toContainEqual({
      t: 'error',
      mensaje: 'el runtime excedió el presupuesto de eventos del turno (streaming)',
    })
    const events = await store.leerAgentEvents(session.id)
    expect(events.at(-1)?.type).toBe('turn.failed')
    expect(await store.leerAgentTurn(events[0]!.turnId)).toMatchObject({ status: 'failed' })
    await store.close()
  })

  it('aplica también la cuota streaming por bytes antes de publicar el delta', async () => {
    const oversized = 'x'.repeat(1_100)
    const { session, store } = await sessionWithAgent(
      signalStream([
        { type: 'thread.ready', nativeThreadId: 'native-stream-bytes', modelId: null },
        {
          type: 'turn.started',
          nativeThreadId: 'native-stream-bytes',
          nativeTurnId: 'native-stream-bytes-turn',
          payload: {},
        },
        {
          type: 'item.started',
          nativeThreadId: 'native-stream-bytes',
          nativeTurnId: 'native-stream-bytes-turn',
          nativeItemId: 'stream-bytes-item',
          itemKind: 'agent-message',
          status: 'streaming',
          payload: {},
        },
        {
          type: 'item.delta',
          nativeThreadId: 'native-stream-bytes',
          nativeTurnId: 'native-stream-bytes-turn',
          nativeItemId: 'stream-bytes-item',
          itemKind: 'agent-message',
          payload: { text: oversized },
          legacyEvent: { t: 'texto-parcial', delta: oversized },
        },
      ]),
      { maxTurnStreamingEvents: 2, maxTurnStreamingBytes: 1_024 },
    )
    const deltas: ChatEvent[] = []
    session.onEvento((event) => {
      if (event.t === 'texto-parcial') deltas.push(event)
    })

    await expect(session.enviar('cuota bytes')).resolves.toBeUndefined()

    expect(deltas).toEqual([])
    expect(await store.leer(session.id)).toContainEqual({
      t: 'error',
      mensaje: 'el runtime excedió el presupuesto de eventos del turno (streaming)',
    })
    expect((await store.leerAgentEvents(session.id)).at(-1)?.type).toBe('turn.failed')
    await store.close()
  })

  it('cerrar es idempotente, cancela la approval sin exponer resolución y bloquea eventos futuros', async () => {
    let providerResponse: RespuestaAprobacion | undefined
    const { session, store } = await sessionWithAgent(async function* (options): AsyncGenerator<AgentProviderSignal> {
      yield { type: 'thread.ready', nativeThreadId: 'native-close-approval', modelId: null }
      yield {
        type: 'turn.started',
        nativeThreadId: 'native-close-approval',
        nativeTurnId: 'native-close-approval-turn',
        payload: {},
      }
      yield {
        type: 'approval.requested',
        nativeThreadId: 'native-close-approval',
        nativeTurnId: 'native-close-approval-turn',
        providerRequestId: 'rpc-close-approval',
        nativeItemId: 'tool-close-approval',
        providerQuestionId: null,
        requestOrdinal: null,
        itemKind: 'approval',
        status: 'waiting-approval',
        payload: {},
      }
      providerResponse = await options.pedirAprobacion({
        id: 'rpc-close-approval',
        herramientaId: 'tool-close-approval',
        nombre: 'Bash',
        titulo: 'Eliminar',
        descripcion: '',
        detalle: '{}',
        contexto: unknownApprovalContext('Bash'),
        esPregunta: false,
        opciones: [],
      })
    })
    let publicId: string | null = null
    const publishedResolutions: ChatEvent[] = []
    session.onEvento((event) => {
      if (event.t === 'pide-aprobacion') publicId = event.id
      if (event.t === 'solicitud-resuelta') publishedResolutions.push(event)
    })

    const sending = session.enviar('cerrar approval')
    await vi.waitFor(() => expect(publicId).not.toBeNull())
    await Promise.all([session.cerrar(), session.cerrar(), sending])

    expect(providerResponse).toEqual({ permitir: false, razon: 'el chat fue eliminado' })
    expect(publishedResolutions).toEqual([])
    await expect(session.responder(publicId!, { permitir: true })).resolves.toBe(false)
    await session.observarResultado({ t: 'error', mensaje: 'evento tardío' })
    await session.enviar('turno tardío')
    expect(JSON.stringify(await store.leer(session.id))).not.toContain('evento tardío')
    expect(JSON.stringify(await store.leer(session.id))).not.toContain('turno tardío')
    const inspector = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
    expect(inspector.prepare('SELECT decision FROM approvals WHERE id = ?').get(publicId!)).toEqual({
      decision: 'cancelled',
    })
    inspector.close()
    await store.close()
  })

  it('propaga y fataliza el fallo del guardarInfo final después de cerrar el agregado Agent', async () => {
    const onFatal = vi.fn()
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { session, store } = await sessionWithAgent(
      signalStream([
        { type: 'thread.ready', nativeThreadId: 'native-final-save-error', modelId: null },
        {
          type: 'turn.started',
          nativeThreadId: 'native-final-save-error',
          nativeTurnId: 'native-final-save-error-turn',
          payload: {},
        },
        {
          type: 'turn.completed',
          nativeThreadId: 'native-final-save-error',
          nativeTurnId: 'native-final-save-error-turn',
          payload: {},
        },
      ]),
      { onFatal },
    )
    let terminalCommitted = false
    const apply = store.applyAgentMutation.bind(store)
    vi.spyOn(store, 'applyAgentMutation').mockImplementation(async (mutation) => {
      const result = await apply(mutation)
      if (mutation.type === 'turn.completed') terminalCommitted = true
      return result
    })
    const guardarInfo = store.guardarInfo.bind(store)
    let waitingWrites = 0
    const finalError = new Error('guardarInfo final controlado')
    vi.spyOn(store, 'guardarInfo').mockImplementation((chat) => {
      if (terminalCommitted && chat.estado === 'waiting' && ++waitingWrites === 2) {
        return Promise.reject(finalError)
      }
      return guardarInfo(chat)
    })

    await expect(session.enviar('fallo guardado final')).rejects.toThrow('guardarInfo final controlado')

    expect(waitingWrites).toBe(2)
    expect(onFatal).toHaveBeenCalledWith(finalError)
    expect(session.isRunning()).toBe(false)
    expect((await store.leerAgentEvents(session.id)).at(-1)?.type).toBe('turn.completed')
    errorLog.mockRestore()
    await store.close()
  })

  it('ChatManager elige una vez el stream Agent y no ejecuta el adapter legacy', async () => {
    const root = await mkdtemp(join(tmpdir(), 'estacion-chat-agent-manager-'))
    roots.push(root)
    const store = new ChatStore(root)
    let legacyCalls = 0
    let agentCalls = 0
    let received: AgentTurnOptions | null = null
    const runtime: AgentRuntime = {
      descriptor: () => ({
        runtimeId: 'codex-app-server',
        displayName: 'Codex test',
        version: '1.0.0',
        providerIds: ['openai'],
        models: [],
        capabilities: {
          streaming: true,
          structuredTools: true,
          approvals: true,
          approvalScopes: ['once'],
          perToolApprovalGuaranteed: false,
          resume: true,
          fork: false,
          checkpoints: false,
          usage: true,
          cost: false,
          modelSwitch: false,
          subagents: false,
          nativeSandbox: false,
        },
      }),
      probe: async () => ({
        runtimeId: 'codex-app-server',
        available: true,
        version: '1.0.0',
        error: null,
      }),
      async *startTurn() {
        legacyCalls++
        yield { t: 'error', mensaje: 'legacy' }
      },
      async *startAgentTurn(options): AsyncGenerator<AgentProviderSignal> {
        agentCalls++
        received = options
        yield { type: 'thread.ready', nativeThreadId: 'manager-native-thread', modelId: null }
        yield {
          type: 'turn.started',
          nativeThreadId: 'manager-native-thread',
          nativeTurnId: 'manager-native-turn',
          payload: {},
        }
        yield {
          type: 'turn.completed',
          nativeThreadId: 'manager-native-thread',
          nativeTurnId: 'manager-native-turn',
          payload: { providerStatus: 'completed' },
        }
      },
    }
    const host = new AgentHost()
    host.register(runtime)
    const manager = new ChatManager(store, host, {})
    const chat = await manager.crear({
      cwd: '/proyecto',
      prompt: 'hola',
      runtimeId: 'codex-app-server',
      profile: 'native-compat',
    })

    await chat.enviar('hola')

    expect(agentCalls).toBe(1)
    expect(legacyCalls).toBe(0)
    expect(received).toMatchObject({
      thread: { threadId: chat.id, providerId: 'openai', nativeThreadId: null },
      prompt: 'hola',
      resume: null,
    })
    await manager.disposeAll()
  })
})
