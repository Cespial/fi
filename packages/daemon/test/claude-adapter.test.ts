import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { query } from '@anthropic-ai/claude-agent-sdk'
import type { ChatEvent } from '@estacion/protocol'
import { expect, test } from 'vitest'
import type { PeticionAprobacion } from '../src/agent-adapter.js'
import { ClaudeAdapter, opcionesDeQuery, traducir } from '../src/claude-adapter.js'

const MANAGED_ENV = {
  ESTACION_AGENT_CLAUDE_CONFIG_DIR: '/private/estacion/claude',
  ESTACION_AGENT_TMPDIR: '/private/estacion/tmp',
}

test('el system/init reporta el session_id que encadena los turnos', () => {
  expect(traducir({ type: 'system', subtype: 'init', session_id: 'uuid-1', cwd: '/p', tools: [] })).toEqual([
    { t: 'sesion-agente', sessionId: 'uuid-1' },
  ])
})

test('un delta de texto se vuelve texto-parcial', () => {
  const msg = {
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hola' } },
  }
  expect(traducir(msg)).toEqual([{ t: 'texto-parcial', delta: 'hola' }])
})

test('un delta de pensamiento se vuelve pensamiento', () => {
  const msg = {
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'mmm' } },
  }
  expect(traducir(msg)).toEqual([{ t: 'pensamiento', texto: 'mmm' }])
})

test('el mensaje del asistente aporta texto final y usos de herramienta', () => {
  const msg = {
    type: 'assistant',
    message: {
      content: [
        { type: 'text', text: 'Voy a leer el archivo' },
        { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: '/p/a.ts' } },
      ],
    },
  }
  expect(traducir(msg)).toEqual([
    { t: 'texto-final', texto: 'Voy a leer el archivo' },
    {
      t: 'uso-herramienta',
      id: 'tu_1',
      nombre: 'Read',
      resumen: '/p/a.ts',
      detalle: JSON.stringify({ file_path: '/p/a.ts' }, null, 2),
    },
  ])
})

test('un tool_result exitoso se vuelve resultado ok', () => {
  const msg = {
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'linea1\nlinea2' }] },
  }
  expect(traducir(msg)).toEqual([
    {
      t: 'resultado-herramienta',
      id: 'tu_1',
      estado: 'ok',
      razon: null,
      resumen: '2 líneas',
      detalle: 'linea1\nlinea2',
    },
  ])
})

test('un tool_result con is_error se vuelve resultado fallo', () => {
  const msg = {
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'tu_2', is_error: true, content: 'boom' }] },
  }
  expect(traducir(msg)).toEqual([
    { t: 'resultado-herramienta', id: 'tu_2', estado: 'fallo', razon: null, resumen: '1 línea', detalle: 'boom' },
  ])
})

test('un tool_result con contenido en bloques concatena su texto', () => {
  const msg = {
    type: 'user',
    message: {
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'tu_3',
          content: [
            { type: 'text', text: 'primera\n' },
            { type: 'text', text: 'segunda' },
          ],
        },
      ],
    },
  }
  expect(traducir(msg)).toEqual([
    {
      t: 'resultado-herramienta',
      id: 'tu_3',
      estado: 'ok',
      razon: null,
      resumen: '2 líneas',
      detalle: 'primera\nsegunda',
    },
  ])
})

test('los bloques sin texto del tool_result no rompen la traducción', () => {
  const msg = {
    type: 'user',
    message: {
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'tu_4',
          content: [
            { type: 'image', source: { data: 'xxx' } },
            { type: 'text', text: 'con imagen' },
          ],
        },
      ],
    },
  }
  const eventos = traducir(msg) as Array<{ detalle: string }>
  expect(eventos[0]!.detalle).toBe('con imagen')
})

test('el resultado exitoso cierra el turno con tokens y costo', () => {
  const msg = {
    type: 'result',
    subtype: 'success',
    total_cost_usd: 0.0123,
    usage: { input_tokens: 100, output_tokens: 50 },
  }
  expect(traducir(msg)).toEqual([
    { t: 'uso-tokens', totales: 150, ventana: 0 },
    { t: 'turno-completo', costoUsd: 0.0123 },
  ])
})

