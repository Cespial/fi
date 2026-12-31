import { chmod, lstat, mkdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  acquireDaemonInstanceLock,
  DaemonInstanceLockedError,
  isSocketLive,
  socketPath,
  writeDaemonBuild,
} from '@estacion/protocol'
import { AgentHost } from './agent-runtime.js'
import { ChatManager } from './chat-manager.js'
import { ChatStore } from './chat-store.js'
import { ClaudeRuntime } from './claude-runtime.js'
import { defaultClaudeHelperEntry } from './claude-helper-client.js'
import { CodexRuntime } from './codex-runtime.js'
import { IpcServer } from './ipc-server.js'
import { redactSensitiveText } from './redaction.js'
import { Rutinas } from './rutinas/rutinas.js'
import { iniciarSenalizacion, type Senalizacion } from './senal-server.js'
import { SessionManager } from './session-manager.js'
import { WorktreeManager } from './worktree-manager.js'
import { zshIntegrationEnv } from './zsh-integration.js'

const IDLE_TIMEOUT_MS = 30 * 60 * 1_000
const IDLE_CHECK_MS = 60 * 1_000
const SHUTDOWN_DEADLINE_MS = 15_000

type FatalKind = 'uncaughtException' | 'unhandledRejection'
type TimerHandle = ReturnType<typeof setTimeout>

interface DaemonInstanceLockLike {
  readonly lost: Promise<Error>
  release(): Promise<void>
}

export interface DaemonResources {
  readonly manager: Pick<SessionManager, 'disposeAll' | 'hasLiveSessions'>
  readonly chats: Pick<ChatManager, 'disposeAll' | 'hasActiveTurns'>
  readonly agentHost: Pick<AgentHost, 'dispose'>
  readonly server: Pick<IpcServer, 'listen' | 'close' | 'hasClients'>
  readonly senales?: Pick<Senalizacion, 'close'>
  readonly rutinas?: Pick<Rutinas, 'iniciar' | 'cerrar' | 'corriendo' | 'hayActivas'>
}

export interface DaemonConfiguration {
  readonly path: string
  readonly home: string
  readonly dataDir: string
  readonly claudeConfigSource: string
  readonly claudeManagedConfig: string
  readonly claudeSecureStorageConfig: string
  readonly claudeHelperEntry: string
  readonly managedAgentTemp: string
  readonly codexHome: string
  readonly codexExecutable: string
  readonly shell: string
  readonly agentEnvironment: Record<string, string>
}

export interface DaemonProcessHandlers {
  readonly uncaughtException: (error: Error) => void
  readonly unhandledRejection: (reason: unknown) => void
  readonly sigint: () => void
  readonly sigterm: () => void
}

export interface DaemonDependencies {
  readonly environment: NodeJS.ProcessEnv
  readonly home: string
  readonly socketPath: () => string
  readonly acquireLock: (path: string) => Promise<DaemonInstanceLockLike>
  readonly isSocketLive: (path: string) => Promise<boolean>
  readonly preparePrivateDirectory: (path: string) => Promise<string>
  readonly prepareZshEnvironment: (shell: string, dataDir: string) => Promise<Record<string, string> | null>
  readonly createResources: (
    configuration: DaemonConfiguration,
    zshEnvironment: Record<string, string>,
    onFatal: (error: Error) => void,
  ) => DaemonResources | Promise<DaemonResources>
  readonly setUmask: (mask: number) => void
  readonly now: () => number
  readonly exit: (code: number) => void
  readonly log: (message: string) => void
  readonly logError: (message: string) => void
  readonly installProcessHandlers: (handlers: DaemonProcessHandlers) => () => void
  readonly setTimeout: (callback: () => void, delay: number) => TimerHandle
  readonly clearTimeout: (handle: TimerHandle) => void
  readonly setInterval: (callback: () => void, delay: number) => TimerHandle
  readonly clearInterval: (handle: TimerHandle) => void
}

export interface DaemonTimings {
  readonly idleTimeoutMs: number
  readonly idleCheckMs: number
  readonly shutdownDeadlineMs: number
}

export interface DaemonController {
  readonly path: string
  shutdown(exitCode?: number): Promise<void>
  fatal(kind: FatalKind, reason: unknown): void
}

