import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import type { ExecutionProfile } from '@estacion/protocol'
import type { RuntimeDescriptor, RuntimeProbe, AgentRuntime } from './agent-runtime.js'
import { ClaudeHelperAdapter } from './claude-helper-client.js'
import type { AgentAdapter, TurnoOpciones } from './agent-adapter.js'
import { prepareManagedClaudeConfig } from './claude-home.js'

const SDK_VERSION = '0.3.227'
const KEYCHAIN_TIMEOUT_MS = 3_000

const CAPABILITIES: RuntimeDescriptor['capabilities'] = {
  streaming: true,
  structuredTools: true,
  approvals: true,
  approvalScopes: ['once'],
  perToolApprovalGuaranteed: true,
  resume: true,
  fork: false,
  checkpoints: false,
  usage: true,
  cost: true,
  modelSwitch: false,
  subagents: false,
  // El SDK incluye sandbox nativo, pero Estación todavía no ha certificado
  // una allowlist de lectura macOS con el binario empaquetado. ChatManager
  // trata este flag como gate de managed-safe, por lo que fallamos cerrados.
  nativeSandbox: false,
}

/** @internal Exportado para verificar el saneamiento de argumentos de Keychain. */
export function keychainAccount(): string {
  const fromEnvironment = process.env.USER
  if (fromEnvironment && /^[A-Za-z0-9._-]+$/.test(fromEnvironment)) return fromEnvironment
  try {
    const username = userInfo().username
    if (/^[A-Za-z0-9._-]+$/.test(username)) return username
  } catch {
    // Un entorno sin passwd database usa la cuenta estable del runtime.
  }
  return 'claude-code-user'
}

/** @internal Exportado para verificar la identidad estable y normalizada del servicio. */
export function keychainService(configDir: string): string {
  if (configDir === '') return 'Claude Code-credentials'
  const suffix = createHash('sha256').update(configDir.normalize('NFC')).digest('hex').slice(0, 8)
  return `Claude Code-credentials-${suffix}`
}

/** @internal Exportado para verificar el fail-closed fuera de macOS. */
export function keychainHasCredential(configDir: string): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(false)
  return new Promise((resolve) => {
    const child = spawn(
      '/usr/bin/security',
      ['find-generic-password', '-a', keychainAccount(), '-s', keychainService(configDir)],
      { env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore' },
    )
    let settled = false
    const finish = (result: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(false)
    }, KEYCHAIN_TIMEOUT_MS)
    timer.unref()
    child.once('error', () => finish(false))
    child.once('exit', (code) => finish(code === 0))
  })
}

/** @internal Exportado para pruebas de la validación por descriptor de credenciales. */
export async function privateCredentialIsUsable(configDir: string | undefined): Promise<boolean> {
  if (configDir === undefined) return false
  let handle
  try {
    handle = await open(join(configDir, '.credentials.json'), constants.O_RDONLY | constants.O_NOFOLLOW)
    const stat = await handle.stat()
    return (
      stat.isFile() &&
      stat.nlink === 1 &&
      stat.size > 0 &&
      stat.size <= 2 * 1024 * 1024 &&
      (process.getuid === undefined || stat.uid === process.getuid()) &&
      (stat.mode & 0o077) === 0
    )
  } catch {
    return false
  } finally {
    await handle?.close()
  }
}

/** Runtime oficial de Claude; no reimplementa el agent loop. */
export class ClaudeRuntime implements AgentRuntime {
  readonly #adapter: AgentAdapter
  readonly #helper: ClaudeHelperAdapter | undefined
  readonly #probeHelper: () => Promise<void>
  #credentialSync: Promise<void> = Promise.resolve()

  constructor(
    private readonly authentication: {
      managedConfigDir?: string
      authSourceConfigDir?: string
      secureStorageConfigDir?: string
      helperEntry?: string
      helperProbe?: () => Promise<void>
    } = {},
    adapter?: AgentAdapter,
  ) {
    if (adapter === undefined) {
      const helper = new ClaudeHelperAdapter({ helperEntry: authentication.helperEntry })
      this.#adapter = helper
      this.#helper = helper
      this.#probeHelper = authentication.helperProbe ?? (() => helper.probe())
    } else {
      this.#adapter = adapter
      this.#helper = undefined
      // Los adapters inyectados son dobles de prueba y no importan el SDK. Un
      // test que quiera verificar el probe del helper lo pasa explícitamente.
      this.#probeHelper = authentication.helperProbe ?? (async () => undefined)
    }
  }

  descriptor(): RuntimeDescriptor {
    return {
      runtimeId: 'claude-agent-sdk',
      displayName: 'Claude Code',
      version: SDK_VERSION,
      providerIds: ['anthropic'],
      models: [],
      capabilities: { ...CAPABILITIES, approvalScopes: [...CAPABILITIES.approvalScopes] },
    }
  }

  async probe(profile: ExecutionProfile = 'managed-safe'): Promise<RuntimeProbe> {
    const runtimeId = this.descriptor().runtimeId
    try {
      await this.#probeHelper()
    } catch (error) {
      return {
        runtimeId,
        available: false,
        version: null,
        error: `el helper aislado de Claude no está disponible: ${error instanceof Error ? error.message : String(error)}`,
      }
    }

    try {
      if (profile === 'managed-safe') await this.#synchronizeManagedCredential()
      const explicitlyAuthenticated = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN)
      const secureStorageConfigDir = this.authentication.secureStorageConfigDir ?? ''
      const credentialDir =
        profile === 'managed-safe' ? this.authentication.managedConfigDir : this.authentication.authSourceConfigDir
      const authenticated =
        explicitlyAuthenticated ||
        (await privateCredentialIsUsable(credentialDir)) ||
        (await keychainHasCredential(secureStorageConfigDir))
      if (!authenticated) {
        return {
          runtimeId,
          available: false,
          version: null,
          error:
            'Claude Code está instalado pero no autenticado; inicia sesión con el CLI oficial o configura una credencial de Anthropic',
        }
      }
      return { runtimeId, available: true, version: SDK_VERSION, error: null }
    } catch (error) {
      return {
        runtimeId,
        available: false,
        version: SDK_VERSION,
        error: `estado gestionado de Claude no disponible: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  async *startTurn(options: TurnoOpciones) {
    if ((options.profile ?? 'managed-safe') === 'managed-safe') await this.#synchronizeManagedCredential()
    yield* this.#adapter.ejecutarTurno(options)
  }

  async dispose(): Promise<void> {
    await this.#helper?.dispose()
  }

  async #synchronizeManagedCredential(): Promise<void> {
    const { managedConfigDir, authSourceConfigDir } = this.authentication
    if (managedConfigDir === undefined || authSourceConfigDir === undefined) return
    const next = this.#credentialSync.then(() => prepareManagedClaudeConfig(managedConfigDir, authSourceConfigDir))
    // Un fallo se entrega a quien lo provocó, pero no envenena para siempre la
    // cola: un source corregido puede volver a sincronizar en el próximo probe.
    this.#credentialSync = next.then(
      () => undefined,
      () => undefined,
    )
    await next
  }
}