test('un resultado de error se vuelve error y conserva un único terminal', () => {
  const eventos = traducir({ type: 'result', subtype: 'error_during_execution', is_error: true })
  expect(eventos).toHaveLength(2)
  expect(eventos[0]).toMatchObject({ t: 'error' })
  expect(eventos[1]).toEqual({ t: 'turno-completo', costoUsd: null })
})

test('los mensajes que no aportan nada al transcript se ignoran', () => {
  expect(traducir({ type: 'status', status: 'thinking' })).toEqual([])
  expect(traducir({ type: 'stream_event', event: { type: 'message_start' } })).toEqual([])
  expect(traducir(null)).toEqual([])
  expect(traducir({ sin: 'tipo' })).toEqual([])
})

test('opcionesDeQuery fija el modo de permisos y encadena el resume', () => {
  const abort = new AbortController()
  const o = opcionesDeQuery({
    prompt: 'hola',
    cwd: '/p',
    resume: 'uuid-1',
    env: { ...MANAGED_ENV, A: 'b' },
    abort: abort.signal,
    pedirAprobacion: async () => ({ permitir: true }),
  })
  expect(o).toMatchObject({
    cwd: '/p',
    resume: 'uuid-1',
    permissionMode: 'default',
    includePartialMessages: true,
    settingSources: [],
    tools: ['Bash', 'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'AskUserQuestion'],
    allowedTools: [],
    maxBudgetUsd: 5,
    mcpServers: {},
    strictMcpConfig: true,
    plugins: [],
    skills: [],
    maxTurns: 100,
    sandbox: { enabled: true, failIfUnavailable: true },
    settings: { autoMemoryEnabled: false, autoDreamEnabled: false },
    managedSettings: {
      disableSideloadFlags: true,
      permissions: { defaultMode: 'default', disableBypassPermissionsMode: 'disable' },
    },
  })
  expect(o.tools).not.toEqual(expect.arrayContaining(['Agent', 'Task', 'Skill', 'WebSearch', 'WebFetch']))
  expect((o.env as Record<string, string>).A).toBeUndefined()
})

test('managed-safe falla cerrado sin un directorio privado de Claude', () => {
  const abort = new AbortController()
  expect(() =>
    opcionesDeQuery({
      prompt: 'hola',
      cwd: '/p',
      resume: null,
      env: {},
      abort: abort.signal,
      pedirAprobacion: async () => ({ permitir: true }),
    }),
  ).toThrow(/CLAUDE_CONFIG_DIR privado/)
})

test('managed-safe falla cerrado sin TMPDIR privado aunque exista config', () => {
  expect(() =>
    opcionesDeQuery({
      prompt: 'hola',
      cwd: '/p',
      resume: null,
      env: { ESTACION_AGENT_CLAUDE_CONFIG_DIR: '/private/config' },
      abort: new AbortController().signal,
      pedirAprobacion: async () => ({ permitir: true }),
    }),
  ).toThrow(/TMPDIR privado/)
})

test('el hook obligatorio niega eventos inesperados antes de evaluar herramientas', async () => {
  const options = opcionesDeQuery({
    prompt: 'hola',
    cwd: '/p',
    resume: null,
    env: MANAGED_ENV,
    abort: new AbortController().signal,
    pedirAprobacion: async () => ({ permitir: true }),
  })
  const hook = options.hooks?.PreToolUse?.[0]?.hooks[0]
  expect(hook).toBeDefined()
  await expect(hook!({ hook_event_name: 'PostToolUse' } as never, 'tool', {} as never)).resolves.toEqual({
    continue: false,
    stopReason: 'evento de hook inesperado',
  })
})

test('el hook obligatorio deniega si no puede evaluar la ruta', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'estacion-hook-error-'))
  await writeFile(join(cwd, 'archivo'), 'x')
  const options = opcionesDeQuery({
    prompt: 'hola',
    cwd,
    resume: null,
    env: MANAGED_ENV,
    abort: new AbortController().signal,
    pedirAprobacion: async () => ({ permitir: true }),
  })
  const hook = options.hooks?.PreToolUse?.[0]?.hooks[0]
  await expect(
    hook!(
      { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'archivo/hijo' }, cwd } as never,
      'tool',
      {} as never,
    ),
  ).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
})

