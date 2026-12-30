import { DatabaseSync } from 'node:sqlite'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { MAX_INLINE_TOOL_PAYLOAD_LENGTH, unknownApprovalContext, type ChatInfo } from '@estacion/protocol'
import { ChatStore, type AgentMutation } from '../src/chat-store.js'

const FIRST_CHAT_ID = '1010101010101010'
const SECOND_CHAT_ID = '2020202020202020'

function chatInfo(id = FIRST_CHAT_ID, over: Partial<ChatInfo> = {}): ChatInfo {
  return {
    id,
    runtimeId: 'codex-app-server',
    profile: 'native-compat',
    sourceCwd: '/workspace',
    cwd: '/workspace',
    worktree: null,
    titulo: 'Cobertura Agent Store',
    name: null,
    ultimoMensaje: '',
    estado: 'waiting',
    createdAt: 1,
    ultimaActividad: 1,
    sessionId: null,
    ...over,
  }
}

async function createStore(metadata = chatInfo()): Promise<{ dir: string; store: ChatStore; metadata: ChatInfo }> {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-agent-store-'))
  const store = new ChatStore(dir)
  await store.guardarInfo(metadata)
  return { dir, store, metadata }
}

async function startTurn(store: ChatStore, threadId: string, turnId: string): Promise<void> {
  await store.applyAgentMutation({
    mutationId: `${turnId}-start`,
    threadId,
    turnId,
    type: 'turn.started',
    payload: {},
  })
}

function approvalRequest(id: string) {
  return {
    t: 'pide-aprobacion' as const,
    id,
    herramientaId: 'tool-agent-store',
    titulo: 'Autorizar operación',
    descripcion: 'La operación necesita autorización',
    detalle: 'npm test',
    contexto: unknownApprovalContext('Bash'),
    alcance: 'once' as const,
  }
}

function approvalResolution(id: string, resultado: 'aprobada' | 'denegada' | 'respondida' | 'cancelada') {
  return { t: 'solicitud-resuelta' as const, id, resultado }
}

function requestMutation(id: string): AgentMutation {
  const payload = { approvalId: id, providerRequestId: `provider-${id}` }
  return {
    mutationId: `request-${id}`,
    threadId: FIRST_CHAT_ID,
    turnId: 'turn-approvals',
    type: 'approval.requested',
    payload,
    item: { id, kind: 'approval', status: 'waiting-approval', payload },
    legacyEvent: approvalRequest(id),
    approval: { kind: 'request', approvalId: id },
  }
}

function resolveMutation(
  id: string,
  decision: 'approved' | 'denied' | 'answered' | 'cancelled' = 'approved',
): AgentMutation {
  const status = decision === 'denied' ? 'denied' : decision === 'cancelled' ? 'interrupted' : 'completed'
  const resultado =
    decision === 'approved'
      ? 'aprobada'
      : decision === 'denied'
        ? 'denegada'
        : decision === 'answered'
          ? 'respondida'
          : 'cancelada'
  const payload = {
    approvalId: id,
    decision,
    providerRequestId: `provider-${id}`,
    nativeTurnId: 'native-turn',
    nativeItemId: `native-${id}`,
  }
  return {
    mutationId: `resolve-${id}-${decision}`,
    threadId: FIRST_CHAT_ID,
    turnId: 'turn-approvals',
    type: 'approval.resolved',
    payload,
    item: { id, kind: 'approval', status, payload },
    legacyEvent: approvalResolution(id, resultado),
    approval: { kind: 'resolve', approvalId: id, decision },
  }
}

function mutateDatabase(store: ChatStore, operation: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(store.rutaBaseDatos())
  try {
    operation(db)
  } finally {
    db.close()
  }
}

