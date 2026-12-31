import { lstat, mkdtemp, realpath, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DaemonInstanceLockedError, readDaemonBuild } from '@estacion/protocol'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  bootstrapDaemon,
  preparePrivateDirectory,
  resolveDaemonConfiguration,
  type DaemonConfiguration,
  type DaemonDependencies,
  type DaemonProcessHandlers,
  type DaemonResources,
} from '../src/main.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

function harness() {
  const events: string[] = []
  const logs: string[] = []
  const errors: string[] = []
  const lost = deferred<Error>()
  let now = 1_000
  let handlers: DaemonProcessHandlers | undefined
  let runtimeFatal: ((error: Error) => void) | undefined

  const listen = vi.fn(async () => {
    events.push('listen')
  })
  const close = vi.fn(async () => {
    events.push('server.close')
  })
  const hasClients = vi.fn(() => false)
  const disposeSessions = vi.fn(() => {
    events.push('manager.dispose')
  })
  const hasLiveSessions = vi.fn(() => false)
  const disposeChats = vi.fn(async () => {
    events.push('chats.dispose')
  })
  const hasActiveTurns = vi.fn(() => false)
  const disposeRuntimes = vi.fn(async () => {
    events.push('agentHost.dispose')
  })
  const resources: DaemonResources = {
    server: { listen, close, hasClients },
    manager: { disposeAll: disposeSessions, hasLiveSessions },
    chats: { disposeAll: disposeChats, hasActiveTurns },
    agentHost: { dispose: disposeRuntimes },
  }
  const releaseLock = vi.fn(async () => {
    events.push('lock.release')
  })
  const exit = vi.fn<(code: number) => void>()
  const removeHandlers = vi.fn()
  const createResources = vi.fn(
    (_configuration: DaemonConfiguration, _zshEnvironment: Record<string, string>, onFatal: (error: Error) => void) => {
      runtimeFatal = onFatal
      return resources
    },
  )
  const dependencies: Partial<DaemonDependencies> = {
    environment: {
      ESTACION_USER_DATA_DIR: '/private/estacion',
      CLAUDE_CONFIG_DIR: '/private/claude',
      CLAUDE_SECURESTORAGE_CONFIG_DIR: '/private/keychain',
      CODEX_HOME: '/private/codex-home',
      ESTACION_CODEX_EXECUTABLE: '/private/bin/codex',
      SHELL: '/bin/custom-zsh',
      ANTHROPIC_API_KEY: 'anthropic-secret',
      OPENAI_BASE_URL: 'https://models.example.test',
    },
    home: '/private/home',
    socketPath: () => '/private/estacion/daemon-v3.sock',
    acquireLock: async () => ({ lost: lost.promise, release: releaseLock }),
    isSocketLive: async () => false,
    preparePrivateDirectory: vi.fn(async (path: string) => path),
    prepareZshEnvironment: vi.fn(async () => ({ ZDOTDIR: '/private/zdot' })),
    createResources,
    setUmask: vi.fn(),
    now: () => now,
    exit,
    log: (message) => logs.push(message),
    logError: (message) => errors.push(message),
    installProcessHandlers: (installed) => {
      handlers = installed
      return removeHandlers
    },
  }
  return {
    dependencies,
    resources,
    events,
    logs,
    errors,
    lost,
    listen,
    close,
    hasClients,
    hasLiveSessions,
    hasActiveTurns,
    disposeSessions,
    disposeChats,
    disposeRuntimes,
    releaseLock,
    exit,
    removeHandlers,
    createResources,
    getHandlers: () => handlers,
    getRuntimeFatal: () => runtimeFatal,
    setNow: (value: number) => {
      now = value
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('configuración privada', () => {
  test('separa rutas nativas, rutas gestionadas y secretos reenviados explícitamente', () => {
    const configuration = resolveDaemonConfiguration(
      {
        ESTACION_USER_DATA_DIR: '/data',
        CLAUDE_CONFIG_DIR: '/auth/claude',
        CLAUDE_SECURESTORAGE_CONFIG_DIR: '/auth/keychain',
        CODEX_HOME: '/auth/codex',
        ESTACION_CODEX_EXECUTABLE: '/runtime/codex',
        SHELL: '/bin/zsh-custom',
        ANTHROPIC_AUTH_TOKEN: 'claude-token',
        OPENAI_API_KEY: 'openai-token',
      },
      '/home/test',
      '/data/daemon-v3.sock',
    )

    expect(configuration).toMatchObject({
      path: '/data/daemon-v3.sock',
      home: '/home/test',
      dataDir: '/data',
      claudeConfigSource: '/auth/claude',
      claudeManagedConfig: '/data/runtimes/claude',
      managedAgentTemp: '/data/runtimes/tmp',
      codexHome: '/auth/codex',
      codexExecutable: '/runtime/codex',
      shell: '/bin/zsh-custom',
    })
    expect(configuration.agentEnvironment).toEqual({
      ESTACION_AGENT_CLAUDE_CONFIG_DIR: '/data/runtimes/claude',
      ESTACION_AGENT_TMPDIR: '/data/runtimes/tmp',
      ESTACION_AGENT_CLAUDE_SECURESTORAGE_CONFIG_DIR: '/auth/keychain',
      ESTACION_AGENT_ANTHROPIC_AUTH_TOKEN: 'claude-token',
      ESTACION_AGENT_OPENAI_API_KEY: 'openai-token',
    })

    expect(resolveDaemonConfiguration({}, '/home/test', '/socket')).toMatchObject({
      home: '/home/test',
      dataDir: '/home/test/.termd',
      claudeConfigSource: '/home/test/.claude',
      codexHome: '/home/test/.codex',
      codexExecutable: 'codex',
      shell: '/bin/zsh',
      agentEnvironment: { ESTACION_AGENT_CLAUDE_SECURESTORAGE_CONFIG_DIR: '' },
    })
    expect(
      resolveDaemonConfiguration({ CLAUDE_CONFIG_DIR: '/native/claude' }, '/home/test', '/socket')
        .claudeSecureStorageConfig,
    ).toBe('/native/claude')
  })

  test('crea el directorio de runtime 0700 y rechaza un enlace simbólico', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'estacion-main-private-')))
    const directory = join(root, 'runtime')
    await expect(preparePrivateDirectory(directory)).resolves.toBe(directory)
    expect((await lstat(directory)).mode & 0o777).toBe(0o700)

    const link = join(root, 'runtime-link')
    await symlink(directory, link)
    await expect(preparePrivateDirectory(link)).rejects.toThrow('inseguro')

    const parentLink = join(root, 'parent-link')
    await symlink(root, parentLink)
    await expect(preparePrivateDirectory(join(parentLink, 'nested'))).rejects.toThrow('no canónico')
  })
})