export interface BootstrapDaemonOptions {
  readonly dependencies?: Partial<DaemonDependencies>
  readonly timings?: Partial<DaemonTimings>
}

export async function preparePrivateDirectory(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const stat = await lstat(path)
  const uid = process.getuid?.()
  if (!stat.isDirectory() || stat.isSymbolicLink() || (uid !== undefined && stat.uid !== uid)) {
    throw new Error(`directorio privado de runtime inseguro: ${path}`)
  }
  await chmod(path, 0o700)
  const canonical = await realpath(path)
  if (canonical !== path) throw new Error(`directorio privado de runtime no canónico: ${path}`)
  return canonical
}

export function resolveDaemonConfiguration(
  environment: NodeJS.ProcessEnv,
  home: string,
  path: string,
): DaemonConfiguration {
  const dataDir = environment.ESTACION_USER_DATA_DIR ?? join(home, '.termd')
  const claudeConfigSource = environment.CLAUDE_CONFIG_DIR ?? join(home, '.claude')
  const claudeManagedConfig = join(dataDir, 'runtimes', 'claude')
  const managedAgentTemp = join(dataDir, 'runtimes', 'tmp')
  const secureStorageConfig =
    environment.CLAUDE_SECURESTORAGE_CONFIG_DIR ??
    (environment.CLAUDE_CONFIG_DIR === undefined ? '' : claudeConfigSource)
  const agentEnvironment: Record<string, string> = {
    ESTACION_AGENT_CLAUDE_CONFIG_DIR: claudeManagedConfig,
    ESTACION_AGENT_TMPDIR: managedAgentTemp,
    ESTACION_AGENT_CLAUDE_SECURESTORAGE_CONFIG_DIR: secureStorageConfig,
  }
  for (const name of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
  ] as const) {
    const value = environment[name]
    if (value !== undefined) agentEnvironment[`ESTACION_AGENT_${name}`] = value
  }
  return {
    path,
    home,
    dataDir,
    claudeConfigSource,
    claudeManagedConfig,
    claudeSecureStorageConfig: secureStorageConfig,
    claudeHelperEntry: environment.ESTACION_CLAUDE_HELPER_ENTRY ?? defaultClaudeHelperEntry(),
    managedAgentTemp,
    codexHome: environment.CODEX_HOME ?? join(home, '.codex'),
    codexExecutable: environment.ESTACION_CODEX_EXECUTABLE ?? 'codex',
    shell: environment.SHELL ?? '/bin/zsh',
    agentEnvironment,
  }
}

async function createProductionResources(
  configuration: DaemonConfiguration,
  zshEnvironment: Record<string, string>,
  onFatal: (error: Error) => void,
): Promise<DaemonResources> {
  // Un proceso que sobrevivió al daemon anterior puede llamar antes de que haya sesiones.
  let sesiones: SessionManager | undefined = undefined
  const senales = await iniciarSenalizacion(configuration.dataDir, configuration.path, (id) => sesiones?.get(id))
  const manager = new SessionManager({ ...zshEnvironment, ...senales.entorno })
  sesiones = manager
  const agentHost = new AgentHost()
  let chats: ChatManager | undefined
  try {
    agentHost.register(
      new ClaudeRuntime({
        managedConfigDir: configuration.claudeManagedConfig,
        authSourceConfigDir: configuration.claudeConfigSource,
        secureStorageConfigDir: configuration.claudeSecureStorageConfig,
        helperEntry: configuration.claudeHelperEntry,
      }),
    )
    agentHost.register(
      new CodexRuntime(configuration.codexExecutable, {
        path: join(configuration.dataDir, 'runtimes', 'codex'),
        authSourceHome: configuration.codexHome,
      }),
    )
    chats = new ChatManager(
      new ChatStore(join(configuration.dataDir, 'chats')),
      agentHost,
      configuration.agentEnvironment,
      new WorktreeManager(join(configuration.dataDir, 'worktrees')),
      onFatal,
    )
    const rutinas = new Rutinas({
      home: configuration.home,
      carpetaDeDatos: configuration.dataDir,
      entorno: process.env,
      avisarFallo: (mensaje) => console.error(redactSensitiveText(mensaje)),
    })
    return { manager, agentHost, chats, senales, rutinas, server: new IpcServer(manager, chats, {}, rutinas) }
  } catch (error) {
    await senales.close()
    manager.disposeAll()
    await chats?.disposeAll()
    await agentHost.dispose()
    throw error
  }
}

