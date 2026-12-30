import { expect, test } from 'vitest'
import {
  initializeMessage,
  MAX_LEGACY_QUARANTINE_BYTES,
  MAX_LEGACY_QUARANTINE_RECORDS,
  parseClientMessage,
  parseServerMessage,
  requestMessage,
} from '../src/index.js'

const TOKEN = '12'.repeat(32)

test('initialize declara el major actual y capacidades base', () => {
  expect(parseClientMessage(initializeMessage('init-1', TOKEN))).toMatchObject({
    t: 'initialize',
    protocol: { major: 3, minor: 12 },
    capabilities: expect.arrayContaining([
      'agent-runtimes',
      'managed-worktrees',
      'chunked-pty-snapshot',
      'ephemeral-chat-deltas',
      'paged-chat-list',
      'paged-session-list',
      'chat-subscriptions',
      'backward-chat-pagination',
      'managed-worktree-review',
      'authoritative-ui-commands',
      'legacy-quarantine-maintenance',
    ]),
  })
})

test('last-command devuelve una línea que se puede dejar escrita, o nada', () => {
  const id = '0123456789abcdef'
  expect(parseClientMessage(requestMessage('ultimo', { t: 'last-command', id }))).toMatchObject({
    command: { t: 'last-command', id },
  })
  const respuesta = (command: string | null) =>
    parseServerMessage({ t: 'response', id: 'ultimo', ok: true, result: { type: 'last-command', command } })
  expect(respuesta('npm test')).toMatchObject({ result: { command: 'npm test' } })
  expect(respuesta(null)).toMatchObject({ result: { command: null } })
  expect(() => respuesta('ls\r')).toThrow()
})

test('acota requests y respuestas agregadas de cuarentena legacy huérfana', () => {
  expect(parseClientMessage(requestMessage('quarantine-summary', { t: 'legacy-quarantine-summary' }))).toMatchObject({
    command: { t: 'legacy-quarantine-summary' },
  })
  expect(parseClientMessage(requestMessage('quarantine-purge', { t: 'legacy-quarantine-purge' }))).toMatchObject({
    command: { t: 'legacy-quarantine-purge' },
  })

  const response = {
    t: 'response' as const,
    id: 'quarantine-result',
    ok: true as const,
    result: {
      type: 'legacy-quarantine-summary' as const,
      orphanRecords: MAX_LEGACY_QUARANTINE_RECORDS,
      orphanBytes: MAX_LEGACY_QUARANTINE_BYTES,
    },
  }
  expect(parseServerMessage(response)).toEqual(response)
  expect(() =>
    parseServerMessage({
      ...response,
      result: { ...response.result, orphanRecords: MAX_LEGACY_QUARANTINE_RECORDS + 1 },
    }),
  ).toThrow()
  expect(() => parseServerMessage({ ...response, result: { ...response.result, orphanBytes: -1 } })).toThrow()
  expect(() => parseServerMessage({ ...response, result: { ...response.result, raw: 'bytes privados' } })).toThrow()
})

test('las páginas de sesiones admiten más de 1024 en páginas de máximo 200', () => {
  const session = {
    id: '0123456789abcdef',
    name: null,
    cwd: '/repo',
    title: '',
    liveCwd: '/repo',
    command: null,
    createdAt: 1,
    alive: false,
    exitCode: 0,
  }
  expect(
    parseServerMessage({
      t: 'sessions-page',
      listId: 'sessions-1',
      page: 0,
      totalItems: 1_500,
      hasMore: true,
      sessions: [session],
    }),
  ).toMatchObject({ t: 'sessions-page', totalItems: 1_500 })
  expect(() =>
    parseServerMessage({
      t: 'sessions-page',
      listId: 'sessions-oversized-page',
      page: 0,
      totalItems: 201,
      hasMore: false,
      sessions: Array.from({ length: 201 }, () => session),
    }),
  ).toThrow()
})

test('initialize acepta capabilities futuras para poder negociar hacia abajo', () => {
  const message = initializeMessage('init-future', TOKEN)
  expect(
    parseClientMessage({ ...message, capabilities: [...message.capabilities, 'future-runtime-capability'] }),
  ).toMatchObject({ capabilities: expect.arrayContaining(['future-runtime-capability']) })
})

test('los deltas efímeros viajan sin fingir una secuencia durable', () => {
  expect(
    parseServerMessage({
      t: 'chat-delta',
      id: '0123456789abcdef',
      subscriptionId: 'chat-sub-1',
      evento: { t: 'texto-parcial', delta: 'hola' },
    }),
  ).toMatchObject({ t: 'chat-delta', evento: { t: 'texto-parcial' } })
  expect(() =>
    parseServerMessage({
      t: 'chat-delta',
      id: '0123456789abcdef',
      subscriptionId: 'chat-sub-1',
      evento: { t: 'texto-final', texto: 'no es efímero' },
    }),
  ).toThrow()
  expect(() =>
    parseServerMessage({
      t: 'chat-event',
      id: '0123456789abcdef',
      subscriptionId: 'chat-sub-1',
      seq: 1,
      evento: { t: 'texto-parcial', delta: 'no durable' },
    }),
  ).toThrow()
  expect(() =>
    parseServerMessage({
      t: 'chat-transcript',
      id: '0123456789abcdef',
      subscriptionId: 'chat-sub-1',
      eventos: [{ t: 'pensamiento', texto: 'no durable' }],
      secuencias: [1],
      nextSeq: 1,
      hasMore: false,
    }),
  ).toThrow()
})