test('sin resume previo la opción va ausente, nunca en null', () => {
  const abort = new AbortController()
  const o = opcionesDeQuery({
    prompt: 'hola',
    cwd: '/p',
    resume: null,
    env: MANAGED_ENV,
    abort: abort.signal,
    pedirAprobacion: async () => ({ permitir: true }),
  })
  expect('resume' in o).toBe(false)
})

test('managed-safe no hereda secretos ni el entorno arbitrario del usuario', () => {
  process.env.ESTACION_PRUEBA_ENTORNO = 'heredado'
  process.env.AWS_SECRET_ACCESS_KEY = 'secreto'
  try {
    const abort = new AbortController()
    const o = opcionesDeQuery({
      prompt: 'x',
      cwd: '/p',
      resume: null,
      env: {
        ...MANAGED_ENV,
        ESTACION_AGENT_ANTHROPIC_API_KEY: 'test-api-key',
        ESTACION_AGENT_OPENAI_API_KEY: 'cross-provider-secret',
        ZDOTDIR: '/shim',
      },
      abort: abort.signal,
      pedirAprobacion: async () => ({ permitir: true }),
    })
    const env = o.env as Record<string, string>
    expect(env.ESTACION_PRUEBA_ENTORNO).toBeUndefined()
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
    expect(env.ZDOTDIR).toBeUndefined()
    expect(env.ESTACION_AGENT_CLAUDE_CONFIG_DIR).toBeUndefined()
    expect(env.CLAUDE_CONFIG_DIR).toBe(MANAGED_ENV.ESTACION_AGENT_CLAUDE_CONFIG_DIR)
    expect(env.TMPDIR).toBe(MANAGED_ENV.ESTACION_AGENT_TMPDIR)
    expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe('')
    expect(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1')
    expect(env.ANTHROPIC_API_KEY).toBe('test-api-key')
    expect(env.ESTACION_AGENT_ANTHROPIC_API_KEY).toBeUndefined()
    expect(env.ESTACION_AGENT_OPENAI_API_KEY).toBeUndefined()
    expect(Object.values(env)).not.toContain('cross-provider-secret')
    expect(env.ESTACION_AGENT_TMPDIR).toBeUndefined()
  } finally {
    delete process.env.ESTACION_PRUEBA_ENTORNO
    delete process.env.AWS_SECRET_ACCESS_KEY
  }
})

test('native-compat carga fuentes nativas y hereda el entorno por opt-in', () => {
  process.env.ESTACION_PRUEBA_ENTORNO = 'heredado'
  try {
    const abort = new AbortController()
    const o = opcionesDeQuery({
      prompt: 'x',
      cwd: '/p',
      resume: null,
      env: { CUSTOM_EXPLICIT: 'yes' },
      profile: 'native-compat',
      abort: abort.signal,
      pedirAprobacion: async () => ({ permitir: true }),
    })
    expect(o.settingSources).toEqual(['user', 'project', 'local'])
    expect(o.env as Record<string, string>).toMatchObject({
      ESTACION_PRUEBA_ENTORNO: 'heredado',
      CUSTOM_EXPLICIT: 'yes',
    })
    expect(o.sandbox).toBeUndefined()
  } finally {
    delete process.env.ESTACION_PRUEBA_ENTORNO
  }
})

test('ELECTRON_RUN_AS_NODE no se contagia al agente', () => {
  process.env.ELECTRON_RUN_AS_NODE = '1'
  try {
    const abort = new AbortController()
    const o = opcionesDeQuery({
      prompt: 'x',
      cwd: '/p',
      resume: null,
      env: MANAGED_ENV,
      abort: abort.signal,
      pedirAprobacion: async () => ({ permitir: true }),
    })
    expect((o.env as Record<string, string>).ELECTRON_RUN_AS_NODE).toBeUndefined()
  } finally {
    delete process.env.ELECTRON_RUN_AS_NODE
  }
})

test('ejecutarTurno recorre el SDK oficial, pide aprobación y traduce su stream', async () => {
  type QueryOptions = NonNullable<Parameters<typeof query>[0]['options']>
  type CanUseTool = NonNullable<QueryOptions['canUseTool']>
  let toolDecision: Awaited<ReturnType<CanUseTool>> | undefined
  const fakeQuery = ((input: Parameters<typeof query>[0]) => ({
    async *[Symbol.asyncIterator]() {
      const canUseTool = input.options?.canUseTool
      if (!canUseTool) throw new Error('canUseTool ausente')
      toolDecision = await canUseTool('Bash', { command: 'npm test' }, {
        toolUseID: 'tool-1',
        title: 'npm test',
        description: 'pruebas',
      } as Parameters<CanUseTool>[2])
      yield { type: 'system', subtype: 'init', session_id: 'session-sdk' }
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'listo' }] } }
      yield { type: 'result', subtype: 'success', usage: { input_tokens: 3, output_tokens: 2 } }
    },
  })) as unknown as typeof query
  const approvals: PeticionAprobacion[] = []
  const adapter = new ClaudeAdapter(fakeQuery)
  const events: ChatEvent[] = []

  for await (const event of adapter.ejecutarTurno({
    prompt: 'prueba',
    cwd: '/workspace',
    resume: null,
    env: MANAGED_ENV,
    abort: new AbortController().signal,
    profile: 'managed-safe',
    pedirAprobacion: async (request) => {
      approvals.push(request)
      return { permitir: true }
    },
  }))
    events.push(event)

  expect(approvals).toHaveLength(1)
  expect(approvals[0]).toMatchObject({
    detalle: JSON.stringify({ command: 'npm test' }, null, 2),
    contexto: {
      clasificacion: 'command-execution',
      herramienta: 'Bash',
      cwd: '/workspace',
      comando: 'npm test',
      diff: null,
      rutas: null,
      dominios: null,
      cambiosEntorno: null,
      reglaAplicada: 'Estación managed-safe: aprobación explícita por invocación',
    },
  })
  expect(toolDecision).toMatchObject({ behavior: 'allow' })
  expect(events).toContainEqual({ t: 'sesion-agente', sessionId: 'session-sdk' })
  expect(events).toContainEqual({ t: 'texto-final', texto: 'listo' })
  expect(events.filter((event) => event.t === 'turno-completo')).toHaveLength(1)
})