function installProductionProcessHandlers(handlers: DaemonProcessHandlers): () => void {
  process.on('uncaughtException', handlers.uncaughtException)
  process.on('unhandledRejection', handlers.unhandledRejection)
  process.on('SIGINT', handlers.sigint)
  process.on('SIGTERM', handlers.sigterm)
  return () => {
    process.off('uncaughtException', handlers.uncaughtException)
    process.off('unhandledRejection', handlers.unhandledRejection)
    process.off('SIGINT', handlers.sigint)
    process.off('SIGTERM', handlers.sigterm)
  }
}

const productionDependencies: DaemonDependencies = {
  environment: process.env,
  home: homedir(),
  socketPath,
  acquireLock: acquireDaemonInstanceLock,
  isSocketLive,
  preparePrivateDirectory,
  prepareZshEnvironment: zshIntegrationEnv,
  createResources: createProductionResources,
  setUmask: (mask) => {
    process.umask(mask)
  },
  now: Date.now,
  exit: (code) => process.exit(code),
  log: (message) => console.log(message),
  logError: (message) => console.error(message),
  installProcessHandlers: installProductionProcessHandlers,
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (handle) => clearTimeout(handle),
  setInterval: (callback, delay) => setInterval(callback, delay),
  clearInterval: (handle) => clearInterval(handle),
}

function structuredFatal(kind: string, message: string, timestamp: number): string {
  return JSON.stringify({ level: 'fatal', component: 'daemon', kind, message, timestamp })
}

async function disposeFailedStart(resources: DaemonResources, lock: DaemonInstanceLockLike): Promise<void> {
  const operations: Array<() => void | Promise<void>> = [
    () => resources.server.close(),
    () => resources.senales?.close(),
    () => resources.rutinas?.cerrar(),
    () => resources.manager.disposeAll(),
    () => resources.chats.disposeAll(),
    () => resources.agentHost.dispose(),
    () => lock.release(),
  ]
  for (const operation of operations) {
    try {
      await operation()
    } catch {
      // Se preserva el error de arranque original, pero se intentan todos los cierres.
    }
  }
}

