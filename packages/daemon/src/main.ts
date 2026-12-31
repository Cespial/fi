import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  acquireDaemonInstanceLock,
  DaemonInstanceLockedError,
  isSocketLive,
  socketPath,
  writeDaemonBuild,
} from '@estacion/protocol'
import { Intentos } from './intentos/intentos.js'
import { IpcServer } from './ipc-server.js'
import { redactSensitiveText } from './redaction.js'
import { Rutinas } from './rutinas/rutinas.js'
import { iniciarSenalizacion, type Senalizacion } from './senal-server.js'
import { SessionManager } from './session-manager.js'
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
  readonly server: Pick<IpcServer, 'listen' | 'close' | 'hasClients'>
  readonly senales?: Pick<Senalizacion, 'close'>
  readonly rutinas?: Pick<Rutinas, 'iniciar' | 'cerrar' | 'corriendo' | 'hayActivas'>
  readonly intentos?: Pick<Intentos, 'iniciar' | 'cerrar'>
}

export interface DaemonConfiguration {
  readonly path: string
  readonly home: string
  readonly dataDir: string
  readonly shell: string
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
  readonly prepareZshEnvironment: (shell: string, dataDir: string) => Promise<Record<string, string> | null>
  readonly createResources: (
    configuration: DaemonConfiguration,
    zshEnvironment: Record<string, string>,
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

export function resolveDaemonConfiguration(
  environment: NodeJS.ProcessEnv,
  home: string,
  path: string,
): DaemonConfiguration {
  return {
    path,
    home,
    dataDir: environment.ESTACION_USER_DATA_DIR ?? join(home, '.termd'),
    shell: environment.SHELL ?? '/bin/zsh',
  }
}

async function createProductionResources(
  configuration: DaemonConfiguration,
  zshEnvironment: Record<string, string>,
): Promise<DaemonResources> {
  // Un proceso que sobrevivió al daemon anterior puede llamar antes de que haya sesiones.
  let sesiones: SessionManager | undefined = undefined
  const senales = await iniciarSenalizacion(configuration.dataDir, configuration.path, (id) => sesiones?.get(id))
  const manager = new SessionManager({ ...zshEnvironment, ...senales.entorno })
  sesiones = manager
  const rutinas = new Rutinas({
    home: configuration.home,
    carpetaDeDatos: configuration.dataDir,
    entorno: process.env,
    avisarFallo: (mensaje) => console.error(redactSensitiveText(mensaje)),
  })
  const intentos = new Intentos({
    home: configuration.home,
    carpetaDeDatos: configuration.dataDir,
    terminales: manager,
    avisarFallo: (mensaje) => console.error(redactSensitiveText(mensaje)),
  })
  return { manager, senales, rutinas, intentos, server: new IpcServer(manager, {}, rutinas, intentos) }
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
    () => resources.intentos?.cerrar(),
    () => resources.manager.disposeAll(),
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
  try {
    const zshEnvironment = (await dependencies.prepareZshEnvironment(configuration.shell, configuration.dataDir)) ?? {}
    resources = await dependencies.createResources(configuration, zshEnvironment)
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
        { name: 'intentos', run: () => resources.intentos?.cerrar() },
        { name: 'pty-sessions', run: () => resources.manager.disposeAll() },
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

  const idleTimer = dependencies.setInterval(() => {
    const busy =
      resources.server.hasClients() ||
      resources.manager.hasLiveSessions() ||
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
  resources.intentos?.iniciar()
  dependencies.log(`termd escuchando en ${path}`)
  return { path, shutdown, fatal }
}

// `termd.mjs` conserva su semántica de entrypoint al ejecutarse o importarse
// desde el wrapper E2E. Vitest importa esta unidad sin arrancar procesos reales.
if (process.env.VITEST === undefined) await bootstrapDaemon()
