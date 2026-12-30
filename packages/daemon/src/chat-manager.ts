import { randomBytes } from 'node:crypto'
import type {
  ChatInfo,
  ExecutionProfile,
  ManagedWorktreeBinding,
  RuntimeDescriptor,
  RuntimeProbe,
  TrackedChangesConsent,
  WorktreeDiffReview,
  WorktreeSourceInspection,
} from '@estacion/protocol'
import { AgentHost, AgentHostError } from './agent-runtime.js'
import { ChatSession } from './chat-session.js'
import { ChatPurgeIncompleteError, type ChatStore, type LegacyOrphanQuarantineSummary } from './chat-store.js'
import { WorktreeManager, type ValidatedWorktreeAccess, type WorktreeInfo } from './worktree-manager.js'

export interface CreateChatOptions {
  cwd: string
  prompt: string
  runtimeId: string
  profile: ExecutionProfile
  trackedChangesConsent?: TrackedChangesConsent
}

function bindingFrom(info: WorktreeInfo): ManagedWorktreeBinding {
  return {
    repositoryRoot: info.repositoryRoot,
    path: info.path,
    branch: info.branch,
    baseCommit: info.baseCommit,
    includedTrackedChanges: info.includedTrackedChanges,
  }
}

/**
 * Conjunto de chats vivos. AgentHost es la única puerta hacia runtimes: el
 * runtime y el perfil quedan fijados en ChatInfo y no se infieren al revivir.
 */
export class ChatManager {
  #vivos = new Map<string, ChatSession>()
  #bajas = new Map<string, () => void>()
  #listeners = new Set<(chats: ChatInfo[]) => void>()
  #emitiendo = false
  #pendiente = false
  #reviviendo = new Map<string, Promise<ChatSession | undefined>>()
  #borrando = new Map<string, Promise<void>>()
  #borrados = new Set<string>()
  #operations = new Set<Promise<void>>()
  #closing = false
  #disposePromise: Promise<void> | undefined

  constructor(
    private readonly store: ChatStore,
    private readonly host: AgentHost,
    private readonly env: Record<string, string>,
    private readonly worktrees?: WorktreeManager,
    private readonly onFatal?: (error: Error) => void,
  ) {}

  runtimes(): RuntimeDescriptor[] {
    return this.host.descriptors()
  }