export async function bootstrapDaemon(options: BootstrapDaemonOptions = {}): Promise<DaemonController | undefined> {
  const dependencies: DaemonDependencies = { ...productionDependencies, ...options.dependencies }
  const timings: DaemonTimings = {
    idleTimeoutMs: IDLE_TIMEOUT_MS,
    idleCheckMs: IDLE_CHECK_MS,
    shutdownDeadlineMs: SHUTDOWN_DEADLINE_MS,
    ...options.timings,
  }
  dependencies.setUmask(0o077)
  const path = dependencies.socketPath()
  let lock: DaemonInstanceLockLike
  try {
    lock = await dependencies.acquireLock(path)
  } catch (error) {
    if (error instanceof DaemonInstanceLockedError) {
      dependencies.log('termd ya está corriendo')
      dependencies.exit(0)
      return undefined
    }
    throw error
  }

  let socketIsLive: boolean
  try {
    socketIsLive = await dependencies.isSocketLive(path)
  } catch (error) {
    await lock.release()
    throw error
  }
  if (socketIsLive) {
    dependencies.log('termd ya está corriendo')
    await lock.release()
    dependencies.exit(0)
    return undefined
  }

  const configuration = resolveDaemonConfiguration(dependencies.environment, dependencies.home, path)
  let resources: DaemonResources | undefined
  let controller: DaemonController | undefined = undefined
  const pendingFatalErrors: Error[] = []
  try {
    const zshEnvironment = (await dependencies.prepareZshEnvironment(configuration.shell, configuration.dataDir)) ?? {}
    await dependencies.preparePrivateDirectory(configuration.managedAgentTemp)
    resources = await dependencies.createResources(configuration, zshEnvironment, (error) => {
      if (controller) controller.fatal('unhandledRejection', error)
      else pendingFatalErrors.push(error)
    })
    const build = dependencies.environment.ESTACION_DAEMON_BUILD
    if (build !== undefined) {
      // Antes de escuchar: quien vea el socket vivo ya puede leer de qué build es.
      await writeDaemonBuild(path, build).catch((error: unknown) => {
        dependencies.logError(`no se registró el build del daemon: ${String(error)}`)
      })
    }
    await resources.server.listen(path)
  } catch (error) {
    if (resources) await disposeFailedStart(resources, lock)
    else await lock.release()
    throw error
  }

  let requestedExitCode = 0
  let shutdownPromise: Promise<void> | undefined
  let removeProcessHandlers: () => void = () => undefined
  let exitRequested = false
  let idleSince = dependencies.now()

  const requestExit = (code: number): void => {
    if (exitRequested) return
    exitRequested = true
    dependencies.exit(code)
  }

  const shutdown = (exitCode = 0): Promise<void> => {
    requestedExitCode = Math.max(requestedExitCode, exitCode)
    shutdownPromise ??= (async () => {
      const shutdownWatchdog = dependencies.setTimeout(() => {
        dependencies.logError(
          structuredFatal(
            'shutdown-timeout',
            `el daemon no cerró en ${timings.shutdownDeadlineMs} ms`,
            dependencies.now(),
          ),
        )
        requestExit(Math.max(requestedExitCode, 1))
      }, timings.shutdownDeadlineMs)
      removeProcessHandlers()
      dependencies.clearInterval(idleTimer)

      const operations: Array<{ name: string; run: () => void | Promise<void> }> = [
        { name: 'ipc-server', run: () => resources.server.close() },
        { name: 'senales', run: () => resources.senales?.close() },
        { name: 'rutinas', run: () => resources.rutinas?.cerrar() },
        { name: 'pty-sessions', run: () => resources.manager.disposeAll() },
        { name: 'chats', run: () => resources.chats.disposeAll() },
        { name: 'agent-runtimes', run: () => resources.agentHost.dispose() },
        { name: 'instance-lock', run: () => lock.release() },
      ]
      for (const operation of operations) {
        try {
          await operation.run()
        } catch (error) {
          requestedExitCode = Math.max(requestedExitCode, 1)
          const detail = redactSensitiveText(error instanceof Error ? error.message : String(error))
          dependencies.logError(
            structuredFatal('shutdown-cleanup-error', `${operation.name}: ${detail}`, dependencies.now()),
          )
        }
      }
      dependencies.clearTimeout(shutdownWatchdog)
      requestExit(requestedExitCode)
    })()
    return shutdownPromise
  }

  const fatal = (kind: FatalKind, reason: unknown): void => {
    const message = redactSensitiveText(reason instanceof Error ? reason.message : String(reason))
    dependencies.logError(structuredFatal(kind, message, dependencies.now()))
    void shutdown(1)
  }

  controller = { path, shutdown, fatal }
  const idleTimer = dependencies.setInterval(() => {
    const busy =
      resources.server.hasClients() ||
      resources.manager.hasLiveSessions() ||
      resources.chats.hasActiveTurns() ||
      resources.rutinas?.corriendo ||
      resources.rutinas?.hayActivas()
    if (busy) {
      idleSince = dependencies.now()
    } else if (dependencies.now() - idleSince >= timings.idleTimeoutMs) {
      dependencies.clearInterval(idleTimer)
      void shutdown(0)
    }
  }, timings.idleCheckMs)
  idleTimer.unref?.()
  removeProcessHandlers = dependencies.installProcessHandlers({
    uncaughtException: (error) => fatal('uncaughtException', error),
    unhandledRejection: (reason) => fatal('unhandledRejection', reason),
    sigint: () => {
      void shutdown(0)
    },
    sigterm: () => {
      void shutdown(0)
    },
  })
  void lock.lost.then((error) => {
    if (shutdownPromise === undefined) fatal('uncaughtException', error)
  })

  // Con el bloqueo de instancia y el socket: dos daemons nunca planifican a la vez.
  resources.rutinas?.iniciar()
  dependencies.log(`termd escuchando en ${path}`)
  for (const error of pendingFatalErrors) fatal('unhandledRejection', error)
  return controller
}

// `termd.mjs` conserva su semántica de entrypoint al ejecutarse o importarse
// desde el wrapper E2E. Vitest importa esta unidad sin arrancar procesos reales.
if (process.env.VITEST === undefined) await bootstrapDaemon()