test('prepareAgentMutation rechaza ids reservados, deltas, límites y combinaciones item/event inválidas', async () => {
  const { store } = await createStore()
  const base: AgentMutation = {
    mutationId: 'valid-mutation',
    threadId: FIRST_CHAT_ID,
    turnId: 'turn-validation',
    type: 'turn.started',
    payload: {},
  }

  for (const mutationId of ['', 'x'.repeat(257), 7]) {
    await expect(store.applyAgentMutation({ ...base, mutationId } as AgentMutation)).rejects.toThrow(/mutationId/)
  }
  await expect(store.applyAgentMutation({ ...base, mutationId: 'startup-recovery-forged' })).rejects.toThrow(
    /namespace interno/,
  )
  await expect(store.applyAgentMutation({ ...base, mutationId: 'delta', type: 'item.delta' as never })).rejects.toThrow(
    /deltas efímeros/,
  )

  await expect(
    store.applyAgentMutation({
      ...base,
      mutationId: 'large-event',
      payload: { text: 'é'.repeat(MAX_INLINE_TOOL_PAYLOAD_LENGTH) },
    }),
  ).rejects.toThrow(/payload de AgentMutation excesivo/)
  await expect(
    store.applyAgentMutation({
      ...base,
      mutationId: 'large-item',
      type: 'item.started',
      item: {
        id: 'large-item',
        kind: 'agent-message',
        status: 'streaming',
        payload: { text: 'x'.repeat(MAX_INLINE_TOOL_PAYLOAD_LENGTH) },
      },
    }),
  ).rejects.toThrow(/payload materializado de AgentItem excesivo/)
  await expect(
    store.applyAgentMutation({
      ...base,
      mutationId: 'large-legacy',
      type: 'usage.updated',
      legacyEvent: { t: 'texto-final', texto: 'x'.repeat(MAX_INLINE_TOOL_PAYLOAD_LENGTH) },
    }),
  ).rejects.toThrow(/proyección legacy de AgentMutation excesiva/)

  const invalidMutations: Array<[AgentMutation, RegExp]> = [
    [
      {
        ...base,
        mutationId: 'item-required',
        type: 'item.started',
      },
      /requiere itemId|requiere AgentItem/,
    ],
    [
      {
        ...base,
        mutationId: 'item-forbidden',
        item: { id: 'unexpected', kind: 'agent-message', status: 'streaming', payload: {} },
      },
      /no admite AgentItem/,
    ],
    [
      {
        ...base,
        mutationId: 'started-approval',
        type: 'item.started',
        item: { id: 'started-approval', kind: 'approval', status: 'streaming', payload: {} },
      },
      /item\.started requiere/,
    ],
    [
      {
        ...base,
        mutationId: 'started-terminal',
        type: 'item.started',
        item: { id: 'started-terminal', kind: 'agent-message', status: 'completed', payload: {} },
      },
      /item\.started requiere/,
    ],
    [
      {
        ...base,
        mutationId: 'completed-approval',
        type: 'item.completed',
        payload: { status: 'completed', payload: {} },
        item: { id: 'completed-approval', kind: 'approval', status: 'completed', payload: {} },
      },
      /item\.completed requiere/,
    ],
    [
      {
        ...base,
        mutationId: 'completed-live',
        type: 'item.completed',
        payload: { status: 'streaming', payload: {} },
        item: { id: 'completed-live', kind: 'agent-message', status: 'streaming', payload: {} },
      },
      /item\.completed requiere/,
    ],
    [
      {
        ...base,
        mutationId: 'request-kind',
        type: 'approval.requested',
        item: { id: 'request-kind', kind: 'tool-call', status: 'waiting-approval', payload: {} },
      },
      /approval\.requested requiere/,
    ],
    [
      {
        ...base,
        mutationId: 'request-status',
        type: 'approval.requested',
        item: { id: 'request-status', kind: 'approval', status: 'streaming', payload: {} },
      },
      /approval\.requested requiere/,
    ],
    [
      {
        ...base,
        mutationId: 'resolved-kind',
        type: 'approval.resolved',
        item: { id: 'resolved-kind', kind: 'tool-call', status: 'completed', payload: {} },
      },
      /approval\.resolved requiere/,
    ],
    [
      {
        ...base,
        mutationId: 'resolved-live',
        type: 'approval.resolved',
        item: { id: 'resolved-live', kind: 'approval', status: 'waiting-approval', payload: {} },
      },
      /approval\.resolved requiere/,
    ],
    [
      {
        ...base,
        mutationId: 'snapshot-mismatch',
        type: 'item.completed',
        payload: { status: 'completed', payload: { text: 'event' } },
        item: {
          id: 'snapshot-mismatch',
          kind: 'agent-message',
          status: 'completed',
          payload: { text: 'item' },
        },
      },
      /snapshot|payload durable/,
    ],
  ]
  for (const [mutation, error] of invalidMutations) {
    await expect(store.applyAgentMutation(mutation)).rejects.toThrow(error)
  }
  await store.close()
})

test('las formas de approval se validan antes de abrir una transición durable', async () => {
  const { store } = await createStore()
  const id = 'a'.repeat(32)
  const otherId = 'b'.repeat(32)
  const request = requestMutation(id)
  const resolution = resolveMutation(id)

  const malformedTransitions: AgentMutation[] = [
    {
      ...request,
      approval: { kind: 'request', approvalId: id, extra: true } as never,
    },
    {
      ...resolution,
      approval: { kind: 'resolve', approvalId: id, decision: 'maybe' } as never,
    },
    {
      ...resolution,
      approval: { kind: 'resolve', approvalId: id, decision: 'approved', extra: true } as never,
    },
    {
      ...resolution,
      approval: { kind: 'cancel', approvalId: id, reason: '' },
    },
    {
      ...resolution,
      approval: { kind: 'cancel', approvalId: id, reason: 'x'.repeat(257) },
    },
    {
      ...resolution,
      approval: { kind: 'cancel', approvalId: id, reason: 'stop', extra: true } as never,
    },
    {
      ...resolution,
      approval: { kind: 'unknown', approvalId: id } as never,
    },
    {
      ...request,
      approval: { kind: 'request', approvalId: 'not-an-approval-id' },
    },
  ]
  for (const mutation of malformedTransitions) {
    await expect(store.applyAgentMutation(mutation)).rejects.toThrow()
  }

  const requestMismatches: AgentMutation[] = [
    { ...request, item: { ...request.item!, id: otherId } },
    { ...request, payload: { approvalId: otherId } },
    { ...request, item: { ...request.item!, payload: { approvalId: id, extra: true } } },
    { ...request, legacyEvent: undefined },
    { ...request, legacyEvent: approvalResolution(id, 'aprobada') },
    { ...request, legacyEvent: approvalRequest(otherId) },
  ]
  for (const mutation of requestMismatches) {
    await expect(store.applyAgentMutation(mutation)).rejects.toThrow(/approval request no coincide/)
  }

  const resolutionMismatches: AgentMutation[] = [
    { ...resolution, item: { ...resolution.item!, id: otherId } },
    { ...resolution, payload: { ...resolution.payload, approvalId: otherId } },
    { ...resolution, payload: { ...resolution.payload, decision: 'denied' } },
    { ...resolution, payload: { ...resolution.payload, providerRequestId: '' } },
    { ...resolution, payload: { ...resolution.payload, nativeTurnId: 'x'.repeat(257) } },
    { ...resolution, payload: { ...resolution.payload, nativeItemId: 17 } },
    { ...resolution, payload: { ...resolution.payload, secret: 'never-durable' } },
    { ...resolution, item: { ...resolution.item!, status: 'denied' } },
    { ...resolution, item: { ...resolution.item!, payload: { ...resolution.payload, nativeItemId: 'different' } } },
    { ...resolution, legacyEvent: undefined },
    { ...resolution, legacyEvent: approvalRequest(id) },
    { ...resolution, legacyEvent: approvalResolution(otherId, 'aprobada') },
    { ...resolution, legacyEvent: approvalResolution(id, 'denegada') },
  ] as AgentMutation[]
  for (const mutation of resolutionMismatches) {
    await expect(store.applyAgentMutation(mutation)).rejects.toThrow(/approval\.resolved|approval resolution/)
  }
  await store.close()
})