test('deriva rutas, diff, dominios, entorno y la regla real sin conservar valores de variables', async () => {
  type QueryOptions = NonNullable<Parameters<typeof query>[0]['options']>
  type CanUseTool = NonNullable<QueryOptions['canUseTool']>
  const fakeQuery = ((input: Parameters<typeof query>[0]) => ({
    async *[Symbol.asyncIterator]() {
      const decide = input.options?.canUseTool
      if (!decide) throw new Error('canUseTool ausente')
      await decide(
        'Edit',
        {
          file_path: '/workspace/src/app.ts',
          patch: '@@ -1 +1 @@',
          env: { API_TOKEN: 'valor-que-no-debe-entrar', NODE_ENV: 'test' },
          unset_env: ['OLD_TOKEN'],
        },
        {
          toolUseID: 'edit-context',
          matchedAskRule: { source: 'project', toolName: 'Edit', ruleContent: 'src/**' },
        } as Parameters<CanUseTool>[2],
      )
      await decide('WebFetch', { url: 'https://api.example.test/v1' }, { toolUseID: 'web-context' } as never)
      yield* []
    },
  })) as unknown as typeof query
  const approvals: PeticionAprobacion[] = []

  for await (const _event of new ClaudeAdapter(fakeQuery).ejecutarTurno({
    prompt: 'contexto',
    cwd: '/workspace',
    resume: null,
    env: {},
    profile: 'native-compat',
    abort: new AbortController().signal,
    pedirAprobacion: async (request) => {
      approvals.push(request)
      return { permitir: false, razon: 'fixture' }
    },
  })) {
    // consumir
  }

  expect(approvals.map((approval) => approval.contexto)).toEqual([
    {
      clasificacion: 'filesystem-write',
      herramienta: 'Edit',
      cwd: '/workspace',
      comando: null,
      diff: '@@ -1 +1 @@',
      rutas: ['/workspace/src/app.ts'],
      dominios: null,
      cambiosEntorno: [
        { nombre: 'API_TOKEN', accion: 'set' },
        { nombre: 'NODE_ENV', accion: 'set' },
        { nombre: 'OLD_TOKEN', accion: 'unset' },
      ],
      reglaAplicada: 'project: Edit (src/**)',
    },
    {
      clasificacion: 'network-access',
      herramienta: 'WebFetch',
      cwd: '/workspace',
      comando: null,
      diff: null,
      rutas: null,
      dominios: ['api.example.test'],
      cambiosEntorno: null,
      reglaAplicada: null,
    },
  ])
  expect(JSON.stringify(approvals.map((approval) => approval.contexto))).not.toContain('valor-que-no-debe-entrar')
})