test('arranca, instala handlers y cierra una sola vez en orden aunque se eleve el código', async () => {
  vi.useFakeTimers()
  const state = harness()
  const controller = await bootstrapDaemon({ dependencies: state.dependencies })
  expect(controller?.path).toBe('/private/estacion/daemon-v3.sock')
  expect(state.dependencies.setUmask).toHaveBeenCalledWith(0o077)
  expect(state.listen).toHaveBeenCalledWith('/private/estacion/daemon-v3.sock')
  expect(state.createResources).toHaveBeenCalledWith(
    expect.objectContaining({
      claudeManagedConfig: '/private/estacion/runtimes/claude',
      codexHome: '/private/codex-home',
      codexExecutable: '/private/bin/codex',
      agentEnvironment: expect.objectContaining({
        ESTACION_AGENT_ANTHROPIC_API_KEY: 'anthropic-secret',
        ESTACION_AGENT_OPENAI_BASE_URL: 'https://models.example.test',
      }),
    }),
    { ZDOTDIR: '/private/zdot' },
    expect.any(Function),
  )
  expect(state.logs).toEqual(['termd escuchando en /private/estacion/daemon-v3.sock'])

  const first = controller!.shutdown(0)
  const second = controller!.shutdown(1)
  expect(second).toBe(first)
  await first

  expect(state.events).toEqual([
    'listen',
    'server.close',
    'manager.dispose',
    'chats.dispose',
    'agentHost.dispose',
    'lock.release',
  ])
  expect(state.exit).toHaveBeenCalledTimes(1)
  expect(state.exit).toHaveBeenCalledWith(1)
  expect(state.removeHandlers).toHaveBeenCalledOnce()
})

