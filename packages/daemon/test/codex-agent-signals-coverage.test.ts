import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentProviderSignal, AgentTurnOptions } from '../src/agent-runtime.js'
import { CodexRuntime, translateCodexProviderNotification } from '../src/codex-runtime.js'

const roots: string[] = []

async function fakeCodex(turnBody: string, serverBody = ''): Promise<{ executable: string; workspace: string }> {
  const root = await mkdtemp(join(tmpdir(), 'estacion-codex-agent-signals-'))
  roots.push(root)
  const executable = join(root, 'codex-fake')
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  await writeFile(
    executable,
    `#!/usr/bin/env node
const readline = await import('node:readline')
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
for await (const line of lines) {
  const message = JSON.parse(line)
  if (message.method === 'initialize') send({ id: message.id, result: {} })
  else if (message.method === 'thread/start') send({ id: message.id, result: { thread: { id: 'native-thread', modelId: 'gpt-test' } } })
  else if (message.method === 'thread/resume') send({ id: message.id, result: { thread: { id: message.params.threadId }, model: 'gpt-resumed' } })
  else if (message.method === 'turn/start') {
    send({ id: message.id, result: { turn: { id: 'native-turn' } } })
    ${turnBody}
  }
  ${serverBody}
}
`,
  )
  await chmod(executable, 0o700)
  return { executable, workspace }
}

function options(workspace: string, overrides: Partial<AgentTurnOptions> = {}): AgentTurnOptions {
  return {
    prompt: 'completed',
    cwd: workspace,
    resume: null,
    env: {},
    profile: 'native-compat',
    abort: new AbortController().signal,
    pedirAprobacion: async () => ({ permitir: false, razon: 'denegado en prueba' }),
    thread: { threadId: 'portable-thread', providerId: 'openai', modelId: null, nativeThreadId: null },
    turnId: 'portable-turn',
    ...overrides,
  }
}