test('ejecutarTurno propaga abort al AbortController interno del SDK', async () => {
  let sdkAbort: AbortSignal | undefined
  const fakeQuery = ((input: Parameters<typeof query>[0]) => ({
    async *[Symbol.asyncIterator]() {
      sdkAbort = input.options?.abortController?.signal
      if (!sdkAbort) throw new Error('abortController ausente')
      if (!sdkAbort.aborted) {
        await new Promise<void>((resolve) => sdkAbort?.addEventListener('abort', () => resolve(), { once: true }))
      }
      yield* []
    },
  })) as unknown as typeof query
  const abort = new AbortController()
  const flow = new ClaudeAdapter(fakeQuery).ejecutarTurno({
    prompt: 'largo',
    cwd: '/workspace',
    resume: null,
    env: MANAGED_ENV,
    abort: abort.signal,
    pedirAprobacion: async () => ({ permitir: false, razon: 'no' }),
  })
  const iterator = flow[Symbol.asyncIterator]()
  const pending = iterator.next()
  await expect.poll(() => sdkAbort).toBeDefined()
  abort.abort()
  await expect(pending).resolves.toMatchObject({ done: true })
  expect(sdkAbort?.aborted).toBe(true)
})

test('ejecutarTurno conserva una señal ya abortada al crear el SDK', async () => {
  let sdkAborted = false
  const fakeQuery = ((input: Parameters<typeof query>[0]) => ({
    async *[Symbol.asyncIterator]() {
      sdkAborted = input.options?.abortController?.signal.aborted === true
      yield* []
    },
  })) as unknown as typeof query
  const abort = new AbortController()
  abort.abort()

  for await (const _event of new ClaudeAdapter(fakeQuery).ejecutarTurno({
    prompt: 'cancelado',
    cwd: '/workspace',
    resume: null,
    env: MANAGED_ENV,
    abort: abort.signal,
    pedirAprobacion: async () => ({ permitir: false, razon: 'no' }),
  })) {
    // consumir
  }
  expect(sdkAborted).toBe(true)
})

