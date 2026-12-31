import { vi } from 'vitest'
import type {
  RuntimeDescriptor,
  RuntimeProbe,
  SessionInfo,
  WorktreeDiffReview,
  WorktreeSourceInspection,
} from '@estacion/protocol'

export const SESSION_A = '1111111111111111'
export const SESSION_B = '2222222222222222'
export const SESSION_C = '3333333333333333'

export function runtime(
  runtimeId = 'claude-agent-sdk',
  safe = true,
  overrides: Partial<RuntimeDescriptor> = {},
): RuntimeDescriptor {
  return {
    runtimeId,
    displayName: runtimeId === 'claude-agent-sdk' ? 'Claude' : 'OpenCode',
    version: '1.0.0',
    providerIds: ['anthropic'],
    models: [],
    capabilities: {
      streaming: true,
      structuredTools: true,
      approvals: true,
      approvalScopes: ['once'],
      perToolApprovalGuaranteed: safe,
      resume: true,
      fork: false,
      checkpoints: false,
      usage: true,
      cost: true,
      modelSwitch: false,
      subagents: false,
      nativeSandbox: safe,
    },
    ...overrides,
  }
}

export function probe(descriptor: RuntimeDescriptor, available = true): RuntimeProbe {
  return {
    runtimeId: descriptor.runtimeId,
    available,
    version: available ? descriptor.version : null,
    error: available ? null : 'CLI ausente',
  }
}

export function session(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    name: null,
    cwd: '/tmp/project',
    title: `zsh-${id.at(0)}`,
    liveCwd: `/tmp/project-${id.at(0)}`,
    command: null,
    createdAt: id === SESSION_A ? 1 : id === SESSION_B ? 2 : 3,
    alive: true,
    exitCode: null,
    ...overrides,
  }
}

interface StationOptions {
  runtimes?: RuntimeDescriptor[]
  probes?: RuntimeProbe[]
}

export function createStation(options: StationOptions = {}) {
  const defaultRuntime = runtime()
  const descriptors = options.runtimes ?? [defaultRuntime]
  const probes = options.probes ?? descriptors.map((entry) => probe(entry))
  const listeners = new Map<string, Set<(...args: never[]) => void>>()
  const subscribe = (name: string) => (callback: (...args: never[]) => void) => {
    const current = listeners.get(name) ?? new Set<(...args: never[]) => void>()
    current.add(callback)
    listeners.set(name, current)
    return vi.fn(() => current.delete(callback))
  }
  const api = {
    home: '/Users/test',
    list: vi.fn(),
    create: vi.fn(),
    admiteArranque: vi.fn(async () => true),
    ultimoComando: vi.fn(async (_id: string) => null as string | null),
    attach: vi.fn(),
    detach: vi.fn(),
    attachedAck: vi.fn(),
    outputAck: vi.fn(),
    input: vi.fn(),
    inputBytes: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    rename: vi.fn(),
    visibles: vi.fn(),
    origenes: vi.fn(),
    carpetasQueExisten: vi.fn(async (rutas: string[]) => rutas),
    ramaGit: vi.fn(async (_carpeta: string) => null as string | null),
    clear: vi.fn(),
    chatList: vi.fn(),
    legacyQuarantineSummary: vi.fn(async () => ({ orphanRecords: 0, orphanBytes: 0 })),
    legacyQuarantinePurge: vi.fn(async () => ({ orphanRecords: 0, orphanBytes: 0 })),
    runtimeList: vi.fn(async () => descriptors),
    runtimeProbe: vi.fn(async () => probes),
    chatCreate: vi.fn(),
    worktreeSourceInspect: vi.fn<(cwd: string) => Promise<WorktreeSourceInspection>>(async (cwd: string) => ({
      type: 'worktree-source-inspection' as const,
      repositoryRoot: cwd,
      baseCommit: 'a'.repeat(40),
      trackedChanges: false,
      trackedRevision: null,
      trackedPatchPreview: '',
      trackedPatchTruncated: false,
      untrackedChanges: false,
    })),
    worktreeSourceInit: vi.fn(async () => ({
      ok: false as const,
      error: {
        message: 'Git fue inicializado; crea el primer commit y vuelve a inspeccionarlo',
        code: 'WORKTREE_EMPTY_REPOSITORY',
        retryable: false,
      },
    })),
    worktreeDiff: vi.fn<(id: string) => Promise<WorktreeDiffReview>>(),
    chatInput: vi.fn(),
    chatSuscribir: vi.fn(),
    chatHistoryBefore: vi.fn(),
    chatDesuscribir: vi.fn(),
    chatAprobar: vi.fn(),
    chatResponder: vi.fn(),
    chatDetener: vi.fn(),
    chatRenombrar: vi.fn(),
    chatBorrar: vi.fn(async () => undefined),
    onSessions: subscribe('sessions'),
    onAtencion: subscribe('atencion'),
    onRutinas: subscribe('rutinas'),
    activarRutina: vi.fn(async () => undefined),
    correrRutina: vi.fn(async () => undefined),
    bandejaVista: vi.fn(),
    onAttached: subscribe('attached'),
    onOutput: subscribe('output'),
    onPtyResync: subscribe('pty-resync'),
    onStatus: subscribe('status'),
    onError: subscribe('error'),
    onMenu: subscribe('menu'),
    onConfig: subscribe('config'),
    pedirConfig: vi.fn(),
    onChats: subscribe('chats'),
    onChatEvent: subscribe('chat-event'),
    onChatTranscript: subscribe('chat-transcript'),
    onChatTranscriptError: subscribe('chat-transcript-error'),
    notificar: vi.fn(),
    abrirUrl: vi.fn(),
    menuContextual: vi.fn(),
    menuFila: vi.fn(),
    leerPortapapeles: vi.fn(),
    escribirPortapapeles: vi.fn(),
    dictadoDisponible: vi.fn(async () => false),
    dictadoEmpezar: vi.fn(),
    dictadoTerminar: vi.fn(),
    dictadoCancelar: vi.fn(),
    onDictado: subscribe('dictado'),
    elegirDirectorio: vi.fn(async () => null as string | null),
    actualizacionPendiente: vi.fn(async () => false),
    terminarActualizacion: vi.fn(async () => undefined),
  }
  const emit = (name: string, ...args: unknown[]) => {
    for (const listener of listeners.get(name) ?? []) listener(...(args as never[]))
  }
  return { api, emit, listeners }
}