test('approval request/resolve/cancel mantiene varios pendientes, auditoría y revocación previa al efecto', async () => {
  const { store } = await createStore(chatInfo(FIRST_CHAT_ID, { estado: 'working' }))
  await startTurn(store, FIRST_CHAT_ID, 'turn-approvals')
  const approvedId = 'a'.repeat(32)
  const answeredId = 'b'.repeat(32)
  const deniedId = 'c'.repeat(32)
  const cancelledId = 'd'.repeat(32)
  const ids = [approvedId, answeredId, deniedId, cancelledId]

  for (const id of ids) await store.applyAgentMutation(requestMutation(id))
  await expect(
    store.applyAgentMutation({ ...requestMutation(approvedId), mutationId: 'duplicate-approval-request' }),
  ).rejects.toThrow(/AgentItem approval.+ya existe/)
  await expect(store.leerAgentTurn('turn-approvals')).resolves.toMatchObject({ status: 'waiting-approval' })
  expect((await store.listar())[0]).toMatchObject({ estado: 'needs-approval' })

  await store.applyAgentMutation(resolveMutation(approvedId, 'approved'))
  await store.applyAgentMutation(resolveMutation(answeredId, 'answered'))
  await store.applyAgentMutation(resolveMutation(deniedId, 'denied'))
  await expect(store.leerAgentTurn('turn-approvals')).resolves.toMatchObject({ status: 'waiting-approval' })

  const cancelPayload = {
    approvalId: cancelledId,
    decision: 'cancelled',
    providerRequestId: `provider-${cancelledId}`,
    nativeTurnId: 'native-turn',
    nativeItemId: `native-${cancelledId}`,
  }
  await store.applyAgentMutation({
    ...resolveMutation(cancelledId, 'cancelled'),
    mutationId: 'cancel-pending-approval',
    payload: cancelPayload,
    item: { id: cancelledId, kind: 'approval', status: 'interrupted', payload: cancelPayload },
    approval: { kind: 'cancel', approvalId: cancelledId, reason: 'user-stopped' },
  })
  await expect(store.leerAgentTurn('turn-approvals')).resolves.toMatchObject({ status: 'running' })
  expect((await store.listar())[0]).toMatchObject({ estado: 'working' })

  const revokePayload = {
    approvalId: approvedId,
    decision: 'cancelled',
    providerRequestId: `provider-${approvedId}`,
    nativeTurnId: 'native-turn',
    nativeItemId: `native-${approvedId}`,
  }
  const revoke: AgentMutation = {
    ...resolveMutation(approvedId, 'cancelled'),
    mutationId: 'revoke-approved-before-effect',
    payload: revokePayload,
    item: { id: approvedId, kind: 'approval', status: 'interrupted', payload: revokePayload },
    approval: { kind: 'cancel', approvalId: approvedId, reason: 'runtime-aborted' },
  }
  await store.applyAgentMutation(revoke)
  await expect(store.applyAgentMutation({ ...revoke, mutationId: 'cancel-already-cancelled' })).rejects.toThrow(
    /no puede revocar cancelled/,
  )

  const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(db.prepare('SELECT id, decision FROM approvals ORDER BY id').all()).toEqual([
    { id: approvedId, decision: 'cancelled' },
    { id: answeredId, decision: 'answered' },
    { id: deniedId, decision: 'denied' },
    { id: cancelledId, decision: 'cancelled' },
  ])
  expect(db.prepare("SELECT COUNT(*) AS total FROM audit WHERE kind = 'approval-decided'").get()).toEqual({ total: 3 })
  expect(
    db.prepare("SELECT COUNT(*) AS total FROM audit WHERE kind = 'approval-cancelled-before-effect'").get(),
  ).toEqual({ total: 2 })
  db.close()
  await store.close()
})