test('un fatal del runtime se redacta y reutiliza el cierre idempotente', async () => {
  vi.useFakeTimers()
  const state = harness()
  const controller = await bootstrapDaemon({ dependencies: state.dependencies })
  state.getRuntimeFatal()!(new Error('api_key=supersecreto'))
  state.getHandlers()!.uncaughtException(new Error('segundo fatal'))
  state.getHandlers()!.unhandledRejection('fatal como string')
  await controller!.shutdown()

  expect(state.errors).toHaveLength(3)
  expect(state.errors[0]).toContain('unhandledRejection')
  expect(state.errors[0]).toContain('REDACTADO POR ESTACIÓN')
  expect(state.errors[0]).not.toContain('supersecreto')
  expect(state.errors[1]).toContain('uncaughtException')
  expect(state.exit).toHaveBeenCalledOnce()
  expect(state.exit).toHaveBeenCalledWith(1)
})

test('procesa ambas señales y el lock perdido sin duplicar cleanup', async () => {
  vi.useFakeTimers()
  const state = harness()
  const controller = await bootstrapDaemon({ dependencies: state.dependencies })
  state.getHandlers()!.sigint()
  state.getHandlers()!.sigterm()
  state.lost.resolve(new Error('lock perdido durante shutdown'))
  await controller!.shutdown()

  expect(state.close).toHaveBeenCalledOnce()
  expect(state.errors).toEqual([])
  expect(state.exit).toHaveBeenCalledWith(0)
})

test('perder el lock en ejecución inicia un fatal', async () => {
  vi.useFakeTimers()
  const state = harness()
  const controller = await bootstrapDaemon({ dependencies: state.dependencies })
  state.lost.resolve(new Error('helper de lock terminó'))
  await vi.waitFor(() => expect(state.errors.at(-1)).toContain('uncaughtException'))
  await controller!.shutdown()
  expect(state.exit).toHaveBeenCalledWith(1)
})

test('el watchdog fuerza código no cero si un recurso bloquea el cierre', async () => {
  vi.useFakeTimers()
  const state = harness()
  let releaseClose!: () => void
  state.close.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        releaseClose = resolve
      }),
  )
  const controller = await bootstrapDaemon({
    dependencies: state.dependencies,
    timings: { shutdownDeadlineMs: 25 },
  })
  const closing = controller!.shutdown(0)
  await Promise.resolve()
  await vi.advanceTimersByTimeAsync(25)

  expect(state.exit).toHaveBeenCalledWith(1)
  expect(state.errors.at(-1)).toContain('shutdown-timeout')
  releaseClose()
  await closing
  expect(state.exit).toHaveBeenCalledOnce()
})

test('un error de cleanup no impide liberar los demás recursos', async () => {
  vi.useFakeTimers()
  const state = harness()
  state.close.mockRejectedValueOnce(new Error('api_key=secreto-en-close'))
  state.disposeChats.mockRejectedValueOnce('falló chat')
  const controller = await bootstrapDaemon({ dependencies: state.dependencies })
  await controller!.shutdown(0)

  expect(state.disposeSessions).toHaveBeenCalledOnce()
  expect(state.disposeRuntimes).toHaveBeenCalledOnce()
  expect(state.releaseLock).toHaveBeenCalledOnce()
  expect(state.exit).toHaveBeenCalledWith(1)
  expect(state.errors).toHaveLength(2)
  expect(state.errors[0]).toContain('shutdown-cleanup-error')
  expect(state.errors[0]).toContain('REDACTADO POR ESTACIÓN')
  expect(state.errors[0]).not.toContain('secreto-en-close')
})