  probeRuntimes(runtimeId?: string, profile: ExecutionProfile = 'managed-safe'): Promise<RuntimeProbe[]> {
    return this.#operate(async () => {
      if (runtimeId !== undefined) this.host.require(runtimeId)
      return this.host.probe(runtimeId, profile)
    })
  }

  async #crear(options: CreateChatOptions): Promise<ChatSession> {
    this.host.require(options.runtimeId)
    if (options.profile === 'managed-safe') this.#assertManagedCapabilities(this.host.descriptor(options.runtimeId))
    const [probe] = await this.host.probe(options.runtimeId, options.profile)
    if (!probe?.available) {
      throw new AgentHostError(probe?.error ?? `${options.runtimeId} no está disponible`, 'RUNTIME_UNAVAILABLE')
    }

    const id = randomBytes(8).toString('hex')
    let cwd = options.cwd
    let worktree: ManagedWorktreeBinding | null = null
    if (options.profile === 'managed-safe') {
      if (!this.worktrees) {
        throw new AgentHostError('managed-safe no tiene gestor de worktrees', 'MANAGED_WORKTREE_REQUIRED')
      }
      worktree = bindingFrom(
        await this.worktrees.create({
          threadId: id,
          cwd: options.cwd,
          title: options.prompt,
          trackedChangesConsent: options.trackedChangesConsent,
        }),
      )
      cwd = worktree.path
    }

    const chat = this.#construir({
      id,
      runtimeId: options.runtimeId,
      profile: options.profile,
      sourceCwd: options.cwd,
      cwd,
      worktree,
    })
    // El binding durable existe antes de publicarlo. Un crash entre worktree y
    // DB deja un recurso huérfano revisable, nunca una falsa promesa de sandbox.
    await this.store.guardarInfo(chat.info())
    this.#registrar(chat)
    this.#emitir()
    return chat
  }

  crear(options: CreateChatOptions): Promise<ChatSession> {
    return this.#operate(() => this.#crear(options))
  }

  inspectWorktreeSource(cwd: string): Promise<WorktreeSourceInspection> {
    return this.#operate(async () => {
      if (!this.worktrees) {
        throw new AgentHostError('managed-safe no tiene gestor de worktrees', 'MANAGED_WORKTREE_REQUIRED')
      }
      return this.worktrees.inspectSource(cwd)
    })
  }

  initializeWorktreeSource(cwd: string): Promise<WorktreeSourceInspection> {
    return this.#operate(async () => {
      if (!this.worktrees) {
        throw new AgentHostError('managed-safe no tiene gestor de worktrees', 'MANAGED_WORKTREE_REQUIRED')
      }
      return this.worktrees.initializeSource(cwd)
    })
  }

  worktreeDiff(id: string): Promise<WorktreeDiffReview | undefined> {
    return this.#operate(async () => {
      const chat = await this.#obtener(id)
      if (!chat) return undefined
      const info = chat.info()
      if (info.profile !== 'managed-safe' || info.worktree === null || info.worktree.path !== info.cwd) {
        throw new AgentHostError('el chat no tiene un worktree managed-safe revisable', 'MANAGED_WORKTREE_REQUIRED')
      }
      if (!this.worktrees) {
        throw new AgentHostError('managed-safe no tiene gestor de worktrees', 'MANAGED_WORKTREE_REQUIRED')
      }
      return this.worktrees.review({ threadId: info.id, ...info.worktree })
    })
  }

  async #obtener(id: string): Promise<ChatSession | undefined> {
    if (this.#borrados.has(id) || this.#borrando.has(id)) return undefined
    const vivo = this.#vivos.get(id)
    if (vivo) return vivo
    const enVuelo = this.#reviviendo.get(id)
    if (enVuelo) return enVuelo
    const revival = this.#revivir(id).finally(() => this.#reviviendo.delete(id))
    this.#reviviendo.set(id, revival)
    return revival
  }

  obtener(id: string): Promise<ChatSession | undefined> {
    return this.#operate(() => this.#obtener(id))
  }

  async #revivir(id: string): Promise<ChatSession | undefined> {
    const persistido = (await this.store.listar()).find((chat) => chat.id === id)
    if (!persistido || this.#borrados.has(id)) return undefined
    this.host.require(persistido.runtimeId)
    const chat = this.#construir(persistido)
    chat.hidratar(persistido)
    this.#registrar(chat)
    return chat
  }

  #construir(binding: Pick<ChatInfo, 'id' | 'runtimeId' | 'profile' | 'sourceCwd' | 'cwd' | 'worktree'>): ChatSession {
    const descriptor = this.host.descriptor(binding.runtimeId)
    const providerId = descriptor.providerIds.length === 1 ? descriptor.providerIds[0] : undefined
    // El cutover durable es deliberadamente Codex-first. Un runtime futuro no
    // debe entrar solo por implementar el método: antes necesita binding de
    // provider/model, proyección y migración probados end-to-end.
    const agentDomainEnabled = binding.runtimeId === 'codex-app-server' && providerId === 'openai'
    const agentTurn =
      agentDomainEnabled && providerId !== undefined && this.host.supportsAgentTurns(binding.runtimeId)
        ? {
            providerId,
            ejecutarTurno: (options: Parameters<AgentHost['startAgentTurn']>[1]) =>
              this.host.startAgentTurn(binding.runtimeId, options),
          }
        : undefined
    return new ChatSession({
      ...binding,
      adapter: this.host.adapter(binding.runtimeId),
      ...(agentTurn === undefined ? {} : { agentTurn }),
      store: this.store,
      env: this.env,
      onFatal: this.onFatal,
      beforeTurn: async () => {
        const access = await this.#preflight(binding)
        return access === undefined ? undefined : { readOnlyRoots: [access.commonDir], writeRoots: [access.gitDir] }
      },
    })
  }

  #registrar(chat: ChatSession): void {
    this.#vivos.set(chat.id, chat)
    this.#bajas.set(
      chat.id,
      chat.onCambio(() => this.#emitir()),
    )
  }

  async #preflight(
    binding: Pick<ChatInfo, 'id' | 'runtimeId' | 'profile' | 'cwd' | 'worktree'>,
  ): Promise<ValidatedWorktreeAccess | undefined> {
    const descriptor = this.host.descriptor(binding.runtimeId)
    if (binding.profile !== 'managed-safe') return undefined
    this.#assertManagedCapabilities(descriptor)
    if (binding.worktree === null || binding.worktree.path !== binding.cwd) {
      throw new AgentHostError('el chat managed-safe perdió su binding de worktree', 'MANAGED_WORKTREE_REQUIRED')
    }
    if (!this.worktrees) {
      throw new AgentHostError('managed-safe no tiene gestor de worktrees', 'MANAGED_WORKTREE_REQUIRED')
    }
    try {
      return await this.worktrees.validate({ threadId: binding.id, ...binding.worktree })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new AgentHostError(
        `el binding del worktree gestionado ya no es confiable: ${detail}`,
        'MANAGED_WORKTREE_REQUIRED',
      )
    }
  }

  #assertManagedCapabilities(descriptor: RuntimeDescriptor): void {
    if (!descriptor.capabilities.nativeSandbox) {
      throw new AgentHostError(
        `${descriptor.displayName} no tiene un sandbox certificado por Estación para managed-safe`,
        'UNSUPPORTED_CAPABILITY',
      )
    }
    if (!descriptor.capabilities.perToolApprovalGuaranteed) {
      throw new AgentHostError(
        `${descriptor.displayName} no garantiza aprobación previa por herramienta para managed-safe`,
        'UNSUPPORTED_CAPABILITY',
      )
    }
  }

  async #listar(): Promise<ChatInfo[]> {
    const persistidos = await this.store.listar()
    const mapa = new Map(
      persistidos
        .filter((info) => !this.#borrados.has(info.id) && !this.#borrando.has(info.id))
        .map((info) => [info.id, info]),
    )
    for (const chat of this.#vivos.values()) {
      if (!this.#borrados.has(chat.id)) mapa.set(chat.id, chat.info())
    }
    return [...mapa.values()].sort((a, b) => a.createdAt - b.createdAt)
  }

  listar(): Promise<ChatInfo[]> {
    return this.#operate(() => this.#listar())
  }

  async #solicitarBorrado(id: string): Promise<void> {
    const active = this.#borrando.get(id)
    if (active) return active
    this.#borrados.add(id)
    let intentDurable = false
    const deletion = this.store
      .marcarParaBorrar(id)
      .then(() => {
        intentDurable = true
        return this.#borrar(id)
      })
      .catch((error) => {
        if (intentDurable || error instanceof ChatPurgeIncompleteError) {
          // El DELETE ya fue durable: volver a publicar el chat sería mentira.
          // La intención también basta: el supervisor reabre y termina el
          // marker antes de listar, aunque el runtime no llegara a cerrarse.
          this.onFatal?.(error)
          throw error
        }
        this.#borrados.delete(id)
        this.#emitir()
        throw error
      })
      .finally(() => this.#borrando.delete(id))
    this.#borrando.set(id, deletion)
    return deletion
  }

  borrar(id: string): Promise<void> {
    return this.#operate(() => this.#solicitarBorrado(id))
  }

  resumenCuarentenaLegacyHuerfana(): Promise<LegacyOrphanQuarantineSummary> {
    return this.#operate(() => this.store.resumenCuarentenaLegacyHuerfana())
  }

  purgarCuarentenaLegacyHuerfana(): Promise<LegacyOrphanQuarantineSummary> {
    return this.#operate(() => this.store.purgarCuarentenaLegacyHuerfana())
  }

  async #borrar(id: string): Promise<void> {
    const revival = this.#reviviendo.get(id)
    if (revival) await revival
    const chat = this.#vivos.get(id)
    this.#bajas.get(id)?.()
    this.#bajas.delete(id)
    this.#vivos.delete(id)
    await chat?.cerrar()
    await this.store.borrar(id)
    this.#emitir()
  }

  onChange(callback: (chats: ChatInfo[]) => void): () => void {
    this.#listeners.add(callback)
    return () => this.#listeners.delete(callback)
  }

  hasActiveTurns(): boolean {
    return [...this.#vivos.values()].some((chat) => chat.isRunning())
  }

  disposeAll(): Promise<void> {
    this.#closing = true
    this.#disposePromise ??= this.#disposeAll()
    return this.#disposePromise
  }

  async #disposeAll(): Promise<void> {
    // Todo borrar/revivir/crear aceptado antes del gate forma parte de esta
    // barrera. Ninguna operación nueva puede abrir SQLite mientras cerramos.
    while (this.#operations.size > 0) await Promise.all([...this.#operations])
    const closing = [...this.#vivos.values()].map((chat) => chat.cerrar())
    for (const baja of this.#bajas.values()) baja()
    this.#bajas.clear()
    this.#vivos.clear()
    this.#listeners.clear()
    await Promise.all(closing)
    await this.store.close()
  }

  async #operate<T>(operation: () => T | Promise<T>): Promise<T> {
    if (this.#closing) throw new Error('ChatManager está cerrando')
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    this.#operations.add(pending)
    try {
      return await operation()
    } finally {
      this.#operations.delete(pending)
      release()
    }
  }

  #emitir(): void {
    if (this.#emitiendo) {
      this.#pendiente = true
      return
    }
    this.#emitiendo = true
    void (async () => {
      try {
        do {
          this.#pendiente = false
          const chats = await this.listar()
          for (const listener of [...this.#listeners]) {
            try {
              listener(chats)
            } catch {
              // Una ventana o integración defectuosa no puede privar al resto
              // de clientes de la lista autoritativa.
              console.warn('estacion: listener de chats falló')
            }
          }
        } while (this.#pendiente)
      } catch (error) {
        if (!this.#closing) console.warn(`estacion: no se pudo emitir la lista de chats: ${(error as Error).message}`)
      } finally {
        this.#emitiendo = false
      }
    })()
  }
}