test('applyAgentMutation protege ownership, estados vivos y terminales de thread/turn/item', async () => {
  const { store } = await createStore(chatInfo(FIRST_CHAT_ID, { estado: 'working' }))
  await store.guardarInfo(chatInfo(SECOND_CHAT_ID, { createdAt: 2, ultimaActividad: 2, estado: 'working' }))
  const archivedId = '3030303030303030'
  await store.guardarInfo(chatInfo(archivedId, { createdAt: 3, ultimaActividad: 3 }))

  await expect(
    store.applyAgentMutation({
      mutationId: 'missing-thread',
      threadId: 'missing-portable-thread',
      turnId: 'missing-turn',
      type: 'turn.started',
      payload: {},
    }),
  ).rejects.toThrow(/AgentThread inexistente/)

  const archived = (await store.leerAgentThread(archivedId))!
  await store.guardarAgentThread(archivedId, { ...archived, status: 'archived', updatedAt: archived.updatedAt + 1 })
  await expect(
    store.applyAgentMutation({
      mutationId: 'archived-thread-start',
      threadId: archivedId,
      turnId: 'archived-turn',
      type: 'turn.started',
      payload: {},
    }),
  ).rejects.toThrow(/no está activo/)

  await startTurn(store, FIRST_CHAT_ID, 'turn-owner-first')
  await startTurn(store, SECOND_CHAT_ID, 'turn-owner-second')
  await expect(
    store.applyAgentMutation({
      mutationId: 'turn-wrong-owner',
      threadId: SECOND_CHAT_ID,
      turnId: 'turn-owner-first',
      type: 'usage.updated',
      payload: {},
    }),
  ).rejects.toThrow(/otro thread/)
  await expect(
    store.applyAgentMutation({
      mutationId: 'missing-turn',
      threadId: SECOND_CHAT_ID,
      turnId: 'unknown-turn',
      type: 'usage.updated',
      payload: {},
    }),
  ).rejects.toThrow(/AgentTurn inexistente/)
  await expect(
    store.applyAgentMutation({
      mutationId: 'duplicate-turn-start',
      threadId: FIRST_CHAT_ID,
      turnId: 'turn-owner-first',
      type: 'turn.started',
      payload: {},
    }),
  ).rejects.toThrow(/ya tiene turn\.started/)

  const startedItem: AgentMutation = {
    mutationId: 'shared-item-start',
    threadId: FIRST_CHAT_ID,
    turnId: 'turn-owner-first',
    type: 'item.started',
    payload: { providerItemId: 'provider-shared' },
    item: { id: 'shared-item', kind: 'tool-call', status: 'streaming', payload: { command: 'npm test' } },
  }
  await store.applyAgentMutation(startedItem)
  await expect(store.applyAgentMutation({ ...startedItem, mutationId: 'duplicate-item-start' })).rejects.toThrow(
    /ya fue iniciado/,
  )
  await expect(
    store.applyAgentMutation({
      ...startedItem,
      mutationId: 'cross-parent-item-start',
      threadId: SECOND_CHAT_ID,
      turnId: 'turn-owner-second',
    }),
  ).rejects.toThrow(/otro padre/)

  const completedItem: AgentMutation = {
    mutationId: 'shared-item-complete',
    threadId: FIRST_CHAT_ID,
    turnId: 'turn-owner-first',
    type: 'item.completed',
    payload: { status: 'completed', payload: { output: 'ok' } },
    item: { id: 'shared-item', kind: 'tool-call', status: 'completed', payload: { output: 'ok' } },
  }
  await expect(
    store.applyAgentMutation({
      ...completedItem,
      mutationId: 'wrong-item-kind',
      item: { ...completedItem.item!, kind: 'tool-result' },
    }),
  ).rejects.toThrow(/padre o kind/)
  await store.applyAgentMutation(completedItem)
  await expect(store.applyAgentMutation({ ...completedItem, mutationId: 'terminal-item-again' })).rejects.toThrow(
    /terminal no puede mutarse/,
  )

  await store.applyAgentMutation({
    mutationId: 'live-item-start',
    threadId: FIRST_CHAT_ID,
    turnId: 'turn-owner-first',
    type: 'item.started',
    payload: {},
    item: { id: 'live-item', kind: 'reasoning', status: 'streaming', payload: { text: 'thinking' } },
  })
  await expect(
    store.applyAgentMutation({
      mutationId: 'complete-with-live-item',
      threadId: FIRST_CHAT_ID,
      turnId: 'turn-owner-first',
      type: 'turn.completed',
      payload: {},
    }),
  ).rejects.toThrow(/AgentItem vivos/)

  const failed = await store.applyAgentMutation({
    mutationId: 'fail-and-close-live-item',
    threadId: FIRST_CHAT_ID,
    turnId: 'turn-owner-first',
    type: 'turn.failed',
    payload: { reason: 'provider-contract' },
  })
  await expect(store.leerAgentItem('live-item')).resolves.toMatchObject({
    status: 'failed',
    completedAt: failed.event.timestamp,
  })
  await expect(store.leerAgentTurn('turn-owner-first')).resolves.toMatchObject({
    status: 'failed',
    completedAt: failed.event.timestamp,
  })
  expect((await store.listar()).find((entry) => entry.id === FIRST_CHAT_ID)).toMatchObject({ estado: 'waiting' })
  await expect(
    store.applyAgentMutation({
      mutationId: 'post-terminal-usage',
      threadId: FIRST_CHAT_ID,
      turnId: 'turn-owner-first',
      type: 'usage.updated',
      payload: {},
    }),
  ).rejects.toThrow(/ya terminó/)
  await expect(
    store.applyAgentMutation({
      mutationId: 'restart-terminal-turn',
      threadId: FIRST_CHAT_ID,
      turnId: 'turn-owner-first',
      type: 'turn.started',
      payload: {},
    }),
  ).rejects.toThrow(/ya terminó/)

  const direct = await store.applyAgentMutation({
    mutationId: 'direct-terminal-item',
    threadId: SECOND_CHAT_ID,
    turnId: 'turn-owner-second',
    type: 'item.completed',
    payload: { status: 'failed', payload: { error: 'provider snapshot only' } },
    item: {
      id: 'direct-terminal-item',
      kind: 'error',
      status: 'failed',
      payload: { error: 'provider snapshot only' },
    },
  })
  await expect(store.leerAgentItem('direct-terminal-item')).resolves.toMatchObject({
    status: 'failed',
    createdAt: direct.event.timestamp,
    completedAt: direct.event.timestamp,
  })
  await store.applyAgentMutation({
    mutationId: 'complete-second-turn',
    threadId: SECOND_CHAT_ID,
    turnId: 'turn-owner-second',
    type: 'turn.completed',
    payload: {},
  })
  await store.close()
})