test('el timeout de inactividad ignora actividad y cierra al quedar realmente ocioso', async () => {
  vi.useFakeTimers()
  const state = harness()
  state.hasClients.mockReturnValue(true)
  const controller = await bootstrapDaemon({
    dependencies: state.dependencies,
    timings: { idleCheckMs: 10, idleTimeoutMs: 50 },
  })

  state.setNow(1_020)
  await vi.advanceTimersByTimeAsync(10)
  expect(state.exit).not.toHaveBeenCalled()
  state.hasClients.mockReturnValue(false)
  state.hasLiveSessions.mockReturnValue(true)
  state.setNow(1_030)
  await vi.advanceTimersByTimeAsync(10)
  state.hasLiveSessions.mockReturnValue(false)
  state.hasActiveTurns.mockReturnValue(true)
  state.setNow(1_040)
  await vi.advanceTimersByTimeAsync(10)
  state.hasActiveTurns.mockReturnValue(false)
  state.setNow(1_060)
  await vi.advanceTimersByTimeAsync(10)
  expect(state.exit).not.toHaveBeenCalled()
  state.setNow(1_111)
  await vi.advanceTimersByTimeAsync(10)
  await controller!.shutdown()
  expect(state.exit).toHaveBeenCalledWith(0)
})

test('una instancia existente sale sin construir recursos', async () => {
  const state = harness()
  await expect(
    bootstrapDaemon({ dependencies: { ...state.dependencies, isSocketLive: async () => true } }),
  ).resolves.toBeUndefined()
  expect(state.releaseLock).toHaveBeenCalledOnce()
  expect(state.createResources).not.toHaveBeenCalled()
  expect(state.exit).toHaveBeenCalledWith(0)
})

test('un lock ocupado se trata como éxito y otros errores de lock se propagan', async () => {
  const occupied = harness()
  await expect(
    bootstrapDaemon({
      dependencies: {
        ...occupied.dependencies,
        acquireLock: async () => {
          throw new DaemonInstanceLockedError('/private/estacion/daemon-v3.sock')
        },
      },
    }),
  ).resolves.toBeUndefined()
  expect(occupied.exit).toHaveBeenCalledWith(0)
  expect(occupied.logs).toEqual(['termd ya está corriendo'])

  const failed = harness()
  await expect(
    bootstrapDaemon({
      dependencies: {
        ...failed.dependencies,
        acquireLock: async () => {
          throw new Error('lock roto')
        },
      },
    }),
  ).rejects.toThrow('lock roto')
  expect(failed.exit).not.toHaveBeenCalled()
})

test('un fallo al comprobar el socket no conserva el lock', async () => {
  const state = harness()
  await expect(
    bootstrapDaemon({
      dependencies: {
        ...state.dependencies,
        isSocketLive: async () => {
          throw new Error('probe de socket falló')
        },
      },
    }),
  ).rejects.toThrow('probe de socket falló')
  expect(state.releaseLock).toHaveBeenCalledOnce()
  expect(state.createResources).not.toHaveBeenCalled()
})

test('un listen fallido drena recursos y conserva el error original', async () => {
  const state = harness()
  state.listen.mockRejectedValueOnce(new Error('listen falló'))
  state.close.mockRejectedValueOnce(new Error('close secundario'))
  await expect(bootstrapDaemon({ dependencies: state.dependencies })).rejects.toThrow('listen falló')

  expect(state.disposeSessions).toHaveBeenCalledOnce()
  expect(state.disposeChats).toHaveBeenCalledOnce()
  expect(state.disposeRuntimes).toHaveBeenCalledOnce()
  expect(state.releaseLock).toHaveBeenCalledOnce()
  expect(state.exit).not.toHaveBeenCalled()
})