test('las páginas de chats fijan cursor, total y máximo de 200 items', () => {
  const chat = {
    id: '0123456789abcdef',
    runtimeId: 'test-runtime',
    profile: 'native-compat',
    sourceCwd: '/repo',
    cwd: '/repo',
    worktree: null,
    titulo: 'chat',
    name: null,
    ultimoMensaje: '',
    estado: 'waiting',
    createdAt: 1,
    ultimaActividad: 1,
    sessionId: null,
  }
  expect(
    parseServerMessage({
      t: 'chats-page',
      listId: 'list-1',
      page: 0,
      totalItems: 1,
      hasMore: false,
      chats: [chat],
    }),
  ).toMatchObject({ t: 'chats-page', page: 0, totalItems: 1 })
  expect(() =>
    parseServerMessage({
      t: 'chats-page',
      listId: 'list-oversized',
      page: 0,
      totalItems: 201,
      hasMore: false,
      chats: Array.from({ length: 201 }, () => chat),
    }),
  ).toThrow()
})

test('valida inicio y fin acotados de un snapshot PTY fragmentado', () => {
  const begin = parseServerMessage({
    t: 'attached',
    id: '0123456789abcdef',
    snapshot: '',
    transfer: { id: 'snapshot-1', totalBytes: 2_000_000, chunks: 2 },
  })
  const end = parseServerMessage({
    t: 'attached-complete',
    id: '0123456789abcdef',
    transferId: 'snapshot-1',
    totalBytes: 2_000_000,
    chunks: 2,
  })
  expect(begin).toMatchObject({ transfer: { id: 'snapshot-1', chunks: 2 } })
  expect(end).toMatchObject({ transferId: 'snapshot-1', chunks: 2 })
})

test('un request correlaciona un comando validado', () => {
  expect(parseClientMessage(requestMessage('req-1', { t: 'list' }))).toEqual({
    t: 'request',
    id: 'req-1',
    command: { t: 'list' },
  })
})

test('suscripciones de chat exigen un id portable y etiquetan replay/live', () => {
  const id = '0123456789abcdef'
  const subscriptionId = 'chat-sub:window-1'
  expect(
    parseClientMessage(requestMessage('subscribe-1', { t: 'chat-subscribe', id, subscriptionId, afterSeq: 7 })),
  ).toMatchObject({ command: { t: 'chat-subscribe', id, subscriptionId, afterSeq: 7 } })
  expect(
    parseClientMessage(requestMessage('unsubscribe-1', { t: 'chat-unsubscribe', id, subscriptionId })),
  ).toMatchObject({ command: { t: 'chat-unsubscribe', id, subscriptionId } })
  expect(
    parseServerMessage({
      t: 'chat-event',
      id,
      subscriptionId,
      seq: 8,
      evento: { t: 'texto-final', texto: 'listo' },
    }),
  ).toMatchObject({ subscriptionId, seq: 8 })
  expect(
    parseServerMessage({
      t: 'chat-transcript',
      id,
      subscriptionId,
      eventos: [],
      secuencias: [],
      nextSeq: 7,
      hasMore: false,
    }),
  ).toMatchObject({ subscriptionId, nextSeq: 7 })

  expect(() =>
    parseClientMessage(
      requestMessage('subscribe-bad', { t: 'chat-subscribe', id, subscriptionId: '../otro', afterSeq: 0 }),
    ),
  ).toThrow()
  // La forma sin binding sigue siendo parseable únicamente para peers 3.0/3.1;
  // un cliente 3.2 que negoció chat-subscriptions la rechaza en runtime.
  expect(
    parseServerMessage({
      t: 'chat-event',
      id,
      seq: 8,
      evento: { t: 'texto-final', texto: 'legacy' },
    }),
  ).toMatchObject({ t: 'chat-event', seq: 8 })
})