test('turns preexistentes y filas inconsistentes fallan cerradas sin confirmar mutaciones parciales', async () => {
  const { store } = await createStore()
  const turnId = 'turn-preexisting'
  await store.guardarAgentTurn({
    id: turnId,
    threadId: FIRST_CHAT_ID,
    status: 'pending',
    createdAt: 10,
    completedAt: null,
  })
  mutateDatabase(store, (db) => {
    db.prepare("UPDATE agent_turns SET status = 'waiting-approval' WHERE turn_id = ?").run(turnId)
  })
  await expect(
    store.applyAgentMutation({
      mutationId: 'start-from-waiting-approval',
      threadId: FIRST_CHAT_ID,
      turnId,
      type: 'turn.started',
      payload: {},
    }),
  ).rejects.toThrow(/no puede iniciar desde waiting-approval/)
  mutateDatabase(store, (db) => {
    db.prepare("UPDATE agent_turns SET status = 'pending' WHERE turn_id = ?").run(turnId)
  })
  await expect(
    store.applyAgentMutation({
      mutationId: 'usage-before-start',
      threadId: FIRST_CHAT_ID,
      turnId,
      type: 'usage.updated',
      payload: {},
    }),
  ).rejects.toThrow(/no tiene turn\.started/)
  await store.applyAgentMutation({
    mutationId: 'start-preexisting-pending',
    threadId: FIRST_CHAT_ID,
    turnId,
    type: 'turn.started',
    payload: {},
  })

  mutateDatabase(store, (db) => {
    db.prepare("UPDATE agent_turns SET status = 'pending' WHERE turn_id = ?").run(turnId)
  })
  await expect(
    store.applyAgentMutation({
      mutationId: 'item-from-pending',
      threadId: FIRST_CHAT_ID,
      turnId,
      type: 'item.started',
      payload: {},
      item: { id: 'pending-item', kind: 'agent-message', status: 'streaming', payload: {} },
    }),
  ).rejects.toThrow(/no acepta item\.started desde pending/)
  await expect(
    store.applyAgentMutation({
      mutationId: 'completed-from-pending',
      threadId: FIRST_CHAT_ID,
      turnId,
      type: 'item.completed',
      payload: { status: 'completed', payload: {} },
      item: { id: 'pending-completed', kind: 'agent-message', status: 'completed', payload: {} },
    }),
  ).rejects.toThrow(/no acepta item\.completed desde pending/)

  const pendingApprovalId = '1'.repeat(32)
  const pendingRequest = {
    ...requestMutation(pendingApprovalId),
    mutationId: 'request-from-pending',
    turnId,
  }
  await expect(store.applyAgentMutation(pendingRequest)).rejects.toThrow(/no acepta approval\.requested desde pending/)

  mutateDatabase(store, (db) => {
    db.prepare("UPDATE agent_turns SET status = 'running' WHERE turn_id = ?").run(turnId)
    db.prepare(
      `INSERT INTO agent_items
         (item_id, thread_id, turn_id, kind, status, created_at, completed_at, payload)
       VALUES ('item-without-start-event', ?, ?, 'agent-message', 'streaming', 10, NULL, '{}')`,
    ).run(FIRST_CHAT_ID, turnId)
  })
  await expect(
    store.applyAgentMutation({
      mutationId: 'complete-without-start-event',
      threadId: FIRST_CHAT_ID,
      turnId,
      type: 'item.completed',
      payload: { status: 'completed', payload: { text: 'snapshot' } },
      item: {
        id: 'item-without-start-event',
        kind: 'agent-message',
        status: 'completed',
        payload: { text: 'snapshot' },
      },
    }),
  ).rejects.toThrow(/no tiene item\.started durable/)

  mutateDatabase(store, (db) => {
    db.prepare('DELETE FROM agent_items WHERE item_id = ?').run('item-without-start-event')
  })
  await store.applyAgentMutation({
    mutationId: 'interrupt-preexisting-turn',
    threadId: FIRST_CHAT_ID,
    turnId,
    type: 'turn.interrupted',
    payload: { reason: 'test-complete' },
  })
  await store.close()
})

test('approval.resolved comprueba owner, espera y ledger aun ante corrupción durable controlada', async () => {
  const { store } = await createStore()
  await startTurn(store, FIRST_CHAT_ID, 'turn-approvals')
  const corruptId = '1'.repeat(32)
  const decidedId = '2'.repeat(32)
  const cancelledId = '3'.repeat(32)
  const ids = [corruptId, decidedId, cancelledId, '4'.repeat(32), '5'.repeat(32)]
  for (const id of ids) await store.applyAgentMutation(requestMutation(id))

  mutateDatabase(store, (db) => {
    db.prepare("UPDATE agent_turns SET status = 'pending' WHERE turn_id = 'turn-approvals'").run()
  })
  await expect(store.applyAgentMutation(resolveMutation(corruptId))).rejects.toThrow(
    /resolver aprobaciones desde pending/,
  )
  mutateDatabase(store, (db) => {
    db.prepare("UPDATE agent_turns SET status = 'waiting-approval' WHERE turn_id = 'turn-approvals'").run()
    db.prepare("UPDATE agent_items SET kind = 'tool-call' WHERE item_id = ?").run(corruptId)
  })
  await expect(store.applyAgentMutation(resolveMutation(corruptId))).rejects.toThrow(/no pertenece al turno/)

  mutateDatabase(store, (db) => {
    db.prepare("UPDATE agent_items SET kind = 'approval', status = 'streaming' WHERE item_id = ?").run(corruptId)
  })
  await expect(store.applyAgentMutation(resolveMutation(corruptId))).rejects.toThrow(/no espera resolución/)

  mutateDatabase(store, (db) => {
    db.prepare("UPDATE agent_items SET status = 'waiting-approval' WHERE item_id = ?").run(corruptId)
    db.prepare('DELETE FROM approvals WHERE id = ?').run(corruptId)
  })
  await expect(store.applyAgentMutation(resolveMutation(corruptId))).rejects.toThrow(/approval inexistente/)

  await store.applyAgentMutation(resolveMutation(decidedId, 'approved'))
  await expect(
    store.applyAgentMutation({ ...resolveMutation(decidedId, 'approved'), mutationId: 'mutate-terminal-approval' }),
  ).rejects.toThrow(/terminal no puede mutarse/)
  mutateDatabase(store, (db) => {
    db.prepare("UPDATE agent_items SET status = 'waiting-approval', completed_at = NULL WHERE item_id = ?").run(
      decidedId,
    )
  })
  await expect(
    store.applyAgentMutation({ ...resolveMutation(decidedId, 'approved'), mutationId: 'resolve-decided-again' }),
  ).rejects.toThrow(/ya fue decidida/)

  const cancel = {
    ...resolveMutation(cancelledId, 'cancelled'),
    mutationId: 'cancel-third',
    approval: { kind: 'cancel' as const, approvalId: cancelledId, reason: 'stop' },
  }
  await store.applyAgentMutation(cancel)
  mutateDatabase(store, (db) => {
    db.prepare("UPDATE agent_items SET status = 'waiting-approval', completed_at = NULL WHERE item_id = ?").run(
      cancelledId,
    )
  })
  await expect(store.applyAgentMutation({ ...cancel, mutationId: 'cancel-third-again' })).rejects.toThrow(
    /ya fue cancelada/,
  )

  const inspector = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(
    inspector.prepare('SELECT COUNT(*) AS total FROM agent_mutations WHERE mutation_id LIKE ?').get('%again'),
  ).toEqual({
    total: 0,
  })
  inspector.close()
  await store.close()
})