test('drena un fatal emitido durante la construcción y tolera zsh sin integración', async () => {
  vi.useFakeTimers()
  const state = harness()
  state.createResources.mockImplementationOnce((_configuration, zshEnvironment, onFatal) => {
    expect(zshEnvironment).toEqual({})
    onFatal(new Error('fatal durante construcción'))
    return state.resources
  })
  const controller = await bootstrapDaemon({
    dependencies: { ...state.dependencies, prepareZshEnvironment: async () => null },
  })
  await controller!.shutdown()
  expect(state.errors.at(-1)).toContain('fatal durante construcción')
  expect(state.exit).toHaveBeenCalledWith(1)
})

test('un fallo antes de crear recursos libera el lock', async () => {
  const state = harness()
  await expect(
    bootstrapDaemon({
      dependencies: {
        ...state.dependencies,
        preparePrivateDirectory: async () => {
          throw new Error('directorio inseguro')
        },
      },
    }),
  ).rejects.toThrow('directorio inseguro')
  expect(state.releaseLock).toHaveBeenCalledOnce()
  expect(state.createResources).not.toHaveBeenCalled()
})

test('canary: la factoría productiva abre y cierra el IPC real en un directorio limpio', async () => {
  vi.useFakeTimers()
  const root = await realpath(await mkdtemp(join(tmpdir(), 'estacion-main-real-')))
  const path = join(root, 'daemon-v3.sock')
  const lost = deferred<Error>()
  const release = vi.fn(async () => undefined)
  const priorUmask = process.umask()
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const logError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    const controller = await bootstrapDaemon({
      dependencies: {
        environment: { ESTACION_USER_DATA_DIR: root, ESTACION_DAEMON_BUILD: 'build-de-prueba' },
        home: root,
        socketPath: () => path,
        acquireLock: async () => ({ lost: lost.promise, release }),
        isSocketLive: async () => false,
        prepareZshEnvironment: async () => ({}),
      },
    })

    expect((await lstat(path)).isSocket()).toBe(true)
    expect((await lstat(path)).mode & 0o777).toBe(0o600)
    await expect(readDaemonBuild(path)).resolves.toBe('build-de-prueba')
    const senales = await lstat(join(root, 'senal-v1.sock'))
    expect(senales.isSocket()).toBe(true)
    expect(senales.mode & 0o777).toBe(0o600)
    controller!.fatal('unhandledRejection', 'api_key=secreto-del-canary')
    await controller!.shutdown()
    expect(release).toHaveBeenCalledOnce()
    expect(exit).toHaveBeenCalledWith(1)
    await expect(lstat(join(root, 'senal-v1.sock'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(log).toHaveBeenCalledWith(`termd escuchando en ${path}`)
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('REDACTADO POR ESTACIÓN'))
  } finally {
    process.umask(priorUmask)
  }
})

test('las rutinas arrancan con el socket ya abierto, se cierran antes que las terminales y retienen al daemon', async () => {
  vi.useFakeTimers()
  const state = harness()
  const rutinas = {
    corriendo: false,
    iniciar: vi.fn(() => void state.events.push('rutinas.iniciar')),
    cerrar: vi.fn(async () => void state.events.push('rutinas.cerrar')),
    hayActivas: vi.fn(() => true),
  }
  Object.assign(state.resources, { rutinas })
  await bootstrapDaemon({ dependencies: state.dependencies, timings: { idleCheckMs: 10, idleTimeoutMs: 50 } })
  state.setNow(10_000)
  await vi.advanceTimersByTimeAsync(10)
  expect(state.exit).not.toHaveBeenCalled()

  // Una suelta, corriendo sin estar activa, también cuenta.
  rutinas.hayActivas.mockReturnValue(false)
  rutinas.corriendo = true
  state.setNow(20_000)
  await vi.advanceTimersByTimeAsync(10)
  expect(state.exit).not.toHaveBeenCalled()

  rutinas.corriendo = false
  state.setNow(30_000)
  await vi.advanceTimersByTimeAsync(10)
  expect(state.exit).toHaveBeenCalledWith(0)
  expect(state.events.slice(0, 5)).toEqual([
    'listen',
    'rutinas.iniciar',
    'server.close',
    'rutinas.cerrar',
    'manager.dispose',
  ])
})
