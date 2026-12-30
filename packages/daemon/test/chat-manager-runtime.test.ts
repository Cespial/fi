import { execFile } from 'node:child_process'
import { access, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatEvent, ChatInfo, ExecutionProfile, RuntimeCapabilities, RuntimeProbe } from '@estacion/protocol'
import type { TurnoOpciones } from '../src/agent-adapter.js'
import { AgentHost } from '../src/agent-runtime.js'
import { ChatManager } from '../src/chat-manager.js'
import { ChatPurgeIncompleteError, ChatStore } from '../src/chat-store.js'
import { CodexRuntime } from '../src/codex-runtime.js'
import { WorktreeManager } from '../src/worktree-manager.js'

const exec = promisify(execFile)
const temporaryRoots: string[] = []

const capabilities: RuntimeCapabilities = {
  streaming: true,
  structuredTools: true,
  approvals: true,
  approvalScopes: ['once'],
  perToolApprovalGuaranteed: true,
  resume: true,
  fork: false,
  checkpoints: false,
  usage: true,
  cost: false,
  modelSwitch: false,
  subagents: false,
  nativeSandbox: true,
}

class RecordingRuntime {
  calls: TurnoOpciones[] = []
  probes: Array<ExecutionProfile | undefined> = []

  constructor(
    readonly runtimeId: string,
    private readonly sandbox = true,
    private readonly guaranteedApprovals = true,
  ) {}

  descriptor() {
    return {
      runtimeId: this.runtimeId,
      displayName: this.runtimeId,
      version: '1.0.0',
      providerIds: ['test'],
      models: [],
      capabilities: {
        ...capabilities,
        nativeSandbox: this.sandbox,
        perToolApprovalGuaranteed: this.guaranteedApprovals,
      },
    }
  }

  async probe(profile?: ExecutionProfile): Promise<RuntimeProbe> {
    this.probes.push(profile)
    return { runtimeId: this.runtimeId, available: true, version: '1.0.0', error: null }
  }

  async *startTurn(options: TurnoOpciones): AsyncIterable<ChatEvent> {
    this.calls.push(options)
    yield { t: 'sesion-agente', sessionId: `${this.runtimeId}-session` }
    yield { t: 'texto-final', texto: this.runtimeId }
  }
}

class BlockingRuntime extends RecordingRuntime {
  readonly started: Promise<void>
  #markStarted!: () => void
  #release!: () => void
  readonly released = new Promise<void>((resolve) => {
    this.#release = resolve
  })

  constructor(runtimeId: string) {
    super(runtimeId)
    this.started = new Promise<void>((resolve) => {
      this.#markStarted = resolve
    })
  }

  override async *startTurn(options: TurnoOpciones): AsyncIterable<ChatEvent> {
    this.calls.push(options)
    this.#markStarted()
    // Ignora deliberadamente AbortSignal hasta que la prueba lo libera: es el
    // adapter hostil que antes permitía a disposeAll cerrar SQLite demasiado pronto.
    await this.released
    yield { t: 'turno-completo', costoUsd: null }
  }

  release(): void {
    this.#release()
  }
}

class UnavailableRuntime extends RecordingRuntime {
  override async probe(profile?: ExecutionProfile): Promise<RuntimeProbe> {
    this.probes.push(profile)
    return { runtimeId: this.runtimeId, available: false, version: null, error: 'runtime ausente' }
  }
}

function host(...runtimes: RecordingRuntime[]): AgentHost {
  const result = new AgentHost()
  for (const runtime of runtimes) result.register(runtime)
  return result
}

async function gitRepository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'estacion-chat-manager-repo-'))
  temporaryRoots.push(root)
  await exec('git', ['init', '-q', root])
  await exec('git', ['-C', root, 'config', 'user.name', 'Estacion Test'])
  await exec('git', ['-C', root, 'config', 'user.email', 'test@estacion.invalid'])
  await writeFile(join(root, 'tracked.txt'), 'base\n')
  await writeFile(join(root, '.gitignore'), 'secret.env\n')
  await exec('git', ['-C', root, 'add', 'tracked.txt', '.gitignore'])
  await exec('git', ['-C', root, 'commit', '-qm', 'base'])
  return root
}