test('el replay idempotente detecta pérdida o alteración de cada proyección durable', async () => {
  async function replayFixture(suffix: string) {
    const fixture = await createStore()
    const turnId = `turn-replay-${suffix}`
    await startTurn(fixture.store, FIRST_CHAT_ID, turnId)
    const mutation: AgentMutation = {
      mutationId: `replay-${suffix}`,
      threadId: FIRST_CHAT_ID,
      turnId,
      type: 'usage.updated',
      payload: { totalTokens: 5 },
      legacyEvent: { t: 'texto-final', texto: `legacy-${suffix}` },
    }
    const applied = await fixture.store.applyAgentMutation(mutation)
    expect(await fixture.store.applyAgentMutation(mutation)).toEqual({ ...applied, replayed: true })
    return { ...fixture, mutation, applied }
  }

  const divergent = await replayFixture('divergent')
  await expect(
    divergent.store.applyAgentMutation({ ...divergent.mutation, payload: { totalTokens: 6 } }),
  ).rejects.toThrow(/divergente/)
  await divergent.store.close()

  const missingEvent = await replayFixture('missing-event')
  mutateDatabase(missingEvent.store, (db) => {
    db.exec('PRAGMA foreign_keys = OFF')
    db.prepare('DELETE FROM agent_events WHERE thread_id = ? AND seq = ?').run(
      FIRST_CHAT_ID,
      missingEvent.applied.event.seq,
    )
  })
  await expect(missingEvent.store.applyAgentMutation(missingEvent.mutation)).rejects.toThrow(/perdió su AgentEvent/)
  await missingEvent.store.close()

  const missingThread = await replayFixture('missing-thread')
  mutateDatabase(missingThread.store, (db) => {
    db.exec('PRAGMA foreign_keys = OFF')
    db.prepare('DELETE FROM agent_threads WHERE thread_id = ?').run(FIRST_CHAT_ID)
  })
  await expect(missingThread.store.applyAgentMutation(missingThread.mutation)).rejects.toThrow(/perdió su AgentThread/)
  await missingThread.store.close()

  const missingLegacy = await replayFixture('missing-legacy')
  mutateDatabase(missingLegacy.store, (db) => {
    db.exec('PRAGMA foreign_keys = OFF')
    db.prepare('DELETE FROM chat_events WHERE chat_id = ? AND seq = ?').run(
      FIRST_CHAT_ID,
      missingLegacy.applied.legacyEventSeq,
    )
  })
  await expect(missingLegacy.store.applyAgentMutation(missingLegacy.mutation)).rejects.toThrow(
    /perdió su proyección legacy/,
  )
  await missingLegacy.store.close()

  const alteredLegacy = await replayFixture('altered-legacy')
  mutateDatabase(alteredLegacy.store, (db) => {
    db.prepare('UPDATE chat_events SET payload = ? WHERE chat_id = ? AND seq = ?').run(
      JSON.stringify({ t: 'texto-final', texto: 'alterado' }),
      FIRST_CHAT_ID,
      alteredLegacy.applied.legacyEventSeq,
    )
  })
  await expect(alteredLegacy.store.applyAgentMutation(alteredLegacy.mutation)).rejects.toThrow(
    /perdió su proyección legacy/,
  )
  await alteredLegacy.store.close()

  const oversizedEvent = await replayFixture('oversized-event')
  mutateDatabase(oversizedEvent.store, (db) => {
    db.prepare('UPDATE agent_events SET payload = ? WHERE thread_id = ? AND seq = ?').run(
      JSON.stringify({ text: 'x'.repeat(MAX_INLINE_TOOL_PAYLOAD_LENGTH) }),
      FIRST_CHAT_ID,
      oversizedEvent.applied.event.seq,
    )
  })
  await expect(oversizedEvent.store.applyAgentMutation(oversizedEvent.mutation)).rejects.toThrow(
    /payload excesivo en AgentEvent/,
  )
  await oversizedEvent.store.close()
})