test('tail y paginación hacia atrás tienen cursores exclusivos y formas acotadas', () => {
  const id = '0123456789abcdef'
  const subscriptionId = 'chat-sub:tail-1'
  expect(
    parseClientMessage(requestMessage('tail-1', { t: 'chat-subscribe', id, subscriptionId, replay: { kind: 'tail' } })),
  ).toMatchObject({ command: { replay: { kind: 'tail' } } })
  expect(() =>
    parseClientMessage(
      requestMessage('tail-invalid', {
        t: 'chat-subscribe',
        id,
        subscriptionId,
        replay: { kind: 'tail' },
        afterSeq: 1,
      }),
    ),
  ).toThrow()
  expect(
    parseServerMessage({
      t: 'chat-tail',
      id,
      subscriptionId,
      eventos: [{ t: 'texto-final', texto: 'último' }],
      secuencias: [9],
      throughSeq: 9,
      hasOlder: true,
    }),
  ).toMatchObject({ t: 'chat-tail', throughSeq: 9, hasOlder: true })
  expect(
    parseServerMessage({
      t: 'response',
      id: 'history-response',
      ok: true,
      result: {
        type: 'chat-history-page',
        id,
        beforeSeq: 7,
        eventos: [{ t: 'turno-usuario', texto: 'anterior' }],
        secuencias: [7],
        hasOlder: true,
      },
    }),
  ).toMatchObject({ result: { type: 'chat-history-page', beforeSeq: 7 } })
  expect(() =>
    parseClientMessage(requestMessage('history-zero', { t: 'chat-history-before', id, beforeSeq: 0 })),
  ).toThrow()
})

test('rechaza rutas, dimensiones y campos extra fuera de contrato', () => {
  expect(() =>
    parseClientMessage({
      t: 'request',
      id: 'r',
      command: { t: 'create', cwd: '', command: null, cols: 0, rows: 24 },
    }),
  ).toThrow()
  expect(() =>
    parseClientMessage(
      requestMessage('pty-gigante', {
        t: 'create',
        cwd: '/tmp',
        command: null,
        cols: 10_000,
        rows: 10_000,
      }),
    ),
  ).toThrow()
  expect(() =>
    parseClientMessage(
      requestMessage('resize-gigante', {
        t: 'resize',
        id: '0123456789abcdef',
        cols: 1_000,
        rows: 1_000,
      }),
    ),
  ).toThrow()
  expect(() => parseClientMessage({ ...initializeMessage('i', TOKEN), secreto: 'no' })).toThrow()
})

test('valida respuestas correlacionadas y errores tipados', () => {
  expect(parseServerMessage({ t: 'response', id: 'r', ok: true })).toEqual({
    t: 'response',
    id: 'r',
    ok: true,
  })
  expect(() =>
    parseServerMessage({
      t: 'response',
      id: 'r',
      ok: false,
      error: { code: 'INVENTADO', message: 'x', retryable: false },
    }),
  ).toThrow()
})

test('runtime-list/probe y chat-create fijan runtime y perfil en el contrato', () => {
  expect(parseClientMessage(requestMessage('runtimes', { t: 'runtime-list' }))).toMatchObject({
    command: { t: 'runtime-list' },
  })
  expect(
    parseClientMessage(
      requestMessage('probe', {
        t: 'runtime-probe',
        runtimeId: 'claude-agent-sdk',
        profile: 'native-compat',
      }),
    ),
  ).toMatchObject({ command: { runtimeId: 'claude-agent-sdk', profile: 'native-compat' } })
  expect(
    parseClientMessage(
      requestMessage('chat', {
        t: 'chat-create',
        cwd: '/repo',
        prompt: 'hola',
        runtimeId: 'claude-agent-sdk',
        profile: 'managed-safe',
      }),
    ),
  ).toMatchObject({ command: { runtimeId: 'claude-agent-sdk', profile: 'managed-safe' } })
  expect(() =>
    parseClientMessage({
      t: 'request',
      id: 'chat-inseguro',
      command: { t: 'chat-create', cwd: '/repo', prompt: 'hola' },
    }),
  ).toThrow()
})

test('valida capabilities de runtime incluida la garantía por herramienta', () => {
  const runtime = {
    runtimeId: 'claude-agent-sdk',
    displayName: 'Claude Code',
    version: '1.0.0',
    providerIds: ['anthropic'],
    models: [],
    capabilities: {
      streaming: true,
      structuredTools: true,
      approvals: true,
      approvalScopes: ['once'],
      perToolApprovalGuaranteed: true,
      resume: true,
      fork: false,
      checkpoints: true,
      usage: true,
      cost: true,
      modelSwitch: true,
      subagents: true,
      nativeSandbox: true,
    },
  }
  expect(
    parseServerMessage({
      t: 'response',
      id: 'runtime-list',
      ok: true,
      result: { type: 'runtime-list', runtimes: [runtime] },
    }),
  ).toMatchObject({ result: { runtimes: [{ capabilities: { perToolApprovalGuaranteed: true } }] } })
  const { perToolApprovalGuaranteed: _missing, ...incomplete } = runtime.capabilities
  expect(() =>
    parseServerMessage({
      t: 'response',
      id: 'runtime-list',
      ok: true,
      result: { type: 'runtime-list', runtimes: [{ ...runtime, capabilities: incomplete }] },
    }),
  ).toThrow()
  expect(() =>
    parseServerMessage({
      t: 'response',
      id: 'runtime-list',
      ok: true,
      result: {
        type: 'runtime-list',
        runtimes: [
          {
            ...runtime,
            capabilities: {
              ...runtime.capabilities,
              approvals: false,
              perToolApprovalGuaranteed: true,
            },
          },
        ],
      },
    }),
  ).toThrow()
})
