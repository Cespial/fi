import { expect, test } from 'vitest'
import { initializeMessage, parseClientMessage, parseServerMessage, requestMessage } from '../src/index.js'

const TOKEN = '12'.repeat(32)

test('initialize declara el major actual y capacidades base', () => {
  expect(parseClientMessage(initializeMessage('init-1', TOKEN))).toMatchObject({
    t: 'initialize',
    protocol: { major: 3, minor: 17 },
    capabilities: [
      'request-response',
      'binary-pty',
      'chunked-pty-snapshot',
      'paged-session-list',
      'authoritative-ui-commands',
      'session-attention',
      'routines',
      'attempts',
      'desk',
    ],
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

test('las listas de chats de un daemon anterior a 3.14 se reconocen sin mirarlas; el resto del chat no', () => {
  for (const t of ['chats', 'chats-page', 'chat-list-error']) {
    expect(parseServerMessage({ t, chats: [{ lo: 'que sea' }] })).toMatchObject({ t })
  }
  expect(() => parseServerMessage({ t: 'chat-event', id: '0123456789abcdef', seq: 1 })).toThrow()
  // Lo que pide un cliente de entonces al conectar.
  expect(parseClientMessage(requestMessage('c', { t: 'chat-list' }))).toMatchObject({ command: { t: 'chat-list' } })
  expect(() => parseClientMessage({ t: 'request', id: 'c', command: { t: 'runtime-list' } })).toThrow()
})