test('bindNativeThread valida entradas y detecta selección, modelo e identidad durable divergentes', async () => {
  const { store, metadata } = await createStore()
  await expect(store.bindNativeThread('bad-chat', FIRST_CHAT_ID, 'native', null, 2)).rejects.toThrow(/chat inválido/)
  await expect(store.bindNativeThread(metadata.id, '', 'native', null, 2)).rejects.toThrow(/threadId inválido/)
  await expect(store.bindNativeThread(metadata.id, 'x'.repeat(257), 'native', null, 2)).rejects.toThrow(
    /threadId inválido/,
  )
  await expect(store.bindNativeThread(metadata.id, metadata.id, '', null, 2)).rejects.toThrow(/nativeThreadId inválido/)
  await expect(store.bindNativeThread(metadata.id, metadata.id, 'x'.repeat(129), null, 2)).rejects.toThrow(
    /nativeThreadId inválido/,
  )
  await expect(store.bindNativeThread(metadata.id, metadata.id, 'native', null, -1)).rejects.toThrow(/updatedAt/)
  await expect(store.bindNativeThread(metadata.id, metadata.id, 'native', null, 1.5)).rejects.toThrow(/updatedAt/)
  await expect(store.bindNativeThread(metadata.id, 'another-thread', 'native', null, 2)).rejects.toThrow(
    /no pertenece al AgentThread/,
  )

  await expect(store.bindNativeThread(metadata.id, metadata.id, 'native-codex', 'gpt-test', 2)).resolves.toMatchObject({
    selection: { runtimeId: 'codex-app-server', providerId: 'openai', modelId: 'gpt-test' },
    nativeThreadId: 'native-codex',
  })
  const current = (await store.leerAgentThread(metadata.id))!
  await expect(
    store.guardarAgentThread(metadata.id, {
      ...current,
      selection: { ...current.selection, providerId: 'different-provider' },
      updatedAt: 3,
    }),
  ).rejects.toThrow(/selección.+inmutable/)

  mutateDatabase(store, (db) => {
    db.prepare("UPDATE runtime_bindings SET provider_id = 'anthropic' WHERE chat_id = ?").run(metadata.id)
  })
  await expect(store.guardarAgentThread(metadata.id, { ...current, updatedAt: 3 })).rejects.toThrow(
    /selección durable.+no coincide/,
  )

  mutateDatabase(store, (db) => {
    db.prepare("UPDATE runtime_bindings SET provider_id = 'openai', model_id = 'binding-model' WHERE chat_id = ?").run(
      metadata.id,
    )
    db.prepare("UPDATE agent_threads SET model_id = 'thread-model' WHERE chat_id = ?").run(metadata.id)
  })
  const divergentModel = (await store.leerAgentThread(metadata.id))!
  await expect(store.guardarAgentThread(metadata.id, { ...divergentModel, updatedAt: 3 })).rejects.toThrow(
    /modelId durables.+divergentes/,
  )

  mutateDatabase(store, (db) => {
    db.prepare("UPDATE runtime_bindings SET model_id = 'gpt-test' WHERE chat_id = ?").run(metadata.id)
    db.prepare("UPDATE agent_threads SET model_id = 'gpt-test' WHERE chat_id = ?").run(metadata.id)
  })
  await expect(store.bindNativeThread(metadata.id, metadata.id, 'different-native', 'gpt-test', 3)).rejects.toThrow(
    /identidades nativas.+divergentes/,
  )
  await expect(store.bindNativeThread(metadata.id, metadata.id, 'native-codex', 'different-model', 3)).rejects.toThrow(
    /modelId/,
  )
  await store.close()
})

test('guardarInfo conserva binding nativo y no resucita la visibilidad tras marcar el chat para borrar', async () => {
  const { store, metadata } = await createStore()
  await store.bindNativeThread(metadata.id, metadata.id, 'native-stable', 'gpt-stable', 5)
  await store.marcarParaBorrar(metadata.id)
  await store.guardarInfo({
    ...metadata,
    titulo: 'Actualizado mientras se cierra',
    ultimaActividad: 8,
    sessionId: null,
  })

  await expect(store.listar()).resolves.toEqual([])
  const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(
    db
      .prepare(
        `SELECT c.visible, c.session_id, r.native_session_id, t.native_thread_id
       FROM chats c
       JOIN runtime_bindings r ON r.chat_id = c.id
       JOIN agent_threads t ON t.chat_id = c.id
       WHERE c.id = ?`,
      )
      .get(metadata.id),
  ).toEqual({
    visible: 0,
    session_id: 'native-stable',
    native_session_id: 'native-stable',
    native_thread_id: 'native-stable',
  })
  db.close()

  await expect(store.guardarInfo({ ...metadata, sessionId: 'native-divergent', ultimaActividad: 9 })).rejects.toThrow(
    /identidades nativas.+divergentes/,
  )
  await store.close()
})

test('startup reconstruye item.completed y luego interrumpe el turn vivo una sola vez', async () => {
  const { dir, store } = await createStore()
  const turnId = 'turn-reconstruct-item'
  await startTurn(store, FIRST_CHAT_ID, turnId)
  await store.applyAgentMutation({
    mutationId: 'reconstruct-item-start',
    threadId: FIRST_CHAT_ID,
    turnId,
    type: 'item.started',
    payload: {},
    item: { id: 'reconstruct-item', kind: 'agent-message', status: 'streaming', payload: { text: '' } },
  })
  const completed = await store.applyAgentMutation({
    mutationId: 'reconstruct-item-complete',
    threadId: FIRST_CHAT_ID,
    turnId,
    type: 'item.completed',
    payload: { status: 'completed', payload: { text: 'snapshot recovered' } },
    item: {
      id: 'reconstruct-item',
      kind: 'agent-message',
      status: 'completed',
      payload: { text: 'snapshot recovered' },
    },
  })
  mutateDatabase(store, (db) => {
    db.prepare(
      "UPDATE agent_items SET status = 'streaming', completed_at = NULL, payload = '{}' WHERE item_id = ?",
    ).run('reconstruct-item')
  })
  await store.close()

  const recovered = new ChatStore(dir)
  await expect(recovered.leerAgentItem('reconstruct-item')).resolves.toMatchObject({
    status: 'completed',
    completedAt: completed.event.timestamp,
    payload: { text: 'snapshot recovered' },
  })
  await expect(recovered.leerAgentTurn(turnId)).resolves.toMatchObject({ status: 'interrupted' })
  const events = await recovered.leerAgentEvents(FIRST_CHAT_ID)
  expect(events.at(-1)).toMatchObject({
    type: 'turn.interrupted',
    payload: { reason: 'daemon-restart', interruptedItems: 0 },
  })
  await recovered.close()

  const reopened = new ChatStore(dir)
  await expect(reopened.leerAgentEvents(FIRST_CHAT_ID)).resolves.toEqual(events)
  await reopened.close()
})