async function collect(runtime: CodexRuntime, turnOptions: AgentTurnOptions): Promise<AgentProviderSignal[]> {
  const signals: AgentProviderSignal[] = []
  for await (const signal of runtime.startAgentTurn(turnOptions)) signals.push(signal)
  return signals
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('cobertura de señales Agent de Codex', () => {
  test('traduce deltas, items y uso sin fabricar identidades', () => {
    const translate = (method: string, params: Record<string, unknown>) =>
      translateCodexProviderNotification({ method, params }, 'thread', 'turn')

    expect(translate('item/reasoning/textDelta', { itemId: 'reason', delta: 'pienso' })[0]).toMatchObject({
      type: 'item.delta',
      itemKind: 'reasoning',
      payload: { text: 'pienso' },
      legacyEvent: { t: 'pensamiento' },
    })
    expect(translate('item/reasoning/summaryTextDelta', { itemId: 'summary', delta: 'resumen' })[0]).toMatchObject({
      itemKind: 'reasoning',
      payload: { text: 'resumen' },
    })
    expect(translate('item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'stdout' })[0]).toMatchObject({
      itemKind: 'tool-call',
      payload: { output: 'stdout' },
    })
    expect(
      translate('item/fileChange/patchUpdated', {
        itemId: 'patch',
        changes: [{ path: 'src/a.ts', diff: '@@ cambio @@' }, { path: 'src/b.ts' }],
      })[0],
    ).toMatchObject({ itemKind: 'tool-call', payload: { paths: ['src/a.ts', 'src/b.ts'], diff: '@@ cambio @@' } })

    const starts = [
      { type: 'commandExecution', id: 'cmd', command: 'npm test', cwd: '/repo', commandActions: [] },
      { type: 'fileChange', id: 'edit', cwd: '/repo', changes: [{ path: 'a.ts' }] },
      { type: 'mcpToolCall', id: 'mcp', server: 'srv', tool: 'read', arguments: { id: 1 } },
      { type: 'dynamicToolCall', id: 'dynamic', tool: 'custom', arguments: {} },
      { type: 'webSearch', id: 'web', query: 'Estación' },
      { type: 'reasoning', id: 'thought' },
      { type: 'agentMessage', id: 'message' },
    ]
    for (const item of starts) expect(translate('item/started', { item })[0]).toMatchObject({ type: 'item.started' })
    for (const item of [
      { type: 'commandExecution', id: 'cmd-defaults' },
      { type: 'fileChange', id: 'edit-defaults' },
      { type: 'mcpToolCall', id: 'mcp-defaults' },
      { type: 'dynamicToolCall', id: 'dynamic-defaults' },
      { type: 'webSearch', id: 'web-defaults' },
    ])
      expect(translate('item/started', { item })[0]).toMatchObject({ type: 'item.started' })

    const completed = [
      { type: 'agentMessage', id: 'answer', text: 'listo' },
      { type: 'reasoning', id: 'reasoned', summary: 'resumen', content: ['detalle'] },
      { type: 'commandExecution', id: 'ok', status: 'completed', exitCode: 0, aggregatedOutput: 'ok' },
      { type: 'commandExecution', id: 'deny', status: 'declined', aggregatedOutput: '' },
      { type: 'fileChange', id: 'fail', status: 'failed', error: 'no', changes: [] },
      { type: 'mcpToolCall', id: 'cancel', status: 'cancelled', tool: 'x', error: null },
      { type: 'dynamicToolCall', id: 'false', status: 'done', success: false, tool: 'x' },
      { type: 'webSearch', id: 'search', status: 'done', result: ['ok'] },
    ]
    const terminal = completed.map((item) => translate('item/completed', { item })[0])
    expect(terminal.map((signal) => signal?.type)).toEqual(Array(completed.length).fill('item.completed'))
    expect(
      terminal.map((signal) => (signal as Extract<AgentProviderSignal, { type: 'item.completed' }>).status),
    ).toEqual(['completed', 'completed', 'completed', 'denied', 'failed', 'interrupted', 'failed', 'completed'])
    for (const item of [
      { type: 'agentMessage', id: 'answer-defaults' },
      { type: 'reasoning', id: 'reason-text', text: 'texto directo' },
      { type: 'reasoning', id: 'reason-defaults' },
      { type: 'commandExecution', id: 'cmd-defaults', exitCode: Number.NaN },
      { type: 'fileChange', id: 'file-defaults' },
      { type: 'mcpToolCall', id: 'mcp-defaults' },
      { type: 'dynamicToolCall', id: 'dynamic-defaults' },
    ])
      expect(translate('item/completed', { item })[0]).toMatchObject({ type: 'item.completed' })
    expect(
      translate('thread/tokenUsage/updated', {
        tokenUsage: { total: { totalTokens: -1 }, modelContextWindow: 'bad' },
      })[0],
    ).toMatchObject({
      type: 'usage.updated',
      totalTokens: 0,
      contextWindow: 0,
    })
    expect(translate('item/started', { item: { type: 'unknown', id: 'opaque' } })).toEqual([])
    expect(translate('item/completed', { item: { type: 'agentMessage' } })).toEqual([])
    expect(translate('unknown', {})).toEqual([])
  })

  test('rechaza correlaciones divergentes e IDs nativos fuera de contrato', () => {
    expect(() =>
      translateCodexProviderNotification(
        { method: 'item/agentMessage/delta', params: { turnId: 'otro', itemId: 'item' } },
        'thread',
        'turn',
      ),
    ).toThrow(/otro turno/)
    expect(() =>
      translateCodexProviderNotification(
        { method: 'item/agentMessage/delta', params: { itemId: 'x'.repeat(257) } },
        'thread',
        'turn',
      ),
    ).toThrow(/256 caracteres/)
    expect(
      translateCodexProviderNotification(
        { method: 'error', params: { error: {}, willRetry: false } },
        'thread',
        'turn',
      )[0],
    ).toEqual({
      type: 'runtime.error',
      nativeThreadId: 'thread',
      nativeTurnId: 'turn',
      message: 'error de Codex',
      willRetry: false,
      payload: { message: 'error de Codex', willRetry: false },
    })
  })

  test('valida provider, resume y aborto antes de iniciar transporte', async () => {
    const runtime = new CodexRuntime('/bin/false')
    const workspace = '/tmp'
    await expect(
      collect(
        runtime,
        options(workspace, { thread: { threadId: 'p', providerId: 'claude', modelId: null, nativeThreadId: null } }),
      ),
    ).rejects.toThrow(/no sirve el provider claude/)
    await expect(
      collect(
        runtime,
        options(workspace, {
          resume: 'legacy-thread',
          thread: { threadId: 'p', providerId: 'openai', modelId: null, nativeThreadId: 'authoritative-thread' },
        }),
      ),
    ).rejects.toThrow(/resume legacy diverge/)
    const controller = new AbortController()
    controller.abort()
    await expect(collect(runtime, options(workspace, { abort: controller.signal }))).rejects.toThrow(
      /abortado antes de iniciar/,
    )
  })

  // Una prueba por arranque: cada uno lanza un Node, que con el Mac cargado tarda segundos, y juntos agotaban un solo plazo.
  test.each([
    ['completed', { type: 'turn.completed' }],
    ['failed', { type: 'turn.failed', message: 'falló explícito' }],
    ['interrupted', { type: 'turn.interrupted' }],
    ['misterioso', { type: 'turn.failed', message: expect.stringContaining('misterioso') }],
  ])('emite el terminal del provider: %s', async (status, expected) => {
    const fake = await fakeCodex(
      `send({ method: 'turn/completed', params: { turn: { id: 'native-turn', status: '${status}', error: { message: 'falló explícito' } } } })`,
    )
    const signals = await collect(new CodexRuntime(fake.executable), options(fake.workspace))
    expect(signals.at(-1)).toMatchObject(expected)
  })

  test('valida el turnId del terminal del provider', async () => {
    const divergent = await fakeCodex(
      "send({ method: 'turn/completed', params: { turn: { id: 'otro-turn', status: 'completed' } } })",
    )
    await expect(collect(new CodexRuntime(divergent.executable), options(divergent.workspace))).rejects.toThrow(
      /terminal de Codex pertenece a otro turno/,
    )
  })

  test('reanuda por la identidad autoritativa y conserva el modelo efectivo', async () => {
    const fake = await fakeCodex("send({ method: 'turn/completed', params: { turn: { status: 'completed' } } })")
    const signals = await collect(
      new CodexRuntime(fake.executable),
      options(fake.workspace, {
        resume: 'saved-thread',
        thread: { threadId: 'portable', providerId: 'openai', modelId: 'requested', nativeThreadId: 'saved-thread' },
      }),
    )
    expect(signals[0]).toEqual({ type: 'thread.ready', nativeThreadId: 'saved-thread', modelId: 'gpt-resumed' })
    expect(signals[1]).toMatchObject({ type: 'turn.started', payload: { modelId: 'gpt-resumed' } })
  })

  test('representa aprobaciones encadenadas y falla cerrado ante una respuesta inválida', async () => {
    const fake = await fakeCodex(
      `send({ method: 'item/started', params: { item: {
        type: 'commandExecution', id: 'cmd-item', command: 'curl https://example.com', cwd: '/repo',
        commandActions: [{ type: 'read', path: 'README.md' }]
      } } })
      send({ id: 'cmd-request', method: 'item/commandExecution/requestApproval', params: {
        threadId: 'native-thread', turnId: 'native-turn', itemId: 'cmd-item',
        command: 'curl https://example.com', cwd: '/repo', reason: 'red',
        commandActions: [{ type: 'read', path: 'README.md' }],
        networkApprovalContext: { host: 'example.com' }
      } })`,
      `else if (message.id === 'cmd-request') {
        send({ method: 'item/fileChange/patchUpdated', params: {
          threadId: 'native-thread', turnId: 'native-turn', itemId: 'file-item', cwd: '/repo',
          changes: [{ path: 'src/a.ts', diff: '@@ cambio @@' }]
        } })
        send({ id: 'file-request', method: 'item/fileChange/requestApproval', params: {
          itemId: 'file-item', cwd: '/repo', reason: 'editar', paths: ['src/a.ts']
        } })
      } else if (message.id === 'file-request') {
        send({ id: 'permissions-request', method: 'item/permissions/requestApproval', params: {
          itemId: 'permissions-item', cwd: '/repo', reason: 'más acceso',
          permissions: { network: { domains: ['api.example.com'] }, fileSystem: { read: ['/tmp'], write: ['/repo'] } }
        } })
      } else if (message.id === 'permissions-request') {
        send({ id: 'question-request', method: 'item/tool/requestUserInput', params: {
          itemId: 'question-item', questions: [
            { id: 'named-question', question: '¿Modo?', header: 'Modo', options: [{ label: 'Seguro' }, 'Rápido'] },
            { question: '¿Secreto?', secret: true }
          ]
        } })
      } else if (message.id === 'question-request') {
        send({ method: 'turn/completed', params: { turn: { id: 'native-turn', status: 'completed' } } })
      }`,
    )
    const requests: Array<{ nombre: string; contexto: unknown; esPregunta: boolean }> = []
    let questions = 0
    const signals = await collect(
      new CodexRuntime(fake.executable),
      options(fake.workspace, {
        pedirAprobacion: async (request) => {
          requests.push({ nombre: request.nombre, contexto: request.contexto, esPregunta: request.esPregunta })
          if (request.nombre === 'Bash') return { permitir: true }
          if (request.nombre === 'Edit') return { permitir: false, razon: 'archivo denegado' }
          if (request.nombre === 'Permissions') return { permitir: false, razon: 'permisos denegados' }
          questions++
          return questions === 1
            ? { permitir: true, respuesta: 'Seguro', esRespuesta: true }
            : { permitir: true, respuesta: 'secreto que no debe emitirse' }
        },
      }),
    )

    expect(requests.map((request) => request.nombre)).toEqual([
      'Bash',
      'Edit',
      'Permissions',
      'AskUserQuestion',
      'AskUserQuestion',
    ])
    expect(requests[0]?.contexto).toMatchObject({ clasificacion: 'network-access', dominios: ['example.com'] })
    expect(requests[1]?.contexto).toMatchObject({ clasificacion: 'filesystem-write', rutas: ['src/a.ts'] })
    expect(requests[2]?.contexto).toMatchObject({ clasificacion: 'permission-escalation' })
    const approvals = signals.filter(
      (signal) => signal.type === 'approval.requested' || signal.type === 'approval.resolved',
    )
    expect(approvals.filter((signal) => signal.type === 'approval.requested')).toHaveLength(5)
    expect(
      approvals
        .filter((signal) => signal.type === 'approval.resolved')
        .map((signal) => ({ status: signal.status, decision: signal.payload.decision })),
    ).toEqual([
      { status: 'completed', decision: 'allowed' },
      { status: 'denied', decision: 'denied' },
      { status: 'denied', decision: 'denied' },
      { status: 'completed', decision: 'answered' },
      { status: 'failed', decision: 'invalid-response' },
    ])
    expect(JSON.stringify(signals)).not.toContain('secreto que no debe emitirse')
    expect(signals.at(-1)?.type).toBe('turn.completed')
  })

  test('rechaza requests del servidor inválidos o desconocidos sin inventar aprobación', async () => {
    const fake = await fakeCodex(
      `send({ id: 'invalid-questions', method: 'item/tool/requestUserInput', params: { questions: [] } })`,
      `else if (message.id === 'invalid-questions') {
        send({ id: 'unknown-request', method: 'future/capability', params: {} })
      } else if (message.id === 'unknown-request') {
        send({ method: 'turn/completed', params: { turn: { id: 'native-turn', status: 'completed' } } })
      }`,
    )
    const callback = { calls: 0 }
    const signals = await collect(
      new CodexRuntime(fake.executable),
      options(fake.workspace, {
        pedirAprobacion: async () => {
          callback.calls++
          return { permitir: false, razon: 'no debe llamarse' }
        },
      }),
    )
    expect(callback.calls).toBe(0)
    expect(signals.map((signal) => signal.type)).toEqual(['thread.ready', 'turn.started', 'turn.completed'])
  })
})