test('AskUserQuestion valida forma, respuestas y no convierte denegaciones en permisos', async () => {
  type QueryOptions = NonNullable<Parameters<typeof query>[0]['options']>
  type CanUseTool = NonNullable<QueryOptions['canUseTool']>
  const decisions: Array<Awaited<ReturnType<CanUseTool>>> = []
  const fakeQuery = ((input: Parameters<typeof query>[0]) => ({
    async *[Symbol.asyncIterator]() {
      const decide = input.options?.canUseTool
      if (!decide) throw new Error('canUseTool ausente')
      decisions.push(await decide('AskUserQuestion', {}, {} as never))
      decisions.push(
        await decide('AskUserQuestion', { questions: [{ question: '   ' }] }, { toolUseID: 'q-blank' } as never),
      )
      decisions.push(
        await decide(
          'AskUserQuestion',
          { questions: [{ question: '¿Continuar?', header: 'Decisión', options: [{ label: 'Sí' }, { label: '' }] }] },
          { toolUseID: 'q-1' } as never,
        ),
      )
      yield* []
    },
  })) as unknown as typeof query

  for await (const _event of new ClaudeAdapter(fakeQuery).ejecutarTurno({
    prompt: 'pregunta',
    cwd: '/workspace',
    resume: null,
    env: MANAGED_ENV,
    abort: new AbortController().signal,
    pedirAprobacion: async () => ({ permitir: false, razon: 'usuario canceló' }),
  })) {
    // consumir
  }

  expect(decisions).toEqual([
    { behavior: 'deny', message: 'AskUserQuestion emitió preguntas inválidas' },
    { behavior: 'deny', message: 'AskUserQuestion no incluyó el texto' },
    { behavior: 'deny', message: 'usuario canceló' },
  ])
})

test('AskUserQuestion agrega respuestas válidas y rechaza respuestas en aprobaciones ordinarias', async () => {
  type QueryOptions = NonNullable<Parameters<typeof query>[0]['options']>
  type CanUseTool = NonNullable<QueryOptions['canUseTool']>
  const decisions: Array<Awaited<ReturnType<CanUseTool>>> = []
  const fakeQuery = ((input: Parameters<typeof query>[0]) => ({
    async *[Symbol.asyncIterator]() {
      const decide = input.options?.canUseTool
      if (!decide) throw new Error('canUseTool ausente')
      decisions.push(
        await decide('AskUserQuestion', { questions: [{ question: 'Modelo', options: [{ label: 'Sonnet' }] }] }, {
          toolUseID: 'q-2',
        } as never),
      )
      decisions.push(await decide('Write', { file_path: '/workspace/a' }, { toolUseID: 'write-1' } as never))
      yield* []
    },
  })) as unknown as typeof query
  let calls = 0

  for await (const _event of new ClaudeAdapter(fakeQuery).ejecutarTurno({
    prompt: 'pregunta',
    cwd: '/workspace',
    resume: null,
    env: MANAGED_ENV,
    abort: new AbortController().signal,
    pedirAprobacion: async () => {
      calls += 1
      return calls === 1
        ? { permitir: true, esRespuesta: true, respuesta: 'Sonnet' }
        : { permitir: true, esRespuesta: true, respuesta: 'dato inesperado' }
    },
  })) {
    // consumir
  }

  expect(decisions[0]).toMatchObject({ behavior: 'allow', updatedInput: { answers: { Modelo: 'Sonnet' } } })
  expect(decisions[1]).toEqual({ behavior: 'deny', message: 'respuesta inesperada para una aprobación' })
})

test('traducción tolera payloads parciales y resume comandos, patrones y descripciones', () => {
  expect(traducir({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'otro' } } })).toEqual(
    [],
  )
  expect(
    traducir({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: '' },
          { type: 'tool_use', id: 1, name: 'Bash', input: { command: 'pwd' } },
          { type: 'tool_use', id: 2, name: 'Grep', input: { pattern: 'token' } },
          { type: 'tool_use', id: 3, name: 'Task', input: { description: 'revisar' } },
          { type: 'tool_use', id: 4, name: 'Unknown', input: null },
        ],
      },
    }).map((event) => (event.t === 'uso-herramienta' ? event.resumen : '')),
  ).toEqual(['pwd', 'token', 'revisar', 'Unknown'])
  expect(
    traducir({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 5, content: { ok: true } }] } }),
  ).toEqual([
    {
      t: 'resultado-herramienta',
      id: '5',
      estado: 'ok',
      razon: null,
      resumen: '1 línea',
      detalle: '{"ok":true}',
    },
  ])
  expect(traducir({ type: 'result', subtype: 'success' })).toEqual([
    { t: 'uso-tokens', totales: 0, ventana: 0 },
    { t: 'turno-completo', costoUsd: null },
  ])
})