test('startup repara terminal durable failed y sus items vivos sin fabricar eventos adicionales', async () => {
  const { dir, store } = await createStore()
  const turnId = 'turn-terminal-repair'
  await startTurn(store, FIRST_CHAT_ID, turnId)
  await store.applyAgentMutation({
    mutationId: 'terminal-repair-item-start',
    threadId: FIRST_CHAT_ID,
    turnId,
    type: 'item.started',
    payload: {},
    item: { id: 'terminal-repair-item', kind: 'tool-call', status: 'streaming', payload: { command: 'pwd' } },
  })
  const terminal = await store.applyAgentMutation({
    mutationId: 'terminal-repair-failed',
    threadId: FIRST_CHAT_ID,
    turnId,
    type: 'turn.failed',
    payload: { reason: 'provider-failed' },
  })
  mutateDatabase(store, (db) => {
    db.prepare("UPDATE agent_turns SET status = 'running', completed_at = NULL WHERE turn_id = ?").run(turnId)
    db.prepare("UPDATE agent_items SET status = 'streaming', completed_at = NULL WHERE item_id = ?").run(
      'terminal-repair-item',
    )
  })
  await store.close()

  const recovered = new ChatStore(dir)
  await expect(recovered.leerAgentTurn(turnId)).resolves.toMatchObject({
    status: 'failed',
    completedAt: terminal.event.timestamp,
  })
  await expect(recovered.leerAgentItem('terminal-repair-item')).resolves.toMatchObject({
    status: 'failed',
    completedAt: terminal.event.timestamp,
  })
  await expect(recovered.leerAgentEvents(FIRST_CHAT_ID)).resolves.toHaveLength(3)
  await recovered.close()
})

test('startup falla cerrado ante snapshot item.completed irreconstruible o terminal completed con items vivos', async () => {
  async function completedSnapshotFixture(suffix: string) {
    const fixture = await createStore()
    const turnId = `turn-invalid-snapshot-${suffix}`
    const itemId = `item-invalid-snapshot-${suffix}`
    await startTurn(fixture.store, FIRST_CHAT_ID, turnId)
    await fixture.store.applyAgentMutation({
      mutationId: `${suffix}-item-start`,
      threadId: FIRST_CHAT_ID,
      turnId,
      type: 'item.started',
      payload: {},
      item: { id: itemId, kind: 'agent-message', status: 'streaming', payload: {} },
    })
    const completed = await fixture.store.applyAgentMutation({
      mutationId: `${suffix}-item-complete`,
      threadId: FIRST_CHAT_ID,
      turnId,
      type: 'item.completed',
      payload: { status: 'completed', payload: { text: 'valid-before-corruption' } },
      item: {
        id: itemId,
        kind: 'agent-message',
        status: 'completed',
        payload: { text: 'valid-before-corruption' },
      },
    })
    mutateDatabase(fixture.store, (db) => {
      db.prepare("UPDATE agent_items SET status = 'streaming', completed_at = NULL WHERE item_id = ?").run(itemId)
    })
    return { ...fixture, turnId, itemId, completed }
  }

  const malformed = await completedSnapshotFixture('malformed')
  mutateDatabase(malformed.store, (db) => {
    db.prepare('UPDATE agent_events SET payload = ? WHERE thread_id = ? AND seq = ?').run(
      JSON.stringify({ status: 'completed' }),
      FIRST_CHAT_ID,
      malformed.completed.event.seq,
    )
  })
  await malformed.store.close()
  const malformedRecovery = new ChatStore(malformed.dir)
  await expect(malformedRecovery.leerAgentTurn(malformed.turnId)).rejects.toThrow(/snapshot reconstruible/)

  const invalid = await completedSnapshotFixture('approval-kind')
  mutateDatabase(invalid.store, (db) => {
    db.prepare("UPDATE agent_items SET kind = 'approval' WHERE item_id = ?").run(invalid.itemId)
  })
  await invalid.store.close()
  const invalidRecovery = new ChatStore(invalid.dir)
  await expect(invalidRecovery.leerAgentTurn(invalid.turnId)).rejects.toThrow(/snapshot terminal inválido|terminal/)

  const liveTerminal = await createStore()
  const turnId = 'turn-completed-with-live-item'
  await startTurn(liveTerminal.store, FIRST_CHAT_ID, turnId)
  await liveTerminal.store.applyAgentMutation({
    mutationId: 'live-terminal-item-start',
    threadId: FIRST_CHAT_ID,
    turnId,
    type: 'item.started',
    payload: {},
    item: { id: 'live-terminal-item', kind: 'reasoning', status: 'streaming', payload: {} },
  })
  mutateDatabase(liveTerminal.store, (db) => {
    const high = db
      .prepare('SELECT MAX(seq) AS seq, MAX(timestamp) AS timestamp FROM agent_events WHERE thread_id = ?')
      .get(FIRST_CHAT_ID) as { seq: number; timestamp: number }
    db.prepare(
      `INSERT INTO agent_events
         (thread_id, seq, schema_version, turn_id, item_id, timestamp, type, durability, payload)
       VALUES (?, ?, 1, ?, NULL, ?, 'turn.completed', 'durable', '{}')`,
    ).run(FIRST_CHAT_ID, high.seq + 1, turnId, high.timestamp + 1)
  })
  await liveTerminal.store.close()
  const terminalRecovery = new ChatStore(liveTerminal.dir)
  await expect(terminalRecovery.leerAgentTurn(turnId)).rejects.toThrow(/terminó con AgentItem/)
})