async function dataRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'estacion-chat-manager-data-'))
  temporaryRoots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('ChatManager runtime/worktree binding', () => {
  it('enumera/probea runtimes y valida un runtime solicitado', async () => {
    const data = await dataRoot()
    const firstRuntime = new RecordingRuntime('runtime-a')
    const secondRuntime = new RecordingRuntime('runtime-b')
    const manager = new ChatManager(new ChatStore(join(data, 'chats')), host(firstRuntime, secondRuntime), {})

    expect(manager.runtimes().map((runtime) => runtime.runtimeId)).toEqual(['runtime-a', 'runtime-b'])
    await expect(manager.probeRuntimes()).resolves.toHaveLength(2)
    await expect(manager.probeRuntimes('runtime-b', 'native-compat')).resolves.toEqual([
      expect.objectContaining({ runtimeId: 'runtime-b', available: true }),
    ])
    await expect(manager.probeRuntimes('desconocido')).rejects.toMatchObject({ code: 'UNKNOWN_RUNTIME' })
    expect(firstRuntime.probes).toEqual(['managed-safe'])
    expect(secondRuntime.probes).toEqual(['managed-safe', 'native-compat'])
    await manager.disposeAll()
  })

  it('no crea ni publica un chat cuando el probe del runtime falla', async () => {
    const data = await dataRoot()
    const runtime = new UnavailableRuntime('offline-runtime')
    const manager = new ChatManager(new ChatStore(join(data, 'chats')), host(runtime), {})

    await expect(
      manager.crear({
        cwd: data,
        prompt: 'no crear',
        runtimeId: runtime.runtimeId,
        profile: 'native-compat',
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE', message: 'runtime ausente' })
    await expect(manager.listar()).resolves.toEqual([])
    await manager.disposeAll()
  })

  it('managed-safe exige WorktreeManager incluso con un runtime certificado', async () => {
    const source = await gitRepository()
    const data = await dataRoot()
    const runtime = new RecordingRuntime('safe-runtime')
    const manager = new ChatManager(new ChatStore(join(data, 'chats')), host(runtime), {})

    await expect(
      manager.crear({
        cwd: source,
        prompt: 'aislar',
        runtimeId: runtime.runtimeId,
        profile: 'managed-safe',
      }),
    ).rejects.toMatchObject({ code: 'MANAGED_WORKTREE_REQUIRED' })
    await manager.disposeAll()
  })

  it('persiste runtime y perfil y revive con el mismo adapter y session id', async () => {
    const data = await dataRoot()
    const claude = new RecordingRuntime('claude-agent-sdk')
    const codex = new RecordingRuntime('codex-app-server')
    const agentHost = host(claude, codex)
    const store = new ChatStore(join(data, 'chats'))
    const first = new ChatManager(store, agentHost, {})

    const chat = await first.crear({
      cwd: data,
      prompt: 'usar Codex',
      runtimeId: codex.runtimeId,
      profile: 'native-compat',
    })
    await chat.enviar('primer turno')
    expect(chat.info()).toMatchObject({
      runtimeId: codex.runtimeId,
      profile: 'native-compat',
      sourceCwd: data,
      cwd: data,
      worktree: null,
    })
    expect(codex.calls).toHaveLength(1)
    expect(codex.probes).toEqual(['native-compat'])
    expect(claude.calls).toHaveLength(0)
    await first.disposeAll()

    const revivedManager = new ChatManager(store, agentHost, {})
    const revived = await revivedManager.obtener(chat.id)
    await revived?.enviar('segundo turno')
    expect(codex.calls).toHaveLength(2)
    expect(codex.calls[1]).toMatchObject({
      cwd: data,
      profile: 'native-compat',
      resume: 'codex-app-server-session',
    })
    expect(claude.calls).toHaveLength(0)
    await revivedManager.disposeAll()
  })

  it('managed-safe ejecuta en un worktree y no copia secretos ignored ni cambios locales', async () => {
    const source = await gitRepository()
    await writeFile(join(source, 'tracked.txt'), 'cambio local\n')
    await writeFile(join(source, 'secret.env'), 'API_TOKEN=ultrasecreto\n')
    const data = await dataRoot()
    const agentTemp = await realpath(await mkdtemp(join(data, 'agent-tmp-')))
    const runtime = new RecordingRuntime('claude-test')
    const manager = new ChatManager(
      new ChatStore(join(data, 'chats')),
      host(runtime),
      { ESTACION_AGENT_TMPDIR: agentTemp },
      new WorktreeManager(join(data, 'worktrees')),
    )

    const chat = await manager.crear({
      cwd: source,
      prompt: 'aislar cambios',
      runtimeId: runtime.runtimeId,
      profile: 'managed-safe',
    })
    await chat.enviar('revisa el proyecto')
    const info = chat.info()
    expect(info).toMatchObject({
      runtimeId: runtime.runtimeId,
      profile: 'managed-safe',
      sourceCwd: source,
      cwd: info.worktree?.path,
    })
    expect(info.worktree).not.toBeNull()
    await expect(readFile(join(info.cwd, 'tracked.txt'), 'utf8')).resolves.toBe('base\n')
    await expect(access(join(info.cwd, 'secret.env'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(runtime.calls[0]).toMatchObject({ cwd: info.cwd, profile: 'managed-safe' })
    await manager.disposeAll()
  })

  it('liga el consentimiento a la inspección y permite revisar el diff del worktree gestionado', async () => {
    const source = await gitRepository()
    await writeFile(join(source, 'tracked.txt'), 'cambio local consentido\n')
    await writeFile(join(source, 'secret.env'), 'NO_COPIAR=1\n')
    const data = await dataRoot()
    const runtime = new RecordingRuntime('safe-review-runtime')
    const manager = new ChatManager(
      new ChatStore(join(data, 'chats')),
      host(runtime),
      {},
      new WorktreeManager(join(data, 'worktrees')),
    )

    const inspection = await manager.inspectWorktreeSource(source)
    expect(inspection).toMatchObject({ trackedChanges: true, untrackedChanges: true })
    const chat = await manager.crear({
      cwd: source,
      prompt: 'review consentido',
      runtimeId: runtime.runtimeId,
      profile: 'managed-safe',
      trackedChangesConsent: {
        baseCommit: inspection.baseCommit,
        revision: inspection.trackedRevision!,
      },
    })
    expect(chat.info().worktree).toMatchObject({ includedTrackedChanges: true })
    await expect(readFile(join(chat.info().cwd, 'tracked.txt'), 'utf8')).resolves.toBe('cambio local consentido\n')
    await expect(access(join(chat.info().cwd, 'secret.env'))).rejects.toMatchObject({ code: 'ENOENT' })

    await writeFile(join(chat.info().cwd, 'tracked.txt'), 'cambio del agente\n')
    await expect(manager.worktreeDiff(chat.id)).resolves.toMatchObject({
      type: 'worktree-diff',
      id: chat.id,
      patch: expect.stringContaining('cambio del agente'),
    })
    await expect(manager.worktreeDiff('0000000000000000')).resolves.toBeUndefined()
    await manager.disposeAll()
  })

  it('falla cerrado al inspeccionar o revisar sin gestor/binding managed-safe', async () => {
    const data = await dataRoot()
    const runtime = new RecordingRuntime('native-review-runtime')
    const manager = new ChatManager(new ChatStore(join(data, 'chats')), host(runtime), {})
    await expect(manager.inspectWorktreeSource(data)).rejects.toMatchObject({ code: 'MANAGED_WORKTREE_REQUIRED' })
    await expect(manager.initializeWorktreeSource(data)).rejects.toMatchObject({ code: 'MANAGED_WORKTREE_REQUIRED' })
    const chat = await manager.crear({
      cwd: data,
      prompt: 'native',
      runtimeId: runtime.runtimeId,
      profile: 'native-compat',
    })
    await expect(manager.worktreeDiff(chat.id)).rejects.toMatchObject({ code: 'MANAGED_WORKTREE_REQUIRED' })
    await manager.disposeAll()
  })

  it('delega la inicialización explícita sin crear un commit implícito', async () => {
    const source = await realpath(await dataRoot())
    const runtime = new RecordingRuntime('source-init-runtime')
    const manager = new ChatManager(
      new ChatStore(join(source, 'chats-store')),
      host(runtime),
      {},
      new WorktreeManager(join(source, 'worktrees')),
    )

    await expect(manager.initializeWorktreeSource(source)).rejects.toMatchObject({
      code: 'WORKTREE_EMPTY_REPOSITORY',
    })
    expect((await stat(join(source, '.git'))).isDirectory()).toBe(true)
    await manager.disposeAll()
  })

  it('falla cerrado al revivir bindings managed-safe incompatibles con la configuración actual', async () => {
    const source = await gitRepository()
    const data = await dataRoot()
    const runtime = new RecordingRuntime('revived-safe-runtime')
    const store = new ChatStore(join(data, 'chats'))
    const persisted: ChatInfo = {
      id: 'abababababababab',
      runtimeId: runtime.runtimeId,
      profile: 'managed-safe',
      sourceCwd: source,
      cwd: join(data, 'worktrees', 'abababababababab'),
      worktree: {
        repositoryRoot: source,
        path: join(data, 'worktrees', 'abababababababab'),
        branch: 'estacion/abababababababab-revived',
        baseCommit: (await exec('/usr/bin/git', ['-C', source, 'rev-parse', 'HEAD'])).stdout.trim(),
        includedTrackedChanges: false,
      },
      titulo: 'revived',
      name: null,
      ultimoMensaje: '',
      estado: 'waiting',
      createdAt: 1,
      ultimaActividad: 1,
      sessionId: null,
    }
    await store.guardarInfo(persisted)
    const withoutManager = new ChatManager(store, host(runtime), {})

    await expect(withoutManager.worktreeDiff(persisted.id)).rejects.toMatchObject({
      code: 'MANAGED_WORKTREE_REQUIRED',
    })
    const revived = await withoutManager.obtener(persisted.id)
    await revived?.enviar('no ejecutar')
    await expect(revived?.transcript()).resolves.toEqual([
      { t: 'turno-usuario', texto: 'no ejecutar' },
      expect.objectContaining({ t: 'error', mensaje: expect.stringContaining('no tiene gestor') }),
    ])
    expect(runtime.calls).toHaveLength(0)
    await withoutManager.disposeAll()
  })

  it('falla cerrado antes del runtime si el binding Git fue alterado entre turnos', async () => {
    const source = await gitRepository()
    const data = await dataRoot()
    const runtime = new RecordingRuntime('claude-test')
    const manager = new ChatManager(
      new ChatStore(join(data, 'chats')),
      host(runtime),
      {},
      new WorktreeManager(join(data, 'worktrees')),
    )
    const chat = await manager.crear({
      cwd: source,
      prompt: 'binding fuerte',
      runtimeId: runtime.runtimeId,
      profile: 'managed-safe',
    })
    const binding = chat.info().worktree
    expect(binding).not.toBeNull()
    await exec('/usr/bin/git', ['-C', binding!.path, 'checkout', '--detach', '--quiet'])

    await chat.enviar('no debe llegar al runtime')

    expect(runtime.calls).toHaveLength(0)
    await expect(chat.transcript()).resolves.toEqual([
      { t: 'turno-usuario', texto: 'no debe llegar al runtime' },
      expect.objectContaining({
        t: 'error',
        mensaje: expect.stringContaining('cambió de rama'),
      }),
    ])
    await manager.disposeAll()
  })

  it('falla cerrado para runtime desconocido, sin sandbox o directorio no Git', async () => {
    const data = await dataRoot()
    const unsafe = new RecordingRuntime('unsafe-test', false)
    const bestEffort = new RecordingRuntime('best-effort-test', true, false)
    const safe = new RecordingRuntime('safe-test')
    const manager = new ChatManager(
      new ChatStore(join(data, 'chats')),
      host(unsafe, bestEffort, safe),
      {},
      new WorktreeManager(join(data, 'worktrees')),
    )
    const base = { cwd: data, prompt: 'x', profile: 'managed-safe' as const }

    await expect(manager.crear({ ...base, runtimeId: 'missing-runtime' })).rejects.toMatchObject({
      code: 'UNKNOWN_RUNTIME',
    })
    await expect(manager.crear({ ...base, runtimeId: unsafe.runtimeId })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    })
    await expect(manager.crear({ ...base, runtimeId: bestEffort.runtimeId })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    })
    await expect(manager.crear({ ...base, runtimeId: safe.runtimeId })).rejects.toMatchObject({
      code: 'NOT_A_GIT_REPOSITORY',
    })
    expect(await manager.listar()).toEqual([])
    expect(unsafe.calls).toHaveLength(0)
    expect(bestEffort.calls).toHaveLength(0)
    expect(safe.calls).toHaveLength(0)
    await manager.disposeAll()
  })

  it('bloquea Codex en managed-safe mientras sandbox y aprobaciones no estén certificados', async () => {
    const data = await dataRoot()
    const agentHost = new AgentHost()
    agentHost.register(new CodexRuntime('/bin/que-no-se-ejecuta'))
    const manager = new ChatManager(
      new ChatStore(join(data, 'chats')),
      agentHost,
      {},
      new WorktreeManager(join(data, 'worktrees')),
    )

    await expect(
      manager.crear({
        cwd: data,
        prompt: 'no ejecutar',
        runtimeId: 'codex-app-server',
        profile: 'managed-safe',
      }),
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('no tiene un sandbox certificado'),
    })
    await manager.disposeAll()
  })

  it('mantiene el tombstone y fataliza si SQLite no puede purgar el WAL', async () => {
    const data = await dataRoot()
    const runtime = new RecordingRuntime('claude-test')
    const store = new ChatStore(join(data, 'chats'))
    const onFatal = vi.fn()
    const manager = new ChatManager(store, host(runtime), {}, undefined, onFatal)
    const chat = await manager.crear({
      cwd: data,
      prompt: 'purge sensible',
      runtimeId: runtime.runtimeId,
      profile: 'native-compat',
    })
    const emissions: ChatInfo[][] = []
    manager.onChange((chats) => emissions.push(chats))
    await vi.waitFor(() => expect(emissions).toHaveLength(1))
    emissions.length = 0
    vi.spyOn(store, 'borrar').mockRejectedValueOnce(new ChatPurgeIncompleteError(chat.id))

    await expect(manager.borrar(chat.id)).rejects.toMatchObject({
      name: 'ChatPurgeIncompleteError',
      chatId: chat.id,
    })

    expect(onFatal).toHaveBeenCalledTimes(1)
    expect(emissions).toEqual([])
    await expect(manager.listar()).resolves.toEqual([])
    await expect(manager.obtener(chat.id)).resolves.toBeUndefined()
    await manager.disposeAll()
  })

  it('restaura visibilidad si ni siquiera pudo persistir la intención de borrado', async () => {
    const data = await dataRoot()
    const runtime = new RecordingRuntime('claude-test')
    const store = new ChatStore(join(data, 'chats'))
    const fatal = vi.fn()
    const manager = new ChatManager(store, host(runtime), {}, undefined, fatal)
    const chat = await manager.crear({
      cwd: data,
      prompt: 'conservar si marker falla',
      runtimeId: runtime.runtimeId,
      profile: 'native-compat',
    })
    const emissions: ChatInfo[][] = []
    manager.onChange((chats) => emissions.push(chats))
    await vi.waitFor(() => expect(emissions.length).toBeGreaterThan(0))
    emissions.length = 0
    vi.spyOn(store, 'marcarParaBorrar').mockRejectedValueOnce(new Error('disco lleno antes del marker'))

    await expect(manager.borrar(chat.id)).rejects.toThrow('disco lleno antes del marker')
    await vi.waitFor(() => expect(emissions.at(-1)?.map((item) => item.id)).toEqual([chat.id]))
    await expect(manager.obtener(chat.id)).resolves.toBe(chat)
    expect(fatal).not.toHaveBeenCalled()
    await manager.disposeAll()
  })

  it('deduplica revivals concurrentes y devuelve undefined para ids ausentes', async () => {
    const data = await dataRoot()
    const runtime = new RecordingRuntime('revival-runtime')
    const store = new ChatStore(join(data, 'chats'))
    const creator = new ChatManager(store, host(runtime), {})
    const created = await creator.crear({
      cwd: data,
      prompt: 'persistir',
      runtimeId: runtime.runtimeId,
      profile: 'native-compat',
    })
    const id = created.id
    await creator.disposeAll()

    const revived = new ChatManager(store, host(runtime), {})
    const [left, right, missing] = await Promise.all([
      revived.obtener(id),
      revived.obtener(id),
      revived.obtener('ffffffffffffffff'),
    ])
    expect(left).toBe(right)
    expect(left?.id).toBe(id)
    expect(missing).toBeUndefined()
    await revived.disposeAll()
  })

  it('reporta turnos activos, permite baja de listeners y cierra de forma idempotente', async () => {
    const data = await dataRoot()
    const runtime = new BlockingRuntime('lifecycle-runtime')
    const manager = new ChatManager(new ChatStore(join(data, 'chats')), host(runtime), {})
    const changes = vi.fn()
    const unsubscribe = manager.onChange(changes)
    unsubscribe()
    const chat = await manager.crear({
      cwd: data,
      prompt: 'bloquear',
      runtimeId: runtime.runtimeId,
      profile: 'native-compat',
    })
    expect(changes).not.toHaveBeenCalled()
    expect(manager.hasActiveTurns()).toBe(false)
    const turn = chat.enviar('espera')
    await runtime.started
    expect(manager.hasActiveTurns()).toBe(true)

    runtime.release()
    await turn
    expect(manager.hasActiveTurns()).toBe(false)
    await Promise.all([manager.disposeAll(), manager.disposeAll()])
    await expect(manager.listar()).rejects.toThrow('ChatManager está cerrando')
  })

  it('serializa el resumen y purge autoritativos de cuarentena huérfana con el lifecycle del manager', async () => {
    const data = await dataRoot()
    const store = new ChatStore(join(data, 'chats'))
    const manager = new ChatManager(store, host(new RecordingRuntime('quarantine-runtime')), {})
    await expect(manager.resumenCuarentenaLegacyHuerfana()).resolves.toEqual({ orphanRecords: 0, orphanBytes: 0 })

    const raw = Buffer.from('legacy-manager-secret')
    const db = new DatabaseSync(store.rutaBaseDatos())
    db.prepare(
      'INSERT INTO legacy_quarantine (chat_id, source, line, reason, raw, sha256) VALUES (NULL, ?, ?, ?, ?, ?)',
    ).run('index.jsonl', 7, 'rota', raw, 'a'.repeat(64))
    db.close()

    await expect(manager.resumenCuarentenaLegacyHuerfana()).resolves.toEqual({
      orphanRecords: 1,
      orphanBytes: raw.length,
    })
    await expect(manager.purgarCuarentenaLegacyHuerfana()).resolves.toEqual({ orphanRecords: 0, orphanBytes: 0 })
    await manager.disposeAll()
    await expect(manager.resumenCuarentenaLegacyHuerfana()).rejects.toThrow('ChatManager está cerrando')
  })

  it('aísla un listener defectuoso sin privar de cambios a las demás ventanas', async () => {
    const data = await dataRoot()
    const runtime = new RecordingRuntime('listener-isolation-runtime')
    const manager = new ChatManager(new ChatStore(join(data, 'chats')), host(runtime), {})
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const healthy = vi.fn()
    manager.onChange(() => {
      throw new Error('renderer destruido')
    })
    manager.onChange(healthy)

    const chat = await manager.crear({
      cwd: data,
      prompt: 'publicar',
      runtimeId: runtime.runtimeId,
      profile: 'native-compat',
    })

    await vi.waitFor(() => expect(healthy).toHaveBeenCalledWith([expect.objectContaining({ id: chat.id })]))
    expect(warning).toHaveBeenCalledWith('estacion: listener de chats falló')
    warning.mockRestore()
    await manager.disposeAll()
  })

  it('disposeAll espera un borrado en vuelo y no cierra SQLite antes del runtime', async () => {
    const data = await dataRoot()
    const runtime = new BlockingRuntime('blocking-test')
    const store = new ChatStore(join(data, 'chats'))
    const manager = new ChatManager(store, host(runtime), {})
    const chat = await manager.crear({
      cwd: data,
      prompt: 'turno bloqueado',
      runtimeId: runtime.runtimeId,
      profile: 'native-compat',
    })
    const turn = chat.enviar('espera')
    await runtime.started

    const deletion = manager.borrar(chat.id)
    await vi.waitFor(() => {
      const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
      const marker = db.prepare('SELECT value FROM meta WHERE key = ?').get(`pending-chat-purge:${chat.id}`)
      db.close()
      expect(marker).toBeDefined()
    })
    const disposing = manager.disposeAll()
    await expect(
      Promise.race([
        disposing.then(() => 'disposed'),
        new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 30)),
      ]),
    ).resolves.toBe('pending')

    runtime.release()
    await Promise.all([turn, deletion, disposing])
    const reopened = new ChatStore(join(data, 'chats'))
    await expect(reopened.listar()).resolves.toEqual([])
    await reopened.close()
  })
})
