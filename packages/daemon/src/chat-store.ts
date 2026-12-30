import { DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { constants, createReadStream, type Stats } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import {
  agentEventSchema,
  agentItemSchema,
  agentThreadSchema,
  agentTurnSchema,
  chatEventSchema,
  chatInfoSchema,
  durableChatEventSchema,
  MAX_INLINE_TOOL_PAYLOAD_LENGTH,
  MAX_TRANSCRIPT_PAGE_BYTES,
  MAX_TRANSCRIPT_PAGE_EVENTS,
  clearStaleSocket,
  isSocketLive,
  truncateChatPreview,
  unknownApprovalContext,
  type AgentEvent,
  type AgentItem,
  type AgentThread,
  type AgentTurn,
  type ChatInfo,
  type DurableChatEvent,
} from '@estacion/protocol'

const DATABASE_NAME = 'chats.sqlite3'
const LEGACY_INDEX = 'index.jsonl'
const LEGACY_MIGRATION_KEY = 'legacy-jsonl-v1'
const LEGACY_QUARANTINE_REPORT = 'legacy-jsonl-v1-quarantine.json'
const CROSS_ROOT_MIGRATION_KEY = 'legacy-cross-root-jsonl-v1'
const CROSS_ROOT_QUARANTINE_REPORT = 'legacy-cross-root-jsonl-v1-quarantine.json'
const CROSS_ROOT_SOURCE_PREFIX = 'cross-root/'
const LEGACY_QUARANTINE_PREFIX = 'quarantined:sha256:'
const CHAT_ID = /^[0-9a-f]{16}$/
const APPROVAL_ID = /^[0-9a-f]{32}$/
const LEGACY_RUNTIME_ID = 'claude-agent-sdk'
const CURRENT_SCHEMA_VERSION = 7
const MAINTENANCE_DELAY_MS = 250
const INCREMENTAL_VACUUM_PAGES = 32
const WAL_AUTOCHECKPOINT_PAGES = 64
const WAL_SIZE_LIMIT_BYTES = 1024 * 1024
const DEFAULT_PURGE_TIMEOUT_MS = 5_000
const PURGE_RETRY_MS = 50
const PURGE_META_PREFIX = 'pending-chat-purge:'
const ORPHAN_QUARANTINE_PURGE_META_KEY = 'pending-legacy-orphan-quarantine-purge'
const MAX_SQLITE_MIGRATION_EVENTS = 5_000_000
const MAX_SQLITE_MIGRATION_BYTES = 2 * 1024 * 1024 * 1024
const DURABLE_MIGRATION_TABLE = 'estacion_durable_events_v4'
const LEGACY_EVENTS_TABLE = 'estacion_legacy_events_v1'
const MAX_LEGACY_FILE_BYTES = 256 * 1024 * 1024
const MAX_LEGACY_TOTAL_BYTES = 2 * 1024 * 1024 * 1024
const MAX_LEGACY_LINE_BYTES = 512 * 1024
const MAX_LEGACY_FILES = 10_001
const MAX_LEGACY_LINES = 5_000_000
const MAX_LEGACY_CHATS = 10_000
const MAX_LEGACY_CORRUPTIONS = 10_000
const MAX_LEGACY_QUARANTINE_BYTES = 32 * 1024 * 1024
const MAX_LEGACY_REPORT_BYTES = 4 * 1024 * 1024
const LEGACY_GUARD_PATH_TIMEOUT_MS = 500
const TERMINAL_AGENT_TURN_STATUSES = new Set<AgentTurn['status']>(['completed', 'interrupted', 'failed'])
const TERMINAL_AGENT_ITEM_STATUSES = new Set<AgentItem['status']>(['completed', 'failed', 'denied', 'interrupted'])
const STARTUP_RECOVERY_MUTATION_PREFIX = 'startup-recovery-'

type Row = Record<string, unknown>

function defaultProviderId(runtimeId: string): string {
  if (runtimeId === 'claude-agent-sdk') return 'anthropic'
  if (runtimeId === 'codex-app-server') return 'openai'
  return 'unknown'
}

function assertAgentTurnTransition(previous: Row, next: AgentTurn): void {
  if (previous.thread_id !== next.threadId) throw new Error(`AgentTurn ${next.id} ya pertenece a otro thread`)
  if (Number(previous.created_at) !== next.createdAt) throw new Error(`AgentTurn ${next.id} cambió createdAt`)

  const previousStatus = String(previous.status) as AgentTurn['status']
  const previousTerminal = TERMINAL_AGENT_TURN_STATUSES.has(previousStatus)
  const nextTerminal = TERMINAL_AGENT_TURN_STATUSES.has(next.status)
  if (previousTerminal && previousStatus !== next.status) {
    throw new Error(`AgentTurn ${next.id} no puede salir ni cambiar de estado terminal`)
  }
  if (!previousTerminal && previousStatus !== 'pending' && next.status === 'pending') {
    throw new Error(`AgentTurn ${next.id} no puede regresar a pending`)
  }
  if (previousTerminal && Number(previous.completed_at) !== next.completedAt) {
    throw new Error(`AgentTurn ${next.id} no puede reescribir completedAt terminal`)
  }
  if (previousTerminal !== (previous.completed_at !== null)) {
    throw new Error(`AgentTurn ${next.id} tiene terminalidad durable incoherente`)
  }
  if (nextTerminal !== (next.completedAt !== null)) {
    throw new Error(`AgentTurn ${next.id} tiene completedAt incoherente`)
  }
}

function assertAgentItemTransition(previous: Row, next: AgentItem): void {
  if (
    previous.thread_id !== next.threadId ||
    previous.turn_id !== next.turnId ||
    previous.kind !== next.kind ||
    Number(previous.created_at) !== next.createdAt
  ) {
    throw new Error(`AgentItem ${next.id} cambió de identidad, propietario o createdAt`)
  }

  const previousStatus = String(previous.status) as AgentItem['status']
  const previousTerminal = TERMINAL_AGENT_ITEM_STATUSES.has(previousStatus)
  const nextTerminal = TERMINAL_AGENT_ITEM_STATUSES.has(next.status)
  if (previousTerminal && previousStatus !== next.status) {
    throw new Error(`AgentItem ${next.id} no puede salir ni cambiar de estado terminal`)
  }
  if (previousTerminal && Number(previous.completed_at) !== next.completedAt) {
    throw new Error(`AgentItem ${next.id} no puede reescribir completedAt terminal`)
  }
  if (previousTerminal && canonicalJson(JSON.parse(String(previous.payload))) !== canonicalJson(next.payload)) {
    throw new Error(`AgentItem ${next.id} terminal no puede reescribir payload`)
  }
  if (previousTerminal !== (previous.completed_at !== null)) {
    throw new Error(`AgentItem ${next.id} tiene terminalidad durable incoherente`)
  }
  if (nextTerminal !== (next.completedAt !== null)) {
    throw new Error(`AgentItem ${next.id} tiene completedAt incoherente`)
  }
}

function assertAgentThreadStatusTransition(previous: AgentThread['status'], next: AgentThread['status']): void {
  if (previous === next) return
  if (previous === 'deleted') throw new Error('un AgentThread deleted no puede cambiar de estado')
  if (next === 'deleted') return
  if ((previous === 'active' && next === 'archived') || (previous === 'archived' && next === 'active')) return
  throw new Error(`transición de AgentThread no permitida: ${previous} → ${next}`)
}

interface LegacyCorruption {
  file: string
  line: number
  reason: string
}

interface LegacyQuarantineReport {
  schemaVersion: 2
  migration: string
  generatedAt: number
  corruptLines: LegacyCorruption[]
  sources: Array<{ file: string; bytes: number; sha256: string }>
  quarantinedRecords: number
  quarantinedBytes: number
}

interface LegacySourceSummary {
  file: string
  bytes: number
  sha256: string
}

interface LegacyCorruptionRecord extends LegacyCorruption {
  raw: Buffer | null
  chatId: string | null
}

export interface LegacyChatMigrationSource {
  readonly chatDir: string
  readonly socketPath: string
  /** @internal Inyección exclusiva para probar el probe fail-closed. */
  readonly probe?: (path: string) => Promise<boolean>
}

interface LegacyMigrationPlan {
  readonly root: string
  readonly markerKey: string
  readonly reportName: string
  readonly sourcePrefix: string
  readonly rejectExistingChats: boolean
  readonly revalidate?: () => Promise<void>
  readonly guardSource?: LegacyChatMigrationSource
}

interface LegacySocketGuard {
  readonly dev: number
  readonly ino: number
  assertHeld(): Promise<void>
  release(): Promise<void>
}

export interface TranscriptPage {
  eventos: DurableChatEvent[]
  secuencias: number[]
  nextSeq: number
  hasMore: boolean
}

export interface BackwardTranscriptPage {
  eventos: DurableChatEvent[]
  secuencias: number[]
  /** Cursor exclusivo para pedir la página inmediatamente anterior. */
  beforeSeq: number
  hasOlder: boolean
}

export interface TranscriptTailPage extends BackwardTranscriptPage {
  /** High-watermark estable usado para fusionar después los eventos vivos. */
  throughSeq: number
}

export interface ApprovalDecisionResult {
  accepted: boolean
  eventSeq: number | null
}

/** Totales agregados; los bytes crudos de cuarentena nunca salen del store. */
export interface LegacyOrphanQuarantineSummary {
  orphanRecords: number
  orphanBytes: number
}

export interface AgentMutationItem {
  id: string
  kind: AgentItem['kind']
  status: AgentItem['status']
  payload: AgentItem['payload']
}

export type AgentApprovalDecision = 'approved' | 'denied' | 'answered' | 'cancelled'

/**
 * Puente transaccional durante el cutover. La respuesta de una pregunta nunca
 * forma parte de esta estructura: solo vive en la Promise entregada al runtime.
 */
export type AgentApprovalTransition =
  | { kind: 'request'; approvalId: string }
  | { kind: 'resolve'; approvalId: string; decision: AgentApprovalDecision }
  | { kind: 'cancel'; approvalId: string; reason: string }

/**
 * Intención durable que el host aplica como una sola transición. El caller
 * aporta una clave estable de retry, pero no controla ni `seq` ni timestamp.
 */
export interface AgentMutation {
  mutationId: string
  threadId: string
  turnId: string
  type: Exclude<AgentEvent['type'], 'item.delta'>
  payload: AgentEvent['payload']
  item?: AgentMutationItem
  /** Proyección temporal para consumidores de ChatEvent durante el cutover. */
  legacyEvent?: DurableChatEvent
  /** Approval/audit + proyección se confirman junto al agregado Agent. */
  approval?: AgentApprovalTransition
}

export interface AppliedAgentMutation {
  event: AgentEvent
  legacyEventSeq: number | null
  replayed: boolean
}

interface PreparedAgentMutation {
  mutationId: string
  threadId: string
  turnId: string
  type: AgentMutation['type']
  payload: AgentEvent['payload']
  item: AgentMutationItem | null
  legacyEvent: DurableChatEvent | null
  approval: AgentApprovalTransition | null
  fingerprint: string
}

interface ApplyAgentMutationOptions {
  allowInactiveThread?: boolean
  allowMissingTurnStarted?: boolean
  allowReservedMutationId?: boolean
}

const APPROVAL_RESOLUTION_CORRELATION_KEYS = ['providerRequestId', 'nativeTurnId', 'nativeItemId'] as const

function approvalStatus(decision: AgentApprovalDecision): AgentItem['status'] {
  if (decision === 'denied') return 'denied'
  if (decision === 'cancelled') return 'interrupted'
  return 'completed'
}

function approvalResult(
  decision: AgentApprovalDecision,
): Extract<DurableChatEvent, { t: 'solicitud-resuelta' }>['resultado'] {
  if (decision === 'approved') return 'aprobada'
  if (decision === 'denied') return 'denegada'
  if (decision === 'answered') return 'respondida'
  return 'cancelada'
}

function safeApprovalResolutionPayload(
  payload: AgentEvent['payload'],
  approvalId: string,
  decision: AgentApprovalDecision,
): AgentEvent['payload'] {
  const allowed = new Set<string>(['approvalId', 'decision', ...APPROVAL_RESOLUTION_CORRELATION_KEYS])
  for (const key of Object.keys(payload)) {
    if (!allowed.has(key)) {
      throw new Error(`approval.resolved contiene campo no durable o sensible: ${key}`)
    }
  }
  if (payload.approvalId !== approvalId || payload.decision !== decision) {
    throw new Error('approval.resolved requiere approvalId y decision concordantes')
  }
  const normalized: AgentEvent['payload'] = { approvalId, decision }
  for (const key of APPROVAL_RESOLUTION_CORRELATION_KEYS) {
    const value = payload[key]
    if (value === undefined) continue
    if (typeof value !== 'string' || value.length < 1 || value.length > 256) {
      throw new Error(`approval.resolved tiene ${key} inválido`)
    }
    normalized[key] = value
  }
  return normalized
}

function terminalItemSnapshot(item: AgentMutationItem): AgentEvent['payload'] {
  return { status: item.status, payload: item.payload }
}

function validateApprovalTransition(value: AgentApprovalTransition): void {
  const record = value as unknown as Record<string, unknown>
  if (value.kind === 'request') {
    if (Object.keys(record).some((key) => key !== 'kind' && key !== 'approvalId')) {
      throw new Error('approval request contiene campos no admitidos')
    }
    return
  }
  if (value.kind === 'resolve') {
    if (!['approved', 'denied', 'answered', 'cancelled'].includes(value.decision)) {
      throw new Error('approval resolve contiene una decisión inválida')
    }
    if (Object.keys(record).some((key) => key !== 'kind' && key !== 'approvalId' && key !== 'decision')) {
      throw new Error('approval resolve contiene campos no admitidos')
    }
    return
  }
  if (value.kind === 'cancel') {
    if (typeof value.reason !== 'string' || value.reason.length < 1 || value.reason.length > 256) {
      throw new Error('approval cancel requiere reason acotado')
    }
    if (Object.keys(record).some((key) => key !== 'kind' && key !== 'approvalId' && key !== 'reason')) {
      throw new Error('approval cancel contiene campos no admitidos')
    }
    return
  }
  throw new Error('transición de approval inválida')
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`
  }
  throw new Error('la mutación de agente contiene un valor no JSON')
}

function prepareAgentMutation(
  mutation: AgentMutation,
  options: Pick<ApplyAgentMutationOptions, 'allowReservedMutationId'> = {},
): PreparedAgentMutation {
  if (typeof mutation.mutationId !== 'string' || mutation.mutationId.length < 1 || mutation.mutationId.length > 256) {
    throw new Error('mutationId inválido')
  }
  if (!options.allowReservedMutationId && mutation.mutationId.startsWith(STARTUP_RECOVERY_MUTATION_PREFIX)) {
    throw new Error(`mutationId reserva el namespace interno ${STARTUP_RECOVERY_MUTATION_PREFIX}`)
  }
  if ((mutation.type as AgentEvent['type']) === 'item.delta') {
    throw new Error('los deltas efímeros nunca se persisten como AgentMutation')
  }

  const item =
    mutation.item === undefined
      ? null
      : agentItemSchema.parse({
          ...mutation.item,
          threadId: mutation.threadId,
          turnId: mutation.turnId,
          createdAt: 0,
          completedAt: TERMINAL_AGENT_ITEM_STATUSES.has(mutation.item.status) ? 0 : null,
        })
  const itemState = item === null ? null : { id: item.id, kind: item.kind, status: item.status, payload: item.payload }
  const event = agentEventSchema.parse({
    schemaVersion: 1,
    threadId: mutation.threadId,
    turnId: mutation.turnId,
    ...(itemState === null ? {} : { itemId: itemState.id }),
    seq: 1,
    timestamp: 0,
    type: mutation.type,
    durability: 'durable',
    payload: mutation.payload,
  })
  const legacyEvent = mutation.legacyEvent === undefined ? null : durableChatEventSchema.parse(mutation.legacyEvent)
  const approval = mutation.approval ?? null
  const eventPayload = JSON.stringify(event.payload)
  if (Buffer.byteLength(eventPayload, 'utf8') > MAX_INLINE_TOOL_PAYLOAD_LENGTH) {
    throw new Error('payload de AgentMutation excesivo')
  }
  if (
    itemState !== null &&
    Buffer.byteLength(JSON.stringify(itemState.payload), 'utf8') > MAX_INLINE_TOOL_PAYLOAD_LENGTH
  ) {
    throw new Error('payload materializado de AgentItem excesivo')
  }
  if (legacyEvent !== null && Buffer.byteLength(JSON.stringify(legacyEvent), 'utf8') > MAX_INLINE_TOOL_PAYLOAD_LENGTH) {
    throw new Error('proyección legacy de AgentMutation excesiva')
  }

  const itemRequired =
    event.type === 'item.started' ||
    event.type === 'item.completed' ||
    event.type === 'approval.requested' ||
    event.type === 'approval.resolved'
  if (itemRequired !== (itemState !== null)) {
    throw new Error(itemRequired ? `${event.type} requiere AgentItem` : `${event.type} no admite AgentItem`)
  }
  if (event.type === 'item.started' && (itemState!.kind === 'approval' || itemState!.status !== 'streaming')) {
    throw new Error('item.started requiere un AgentItem no-approval en streaming')
  }
  if (
    event.type === 'item.completed' &&
    (itemState!.kind === 'approval' || !TERMINAL_AGENT_ITEM_STATUSES.has(itemState!.status))
  ) {
    throw new Error('item.completed requiere un AgentItem no-approval terminal')
  }
  if (
    event.type === 'approval.requested' &&
    (itemState!.kind !== 'approval' || itemState!.status !== 'waiting-approval')
  ) {
    throw new Error('approval.requested requiere un AgentItem approval esperando decisión')
  }
  if (
    event.type === 'approval.resolved' &&
    (itemState!.kind !== 'approval' || !TERMINAL_AGENT_ITEM_STATUSES.has(itemState!.status))
  ) {
    throw new Error('approval.resolved requiere un AgentItem approval terminal')
  }
  if (
    event.type === 'item.completed' &&
    canonicalJson(event.payload) !== canonicalJson(terminalItemSnapshot(itemState!))
  ) {
    throw new Error('item.completed requiere payload durable {status, payload} idéntico al AgentItem')
  }

  if (approval !== null) {
    validateApprovalTransition(approval)
    assertApprovalId(approval.approvalId)
    if (approval.kind === 'request') {
      if (
        event.type !== 'approval.requested' ||
        itemState === null ||
        itemState.id !== approval.approvalId ||
        event.payload.approvalId !== approval.approvalId ||
        canonicalJson(event.payload) !== canonicalJson(itemState.payload) ||
        legacyEvent === null ||
        (legacyEvent.t !== 'pide-aprobacion' && legacyEvent.t !== 'pide-respuesta') ||
        legacyEvent.id !== approval.approvalId
      ) {
        throw new Error('approval request no coincide entre transición, AgentEvent, AgentItem y legacyEvent')
      }
    } else {
      const decision = approval.kind === 'cancel' ? 'cancelled' : approval.decision
      const safeEventPayload = safeApprovalResolutionPayload(event.payload, approval.approvalId, decision)
      const safeItemPayload = safeApprovalResolutionPayload(itemState?.payload ?? {}, approval.approvalId, decision)
      if (
        event.type !== 'approval.resolved' ||
        itemState === null ||
        itemState.id !== approval.approvalId ||
        itemState.status !== approvalStatus(decision) ||
        canonicalJson(safeEventPayload) !== canonicalJson(safeItemPayload) ||
        legacyEvent?.t !== 'solicitud-resuelta' ||
        legacyEvent.id !== approval.approvalId ||
        legacyEvent.resultado !== approvalResult(decision)
      ) {
        throw new Error('approval resolution no coincide entre transición, AgentEvent, AgentItem y legacyEvent')
      }
    }
  }

  const normalized = {
    schemaVersion: 1,
    threadId: event.threadId,
    turnId: event.turnId,
    type: event.type as PreparedAgentMutation['type'],
    payload: event.payload,
    item: itemState,
    legacyEvent,
    approval,
  }
  return {
    mutationId: mutation.mutationId,
    threadId: event.threadId,
    turnId: event.turnId,
    type: event.type as PreparedAgentMutation['type'],
    payload: event.payload,
    item: itemState,
    legacyEvent,
    approval,
    fingerprint: sha256(canonicalJson(normalized)),
  }
}

function parseAgentEventRow(threadId: string, row: Row): AgentEvent {
  const payload = String(row.payload)
  if (Buffer.byteLength(payload, 'utf8') > MAX_INLINE_TOOL_PAYLOAD_LENGTH) {
    throw new Error(`payload excesivo en AgentEvent seq ${String(row.seq)}`)
  }
  return agentEventSchema.parse({
    schemaVersion: row.schema_version,
    threadId,
    turnId: row.turn_id,
    ...(row.item_id === null ? {} : { itemId: row.item_id }),
    seq: row.seq,
    timestamp: row.timestamp,
    type: row.type,
    durability: row.durability,
    payload: JSON.parse(payload),
  })
}

export class ChatPurgeIncompleteError extends Error {
  constructor(readonly chatId: string) {
    super(`el chat ${chatId} se eliminó lógicamente, pero SQLite no pudo purgar todavía su WAL`)
    this.name = 'ChatPurgeIncompleteError'
  }
}

export class LegacyOrphanQuarantinePurgeIncompleteError extends Error {
  constructor() {
    super('la cuarentena legacy huérfana se eliminó lógicamente, pero SQLite no pudo purgar todavía su WAL')
    this.name = 'LegacyOrphanQuarantinePurgeIncompleteError'
  }
}

export function raizDeChats(): string {
  const userData = process.env.ESTACION_USER_DATA_DIR
  return userData ? join(userData, 'chats') : join(homedir(), '.termd', 'chats')
}

function configuredLegacyChatSource(): LegacyChatMigrationSource | null {
  const chatDir = process.env.ESTACION_LEGACY_CHAT_DIR
  const socketPath = process.env.ESTACION_LEGACY_SOCKET_PATH
  if (chatDir === undefined && socketPath === undefined) return null
  if (chatDir === undefined || socketPath === undefined) {
    throw new Error('la migración legacy cross-root requiere chatDir y socketPath explícitos')
  }
  return { chatDir, socketPath }
}

function legacySourceName(plan: LegacyMigrationPlan, file: string): string {
  return `${plan.sourcePrefix}${file}`
}

function belongsToLegacyPlan(plan: LegacyMigrationPlan, file: string): boolean {
  if (!file.startsWith(plan.sourcePrefix)) return false
  const relative = file.slice(plan.sourcePrefix.length)
  return relative === LEGACY_INDEX || /^chat-[0-9a-f]{16}\.jsonl$/.test(relative)
}

function assertChatId(id: string): void {
  if (!CHAT_ID.test(id)) throw new Error(`id de chat inválido: ${id}`)
}

function assertApprovalId(id: string): void {
  if (!APPROVAL_ID.test(id)) throw new Error(`id de aprobación inválido: ${id}`)
}

function jsonSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function normalizeLegacyChatEvent(candidate: unknown): { value: unknown; changed: boolean } {
  if (
    typeof candidate === 'object' &&
    candidate !== null &&
    !Array.isArray(candidate) &&
    (candidate as Record<string, unknown>).t === 'pide-aprobacion' &&
    !Object.hasOwn(candidate, 'contexto')
  ) {
    return {
      value: { ...candidate, contexto: unknownApprovalContext() },
      changed: true,
    }
  }
  return { value: candidate, changed: false }
}

function sha256(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex')
}

async function waitForBoundSocket(path: string): Promise<Stats> {
  const deadline = Date.now() + LEGACY_GUARD_PATH_TIMEOUT_MS
  for (;;) {
    try {
      return await lstat(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || Date.now() >= deadline) throw error
      // macOS puede emitir `listening` una vuelta antes de publicar el pathname.
      // No se continúa la migración hasta capturar la identidad estable del inode.
      await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 5))
    }
  }
}

/** Lee JSONL sin retener el archivo ni una lista de líneas completa. */
async function streamLegacyLines(
  path: string,
  file: string,
  onLine: (line: string | null, lineNumber: number, raw: Buffer) => void,
): Promise<LegacySourceSummary> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const stats = await handle.stat()
  const uid = process.getuid?.()
  if (
    !stats.isFile() ||
    stats.nlink !== 1 ||
    (uid !== undefined && stats.uid !== uid) ||
    stats.size > MAX_LEGACY_FILE_BYTES
  ) {
    await handle.close()
    throw new Error(`${file} no es un archivo legacy privado y seguro`)
  }
  const input = createReadStream(path, { fd: handle.fd, autoClose: false, highWaterMark: 64 * 1024 })
  const digest = createHash('sha256')
  let bytes = 0
  let lineNumber = 0
  let pending: Buffer[] = []
  let pendingBytes = 0
  const utf8 = new TextDecoder('utf-8', { fatal: true })

  const append = (segment: Buffer): void => {
    if (segment.length === 0) return
    pendingBytes += segment.length
    if (pendingBytes > MAX_LEGACY_LINE_BYTES) {
      throw new Error(`${file}:${lineNumber + 1} excede el límite de línea legacy`)
    }
    pending.push(segment)
  }
  const emit = (): void => {
    lineNumber++
    const rawLine = pendingBytes === 0 ? Buffer.alloc(0) : Buffer.concat(pending, pendingBytes)
    const decoded = rawLine.at(-1) === 0x0d ? rawLine.subarray(0, rawLine.length - 1) : rawLine
    let line: string | null = null
    try {
      line = utf8.decode(decoded)
    } catch {
      // El caller conserva los bytes exactos en cuarentena. Sustituirlos por
      // U+FFFD podría convertir una entrada inválida en JSON aparentemente válido.
    }
    onLine(line, lineNumber, rawLine)
    pending = []
    pendingBytes = 0
  }

  try {
    for await (const raw of input) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
      bytes += chunk.length
      if (bytes > MAX_LEGACY_FILE_BYTES) throw new Error(`${file} excede el límite seguro de migración`)
      digest.update(chunk)
      let offset = 0
      for (;;) {
        const newline = chunk.indexOf(0x0a, offset)
        if (newline < 0) {
          append(chunk.subarray(offset))
          break
        }
        append(chunk.subarray(offset, newline))
        emit()
        offset = newline + 1
        if (offset === chunk.length) break
      }
    }
    if (pendingBytes > 0) emit()
    return { file, bytes, sha256: digest.digest('hex') }
  } finally {
    // El iterador async destruye el stream al salir por error. En Node 22 eso
    // puede cerrar también el FileHandle aunque `autoClose` sea falso; cerrar
    // de nuevo produciría EBADF y ocultaría la causa original.
    if (handle.fd >= 0) await handle.close()
  }
}

/**
 * Fuente durable de chats. SQLite aporta transacciones, migraciones y borrado
 * físico; todas las operaciones pasan por una cola para que un DELETE siempre
 * quede después de las escrituras que el cierre de la sesión drenó.
 */
export class ChatStore {
  #dbPromise: Promise<DatabaseSync> | null = null
  #cola: Promise<void> = Promise.resolve()
  #maintenanceTimer: ReturnType<typeof setTimeout> | undefined
  #maintenanceRequested = false

  constructor(
    private readonly raiz: string = raizDeChats(),
    private readonly purgeTimeoutMs = DEFAULT_PURGE_TIMEOUT_MS,
    private readonly legacySource: LegacyChatMigrationSource | null = configuredLegacyChatSource(),
  ) {
    if (!Number.isSafeInteger(purgeTimeoutMs) || purgeTimeoutMs < 1) {
      throw new Error('purgeTimeoutMs debe ser un entero positivo')
    }
  }

  rutaBaseDatos(): string {
    return join(this.raiz, DATABASE_NAME)
  }

  rutaReporteMigracionLegacy(): string {
    return join(this.raiz, LEGACY_QUARANTINE_REPORT)
  }

  /** Ruta antigua, expuesta solo para migración y pruebas de compatibilidad. */
  rutaDe(id: string): string {
    assertChatId(id)
    return join(this.raiz, `chat-${id}.jsonl`)
  }

  async anexar(id: string, evento: DurableChatEvent): Promise<number> {
    assertChatId(id)
    const valido = durableChatEventSchema.parse(evento)
    const payload = JSON.stringify(valido)
    if (Buffer.byteLength(payload, 'utf8') > MAX_INLINE_TOOL_PAYLOAD_LENGTH) {
      throw new Error(`evento de chat excede ${MAX_INLINE_TOOL_PAYLOAD_LENGTH} bytes`)
    }

    return this.#operar((db) => {
      this.#crearPlaceholder(db, id)
      return this.#insertarEvento(db, id, payload)
    })
  }

  /**
   * Persiste el binding nativo y su evento como una sola unidad. Un crash no
   * puede dejar un `sesion-agente` durable con `ChatInfo.sessionId` todavía
   * nulo, lo que reanudaría por error un thread distinto.
   */
  async anexarSesionAgente(info: ChatInfo, evento: Extract<DurableChatEvent, { t: 'sesion-agente' }>): Promise<number> {
    const valido = durableChatEventSchema.parse(evento)
    if (valido.t !== 'sesion-agente') throw new Error('se esperaba un evento de sesión nativa')
    const metadata = chatInfoSchema.parse({
      ...info,
      sessionId: valido.sessionId,
      ultimoMensaje: truncateChatPreview(info.ultimoMensaje),
    })
    if (metadata.id !== info.id || metadata.sessionId !== valido.sessionId) {
      throw new Error('el binding de sesión nativa no coincide con el chat')
    }
    const payload = JSON.stringify(valido)
    return this.#operar((db) => {
      let seq = 0
      this.#transaccion(db, () => {
        this.#upsertInfo(db, metadata)
        seq = this.#insertarEvento(db, metadata.id, payload)
      })
      return seq
    })
  }

  async leer(id: string): Promise<DurableChatEvent[]> {
    assertChatId(id)
    return this.#operar((db) => {
      const all: DurableChatEvent[] = []
      let cursor = 0
      while (true) {
        const page = this.#leerFilas(db, id, cursor, MAX_TRANSCRIPT_PAGE_EVENTS)
        all.push(...page.eventos)
        if (!page.hasMore || page.nextSeq <= cursor) return all
        cursor = page.nextSeq
      }
    })
  }

  async leerPagina(id: string, afterSeq = 0, limit = MAX_TRANSCRIPT_PAGE_EVENTS): Promise<TranscriptPage> {
    assertChatId(id)
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new Error('cursor de transcript inválido')
    const boundedLimit = Math.min(Math.max(1, limit), MAX_TRANSCRIPT_PAGE_EVENTS)
    return this.#operar((db) => this.#leerFilas(db, id, afterSeq, boundedLimit))
  }

  async leerPaginaAnterior(
    id: string,
    beforeSeq: number,
    limit = MAX_TRANSCRIPT_PAGE_EVENTS,
  ): Promise<BackwardTranscriptPage> {
    assertChatId(id)
    if (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1) throw new Error('cursor anterior de transcript inválido')
    const boundedLimit = Math.min(Math.max(1, limit), MAX_TRANSCRIPT_PAGE_EVENTS)
    return this.#operar((db) => this.#leerFilasAnteriores(db, id, beforeSeq, boundedLimit))
  }

  async leerTail(id: string, limit = MAX_TRANSCRIPT_PAGE_EVENTS): Promise<TranscriptTailPage> {
    assertChatId(id)
    const boundedLimit = Math.min(Math.max(1, limit), MAX_TRANSCRIPT_PAGE_EVENTS)
    return this.#operar((db) => {
      const row = db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM chat_events WHERE chat_id = ?')
        .get(id) as Row
      const throughSeq = Number(row.max_seq)
      if (!Number.isSafeInteger(throughSeq) || throughSeq < 0) throw new Error('high-watermark de transcript inválido')
      if (throughSeq === 0) {
        return { eventos: [], secuencias: [], beforeSeq: 1, hasOlder: false, throughSeq }
      }
      return {
        ...this.#leerFilasAnteriores(db, id, throughSeq + 1, boundedLimit),
        throughSeq,
      }
    })
  }

  async guardarInfo(info: ChatInfo): Promise<void> {
    const valida = chatInfoSchema.parse({
      ...info,
      ultimoMensaje: truncateChatPreview(info.ultimoMensaje),
    })
    await this.#operar((db) => {
      this.#transaccion(db, () => this.#upsertInfo(db, valida))
    })
  }

  /** Persiste la identidad portable sin confundirla con el thread nativo. */
  async guardarAgentThread(chatId: string, thread: AgentThread): Promise<void> {
    assertChatId(chatId)
    const valid = agentThreadSchema.parse(thread)
    await this.#operar((db) => {
      this.#transaccion(db, () => {
        this.#guardarAgentThreadInTransaction(db, chatId, valid)
      })
    })
  }

  /**
   * Vincula la identidad que entregó el provider en las tres proyecciones
   * durables. Solo admite null→valor o repetir exactamente el mismo valor.
   */
  async bindNativeThread(
    chatId: string,
    threadId: string,
    nativeThreadId: string,
    modelId: string | null,
    updatedAt: number,
  ): Promise<AgentThread> {
    assertChatId(chatId)
    if (threadId.length < 1 || threadId.length > 256) throw new Error('threadId inválido')
    if (nativeThreadId.length < 1 || nativeThreadId.length > 128) throw new Error('nativeThreadId inválido')
    if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) throw new Error('updatedAt inválido')
    return this.#operar((db) => {
      let result: AgentThread | null = null
      this.#transaccion(db, () => {
        const row = db
          .prepare(
            `SELECT thread_id, runtime_id, provider_id, model_id, native_thread_id,
                    status, created_at, updated_at
             FROM agent_threads WHERE chat_id = ?`,
          )
          .get(chatId) as Row | undefined
        if (row === undefined || row.thread_id !== threadId) {
          throw new Error(`el chat ${chatId} no pertenece al AgentThread ${threadId}`)
        }
        const valid = agentThreadSchema.parse({
          id: threadId,
          selection: {
            runtimeId: row.runtime_id,
            providerId: row.provider_id,
            modelId: modelId ?? row.model_id,
          },
          nativeThreadId,
          status: row.status,
          createdAt: row.created_at,
          updatedAt,
        })
        this.#guardarAgentThreadInTransaction(db, chatId, valid)
        const persisted = db
          .prepare(
            `SELECT thread_id, runtime_id, provider_id, model_id, native_thread_id,
                    status, created_at, updated_at
             FROM agent_threads WHERE chat_id = ?`,
          )
          .get(chatId) as Row
        result = agentThreadSchema.parse({
          id: persisted.thread_id,
          selection: {
            runtimeId: persisted.runtime_id,
            providerId: persisted.provider_id,
            modelId: persisted.model_id,
          },
          nativeThreadId: persisted.native_thread_id,
          status: persisted.status,
          createdAt: persisted.created_at,
          updatedAt: persisted.updated_at,
        })
      })
      if (result === null) throw new Error('bindNativeThread no produjo un AgentThread durable')
      return result
    })
  }

  #guardarAgentThreadInTransaction(db: DatabaseSync, chatId: string, valid: AgentThread): void {
    this.#crearPlaceholder(db, chatId)
    const existing = db
      .prepare(
        `SELECT thread_id, runtime_id, provider_id, model_id, native_thread_id,
                status, created_at, updated_at
         FROM agent_threads WHERE chat_id = ?`,
      )
      .get(chatId) as Row | undefined
    if (existing !== undefined) {
      if (existing.thread_id !== valid.id) {
        throw new Error(`el chat ${chatId} ya pertenece al AgentThread ${String(existing.thread_id)}`)
      }
      if (existing.runtime_id !== valid.selection.runtimeId || existing.provider_id !== valid.selection.providerId) {
        throw new Error(`la selección de AgentThread ${valid.id} es inmutable`)
      }
      if (
        existing.model_id !== null &&
        valid.selection.modelId !== null &&
        existing.model_id !== valid.selection.modelId
      ) {
        throw new Error(`el modelId de AgentThread ${valid.id} es inmutable una vez observado`)
      }
      if (Number(existing.created_at) !== valid.createdAt) {
        throw new Error(`AgentThread ${valid.id} cambió createdAt`)
      }
      if (valid.updatedAt < Number(existing.updated_at)) {
        throw new Error(`AgentThread ${valid.id} no puede regresar updatedAt`)
      }
      assertAgentThreadStatusTransition(String(existing.status) as AgentThread['status'], valid.status)
    }

    const binding = db
      .prepare('SELECT runtime_id, provider_id, model_id, native_session_id FROM runtime_bindings WHERE chat_id = ?')
      .get(chatId) as Row | undefined
    if (
      binding !== undefined &&
      (binding.runtime_id !== valid.selection.runtimeId || binding.provider_id !== valid.selection.providerId)
    ) {
      throw new Error(`la selección durable de ${chatId} no coincide con AgentThread`)
    }
    const modelCandidates = [binding?.model_id, existing?.model_id, valid.selection.modelId].filter(
      (value): value is string => value !== null && value !== undefined,
    )
    const modelId = modelCandidates[0] ?? null
    if (modelCandidates.some((value) => value !== modelId)) {
      throw new Error(`los modelId durables de ${chatId} son divergentes`)
    }
    const chat = db.prepare('SELECT session_id FROM chats WHERE id = ?').get(chatId) as Row
    const nativeCandidates = [
      chat.session_id,
      binding?.native_session_id,
      existing?.native_thread_id,
      valid.nativeThreadId,
    ].filter((value): value is string => value !== null && value !== undefined)
    const nativeThreadId = nativeCandidates[0] ?? null
    if (nativeCandidates.some((value) => value !== nativeThreadId)) {
      throw new Error(`las identidades nativas de ${chatId} son divergentes`)
    }

    db.prepare(
      `INSERT INTO runtime_bindings (chat_id, runtime_id, profile, provider_id, model_id, native_session_id)
       VALUES (?, ?, 'native-compat', ?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET
         model_id = excluded.model_id,
         native_session_id = excluded.native_session_id`,
    ).run(chatId, valid.selection.runtimeId, valid.selection.providerId, modelId, nativeThreadId)
    db.prepare('UPDATE chats SET session_id = ? WHERE id = ?').run(nativeThreadId, chatId)
    db.prepare(
      `INSERT INTO agent_threads (
         chat_id, thread_id, runtime_id, provider_id, model_id,
         native_thread_id, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET
         model_id = excluded.model_id,
         native_thread_id = excluded.native_thread_id,
         status = excluded.status,
         updated_at = excluded.updated_at`,
    ).run(
      chatId,
      valid.id,
      valid.selection.runtimeId,
      valid.selection.providerId,
      modelId,
      nativeThreadId,
      valid.status,
      valid.createdAt,
      valid.updatedAt,
    )
  }

  async leerAgentThread(chatId: string): Promise<AgentThread | null> {
    assertChatId(chatId)
    return this.#operar((db) => {
      const row = db
        .prepare(
          `SELECT thread_id, runtime_id, provider_id, model_id, native_thread_id,
                  status, created_at, updated_at
           FROM agent_threads WHERE chat_id = ?`,
        )
        .get(chatId) as Row | undefined
      if (row === undefined) return null
      return agentThreadSchema.parse({
        id: row.thread_id,
        selection: { runtimeId: row.runtime_id, providerId: row.provider_id, modelId: row.model_id },
        nativeThreadId: row.native_thread_id,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })
    })
  }

  /** @deprecated Solo migraciones/fixtures. Producción debe usar applyAgentMutation. */
  async guardarAgentTurn(turn: AgentTurn): Promise<void> {
    const valid = agentTurnSchema.parse(turn)
    await this.#operar((db) => {
      this.#transaccion(db, () => {
        const existing = db
          .prepare('SELECT thread_id, status, created_at, completed_at FROM agent_turns WHERE turn_id = ?')
          .get(valid.id) as Row | undefined
        if (existing !== undefined) assertAgentTurnTransition(existing, valid)
        const owner = db.prepare('SELECT status FROM agent_threads WHERE thread_id = ?').get(valid.threadId) as
          Row | undefined
        if (owner === undefined) throw new Error(`AgentTurn referencia AgentThread inexistente ${valid.threadId}`)
        if (!TERMINAL_AGENT_TURN_STATUSES.has(valid.status) && owner.status !== 'active') {
          throw new Error(`AgentThread ${valid.threadId} no está activo`)
        }
        if (!TERMINAL_AGENT_TURN_STATUSES.has(valid.status)) {
          const otherLive = db
            .prepare(
              `SELECT turn_id FROM agent_turns
               WHERE thread_id = ? AND turn_id <> ?
                 AND status IN ('pending', 'running', 'waiting-approval')
               ORDER BY created_at, turn_id LIMIT 1`,
            )
            .get(valid.threadId, valid.id) as Row | undefined
          if (otherLive !== undefined) {
            throw new Error(`AgentThread ${valid.threadId} ya tiene el turn vivo ${String(otherLive.turn_id)}`)
          }
        } else {
          const liveItem = db
            .prepare(
              `SELECT item_id FROM agent_items
               WHERE thread_id = ? AND turn_id = ? AND status IN ('streaming', 'waiting-approval')
               ORDER BY created_at, item_id LIMIT 1`,
            )
            .get(valid.threadId, valid.id) as Row | undefined
          if (liveItem !== undefined) {
            throw new Error(`AgentTurn ${valid.id} no puede cerrarse con AgentItem vivo ${String(liveItem.item_id)}`)
          }
        }
        db.prepare(
          `INSERT INTO agent_turns (turn_id, thread_id, status, created_at, completed_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(turn_id) DO UPDATE SET
             status = excluded.status,
             completed_at = excluded.completed_at`,
        ).run(valid.id, valid.threadId, valid.status, valid.createdAt, valid.completedAt)
      })
    })
  }

  async leerAgentTurn(turnId: string): Promise<AgentTurn | null> {
    if (turnId.length < 1 || turnId.length > 256) throw new Error('turnId inválido')
    return this.#operar((db) => {
      const row = db
        .prepare('SELECT thread_id, status, created_at, completed_at FROM agent_turns WHERE turn_id = ?')
        .get(turnId) as Row | undefined
      if (row === undefined) return null
      return agentTurnSchema.parse({
        id: turnId,
        threadId: row.thread_id,
        status: row.status,
        createdAt: row.created_at,
        completedAt: row.completed_at,
      })
    })
  }

  /** @deprecated Solo migraciones/fixtures. Producción debe usar applyAgentMutation. */
  async guardarAgentItem(item: AgentItem): Promise<void> {
    const valid = agentItemSchema.parse(item)
    const payload = JSON.stringify(valid.payload)
    if (Buffer.byteLength(payload, 'utf8') > MAX_INLINE_TOOL_PAYLOAD_LENGTH) {
      throw new Error('payload de AgentItem excesivo')
    }
    await this.#operar((db) => {
      this.#transaccion(db, () => {
        const owner = db.prepare('SELECT thread_id, status FROM agent_turns WHERE turn_id = ?').get(valid.turnId) as
          Row | undefined
        if (owner === undefined) throw new Error(`AgentItem referencia AgentTurn inexistente ${valid.turnId}`)
        if (owner.thread_id !== valid.threadId) throw new Error(`AgentItem ${valid.id} no pertenece a su AgentTurn`)
        if (TERMINAL_AGENT_TURN_STATUSES.has(String(owner.status) as AgentTurn['status'])) {
          throw new Error(`AgentItem ${valid.id} no puede mutarse después del cierre de su AgentTurn`)
        }
        const existing = db
          .prepare(
            `SELECT thread_id, turn_id, kind, status, created_at, completed_at, payload
             FROM agent_items WHERE item_id = ?`,
          )
          .get(valid.id) as Row | undefined
        if (existing !== undefined) assertAgentItemTransition(existing, valid)
        db.prepare(
          `INSERT INTO agent_items (
             item_id, thread_id, turn_id, kind, status, created_at, completed_at, payload
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(item_id) DO UPDATE SET
             status = excluded.status,
             completed_at = excluded.completed_at,
             payload = excluded.payload`,
        ).run(
          valid.id,
          valid.threadId,
          valid.turnId,
          valid.kind,
          valid.status,
          valid.createdAt,
          valid.completedAt,
          payload,
        )
      })
    })
  }

  async leerAgentItem(itemId: string): Promise<AgentItem | null> {
    if (itemId.length < 1 || itemId.length > 256) throw new Error('itemId inválido')
    return this.#operar((db) => {
      const row = db
        .prepare(
          `SELECT thread_id, turn_id, kind, status, created_at, completed_at, payload
           FROM agent_items WHERE item_id = ?`,
        )
        .get(itemId) as Row | undefined
      if (row === undefined) return null
      const payload = String(row.payload)
      if (Buffer.byteLength(payload, 'utf8') > MAX_INLINE_TOOL_PAYLOAD_LENGTH) {
        throw new Error(`payload excesivo en AgentItem ${itemId}`)
      }
      return agentItemSchema.parse({
        id: itemId,
        threadId: row.thread_id,
        turnId: row.turn_id,
        kind: row.kind,
        status: row.status,
        createdAt: row.created_at,
        completedAt: row.completed_at,
        payload: JSON.parse(payload),
      })
    })
  }

  /**
   * Aplica materialización + evento con un único commit. `mutationId` es la
   * frontera de retry: repetir la misma intención devuelve el evento original;
   * reutilizar la clave con otra intención falla cerrado.
   */
  async applyAgentMutation(mutation: AgentMutation): Promise<AppliedAgentMutation> {
    const prepared = prepareAgentMutation(mutation)
    return this.#operar((db) => {
      let applied: AppliedAgentMutation | null = null
      this.#transaccion(db, () => {
        applied = this.#applyAgentMutationInTransaction(db, prepared)
      })
      if (applied === null) throw new Error('AgentMutation no produjo resultado durable')
      return applied
    })
  }

  #applyAgentMutationInTransaction(
    db: DatabaseSync,
    mutation: PreparedAgentMutation,
    options: ApplyAgentMutationOptions = {},
  ): AppliedAgentMutation {
    const priorMutation = db
      .prepare(
        `SELECT fingerprint, event_seq, legacy_event_seq
         FROM agent_mutations WHERE thread_id = ? AND mutation_id = ?`,
      )
      .get(mutation.threadId, mutation.mutationId) as Row | undefined
    if (priorMutation !== undefined) {
      if (priorMutation.fingerprint !== mutation.fingerprint) {
        throw new Error(`AgentMutation divergente para mutationId ${mutation.mutationId}`)
      }
      const row = db
        .prepare(
          `SELECT seq, schema_version, turn_id, item_id, timestamp, type, durability, payload
           FROM agent_events WHERE thread_id = ? AND seq = ?`,
        )
        .get(mutation.threadId, Number(priorMutation.event_seq)) as Row | undefined
      if (row === undefined) throw new Error(`AgentMutation ${mutation.mutationId} perdió su AgentEvent durable`)
      if (priorMutation.legacy_event_seq !== null) {
        const thread = db.prepare('SELECT chat_id FROM agent_threads WHERE thread_id = ?').get(mutation.threadId) as
          Row | undefined
        if (thread === undefined) throw new Error(`AgentMutation ${mutation.mutationId} perdió su AgentThread`)
        const legacy = db
          .prepare('SELECT payload FROM chat_events WHERE chat_id = ? AND seq = ?')
          .get(String(thread.chat_id), Number(priorMutation.legacy_event_seq)) as Row | undefined
        if (legacy === undefined || legacy.payload !== JSON.stringify(mutation.legacyEvent)) {
          throw new Error(`AgentMutation ${mutation.mutationId} perdió su proyección legacy durable`)
        }
      }
      return {
        event: parseAgentEventRow(mutation.threadId, row),
        legacyEventSeq: priorMutation.legacy_event_seq === null ? null : Number(priorMutation.legacy_event_seq),
        replayed: true,
      }
    }

    const thread = db
      .prepare('SELECT chat_id, status, created_at, updated_at FROM agent_threads WHERE thread_id = ?')
      .get(mutation.threadId) as Row | undefined
    if (thread === undefined) throw new Error(`AgentMutation referencia AgentThread inexistente ${mutation.threadId}`)
    if (!options.allowInactiveThread && thread.status !== 'active') {
      throw new Error(`AgentThread ${mutation.threadId} no está activo`)
    }

    const highWatermark = db
      .prepare(
        `SELECT COALESCE(MAX(seq), 0) AS seq, COALESCE(MAX(timestamp), 0) AS timestamp
         FROM agent_events WHERE thread_id = ?`,
      )
      .get(mutation.threadId) as Row
    const seq = Number(highWatermark.seq) + 1
    let timestamp = Math.max(Date.now(), Number(thread.updated_at), Number(highWatermark.timestamp) + 1)
    if (!Number.isSafeInteger(seq) || seq < 1 || !Number.isSafeInteger(timestamp) || timestamp < 0) {
      throw new Error('reloj durable de AgentEvent inválido')
    }

    const turn = db
      .prepare('SELECT thread_id, status, created_at, completed_at FROM agent_turns WHERE turn_id = ?')
      .get(mutation.turnId) as Row | undefined
    if (turn !== undefined && turn.thread_id !== mutation.threadId) {
      throw new Error(`AgentTurn ${mutation.turnId} ya pertenece a otro thread`)
    }
    if (turn !== undefined) timestamp = Math.max(timestamp, Number(turn.created_at))

    const started = db
      .prepare(
        `SELECT seq FROM agent_events
         WHERE thread_id = ? AND turn_id = ? AND type = 'turn.started'
         ORDER BY seq LIMIT 1`,
      )
      .get(mutation.threadId, mutation.turnId) as Row | undefined
    const terminal = db
      .prepare(
        `SELECT seq, type FROM agent_events
         WHERE thread_id = ? AND turn_id = ?
           AND type IN ('turn.completed', 'turn.interrupted', 'turn.failed')
         ORDER BY seq LIMIT 1`,
      )
      .get(mutation.threadId, mutation.turnId) as Row | undefined

    const requireLiveTurn = (): Row => {
      if (turn === undefined) throw new Error(`AgentMutation referencia AgentTurn inexistente ${mutation.turnId}`)
      const status = String(turn.status) as AgentTurn['status']
      if (TERMINAL_AGENT_TURN_STATUSES.has(status) || terminal !== undefined) {
        throw new Error(`AgentTurn ${mutation.turnId} ya terminó; no admite eventos posteriores`)
      }
      if (started === undefined && !options.allowMissingTurnStarted) {
        throw new Error(`AgentTurn ${mutation.turnId} no tiene turn.started durable`)
      }
      return turn
    }

    switch (mutation.type) {
      case 'turn.started': {
        if (terminal !== undefined) throw new Error(`AgentTurn ${mutation.turnId} ya terminó`)
        if (started !== undefined) throw new Error(`AgentTurn ${mutation.turnId} ya tiene turn.started durable`)
        const otherLive = db
          .prepare(
            `SELECT turn_id FROM agent_turns
             WHERE thread_id = ? AND turn_id <> ?
               AND status IN ('pending', 'running', 'waiting-approval')
             ORDER BY created_at, turn_id LIMIT 1`,
          )
          .get(mutation.threadId, mutation.turnId) as Row | undefined
        if (otherLive !== undefined) {
          throw new Error(`AgentThread ${mutation.threadId} ya tiene el turn vivo ${String(otherLive.turn_id)}`)
        }
        if (turn === undefined) {
          db.prepare(
            `INSERT INTO agent_turns (turn_id, thread_id, status, created_at, completed_at)
             VALUES (?, ?, 'running', ?, NULL)`,
          ).run(mutation.turnId, mutation.threadId, timestamp)
        } else {
          const status = String(turn.status) as AgentTurn['status']
          if (status !== 'pending' && status !== 'running') {
            throw new Error(`AgentTurn ${mutation.turnId} no puede iniciar desde ${status}`)
          }
          db.prepare("UPDATE agent_turns SET status = 'running', completed_at = NULL WHERE turn_id = ?").run(
            mutation.turnId,
          )
        }
        break
      }
      case 'turn.completed':
      case 'turn.interrupted':
      case 'turn.failed': {
        requireLiveTurn()
        const liveItems = db
          .prepare(
            `SELECT item_id FROM agent_items
             WHERE thread_id = ? AND turn_id = ? AND status IN ('streaming', 'waiting-approval')
             ORDER BY created_at, item_id`,
          )
          .all(mutation.threadId, mutation.turnId) as Row[]
        if (mutation.type === 'turn.completed' && liveItems.length > 0) {
          throw new Error(`AgentTurn ${mutation.turnId} no puede completarse con AgentItem vivos`)
        }
        if (mutation.type !== 'turn.completed' && liveItems.length > 0) {
          const itemStatus: AgentItem['status'] = mutation.type === 'turn.failed' ? 'failed' : 'interrupted'
          db.prepare(
            `UPDATE agent_items SET status = ?, completed_at = ?
             WHERE thread_id = ? AND turn_id = ? AND status IN ('streaming', 'waiting-approval')`,
          ).run(itemStatus, timestamp, mutation.threadId, mutation.turnId)
        }
        const status: AgentTurn['status'] =
          mutation.type === 'turn.completed' ? 'completed' : mutation.type === 'turn.failed' ? 'failed' : 'interrupted'
        db.prepare('UPDATE agent_turns SET status = ?, completed_at = ? WHERE turn_id = ?').run(
          status,
          timestamp,
          mutation.turnId,
        )
        db.prepare("UPDATE chats SET estado = 'waiting', ultima_actividad = MAX(ultima_actividad, ?) WHERE id = ?").run(
          timestamp,
          String(thread.chat_id),
        )
        break
      }
      case 'item.started': {
        const liveTurn = requireLiveTurn()
        if (liveTurn.status !== 'running' && liveTurn.status !== 'waiting-approval') {
          throw new Error(`AgentTurn ${mutation.turnId} no acepta item.started desde ${String(liveTurn.status)}`)
        }
        const existing = db
          .prepare('SELECT thread_id, turn_id FROM agent_items WHERE item_id = ?')
          .get(mutation.item!.id) as Row | undefined
        if (existing !== undefined) {
          if (existing.thread_id !== mutation.threadId || existing.turn_id !== mutation.turnId) {
            throw new Error(`AgentItem ${mutation.item!.id} ya pertenece a otro padre`)
          }
          throw new Error(`AgentItem ${mutation.item!.id} ya fue iniciado`)
        }
        db.prepare(
          `INSERT INTO agent_items (
             item_id, thread_id, turn_id, kind, status, created_at, completed_at, payload
           ) VALUES (?, ?, ?, ?, 'streaming', ?, NULL, ?)`,
        ).run(
          mutation.item!.id,
          mutation.threadId,
          mutation.turnId,
          mutation.item!.kind,
          timestamp,
          JSON.stringify(mutation.item!.payload),
        )
        break
      }
      case 'item.completed': {
        const liveTurn = requireLiveTurn()
        if (liveTurn.status !== 'running' && liveTurn.status !== 'waiting-approval') {
          throw new Error(`AgentTurn ${mutation.turnId} no acepta item.completed desde ${String(liveTurn.status)}`)
        }
        const existing = db
          .prepare(
            `SELECT thread_id, turn_id, kind, status, created_at, completed_at
             FROM agent_items WHERE item_id = ?`,
          )
          .get(mutation.item!.id) as Row | undefined
        if (existing === undefined) {
          // Algunos providers solo entregan el snapshot terminal de un item.
          // La ausencia de item.started se conserva honestamente en el log:
          // materializamos el item terminal y su único AgentEvent en este
          // mismo commit, sin inventar una frontera provider.
          db.prepare(
            `INSERT INTO agent_items (
               item_id, thread_id, turn_id, kind, status, created_at, completed_at, payload
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            mutation.item!.id,
            mutation.threadId,
            mutation.turnId,
            mutation.item!.kind,
            mutation.item!.status,
            timestamp,
            timestamp,
            JSON.stringify(mutation.item!.payload),
          )
          break
        }
        if (
          existing.thread_id !== mutation.threadId ||
          existing.turn_id !== mutation.turnId ||
          existing.kind !== mutation.item!.kind
        ) {
          throw new Error(`AgentItem ${mutation.item!.id} no pertenece al padre o kind de la mutación`)
        }
        if (TERMINAL_AGENT_ITEM_STATUSES.has(String(existing.status) as AgentItem['status'])) {
          throw new Error(`AgentItem ${mutation.item!.id} terminal no puede mutarse`)
        }
        const itemStarted = db
          .prepare(
            `SELECT seq FROM agent_events
             WHERE thread_id = ? AND turn_id = ? AND item_id = ? AND type = 'item.started'
             ORDER BY seq LIMIT 1`,
          )
          .get(mutation.threadId, mutation.turnId, mutation.item!.id) as Row | undefined
        if (itemStarted === undefined) {
          throw new Error(`AgentItem ${mutation.item!.id} no tiene item.started durable`)
        }
        timestamp = Math.max(timestamp, Number(existing.created_at))
        db.prepare('UPDATE agent_items SET status = ?, completed_at = ?, payload = ? WHERE item_id = ?').run(
          mutation.item!.status,
          timestamp,
          JSON.stringify(mutation.item!.payload),
          mutation.item!.id,
        )
        break
      }
      case 'approval.requested': {
        const liveTurn = requireLiveTurn()
        if (liveTurn.status !== 'running' && liveTurn.status !== 'waiting-approval') {
          throw new Error(`AgentTurn ${mutation.turnId} no acepta approval.requested desde ${String(liveTurn.status)}`)
        }
        const existing = db
          .prepare('SELECT thread_id, turn_id FROM agent_items WHERE item_id = ?')
          .get(mutation.item!.id) as Row | undefined
        if (existing !== undefined) throw new Error(`AgentItem approval ${mutation.item!.id} ya existe`)
        db.prepare(
          `INSERT INTO agent_items (
             item_id, thread_id, turn_id, kind, status, created_at, completed_at, payload
           ) VALUES (?, ?, ?, 'approval', 'waiting-approval', ?, NULL, ?)`,
        ).run(mutation.item!.id, mutation.threadId, mutation.turnId, timestamp, JSON.stringify(mutation.item!.payload))
        db.prepare("UPDATE agent_turns SET status = 'waiting-approval' WHERE turn_id = ?").run(mutation.turnId)
        break
      }
      case 'approval.resolved': {
        const liveTurn = requireLiveTurn()
        const requested = db
          .prepare(
            `SELECT seq FROM agent_events
             WHERE thread_id = ? AND turn_id = ? AND item_id = ? AND type = 'approval.requested'
             ORDER BY seq LIMIT 1`,
          )
          .get(mutation.threadId, mutation.turnId, mutation.item!.id) as Row | undefined
        if (requested === undefined) {
          throw new Error(`approval.resolved requiere approval.requested previo para ${mutation.item!.id}`)
        }
        if (liveTurn.status !== 'running' && liveTurn.status !== 'waiting-approval') {
          throw new Error(
            `AgentTurn ${mutation.turnId} no admite resolver aprobaciones desde ${String(liveTurn.status)}`,
          )
        }
        const existing = db
          .prepare(
            `SELECT thread_id, turn_id, kind, status, created_at, completed_at
             FROM agent_items WHERE item_id = ?`,
          )
          .get(mutation.item!.id) as Row | undefined
        if (
          existing === undefined ||
          existing.thread_id !== mutation.threadId ||
          existing.turn_id !== mutation.turnId ||
          existing.kind !== 'approval'
        ) {
          throw new Error(`AgentItem approval ${mutation.item!.id} no pertenece al turno`)
        }
        const terminalItem = TERMINAL_AGENT_ITEM_STATUSES.has(String(existing.status) as AgentItem['status'])
        const revokingBeforeEffect = mutation.approval?.kind === 'cancel' && terminalItem
        if (terminalItem && !revokingBeforeEffect) {
          throw new Error(`AgentItem ${mutation.item!.id} terminal no puede mutarse`)
        }
        if (!terminalItem && existing.status !== 'waiting-approval') {
          throw new Error(`AgentItem approval ${mutation.item!.id} no espera resolución`)
        }
        if (revokingBeforeEffect) {
          const durableDecision = db
            .prepare('SELECT decision FROM approvals WHERE id = ? AND chat_id = ?')
            .get(mutation.item!.id, String(thread.chat_id)) as Row | undefined
          if (
            durableDecision === undefined ||
            durableDecision.decision === null ||
            durableDecision.decision === 'cancelled'
          ) {
            throw new Error(`approval cancel no puede revocar ${String(durableDecision?.decision ?? 'ausente')}`)
          }
        }
        timestamp = Math.max(timestamp, Number(existing.created_at))
        db.prepare('UPDATE agent_items SET status = ?, completed_at = ?, payload = ? WHERE item_id = ?').run(
          mutation.item!.status,
          timestamp,
          JSON.stringify(mutation.item!.payload),
          mutation.item!.id,
        )
        const otherPending = db
          .prepare(
            `SELECT COUNT(*) AS total FROM agent_items
             WHERE thread_id = ? AND turn_id = ? AND item_id <> ? AND kind = 'approval'
               AND status = 'waiting-approval'`,
          )
          .get(mutation.threadId, mutation.turnId, mutation.item!.id) as Row
        db.prepare('UPDATE agent_turns SET status = ? WHERE turn_id = ?').run(
          Number(otherPending.total) > 0 ? 'waiting-approval' : 'running',
          mutation.turnId,
        )
        break
      }
      case 'usage.updated': {
        requireLiveTurn()
        break
      }
    }

    if (mutation.approval !== null) {
      this.#applyApprovalTransitionInTransaction(db, String(thread.chat_id), mutation, timestamp)
    }

    const event = agentEventSchema.parse({
      schemaVersion: 1,
      threadId: mutation.threadId,
      turnId: mutation.turnId,
      ...(mutation.item === null ? {} : { itemId: mutation.item.id }),
      seq,
      timestamp,
      type: mutation.type,
      durability: 'durable',
      payload: mutation.payload,
    })
    db.prepare(
      `INSERT INTO agent_events (
         thread_id, seq, schema_version, turn_id, item_id, timestamp, type, durability, payload
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      event.threadId,
      event.seq,
      event.schemaVersion,
      event.turnId,
      event.itemId ?? null,
      event.timestamp,
      event.type,
      event.durability,
      JSON.stringify(event.payload),
    )
    const legacyEventSeq =
      mutation.legacyEvent === null
        ? null
        : this.#insertarEvento(db, String(thread.chat_id), JSON.stringify(mutation.legacyEvent), timestamp)
    db.prepare(
      `INSERT INTO agent_mutations (
         thread_id, mutation_id, fingerprint, event_seq, legacy_event_seq
       ) VALUES (?, ?, ?, ?, ?)`,
    ).run(mutation.threadId, mutation.mutationId, mutation.fingerprint, event.seq, legacyEventSeq)
    db.prepare('UPDATE agent_threads SET updated_at = ? WHERE thread_id = ?').run(timestamp, mutation.threadId)
    return { event, legacyEventSeq, replayed: false }
  }

  #applyApprovalTransitionInTransaction(
    db: DatabaseSync,
    chatId: string,
    mutation: PreparedAgentMutation,
    timestamp: number,
  ): void {
    const transition = mutation.approval
    if (transition === null || mutation.legacyEvent === null) {
      throw new Error('transición de approval incompleta')
    }
    if (transition.kind === 'request') {
      const requestPayload = JSON.stringify(mutation.legacyEvent)
      db.prepare(
        'INSERT INTO approvals (id, chat_id, payload, decision, created_at, decided_at) VALUES (?, ?, ?, NULL, ?, NULL)',
      ).run(transition.approvalId, chatId, requestPayload, timestamp)
      db.prepare('INSERT INTO audit (chat_id, kind, payload, created_at) VALUES (?, ?, ?, ?)').run(
        chatId,
        'approval-requested',
        requestPayload,
        timestamp,
      )
      db.prepare(
        "UPDATE chats SET estado = 'needs-approval', ultima_actividad = MAX(ultima_actividad, ?) WHERE id = ?",
      ).run(timestamp, chatId)
      return
    }

    const decision: AgentApprovalDecision = transition.kind === 'cancel' ? 'cancelled' : transition.decision
    const current = db
      .prepare('SELECT decision FROM approvals WHERE id = ? AND chat_id = ?')
      .get(transition.approvalId, chatId) as Row | undefined
    if (current === undefined) throw new Error(`approval inexistente ${transition.approvalId}`)
    if (current.decision !== null && transition.kind !== 'cancel') {
      throw new Error(`approval ${transition.approvalId} ya fue decidida`)
    }
    if (current.decision === 'cancelled') {
      throw new Error(`approval ${transition.approvalId} ya fue cancelada`)
    }
    db.prepare('UPDATE approvals SET decision = ?, decided_at = ? WHERE id = ? AND chat_id = ?').run(
      decision,
      timestamp,
      transition.approvalId,
      chatId,
    )
    // Deliberadamente allowlisted: ninguna respuesta, input actualizado ni
    // razón libre llega a SQLite. La causa de cancelación queda categorizada.
    const auditPayload = JSON.stringify({
      approvalId: transition.approvalId,
      decision,
      ...(transition.kind === 'cancel' ? { reason: 'host-cancelled' } : {}),
    })
    db.prepare('INSERT INTO audit (chat_id, kind, payload, created_at) VALUES (?, ?, ?, ?)').run(
      chatId,
      transition.kind === 'cancel' ? 'approval-cancelled-before-effect' : 'approval-decided',
      auditPayload,
      timestamp,
    )
    const pending = db
      .prepare('SELECT COUNT(*) AS total FROM approvals WHERE chat_id = ? AND decision IS NULL')
      .get(chatId) as Row
    db.prepare('UPDATE chats SET estado = ?, ultima_actividad = MAX(ultima_actividad, ?) WHERE id = ?').run(
      Number(pending.total) > 0 ? 'needs-approval' : 'working',
      timestamp,
      chatId,
    )
  }

  /**
   * @deprecated Solo migraciones/fixtures. Producción debe usar
   * applyAgentMutation para no separar materialización y evento.
   */
  async anexarAgentEvent(event: AgentEvent): Promise<number> {
    const valid = agentEventSchema.parse(event)
    if (valid.durability !== 'durable') {
      throw new Error('los AgentEvent efímeros solo pertenecen al stream vivo')
    }
    const payload = JSON.stringify(valid.payload)
    if (Buffer.byteLength(payload, 'utf8') > MAX_INLINE_TOOL_PAYLOAD_LENGTH) {
      throw new Error('payload de AgentEvent excesivo')
    }
    return this.#operar((db) => {
      let inserted = valid.seq
      this.#transaccion(db, () => {
        const existing = db
          .prepare(
            `SELECT schema_version, turn_id, item_id, timestamp, type, durability, payload
             FROM agent_events WHERE thread_id = ? AND seq = ?`,
          )
          .get(valid.threadId, valid.seq) as Row | undefined
        if (existing !== undefined) {
          const same =
            Number(existing.schema_version) === valid.schemaVersion &&
            existing.turn_id === valid.turnId &&
            existing.item_id === (valid.itemId ?? null) &&
            Number(existing.timestamp) === valid.timestamp &&
            existing.type === valid.type &&
            existing.durability === valid.durability &&
            existing.payload === payload
          if (!same) throw new Error(`AgentEvent divergente en seq ${valid.seq}`)
          return
        }
        const turn = db.prepare('SELECT thread_id, status FROM agent_turns WHERE turn_id = ?').get(valid.turnId) as
          Row | undefined
        if (turn === undefined) throw new Error(`AgentEvent referencia AgentTurn inexistente ${valid.turnId}`)
        if (turn.thread_id !== valid.threadId) {
          throw new Error(`AgentTurn ${valid.turnId} no pertenece al thread ${valid.threadId}`)
        }
        if (TERMINAL_AGENT_TURN_STATUSES.has(String(turn.status) as AgentTurn['status'])) {
          throw new Error(`AgentTurn ${valid.turnId} ya tiene estado terminal durable`)
        }
        if (valid.itemId !== undefined) {
          const item = db
            .prepare('SELECT thread_id, turn_id, kind, status, created_at FROM agent_items WHERE item_id = ?')
            .get(valid.itemId) as Row | undefined
          if (item === undefined) throw new Error(`AgentEvent referencia AgentItem inexistente ${valid.itemId}`)
          if (item.thread_id !== valid.threadId || item.turn_id !== valid.turnId) {
            throw new Error(`AgentItem ${valid.itemId} no pertenece al thread y turno del AgentEvent`)
          }
          if (valid.type === 'item.completed') {
            if (
              Object.keys(valid.payload).length !== 2 ||
              !Object.hasOwn(valid.payload, 'status') ||
              !Object.hasOwn(valid.payload, 'payload')
            ) {
              throw new Error('item.completed requiere snapshot terminal reconstruible')
            }
            const snapshot = agentItemSchema.parse({
              id: valid.itemId,
              threadId: valid.threadId,
              turnId: valid.turnId,
              kind: item.kind,
              status: valid.payload.status,
              createdAt: item.created_at,
              completedAt: Math.max(valid.timestamp, Number(item.created_at)),
              payload: valid.payload.payload,
            })
            if (!TERMINAL_AGENT_ITEM_STATUSES.has(snapshot.status) || snapshot.kind === 'approval') {
              throw new Error('item.completed contiene snapshot terminal inválido')
            }
          }
        }
        if (valid.type === 'approval.resolved') {
          const requested = db
            .prepare(
              `SELECT seq FROM agent_events
               WHERE thread_id = ? AND turn_id = ? AND item_id = ? AND type = 'approval.requested'
               ORDER BY seq LIMIT 1`,
            )
            .get(valid.threadId, valid.turnId, valid.itemId!) as Row | undefined
          if (requested === undefined) {
            throw new Error(`approval.resolved requiere approval.requested previo para ${valid.itemId!}`)
          }
        }
        const terminal = db
          .prepare(
            `SELECT seq, type FROM agent_events
             WHERE thread_id = ? AND turn_id = ?
               AND type IN ('turn.completed', 'turn.interrupted', 'turn.failed')
             ORDER BY seq LIMIT 1`,
          )
          .get(valid.threadId, valid.turnId) as Row | undefined
        if (terminal !== undefined) {
          throw new Error(
            `AgentTurn ${valid.turnId} ya terminó con ${String(terminal.type)} en seq ${String(terminal.seq)}`,
          )
        }
        const current = db
          .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM agent_events WHERE thread_id = ?')
          .get(valid.threadId) as Row
        const expected = Number(current.seq) + 1
        if (valid.seq !== expected) throw new Error(`se esperaba AgentEvent seq ${expected}, recibido ${valid.seq}`)
        db.prepare(
          `INSERT INTO agent_events (
             thread_id, seq, schema_version, turn_id, item_id, timestamp, type, durability, payload
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          valid.threadId,
          valid.seq,
          valid.schemaVersion,
          valid.turnId,
          valid.itemId ?? null,
          valid.timestamp,
          valid.type,
          valid.durability,
          payload,
        )
        inserted = valid.seq
      })
      return inserted
    })
  }

  async leerAgentEvents(threadId: string, afterSeq = 0, limit = MAX_TRANSCRIPT_PAGE_EVENTS): Promise<AgentEvent[]> {
    if (threadId.length < 1 || threadId.length > 256) throw new Error('threadId inválido')
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new Error('cursor de AgentEvent inválido')
    const boundedLimit = Math.min(Math.max(1, limit), MAX_TRANSCRIPT_PAGE_EVENTS)
    return this.#operar((db) => {
      const rows = db
        .prepare(
          `SELECT seq, schema_version, turn_id, item_id, timestamp, type, durability, payload
           FROM agent_events WHERE thread_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
        )
        .all(threadId, afterSeq, boundedLimit) as Row[]
      return rows.map((row) => {
        const payload = String(row.payload)
        if (Buffer.byteLength(payload, 'utf8') > MAX_INLINE_TOOL_PAYLOAD_LENGTH) {
          throw new Error(`payload excesivo en AgentEvent seq ${String(row.seq)}`)
        }
        return agentEventSchema.parse({
          schemaVersion: row.schema_version,
          threadId,
          turnId: row.turn_id,
          ...(row.item_id === null ? {} : { itemId: row.item_id }),
          seq: row.seq,
          timestamp: row.timestamp,
          type: row.type,
          durability: row.durability,
          payload: JSON.parse(payload),
        })
      })
    })
  }

  /** Registra la solicitud y su auditoría antes de exponerla al usuario. */
  async registrarAprobacion(
    id: string,
    chatId: string,
    evento: Extract<DurableChatEvent, { t: 'pide-aprobacion' | 'pide-respuesta' }>,
  ): Promise<void> {
    assertApprovalId(id)
    assertChatId(chatId)
    if (evento.t !== 'pide-aprobacion' && evento.t !== 'pide-respuesta') {
      throw new Error('solo una solicitud pendiente puede registrarse como aprobación')
    }
    const payload = JSON.stringify(durableChatEventSchema.parse(evento))
    if (Buffer.byteLength(payload) > MAX_INLINE_TOOL_PAYLOAD_LENGTH) {
      throw new Error('payload de aprobación excesivo')
    }
    await this.#operar((db) => {
      this.#transaccion(db, () => {
        this.#crearPlaceholder(db, chatId)
        const now = Date.now()
        db.prepare(
          'INSERT INTO approvals (id, chat_id, payload, decision, created_at, decided_at) VALUES (?, ?, ?, NULL, ?, NULL)',
        ).run(id, chatId, payload, now)
        db.prepare('INSERT INTO audit (chat_id, kind, payload, created_at) VALUES (?, ?, ?, ?)').run(
          chatId,
          'approval-requested',
          payload,
          now,
        )
      })
    })
  }

  /**
   * Decide una solicitud una sola vez. Repetir exactamente la misma decisión
   * es idempotente; una decisión distinta falla cerrada.
   */
  async resolverAprobacion(
    id: string,
    chatId: string,
    decision: 'approved' | 'denied' | 'answered' | 'cancelled',
    auditPayload: Record<string, unknown>,
    resolution: Extract<DurableChatEvent, { t: 'solicitud-resuelta' }>,
  ): Promise<ApprovalDecisionResult> {
    assertApprovalId(id)
    assertChatId(chatId)
    const expectedResult =
      decision === 'approved'
        ? 'aprobada'
        : decision === 'denied'
          ? 'denegada'
          : decision === 'answered'
            ? 'respondida'
            : 'cancelada'
    const validResolution = durableChatEventSchema.parse(resolution)
    if (
      validResolution.t !== 'solicitud-resuelta' ||
      validResolution.id !== id ||
      validResolution.resultado !== expectedResult
    ) {
      throw new Error('el evento terminal no coincide con la decisión de aprobación')
    }
    const audit = JSON.stringify(auditPayload)
    const resolutionPayload = JSON.stringify(validResolution)
    if (Buffer.byteLength(audit) > MAX_INLINE_TOOL_PAYLOAD_LENGTH) {
      throw new Error('auditoría de aprobación excesiva')
    }
    return this.#operar((db) => {
      let accepted = false
      let eventSeq: number | null = null
      this.#transaccion(db, () => {
        const current = db.prepare('SELECT decision FROM approvals WHERE id = ? AND chat_id = ?').get(id, chatId) as
          Row | undefined
        if (current === undefined) return
        if (current.decision !== null) {
          accepted = current.decision === decision
          if (!accepted) return
          const existing = db
            .prepare('SELECT seq FROM chat_events WHERE chat_id = ? AND payload = ? ORDER BY seq DESC LIMIT 1')
            .get(chatId, resolutionPayload) as Row | undefined
          eventSeq = existing === undefined ? this.#insertarEvento(db, chatId, resolutionPayload) : Number(existing.seq)
          return
        }
        const now = Date.now()
        db.prepare('UPDATE approvals SET decision = ?, decided_at = ? WHERE id = ? AND chat_id = ?').run(
          decision,
          now,
          id,
          chatId,
        )
        db.prepare('INSERT INTO audit (chat_id, kind, payload, created_at) VALUES (?, ?, ?, ?)').run(
          chatId,
          'approval-decided',
          audit,
          now,
        )
        eventSeq = this.#insertarEvento(db, chatId, resolutionPayload, now)
        accepted = true
      })
      return { accepted, eventSeq }
    })
  }

  /**
   * Revoca una decisión ya persistida cuando stop/delete ganó la carrera
   * antes de que el host la entregara al runtime.
   */
  async cancelarAprobacionAntesDelEfecto(
    id: string,
    chatId: string,
    reason: string,
    resolution: Extract<DurableChatEvent, { t: 'solicitud-resuelta' }>,
  ): Promise<number | null> {
    assertApprovalId(id)
    assertChatId(chatId)
    const validResolution = durableChatEventSchema.parse(resolution)
    if (
      validResolution.t !== 'solicitud-resuelta' ||
      validResolution.id !== id ||
      validResolution.resultado !== 'cancelada'
    ) {
      throw new Error('la revocación requiere su evento terminal cancelado')
    }
    const payload = JSON.stringify({ approvalId: id, decision: 'cancelled', reason })
    const resolutionPayload = JSON.stringify(validResolution)
    return this.#operar((db) => {
      let eventSeq: number | null = null
      this.#transaccion(db, () => {
        const current = db.prepare('SELECT decision FROM approvals WHERE id = ? AND chat_id = ?').get(id, chatId) as
          Row | undefined
        if (current === undefined) return
        if (current.decision === 'cancelled') {
          const existing = db
            .prepare('SELECT seq FROM chat_events WHERE chat_id = ? AND payload = ? ORDER BY seq DESC LIMIT 1')
            .get(chatId, resolutionPayload) as Row | undefined
          eventSeq = existing === undefined ? this.#insertarEvento(db, chatId, resolutionPayload) : Number(existing.seq)
          return
        }
        const now = Date.now()
        db.prepare('UPDATE approvals SET decision = ?, decided_at = ? WHERE id = ? AND chat_id = ?').run(
          'cancelled',
          now,
          id,
          chatId,
        )
        db.prepare('INSERT INTO audit (chat_id, kind, payload, created_at) VALUES (?, ?, ?, ?)').run(
          chatId,
          'approval-cancelled-before-effect',
          payload,
          now,
        )
        eventSeq = this.#insertarEvento(db, chatId, resolutionPayload, now)
      })
      return eventSeq
    })
  }

  async listar(): Promise<ChatInfo[]> {
    return this.#operar((db) => {
      const rows = db
        .prepare(
          `
        SELECT c.id, c.cwd, c.titulo, c.name, c.ultimo_mensaje, c.estado,
               c.created_at, c.ultima_actividad, c.session_id,
               COALESCE(r.runtime_id, '${LEGACY_RUNTIME_ID}') AS runtime_id,
               COALESCE(r.profile, 'native-compat') AS profile,
               COALESCE(w.source_cwd, c.cwd) AS source_cwd,
               w.repository_root, w.worktree, w.branch, w.base_commit,
               COALESCE(w.included_tracked_changes, 0) AS included_tracked_changes
        FROM chats c
        LEFT JOIN runtime_bindings r ON r.chat_id = c.id
        LEFT JOIN workspaces w ON w.chat_id = c.id
        WHERE c.visible = 1 ORDER BY c.created_at ASC
      `,
        )
        .all() as Row[]
      return rows.map((row) =>
        chatInfoSchema.parse({
          id: row.id,
          runtimeId: row.runtime_id,
          profile: row.profile,
          sourceCwd: row.source_cwd,
          cwd: row.cwd,
          worktree:
            row.worktree === null || row.worktree === undefined
              ? null
              : {
                  repositoryRoot: row.repository_root,
                  path: row.worktree,
                  branch: row.branch,
                  baseCommit: row.base_commit,
                  includedTrackedChanges: Number(row.included_tracked_changes) === 1,
                },
          titulo: row.titulo,
          name: row.name,
          ultimoMensaje:
            typeof row.ultimo_mensaje === 'string' ? truncateChatPreview(row.ultimo_mensaje) : row.ultimo_mensaje,
          estado: row.estado,
          createdAt: row.created_at,
          ultimaActividad: row.ultima_actividad,
          sessionId: row.session_id,
        }),
      )
    })
  }

  /**
   * Hace durable la intención de borrado ANTES de esperar al runtime. Desde
   * este commit el chat deja de ser visible y un reinicio terminará el purge,
   * aunque el proceso sea forzado mientras el adapter todavía se detiene.
   */
  async marcarParaBorrar(id: string): Promise<void> {
    assertChatId(id)
    await this.#operar((db) => {
      this.#transaccion(db, () => {
        db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(
          `${PURGE_META_PREFIX}${id}`,
          String(Date.now()),
        )
        db.prepare('UPDATE chats SET visible = 0 WHERE id = ?').run(id)
      })
    })
  }

  /**
   * DELETE transaccional con `secure_delete`. Antes de confirmar al cliente se
   * trunca el WAL: `secure_delete` limpia páginas de la DB, pero no vuelve
   * irrecuperables los frames históricos que todavía vivan en `-wal`.
   * La recuperación de páginas libres sí queda como mantenimiento acotado.
   */
  async borrar(id: string): Promise<void> {
    assertChatId(id)
    await this.#operar(async (db) => {
      this.#transaccion(db, () => {
        db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
          `${PURGE_META_PREFIX}${id}`,
          String(Date.now()),
        )
        db.prepare('DELETE FROM legacy_quarantine WHERE chat_id = ?').run(id)
        db.prepare('DELETE FROM chats WHERE id = ?').run(id)
      })
      if (!(await this.#truncateWal(db))) {
        throw new ChatPurgeIncompleteError(id)
      }
      db.prepare('DELETE FROM meta WHERE key = ?').run(`${PURGE_META_PREFIX}${id}`)
      // Esta segunda pasada solo contiene el tombstone de control, nunca el
      // transcript. Se intenta dejar también ese metadato fuera del WAL.
      await this.#truncateWal(db)
    })
    await this.#asegurarPermisosDeBase()
    this.#programarMantenimiento()
  }

  /**
   * Resume únicamente la cuarentena que ya no pertenece a un chat. La API
   * entrega contadores agregados y nunca materializa ni devuelve `raw`.
   */
  async resumenCuarentenaLegacyHuerfana(): Promise<LegacyOrphanQuarantineSummary> {
    return this.#operar((db) => {
      if (db.prepare('SELECT 1 FROM meta WHERE key = ?').get(ORPHAN_QUARANTINE_PURGE_META_KEY) !== undefined) {
        throw new LegacyOrphanQuarantinePurgeIncompleteError()
      }
      return this.#resumenCuarentenaLegacyHuerfana(db)
    })
  }

  /**
   * Elimina solo filas `chat_id IS NULL`. Resolver confirma tanto el DELETE
   * como la ausencia de frames históricos en el WAL; un lector que impida el
   * checkpoint deja un marker durable y produce error fail-closed.
   */
  async purgarCuarentenaLegacyHuerfana(): Promise<LegacyOrphanQuarantineSummary> {
    const result = await this.#operar(async (db) => {
      this.#transaccion(db, () => {
        db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
          ORPHAN_QUARANTINE_PURGE_META_KEY,
          String(Date.now()),
        )
        db.prepare('DELETE FROM legacy_quarantine WHERE chat_id IS NULL').run()
      })
      if (!(await this.#truncateWal(db))) {
        throw new LegacyOrphanQuarantinePurgeIncompleteError()
      }
      db.prepare('DELETE FROM meta WHERE key = ?').run(ORPHAN_QUARANTINE_PURGE_META_KEY)
      // El segundo checkpoint solo contiene el marker de control, nunca bytes
      // crudos. Se intenta retirarlo del WAL sin convertirlo en falso fallo.
      await this.#truncateWal(db)
      return this.#resumenCuarentenaLegacyHuerfana(db)
    })
    await this.#asegurarPermisosDeBase()
    this.#programarMantenimiento()
    return result
  }

  /** Espera todas las operaciones aceptadas antes de esta llamada. */
  async drenar(): Promise<void> {
    await this.#cola
  }

  /** Flush/checkpoint durable. El mismo store puede reabrirse después. */
  async close(): Promise<void> {
    if (this.#maintenanceTimer !== undefined) {
      clearTimeout(this.#maintenanceTimer)
      this.#maintenanceTimer = undefined
    }
    await this.#cola
    const pending = this.#dbPromise
    if (!pending) {
      this.#maintenanceRequested = false
      return
    }
    const db = await pending
    // El cierre ocurre tras drenar sesiones/PTYs: es el lugar seguro para el
    // checkpoint terminal. La compactación sigue siendo incremental/acotada.
    db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES}); PRAGMA wal_checkpoint(TRUNCATE)`)
    this.#maintenanceRequested = false
    db.close()
    if (this.#dbPromise === pending) this.#dbPromise = null
  }

  #operar<T>(operation: (db: DatabaseSync) => T | Promise<T>): Promise<T> {
    const result = this.#cola.then(async () => operation(await this.#db()))
    this.#cola = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  #programarMantenimiento(): void {
    this.#maintenanceRequested = true
    if (this.#maintenanceTimer !== undefined) return
    this.#maintenanceTimer = setTimeout(() => {
      this.#maintenanceTimer = undefined
      if (!this.#maintenanceRequested) return
      this.#maintenanceRequested = false
      void this.#operar((db) => {
        // PASSIVE no espera lectores/escritores; incremental_vacuum toca como
        // máximo un pequeño número de páginas y es no-op en bases legacy que
        // aún no usan auto_vacuum incremental.
        db.exec(`PRAGMA wal_checkpoint(PASSIVE); PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES})`)
      }).catch((error) => {
        console.warn(`estacion: mantenimiento SQLite diferido falló: ${(error as Error).message}`)
      })
    }, MAINTENANCE_DELAY_MS)
    this.#maintenanceTimer.unref?.()
  }

  #db(): Promise<DatabaseSync> {
    if (!this.#dbPromise) {
      this.#dbPromise = this.#abrir().catch((error) => {
        this.#dbPromise = null
        throw error
      })
    }
    return this.#dbPromise
  }

  async #abrir(): Promise<DatabaseSync> {
    // El daemon completo hereda el umask seguro; chmod corrige además datos ya
    // creados por versiones antiguas o por un umask externo permisivo.
    process.umask(0o077)
    await mkdir(this.raiz, { recursive: true, mode: 0o700 })
    const rootStat = await lstat(this.raiz)
    const uid = process.getuid?.()
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (uid !== undefined && rootStat.uid !== uid)) {
      throw new Error('la raíz de chats no es un directorio privado real')
    }
    await chmod(this.raiz, 0o700)
    await this.#protegerLegacy()
    await this.#rechazarArtefactosEnlazados()

    const db = new DatabaseSync(this.rutaBaseDatos(), {
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
      allowExtension: false,
      timeout: 5_000,
    })
    try {
      const version = Number((db.prepare('PRAGMA user_version').get() as Row).user_version)
      if (!Number.isSafeInteger(version) || version < 0 || version > CURRENT_SCHEMA_VERSION) {
        throw new Error(`versión de base de datos no soportada: ${version}`)
      }
      db.exec(`
        PRAGMA auto_vacuum = INCREMENTAL;
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = ${WAL_AUTOCHECKPOINT_PAGES};
        PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};
        PRAGMA foreign_keys = ON;
        PRAGMA secure_delete = ON;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS chats (
          id TEXT PRIMARY KEY,
          cwd TEXT NOT NULL,
          titulo TEXT NOT NULL,
          name TEXT,
          ultimo_mensaje TEXT NOT NULL,
          estado TEXT NOT NULL CHECK (estado IN ('working', 'needs-approval', 'waiting')),
          created_at INTEGER NOT NULL,
          ultima_actividad INTEGER NOT NULL,
          session_id TEXT,
          visible INTEGER NOT NULL DEFAULT 1 CHECK (visible IN (0, 1))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS chat_events (
          chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL CHECK (seq > 0),
          payload TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (chat_id, seq)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS chat_events_by_chat ON chat_events(chat_id, seq);
        CREATE TABLE IF NOT EXISTS approvals (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          payload TEXT NOT NULL,
          decision TEXT,
          created_at INTEGER NOT NULL,
          decided_at INTEGER
        ) STRICT;
        CREATE TABLE IF NOT EXISTS runtime_bindings (
          chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
          runtime_id TEXT NOT NULL CHECK (length(runtime_id) BETWEEN 1 AND 64),
          profile TEXT NOT NULL DEFAULT 'native-compat' CHECK (profile IN ('managed-safe', 'native-compat')),
          provider_id TEXT NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 64),
          model_id TEXT CHECK (model_id IS NULL OR length(model_id) BETWEEN 1 AND 256),
          native_session_id TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS agent_threads (
          chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
          thread_id TEXT NOT NULL UNIQUE CHECK (length(thread_id) BETWEEN 1 AND 256),
          runtime_id TEXT NOT NULL CHECK (length(runtime_id) BETWEEN 1 AND 64),
          provider_id TEXT NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 64),
          model_id TEXT CHECK (model_id IS NULL OR length(model_id) BETWEEN 1 AND 256),
          native_thread_id TEXT CHECK (native_thread_id IS NULL OR length(native_thread_id) BETWEEN 1 AND 256),
          status TEXT NOT NULL CHECK (status IN ('active', 'archived', 'deleted')),
          created_at INTEGER NOT NULL CHECK (created_at >= 0),
          updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS agent_threads_native_identity
          ON agent_threads(runtime_id, provider_id, native_thread_id)
          WHERE native_thread_id IS NOT NULL;
        CREATE TABLE IF NOT EXISTS agent_turns (
          turn_id TEXT PRIMARY KEY CHECK (length(turn_id) BETWEEN 1 AND 256),
          thread_id TEXT NOT NULL REFERENCES agent_threads(thread_id) ON DELETE CASCADE,
          status TEXT NOT NULL CHECK (
            status IN ('pending', 'running', 'waiting-approval', 'completed', 'interrupted', 'failed')
          ),
          created_at INTEGER NOT NULL CHECK (created_at >= 0),
          completed_at INTEGER CHECK (completed_at IS NULL OR completed_at >= created_at),
          UNIQUE(turn_id, thread_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS agent_items (
          item_id TEXT PRIMARY KEY CHECK (length(item_id) BETWEEN 1 AND 256),
          thread_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (
            kind IN ('user-message', 'agent-message', 'reasoning', 'tool-call', 'tool-result',
                     'approval', 'question', 'usage', 'error')
          ),
          status TEXT NOT NULL CHECK (
            status IN ('streaming', 'waiting-approval', 'completed', 'failed', 'denied', 'interrupted')
          ),
          created_at INTEGER NOT NULL CHECK (created_at >= 0),
          completed_at INTEGER CHECK (completed_at IS NULL OR completed_at >= created_at),
          payload TEXT NOT NULL,
          FOREIGN KEY (turn_id, thread_id) REFERENCES agent_turns(turn_id, thread_id) ON DELETE CASCADE
        ) STRICT;
        CREATE TABLE IF NOT EXISTS agent_events (
          thread_id TEXT NOT NULL,
          seq INTEGER NOT NULL CHECK (seq > 0),
          schema_version INTEGER NOT NULL CHECK (schema_version = 1),
          turn_id TEXT NOT NULL,
          item_id TEXT,
          timestamp INTEGER NOT NULL CHECK (timestamp >= 0),
          type TEXT NOT NULL,
          durability TEXT NOT NULL CHECK (durability = 'durable'),
          payload TEXT NOT NULL,
          PRIMARY KEY (thread_id, seq),
          FOREIGN KEY (turn_id, thread_id) REFERENCES agent_turns(turn_id, thread_id) ON DELETE CASCADE
        ) STRICT;
        CREATE TABLE IF NOT EXISTS agent_mutations (
          thread_id TEXT NOT NULL,
          mutation_id TEXT NOT NULL CHECK (length(mutation_id) BETWEEN 1 AND 256),
          fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
          event_seq INTEGER NOT NULL CHECK (event_seq > 0),
          legacy_event_seq INTEGER CHECK (legacy_event_seq IS NULL OR legacy_event_seq > 0),
          PRIMARY KEY (thread_id, mutation_id),
          UNIQUE (thread_id, event_seq),
          FOREIGN KEY (thread_id, event_seq) REFERENCES agent_events(thread_id, seq) ON DELETE CASCADE
        ) STRICT;
        CREATE TABLE IF NOT EXISTS workspaces (
          chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
          root TEXT NOT NULL,
          source_cwd TEXT,
          repository_root TEXT,
          worktree TEXT,
          branch TEXT,
          base_commit TEXT,
          included_tracked_changes INTEGER NOT NULL DEFAULT 0 CHECK (included_tracked_changes IN (0, 1))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS audit (
          id INTEGER PRIMARY KEY,
          chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS legacy_quarantine (
          id INTEGER PRIMARY KEY,
          chat_id TEXT,
          source TEXT NOT NULL,
          line INTEGER NOT NULL CHECK (line > 0),
          reason TEXT NOT NULL,
          raw BLOB NOT NULL,
          sha256 TEXT NOT NULL,
          UNIQUE(source, line)
        ) STRICT;
      `)
      const rewroteLegacyDeltas = this.#migrarSchema(db, version)
      if (rewroteLegacyDeltas && !(await this.#truncateWal(db))) {
        throw new Error('SQLite no pudo purgar del WAL los deltas efímeros migrados')
      }
      await this.#recuperarPurgasPendientes(db)
      await this.#asegurarPermisosDeBase()
      await this.#migrarLegacy(db, {
        root: this.raiz,
        markerKey: LEGACY_MIGRATION_KEY,
        reportName: LEGACY_QUARANTINE_REPORT,
        sourcePrefix: '',
        rejectExistingChats: false,
      })
      const crossRoot = await this.#planMigracionCrossRoot()
      if (crossRoot !== null) {
        const guard = await this.#adquirirGuardLegacy(crossRoot.guardSource!)
        try {
          await crossRoot.revalidate?.()
          await chmod(crossRoot.root, 0o700)
          await this.#protegerLegacy(crossRoot.root)
          await this.#migrarLegacy(db, {
            ...crossRoot,
            revalidate: async () => {
              await crossRoot.revalidate?.()
              await guard.assertHeld()
            },
          })
        } finally {
          await guard.release()
        }
      }
      this.#reconciliarAgentTurnsInterrumpidos(db)
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS agent_turns_one_live_per_thread
        ON agent_turns(thread_id)
        WHERE status IN ('pending', 'running', 'waiting-approval')
      `)
      this.#reconciliarAprobacionesPendientes(db)
      await this.#asegurarPermisosDeBase()
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }

  #crearPlaceholder(db: DatabaseSync, id: string): void {
    const ahora = Date.now()
    db.prepare(
      `
      INSERT OR IGNORE INTO chats (
        id, cwd, titulo, name, ultimo_mensaje, estado,
        created_at, ultima_actividad, session_id, visible
      ) VALUES (?, '', 'Chat nuevo', NULL, '', 'waiting', ?, ?, NULL, 0)
    `,
    ).run(id, ahora, ahora)
  }

  #insertarEvento(db: DatabaseSync, id: string, payload: string, createdAt = Date.now()): number {
    const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM chat_events WHERE chat_id = ?').get(id) as Row
    const seq = Number(row.seq) + 1
    db.prepare('INSERT INTO chat_events (chat_id, seq, payload, created_at) VALUES (?, ?, ?, ?)').run(
      id,
      seq,
      payload,
      createdAt,
    )
    return seq
  }

  /**
   * Al tomar posesión de la base, un turn no terminal pertenece a un host que
   * ya no existe. Interrumpirlo es un hecho del host; no atribuye un resultado
   * al provider. Los items vivos se materializan como interrupted en el mismo
   * commit y el único evento sintético es `turn.interrupted`, pues el protocolo
   * v1 todavía no define `item.interrupted`.
   */
  #reconciliarAgentTurnsInterrumpidos(db: DatabaseSync): void {
    const liveTurns = db
      .prepare(
        `SELECT turn_id, thread_id, created_at FROM agent_turns
         WHERE status IN ('pending', 'running', 'waiting-approval')
         ORDER BY created_at, turn_id`,
      )
      .all() as Row[]
    if (liveTurns.length === 0) return

    this.#transaccion(db, () => {
      for (const row of liveTurns) {
        const threadId = String(row.thread_id)
        const turnId = String(row.turn_id)
        const completedItems = db
          .prepare(
            `SELECT e.seq, e.schema_version, e.turn_id, e.item_id, e.timestamp,
                    e.type, e.durability, e.payload, i.kind AS item_kind,
                    i.created_at AS item_created_at
             FROM agent_events e
             JOIN agent_items i
               ON i.thread_id = e.thread_id AND i.turn_id = e.turn_id AND i.item_id = e.item_id
             WHERE e.thread_id = ? AND e.turn_id = ? AND e.type = 'item.completed'
               AND i.status IN ('streaming', 'waiting-approval')
             ORDER BY e.seq`,
          )
          .all(threadId, turnId) as Row[]
        for (const completedRow of completedItems) {
          const event = parseAgentEventRow(threadId, completedRow)
          const snapshot = event.payload
          if (
            Object.keys(snapshot).length !== 2 ||
            !Object.hasOwn(snapshot, 'status') ||
            !Object.hasOwn(snapshot, 'payload')
          ) {
            throw new Error(`item.completed seq ${event.seq} no contiene snapshot reconstruible`)
          }
          const recoveredItem = agentItemSchema.parse({
            id: event.itemId!,
            threadId,
            turnId,
            kind: completedRow.item_kind,
            status: snapshot.status,
            createdAt: completedRow.item_created_at,
            completedAt: Math.max(event.timestamp, Number(completedRow.item_created_at)),
            payload: snapshot.payload,
          })
          if (!TERMINAL_AGENT_ITEM_STATUSES.has(recoveredItem.status) || recoveredItem.kind === 'approval') {
            throw new Error(`item.completed seq ${event.seq} contiene snapshot terminal inválido`)
          }
          db.prepare(
            `UPDATE agent_items SET status = ?, completed_at = ?, payload = ?
             WHERE item_id = ? AND thread_id = ? AND turn_id = ?
               AND status IN ('streaming', 'waiting-approval')`,
          ).run(
            recoveredItem.status,
            recoveredItem.completedAt,
            JSON.stringify(recoveredItem.payload),
            event.itemId!,
            threadId,
            turnId,
          )
        }
        const durableTerminalRow = db
          .prepare(
            `SELECT seq, schema_version, turn_id, item_id, timestamp, type, durability, payload
             FROM agent_events
             WHERE thread_id = ? AND turn_id = ?
               AND type IN ('turn.completed', 'turn.interrupted', 'turn.failed')
             ORDER BY seq LIMIT 1`,
          )
          .get(threadId, turnId) as Row | undefined
        if (durableTerminalRow !== undefined) {
          const terminalEvent = parseAgentEventRow(threadId, durableTerminalRow)
          const remaining = db
            .prepare(
              `SELECT COUNT(*) AS total FROM agent_items
               WHERE thread_id = ? AND turn_id = ? AND status IN ('streaming', 'waiting-approval')`,
            )
            .get(threadId, turnId) as Row
          const remainingItems = Number(remaining.total)
          if (terminalEvent.type === 'turn.completed' && remainingItems > 0) {
            throw new Error(`AgentTurn ${turnId} terminó con AgentItem sin evento terminal durable`)
          }
          const status: AgentTurn['status'] =
            terminalEvent.type === 'turn.completed'
              ? 'completed'
              : terminalEvent.type === 'turn.failed'
                ? 'failed'
                : 'interrupted'
          const completedAt = Math.max(terminalEvent.timestamp, Number(row.created_at))
          if (remainingItems > 0) {
            const itemStatus: AgentItem['status'] = status === 'failed' ? 'failed' : 'interrupted'
            db.prepare(
              `UPDATE agent_items SET status = ?, completed_at = ?
               WHERE thread_id = ? AND turn_id = ? AND status IN ('streaming', 'waiting-approval')`,
            ).run(itemStatus, completedAt, threadId, turnId)
          }
          db.prepare('UPDATE agent_turns SET status = ?, completed_at = ? WHERE turn_id = ?').run(
            status,
            completedAt,
            turnId,
          )
          db.prepare(
            `UPDATE agent_threads SET updated_at = MAX(updated_at, ?)
             WHERE thread_id = ?`,
          ).run(completedAt, threadId)
          continue
        }
        const liveItems = db
          .prepare(
            `SELECT COUNT(*) AS total FROM agent_items
             WHERE thread_id = ? AND turn_id = ? AND status IN ('streaming', 'waiting-approval')`,
          )
          .get(threadId, turnId) as Row
        const prepared = prepareAgentMutation(
          {
            mutationId: `startup-recovery-v1-${sha256(turnId).slice(0, 32)}`,
            threadId,
            turnId,
            type: 'turn.interrupted',
            payload: { reason: 'daemon-restart', interruptedItems: Number(liveItems.total) },
          },
          { allowReservedMutationId: true },
        )
        this.#applyAgentMutationInTransaction(db, prepared, {
          allowInactiveThread: true,
          allowMissingTurnStarted: true,
        })
      }
    })
  }

  /**
   * Un proceso muerto no puede conservar una aprobación accionable. La
   * cancelación, su auditoría, el evento de replay y el estado del chat se
   * confirman en una sola transacción e idempotentemente.
   */
  #reconciliarAprobacionesPendientes(db: DatabaseSync): void {
    const pending = db
      .prepare('SELECT id, chat_id FROM approvals WHERE decision IS NULL ORDER BY created_at ASC, id ASC')
      .all() as Row[]
    if (pending.length === 0) return

    this.#transaccion(db, () => {
      const now = Date.now()
      const update = db.prepare(
        "UPDATE approvals SET decision = 'cancelled', decided_at = ? WHERE id = ? AND chat_id = ? AND decision IS NULL",
      )
      const audit = db.prepare('INSERT INTO audit (chat_id, kind, payload, created_at) VALUES (?, ?, ?, ?)')
      const wait = db.prepare("UPDATE chats SET estado = 'waiting', ultima_actividad = ? WHERE id = ?")
      for (const row of pending) {
        const id = String(row.id)
        const chatId = String(row.chat_id)
        const changed = update.run(now, id, chatId)
        if (Number(changed.changes) !== 1) continue
        audit.run(
          chatId,
          'approval-cancelled-on-restart',
          JSON.stringify({ approvalId: id, decision: 'cancelled', reason: 'daemon-restart' }),
          now,
        )
        const event = durableChatEventSchema.parse({ t: 'solicitud-resuelta', id, resultado: 'cancelada' })
        this.#insertarEvento(db, chatId, JSON.stringify(event), now)
        wait.run(now, chatId)
      }
    })
  }

  #upsertInfo(db: DatabaseSync, info: ChatInfo): void {
    const durableIdentity = db
      .prepare(
        `SELECT c.session_id, r.runtime_id AS binding_runtime_id,
                r.native_session_id, t.runtime_id AS thread_runtime_id,
                t.native_thread_id
         FROM chats c
         LEFT JOIN runtime_bindings r ON r.chat_id = c.id
         LEFT JOIN agent_threads t ON t.chat_id = c.id
         WHERE c.id = ?`,
      )
      .get(info.id) as Row | undefined
    if (
      durableIdentity !== undefined &&
      ((durableIdentity.binding_runtime_id !== null &&
        durableIdentity.binding_runtime_id !== undefined &&
        durableIdentity.binding_runtime_id !== info.runtimeId) ||
        (durableIdentity.thread_runtime_id !== null &&
          durableIdentity.thread_runtime_id !== undefined &&
          durableIdentity.thread_runtime_id !== info.runtimeId))
    ) {
      throw new Error(`el runtime durable de ${info.id} es inmutable`)
    }
    const nativeCandidates = [
      durableIdentity?.session_id,
      durableIdentity?.native_session_id,
      durableIdentity?.native_thread_id,
      info.sessionId,
    ].filter((value): value is string => value !== null && value !== undefined)
    const nativeThreadId = nativeCandidates[0] ?? null
    if (nativeCandidates.some((value) => value !== nativeThreadId)) {
      throw new Error(`las identidades nativas de ${info.id} son divergentes`)
    }
    db.prepare(
      `
      INSERT INTO chats (
        id, cwd, titulo, name, ultimo_mensaje, estado,
        created_at, ultima_actividad, session_id, visible
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(id) DO UPDATE SET
        cwd = excluded.cwd,
        titulo = excluded.titulo,
        name = excluded.name,
        ultimo_mensaje = excluded.ultimo_mensaje,
        estado = excluded.estado,
        created_at = excluded.created_at,
        ultima_actividad = excluded.ultima_actividad,
        session_id = excluded.session_id
    `,
    ).run(
      info.id,
      info.cwd,
      info.titulo,
      info.name,
      info.ultimoMensaje,
      info.estado,
      info.createdAt,
      info.ultimaActividad,
      nativeThreadId,
    )
    db.prepare(
      `
      INSERT INTO runtime_bindings (chat_id, runtime_id, profile, provider_id, model_id, native_session_id)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        provider_id = CASE
          WHEN runtime_bindings.runtime_id = excluded.runtime_id THEN runtime_bindings.provider_id
          ELSE excluded.provider_id
        END,
        model_id = CASE
          WHEN runtime_bindings.runtime_id = excluded.runtime_id THEN runtime_bindings.model_id
          ELSE excluded.model_id
        END,
        runtime_id = excluded.runtime_id,
        profile = excluded.profile,
        native_session_id = CASE
          WHEN runtime_bindings.runtime_id = excluded.runtime_id
            THEN COALESCE(excluded.native_session_id, runtime_bindings.native_session_id)
          ELSE excluded.native_session_id
        END
    `,
    ).run(info.id, info.runtimeId, info.profile, defaultProviderId(info.runtimeId), null, nativeThreadId)
    db.prepare(
      `INSERT INTO agent_threads (
         chat_id, thread_id, runtime_id, provider_id, model_id,
         native_thread_id, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET
         provider_id = CASE
           WHEN agent_threads.runtime_id = excluded.runtime_id THEN agent_threads.provider_id
           ELSE excluded.provider_id
         END,
         model_id = CASE
           WHEN agent_threads.runtime_id = excluded.runtime_id THEN agent_threads.model_id
           ELSE excluded.model_id
         END,
         runtime_id = excluded.runtime_id,
         native_thread_id = CASE
           WHEN agent_threads.runtime_id = excluded.runtime_id
             THEN COALESCE(excluded.native_thread_id, agent_threads.native_thread_id)
           ELSE excluded.native_thread_id
         END,
         updated_at = MAX(agent_threads.updated_at, excluded.updated_at)`,
    ).run(
      info.id,
      info.id,
      info.runtimeId,
      defaultProviderId(info.runtimeId),
      null,
      nativeThreadId,
      info.createdAt,
      Math.max(info.createdAt, info.ultimaActividad),
    )
    db.prepare(
      `
      INSERT INTO workspaces (
        chat_id, root, source_cwd, repository_root, worktree, branch,
        base_commit, included_tracked_changes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        root = excluded.root,
        source_cwd = excluded.source_cwd,
        repository_root = excluded.repository_root,
        worktree = excluded.worktree,
        branch = excluded.branch,
        base_commit = excluded.base_commit,
        included_tracked_changes = excluded.included_tracked_changes
    `,
    ).run(
      info.id,
      info.worktree?.repositoryRoot ?? info.sourceCwd,
      info.sourceCwd,
      info.worktree?.repositoryRoot ?? null,
      info.worktree?.path ?? null,
      info.worktree?.branch ?? null,
      info.worktree?.baseCommit ?? null,
      info.worktree?.includedTrackedChanges === true ? 1 : 0,
    )
  }

  #migrarSchema(db: DatabaseSync, version: number): boolean {
    const addColumn = (table: string, name: string, definition: string): void => {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Row[]
      if (!columns.some((column) => column.name === name)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
      }
    }
    addColumn(
      'runtime_bindings',
      'profile',
      "TEXT NOT NULL DEFAULT 'native-compat' CHECK (profile IN ('managed-safe', 'native-compat'))",
    )
    addColumn('workspaces', 'source_cwd', 'TEXT')
    addColumn('workspaces', 'repository_root', 'TEXT')
    addColumn('workspaces', 'base_commit', 'TEXT')
    addColumn(
      'workspaces',
      'included_tracked_changes',
      'INTEGER NOT NULL DEFAULT 0 CHECK (included_tracked_changes IN (0, 1))',
    )
    const rewroteLegacyEvents = version < 4 ? this.#migrarEventosDurables(db) : false
    if (version < 5) this.#migrarAgentDomain(db)
    if (version < 6) this.#migrarModelosNullable(db)
    if (version < 7) db.exec('PRAGMA user_version = 7')
    else db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}`)
    return rewroteLegacyEvents
  }

  /**
   * v5 elimina los placeholders vacíos de selección y materializa el dominio
   * durable. Todo ocurre con `user_version` en la misma transacción: un crash
   * deja v4 intacta o v5 completa, y repetir la apertura es idempotente.
   */
  #migrarAgentDomain(db: DatabaseSync): void {
    this.#transaccion(db, () => {
      db.exec(`
        DROP TABLE IF EXISTS runtime_bindings_v5;
        CREATE TABLE runtime_bindings_v5 (
          chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
          runtime_id TEXT NOT NULL CHECK (length(runtime_id) BETWEEN 1 AND 64),
          profile TEXT NOT NULL DEFAULT 'native-compat' CHECK (profile IN ('managed-safe', 'native-compat')),
          provider_id TEXT NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 64),
          model_id TEXT CHECK (model_id IS NULL OR length(model_id) BETWEEN 1 AND 256),
          native_session_id TEXT
        ) STRICT;
      `)
      db.exec(`
        INSERT INTO runtime_bindings_v5 (
          chat_id, runtime_id, profile, provider_id, model_id, native_session_id
        )
        SELECT
          r.chat_id,
          CASE WHEN trim(r.runtime_id) = '' THEN '${LEGACY_RUNTIME_ID}' ELSE r.runtime_id END,
          r.profile,
          CASE
            WHEN trim(r.provider_id) <> '' THEN r.provider_id
            WHEN r.runtime_id = 'claude-agent-sdk' THEN 'anthropic'
            WHEN r.runtime_id = 'codex-app-server' THEN 'openai'
            ELSE 'unknown'
          END,
          NULLIF(trim(r.model_id), ''),
          COALESCE(NULLIF(r.native_session_id, ''), NULLIF(c.session_id, ''))
        FROM runtime_bindings r
        JOIN chats c ON c.id = r.chat_id;
        DROP TABLE runtime_bindings;
        ALTER TABLE runtime_bindings_v5 RENAME TO runtime_bindings;
      `)
      // v4 no tenía una identidad portable. Si dos chats legacy apuntaban a
      // la misma sesión nativa, ambos no pueden seguir reanudándola como si
      // fueran threads distintos. Se conserva cada chat y su transcript, pero
      // solo el ganador determinístico (más antiguo, luego id) conserva el
      // binding de resume. El recuento queda durable para diagnóstico.
      db.exec(`
        DROP TABLE IF EXISTS temp.estacion_native_binding_losers_v5;
        CREATE TEMP TABLE estacion_native_binding_losers_v5 (
          chat_id TEXT PRIMARY KEY
        ) WITHOUT ROWID;
        WITH normalized_bindings AS (
          SELECT
            c.id AS chat_id,
            COALESCE(r.runtime_id, '${LEGACY_RUNTIME_ID}') AS runtime_id,
            COALESCE(r.provider_id, 'anthropic') AS provider_id,
            COALESCE(r.native_session_id, c.session_id) AS native_thread_id,
            CASE WHEN c.created_at < 0 THEN 0 ELSE c.created_at END AS created_at
          FROM chats c
          LEFT JOIN runtime_bindings r ON r.chat_id = c.id
        ), ranked_bindings AS (
          SELECT
            *,
            ROW_NUMBER() OVER (
              PARTITION BY runtime_id, provider_id, native_thread_id
              ORDER BY created_at, chat_id
            ) AS native_rank
          FROM normalized_bindings
        )
        INSERT INTO estacion_native_binding_losers_v5 (chat_id)
        SELECT chat_id FROM ranked_bindings
        WHERE native_thread_id IS NOT NULL AND native_rank > 1;

        INSERT OR REPLACE INTO meta (key, value)
        SELECT 'agent-domain-v5-native-collisions', CAST(COUNT(*) AS TEXT)
        FROM estacion_native_binding_losers_v5
        HAVING COUNT(*) > 0;

        UPDATE runtime_bindings
        SET native_session_id = NULL
        WHERE chat_id IN (SELECT chat_id FROM estacion_native_binding_losers_v5);
        UPDATE chats
        SET session_id = NULL
        WHERE id IN (SELECT chat_id FROM estacion_native_binding_losers_v5);
      `)
      db.exec('UPDATE agent_threads SET native_thread_id = NULL;')
      db.exec(`
        WITH normalized_threads AS (
          SELECT
            c.id AS chat_id,
            c.id AS thread_id,
            COALESCE(r.runtime_id, '${LEGACY_RUNTIME_ID}') AS runtime_id,
            COALESCE(r.provider_id, 'anthropic') AS provider_id,
            NULLIF(trim(r.model_id), '') AS model_id,
            COALESCE(r.native_session_id, c.session_id) AS native_thread_id,
            CASE WHEN c.visible = 1 THEN 'active' ELSE 'deleted' END AS status,
            CASE WHEN c.created_at < 0 THEN 0 ELSE c.created_at END AS created_at,
            CASE
              WHEN c.ultima_actividad < c.created_at
                THEN CASE WHEN c.created_at < 0 THEN 0 ELSE c.created_at END
              ELSE c.ultima_actividad
            END AS updated_at
          FROM chats c
          LEFT JOIN runtime_bindings r ON r.chat_id = c.id
        ), ranked_threads AS (
          SELECT
            *,
            ROW_NUMBER() OVER (
              PARTITION BY runtime_id, provider_id, native_thread_id
              ORDER BY created_at, chat_id
            ) AS native_rank
          FROM normalized_threads
        )
        INSERT INTO agent_threads (
          chat_id, thread_id, runtime_id, provider_id, model_id,
          native_thread_id, status, created_at, updated_at
        )
        SELECT
          chat_id,
          thread_id,
          runtime_id,
          provider_id,
          model_id,
          CASE WHEN native_thread_id IS NULL OR native_rank = 1 THEN native_thread_id ELSE NULL END,
          status,
          created_at,
          updated_at
        FROM ranked_threads
        WHERE true
        ON CONFLICT(chat_id) DO UPDATE SET
          thread_id = excluded.thread_id,
          runtime_id = excluded.runtime_id,
          provider_id = excluded.provider_id,
          model_id = excluded.model_id,
          native_thread_id = excluded.native_thread_id,
          status = excluded.status,
          created_at = excluded.created_at,
        updated_at = excluded.updated_at;
        DROP TABLE temp.estacion_native_binding_losers_v5;
        PRAGMA user_version = 5;
      `)
    })
  }

  /** v6 alinea selección desconocida con el contrato portable: modelId null. */
  #migrarModelosNullable(db: DatabaseSync): void {
    // v5 declaraba ambos model_id NOT NULL. Se reconstruyen las dos tablas con
    // FK desactivadas solo para esta transacción: hacer DROP del padre con FK
    // activas ejecutaría cascadas sobre turnos/items. foreign_key_check forma
    // parte del commit lógico y un fallo restaura íntegramente el schema v5.
    db.exec('PRAGMA foreign_keys = OFF')
    try {
      this.#transaccion(db, () => {
        db.exec(`
          DROP TABLE IF EXISTS runtime_bindings_v6;
          CREATE TABLE runtime_bindings_v6 (
            chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
            runtime_id TEXT NOT NULL CHECK (length(runtime_id) BETWEEN 1 AND 64),
            profile TEXT NOT NULL DEFAULT 'native-compat' CHECK (profile IN ('managed-safe', 'native-compat')),
            provider_id TEXT NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 64),
            model_id TEXT CHECK (model_id IS NULL OR length(model_id) BETWEEN 1 AND 256),
            native_session_id TEXT
          ) STRICT;
          INSERT INTO runtime_bindings_v6 (
            chat_id, runtime_id, profile, provider_id, model_id, native_session_id
          )
          SELECT
            chat_id,
            runtime_id,
            profile,
            provider_id,
            CASE WHEN model_id IS NULL OR trim(model_id) IN ('', 'unknown') THEN NULL ELSE model_id END,
            native_session_id
          FROM runtime_bindings;

          DROP TABLE IF EXISTS agent_threads_v6;
          CREATE TABLE agent_threads_v6 (
            chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
            thread_id TEXT NOT NULL UNIQUE CHECK (length(thread_id) BETWEEN 1 AND 256),
            runtime_id TEXT NOT NULL CHECK (length(runtime_id) BETWEEN 1 AND 64),
            provider_id TEXT NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 64),
            model_id TEXT CHECK (model_id IS NULL OR length(model_id) BETWEEN 1 AND 256),
            native_thread_id TEXT CHECK (native_thread_id IS NULL OR length(native_thread_id) BETWEEN 1 AND 256),
            status TEXT NOT NULL CHECK (status IN ('active', 'archived', 'deleted')),
            created_at INTEGER NOT NULL CHECK (created_at >= 0),
            updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
          ) STRICT;
          INSERT INTO agent_threads_v6 (
            chat_id, thread_id, runtime_id, provider_id, model_id,
            native_thread_id, status, created_at, updated_at
          )
          SELECT
            chat_id,
            thread_id,
            runtime_id,
            provider_id,
            CASE WHEN model_id IS NULL OR trim(model_id) IN ('', 'unknown') THEN NULL ELSE model_id END,
            native_thread_id,
            status,
            created_at,
            updated_at
          FROM agent_threads;

          DROP TABLE runtime_bindings;
          ALTER TABLE runtime_bindings_v6 RENAME TO runtime_bindings;
          DROP TABLE agent_threads;
          ALTER TABLE agent_threads_v6 RENAME TO agent_threads;
          CREATE UNIQUE INDEX agent_threads_native_identity
            ON agent_threads(runtime_id, provider_id, native_thread_id)
            WHERE native_thread_id IS NOT NULL;
          PRAGMA user_version = 6;
        `)
        if (db.prepare('PRAGMA foreign_key_check').get() !== undefined) {
          throw new Error('la migración v6 produciría referencias huérfanas')
        }
      })
    } finally {
      db.exec('PRAGMA foreign_keys = ON')
    }
  }

  /**
   * Las versiones anteriores a v3 persistían deltas de streaming y v3 no
   * exigía contexto estructurado en aprobaciones. El contrato durable exige
   * secuencias contiguas, por lo que la actualización filtra, normaliza y
   * renumera atómicamente antes de aceptar clientes nuevos. Los payloads
   * ilegibles se retiran con una advertencia explícita para no dejar huecos que
   * el replay interpretaría como pérdida de eventos.
   */
  #migrarEventosDurables(db: DatabaseSync): boolean {
    const preflight = db
      .prepare(
        `SELECT COUNT(*) AS events,
                COALESCE(SUM(length(CAST(payload AS BLOB))), 0) AS bytes
         FROM chat_events`,
      )
      .get() as Row
    const totalEvents = Number(preflight.events)
    const totalBytes = Number(preflight.bytes)
    if (
      !Number.isSafeInteger(totalEvents) ||
      totalEvents < 0 ||
      totalEvents > MAX_SQLITE_MIGRATION_EVENTS ||
      !Number.isSafeInteger(totalBytes) ||
      totalBytes < 0 ||
      totalBytes > MAX_SQLITE_MIGRATION_BYTES
    ) {
      throw new Error('la base legacy excede el presupuesto seguro de migración SQLite')
    }

    const oversized = db
      .prepare('SELECT COUNT(*) AS total FROM chat_events WHERE length(CAST(payload AS BLOB)) > ?')
      .get(MAX_INLINE_TOOL_PAYLOAD_LENGTH) as Row
    let removedInvalid = Number(oversized.total)
    let removedEphemeral = 0
    let rewrote = removedInvalid > 0
    db.exec('PRAGMA temp_store = FILE')
    db.exec(`DROP TABLE IF EXISTS temp.${DURABLE_MIGRATION_TABLE}`)
    db.exec(`
      CREATE TEMP TABLE ${DURABLE_MIGRATION_TABLE} (
        chat_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, seq)
      ) WITHOUT ROWID
    `)

    const insert = db.prepare(
      `INSERT INTO ${DURABLE_MIGRATION_TABLE} (chat_id, seq, payload, created_at) VALUES (?, ?, ?, ?)`,
    )
    let currentChat = ''
    let nextSeq = 0
    try {
      this.#transaccion(db, () => {
        const rows = db
          .prepare(
            `SELECT chat_id, seq, payload, created_at
             FROM chat_events
             WHERE length(CAST(payload AS BLOB)) <= ?
             ORDER BY chat_id, seq`,
          )
          .iterate(MAX_INLINE_TOOL_PAYLOAD_LENGTH)
        for (const row of rows) {
          const chatId = String(row.chat_id)
          if (chatId !== currentChat) {
            currentChat = chatId
            nextSeq = 0
          }
          let candidate: unknown
          try {
            candidate = JSON.parse(String(row.payload))
          } catch {
            removedInvalid++
            rewrote = true
            continue
          }
          const normalized = normalizeLegacyChatEvent(candidate)
          if (normalized.changed) rewrote = true
          const parsed = chatEventSchema.safeParse(normalized.value)
          if (!parsed.success) {
            removedInvalid++
            rewrote = true
            continue
          }
          if (parsed.data.t === 'texto-parcial' || parsed.data.t === 'pensamiento') {
            removedEphemeral++
            rewrote = true
            continue
          }
          const event = durableChatEventSchema.parse(parsed.data)
          nextSeq++
          if (Number(row.seq) !== nextSeq) rewrote = true
          insert.run(chatId, nextSeq, JSON.stringify(event), Number(row.created_at))
        }

        if (rewrote) {
          db.exec(`
            DELETE FROM chat_events;
            INSERT INTO chat_events (chat_id, seq, payload, created_at)
            SELECT chat_id, seq, payload, created_at
            FROM ${DURABLE_MIGRATION_TABLE}
            ORDER BY chat_id, seq
          `)
        }
      })
    } finally {
      db.exec(`DROP TABLE IF EXISTS temp.${DURABLE_MIGRATION_TABLE}`)
    }

    if (removedInvalid > 0) {
      console.warn(`estacion: migración SQLite retiró ${removedInvalid} evento(s) ilegible(s) del replay durable`)
    }
    if (removedEphemeral > 0) {
      console.warn(`estacion: migración SQLite retiró ${removedEphemeral} delta(s) efímero(s) del transcript`)
    }
    return rewrote
  }

  #leerFilas(db: DatabaseSync, id: string, afterSeq: number, limit: number): TranscriptPage {
    const sqlLimit = limit === Number.MAX_SAFE_INTEGER ? 1_000_000_000 : limit + 1
    const rows = db
      .prepare(
        `
      SELECT seq, payload FROM chat_events
      WHERE chat_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?
    `,
      )
      .all(id, afterSeq, sqlLimit) as Row[]

    const eventos: DurableChatEvent[] = []
    const secuencias: number[] = []
    let bytes = 0
    let nextSeq = afterSeq
    for (const row of rows) {
      if (eventos.length >= limit) break
      const seq = Number(row.seq)
      const payload = String(row.payload)
      const payloadBytes = Buffer.byteLength(payload, 'utf8')
      if (payloadBytes > MAX_INLINE_TOOL_PAYLOAD_LENGTH) {
        throw new Error(`evento excesivo en el transcript de ${id}, seq ${seq}`)
      }
      if (eventos.length > 0 && bytes + payloadBytes > MAX_TRANSCRIPT_PAGE_BYTES) break
      nextSeq = seq
      const evento = durableChatEventSchema.parse(JSON.parse(payload))
      eventos.push(evento)
      secuencias.push(seq)
      bytes += payloadBytes
    }

    const more = db
      .prepare('SELECT 1 AS present FROM chat_events WHERE chat_id = ? AND seq > ? LIMIT 1')
      .get(id, nextSeq) as Row | undefined
    return { eventos, secuencias, nextSeq, hasMore: more !== undefined }
  }

  #leerFilasAnteriores(db: DatabaseSync, id: string, beforeSeq: number, limit: number): BackwardTranscriptPage {
    const rows = db
      .prepare(
        `
      SELECT seq, payload FROM chat_events
      WHERE chat_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?
    `,
      )
      .all(id, beforeSeq, limit + 1) as Row[]

    const selected: Array<{ seq: number; evento: DurableChatEvent; bytes: number }> = []
    let bytes = 0
    for (const row of rows) {
      if (selected.length >= limit) break
      const seq = Number(row.seq)
      const payload = String(row.payload)
      const payloadBytes = Buffer.byteLength(payload, 'utf8')
      if (payloadBytes > MAX_INLINE_TOOL_PAYLOAD_LENGTH) {
        throw new Error(`evento excesivo en el transcript de ${id}, seq ${seq}`)
      }
      if (selected.length > 0 && bytes + payloadBytes > MAX_TRANSCRIPT_PAGE_BYTES) break
      selected.push({ seq, evento: durableChatEventSchema.parse(JSON.parse(payload)), bytes: payloadBytes })
      bytes += payloadBytes
    }
    selected.reverse()
    const secuencias = selected.map(({ seq }) => seq)
    const eventos = selected.map(({ evento }) => evento)
    const nextBeforeSeq = secuencias[0] ?? beforeSeq
    const older = db
      .prepare('SELECT 1 AS present FROM chat_events WHERE chat_id = ? AND seq < ? LIMIT 1')
      .get(id, nextBeforeSeq) as Row | undefined
    return { eventos, secuencias, beforeSeq: nextBeforeSeq, hasOlder: older !== undefined }
  }

  async #adquirirGuardLegacy(source: LegacyChatMigrationSource): Promise<LegacySocketGuard> {
    const path = source.socketPath
    const probe = source.probe ?? isSocketLive
    if (await probe(path)) {
      throw new Error(`el daemon legacy sigue activo en ${path}; cierre la versión anterior antes de migrar`)
    }
    const uid = process.getuid?.()
    const parent = dirname(path)
    const parentStat = await lstat(parent)
    if (
      !parentStat.isDirectory() ||
      parentStat.isSymbolicLink() ||
      (uid !== undefined && parentStat.uid !== uid) ||
      (await realpath(parent)) !== parent
    ) {
      throw new Error('el directorio del socket legacy no es privado, real y canónico')
    }
    const parentHandle = await open(
      parent,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      const openedParent = await parentHandle.stat()
      if (
        !openedParent.isDirectory() ||
        openedParent.dev !== parentStat.dev ||
        openedParent.ino !== parentStat.ino ||
        (uid !== undefined && openedParent.uid !== uid)
      ) {
        throw new Error('el descriptor del directorio legacy no coincide con la ruta validada')
      }
      await parentHandle.chmod(0o700)
      try {
        const existing = await lstat(path)
        if (existing.isSymbolicLink() || !existing.isSocket() || (uid !== undefined && existing.uid !== uid)) {
          throw new Error('el pathname del socket legacy existente no es un socket privado real')
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      // clearStaleSocket valida owner/tipo y compara inode antes de unlink. Si
      // un daemon gana la carrera tras el probe, listen() falla EADDRINUSE.
      await clearStaleSocket(path, probe)
    } catch (error) {
      await parentHandle.close().catch(() => undefined)
      throw error
    }

    const server = createServer((socket) => socket.destroy())
    let ownedSocket: { readonly dev: number; readonly ino: number } | undefined
    let guardFailure: Error | undefined
    let parentSealed = false
    const closeServerAndUnseal = async (): Promise<void> => {
      const failures: unknown[] = []
      let safeToClose = true
      if (server.listening && parentSealed) {
        try {
          const currentParent = await lstat(parent)
          if (
            !currentParent.isDirectory() ||
            currentParent.isSymbolicLink() ||
            currentParent.dev !== parentStat.dev ||
            currentParent.ino !== parentStat.ino
          ) {
            throw new Error('el directorio del guard cambió antes de cerrar el socket')
          }
          await parentHandle.chmod(0o500)
        } catch (error) {
          failures.push(error)
          safeToClose = false
        }
      }
      if (server.listening && safeToClose) {
        try {
          await new Promise<void>((resolveClose, rejectClose) => {
            server.close((error) => (error ? rejectClose(error) : resolveClose()))
          })
        } catch (error) {
          failures.push(error)
        }
      }
      if (parentSealed && !server.listening) {
        try {
          await parentHandle.chmod(0o700)
          parentSealed = false
        } catch (error) {
          failures.push(error)
        }
      }
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, 'falló el cierre seguro del guard legacy')
    }
    const removeOwnedSocket = async (): Promise<boolean> => {
      if (ownedSocket === undefined) return false
      try {
        const current = await lstat(path)
        if (current.dev !== ownedSocket.dev || current.ino !== ownedSocket.ino) return false
        await unlink(path)
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
        throw error
      }
    }
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening)
          rejectListen(
            (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
              ? new Error('otro daemon ganó la carrera por el socket legacy', { cause: error })
              : error,
          )
        }
        const onListening = (): void => {
          server.off('error', onError)
          resolveListen()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(path)
      })
      // Node/libuv elimina automáticamente el pathname Unix al cerrar el
      // server, sin comparar inode. Sellar el directorio durante toda la
      // migración impide sustituciones y obliga a que el unlink explícito,
      // verificado abajo, sea el único que pueda retirar una entrada.
      await parentHandle.chmod(0o500)
      parentSealed = true
      server.on('error', (error) => {
        guardFailure = error
      })
      const socketStat = await waitForBoundSocket(path)
      if (!socketStat.isSocket() || socketStat.isSymbolicLink() || (uid !== undefined && socketStat.uid !== uid)) {
        throw new Error('el guard legacy no creó un socket privado real')
      }
      // Captura la identidad validada antes del chmod. Si esa operación falla,
      // el catch retira solo este socket; un pathname reemplazado por otro tipo
      // nunca se adopta como propio.
      ownedSocket = { dev: socketStat.dev, ino: socketStat.ino }
      await chmod(path, 0o600)
      if (guardFailure !== undefined) throw guardFailure
      let released = false
      const assertHeld = async (): Promise<void> => {
        try {
          const current = await lstat(path)
          const currentParent = await lstat(parent)
          const openedParent = await parentHandle.stat()
          if (
            guardFailure !== undefined ||
            !server.listening ||
            !current.isSocket() ||
            current.isSymbolicLink() ||
            current.dev !== socketStat.dev ||
            current.ino !== socketStat.ino ||
            (uid !== undefined && current.uid !== uid) ||
            !currentParent.isDirectory() ||
            currentParent.dev !== parentStat.dev ||
            currentParent.ino !== parentStat.ino ||
            openedParent.dev !== parentStat.dev ||
            openedParent.ino !== parentStat.ino ||
            (openedParent.mode & 0o777) !== 0o500
          ) {
            throw new Error('se perdió el guard exclusivo del socket legacy durante la migración')
          }
        } catch (error) {
          if (error instanceof Error && error.message.includes('se perdió el guard exclusivo')) throw error
          throw new Error('se perdió el guard exclusivo del socket legacy durante la migración', { cause: error })
        }
      }
      return {
        dev: socketStat.dev,
        ino: socketStat.ino,
        assertHeld,
        release: async () => {
          if (released) return
          released = true
          try {
            await closeServerAndUnseal()
            if (!(await removeOwnedSocket())) {
              throw new Error('el socket legacy cambió antes de liberar el guard')
            }
          } finally {
            await parentHandle.close()
          }
        },
      }
    } catch (error) {
      let cleanupFailure: unknown
      try {
        await closeServerAndUnseal()
        await removeOwnedSocket()
      } catch (cleanupError) {
        cleanupFailure = cleanupError
      }
      try {
        await parentHandle.close()
      } catch (closeError) {
        cleanupFailure = cleanupFailure === undefined ? closeError : new AggregateError([cleanupFailure, closeError])
      }
      if (cleanupFailure !== undefined) {
        throw new Error('falló la limpieza del guard legacy después de un error', {
          cause: new AggregateError([error, cleanupFailure]),
        })
      }
      throw error
    }
  }

  async #planMigracionCrossRoot(): Promise<LegacyMigrationPlan | null> {
    const source = this.legacySource
    if (source === null) return null
    if (
      !isAbsolute(source.chatDir) ||
      !isAbsolute(source.socketPath) ||
      resolve(source.chatDir) !== source.chatDir ||
      resolve(source.socketPath) !== source.socketPath
    ) {
      throw new Error('las rutas legacy cross-root deben ser absolutas y normalizadas')
    }

    const root = source.chatDir
    const socketPath = source.socketPath
    if (root === resolve(this.raiz)) throw new Error('la raíz legacy cross-root coincide con la raíz actual')
    if (socketPath !== join(dirname(root), 'daemon.sock')) {
      throw new Error('el socket legacy no corresponde a la raíz histórica declarada')
    }
    const probe = source.probe ?? isSocketLive
    const assertIdle = async (): Promise<void> => {
      if (await probe(socketPath)) {
        throw new Error(`el daemon legacy sigue activo en ${socketPath}; cierre la versión anterior antes de migrar`)
      }
    }

    // Este probe precede incluso a chmod/open sobre la raíz histórica: un
    // writer vivo conserva plena propiedad de sus archivos y bloquea el upgrade.
    await assertIdle()
    let initial: Awaited<ReturnType<typeof lstat>>
    try {
      initial = await lstat(root)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    const uid = process.getuid?.()
    if (
      !initial.isDirectory() ||
      initial.isSymbolicLink() ||
      (uid !== undefined && initial.uid !== uid) ||
      (await realpath(root)) !== root
    ) {
      throw new Error('la raíz legacy cross-root no es un directorio privado real y canónico')
    }
    const revalidate = async (): Promise<void> => {
      const current = await lstat(root)
      if (
        !current.isDirectory() ||
        current.isSymbolicLink() ||
        current.dev !== initial.dev ||
        current.ino !== initial.ino ||
        (uid !== undefined && current.uid !== uid) ||
        (await realpath(root)) !== root
      ) {
        throw new Error('la raíz legacy cross-root cambió durante la migración')
      }
    }
    return {
      root,
      markerKey: CROSS_ROOT_MIGRATION_KEY,
      reportName: CROSS_ROOT_QUARANTINE_REPORT,
      sourcePrefix: CROSS_ROOT_SOURCE_PREFIX,
      rejectExistingChats: true,
      revalidate,
      guardSource: source,
    }
  }

  async #migrarLegacy(db: DatabaseSync, plan: LegacyMigrationPlan): Promise<void> {
    const marker = db.prepare('SELECT value FROM meta WHERE key = ?').get(plan.markerKey) as Row | undefined
    if (marker?.value === 'done') {
      await plan.revalidate?.()
      await this.#limpiarLegacyConfirmado(plan)
      return
    }
    if (typeof marker?.value === 'string' && marker.value.startsWith(LEGACY_QUARANTINE_PREFIX)) {
      await this.#verificarCuarentenaLegacy(db, marker.value, plan)
      await plan.revalidate?.()
      await this.#limpiarLegacyConfirmado(plan, true)
      return
    }
    if (marker !== undefined) throw new Error(`estado de migración JSONL no soportado: ${String(marker.value)}`)

    const legacyNames = (await readdir(plan.root))
      .filter((name) => name === LEGACY_INDEX || /^chat-[0-9a-f]{16}\.jsonl$/.test(name))
      .sort()
    if (legacyNames.length > MAX_LEGACY_FILES) {
      throw new Error('demasiados archivos JSONL para una migración segura')
    }
    let totalSourceBytes = 0
    for (const name of legacyNames) {
      const stats = await lstat(join(plan.root, name))
      const uid = process.getuid?.()
      if (
        !stats.isFile() ||
        stats.isSymbolicLink() ||
        stats.nlink !== 1 ||
        (uid !== undefined && stats.uid !== uid) ||
        stats.size > MAX_LEGACY_FILE_BYTES
      ) {
        throw new Error(`el legado ${name} excede el límite seguro de migración`)
      }
      totalSourceBytes += stats.size
      if (totalSourceBytes > MAX_LEGACY_TOTAL_BYTES) {
        throw new Error('los JSONL exceden el presupuesto total seguro de migración')
      }
    }

    const latest = new Map<string, ChatInfo>()
    const deleted = new Set<string>()
    const corruptions: LegacyCorruptionRecord[] = []
    const sources: LegacySourceSummary[] = []
    let totalLines = 0
    let quarantineBytes = 0
    const countLine = (): void => {
      totalLines++
      if (totalLines > MAX_LEGACY_LINES) throw new Error('los JSONL exceden el límite de líneas de migración')
    }
    const reportCorruption = (
      corruption: LegacyCorruption,
      raw: Buffer,
      chatId: string | null,
      preserve = true,
    ): void => {
      if (corruptions.length >= MAX_LEGACY_CORRUPTIONS) {
        throw new Error('los JSONL exceden el límite de líneas corruptas')
      }
      if (preserve) {
        quarantineBytes += raw.length
        if (quarantineBytes > MAX_LEGACY_QUARANTINE_BYTES) {
          throw new Error('las líneas corruptas exceden el presupuesto seguro de cuarentena')
        }
      }
      corruptions.push({ ...corruption, raw: preserve ? Buffer.from(raw) : null, chatId })
    }

    if (legacyNames.includes(LEGACY_INDEX)) {
      const sourceName = legacySourceName(plan, LEGACY_INDEX)
      sources.push(
        await streamLegacyLines(join(plan.root, LEGACY_INDEX), sourceName, (line, lineNumber, raw) => {
          countLine()
          if (line === null) {
            reportCorruption(
              { file: sourceName, line: lineNumber, reason: 'UTF-8 inválido en índice legacy' },
              raw,
              null,
            )
            return
          }
          if (line.trim() === '') return
          let hintedChatId: string | null = null
          try {
            const candidate = JSON.parse(line) as Record<string, unknown>
            const id = typeof candidate.id === 'string' ? candidate.id : ''
            if (!CHAT_ID.test(id)) throw new Error('id inválido')
            hintedChatId = id
            if (candidate.borrado === true) {
              if (!deleted.has(id) && deleted.size >= MAX_LEGACY_CHATS) {
                throw new RangeError('el índice JSONL excede el límite de tombstones')
              }
              latest.delete(id)
              deleted.add(id)
            } else {
              if (!latest.has(id) && latest.size >= MAX_LEGACY_CHATS) {
                throw new RangeError('el índice JSONL excede el límite de chats')
              }
              latest.set(
                id,
                chatInfoSchema.parse({
                  ...candidate,
                  runtimeId: candidate.runtimeId ?? LEGACY_RUNTIME_ID,
                  profile: candidate.profile ?? 'native-compat',
                  sourceCwd: candidate.sourceCwd ?? candidate.cwd,
                  worktree: candidate.worktree ?? null,
                  ultimoMensaje:
                    typeof candidate.ultimoMensaje === 'string'
                      ? truncateChatPreview(candidate.ultimoMensaje)
                      : candidate.ultimoMensaje,
                }),
              )
              deleted.delete(id)
            }
          } catch (error) {
            if (error instanceof RangeError) throw error
            reportCorruption(
              { file: sourceName, line: lineNumber, reason: 'entrada de índice inválida' },
              raw,
              hintedChatId,
            )
          }
        }),
      )
    }

    db.exec('PRAGMA temp_store = FILE')
    db.exec(`DROP TABLE IF EXISTS temp.${LEGACY_EVENTS_TABLE}`)
    db.exec(`
      CREATE TEMP TABLE ${LEGACY_EVENTS_TABLE} (
        chat_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (chat_id, seq)
      ) WITHOUT ROWID
    `)
    const stageEvent = db.prepare(`INSERT INTO ${LEGACY_EVENTS_TABLE} (chat_id, seq, payload) VALUES (?, ?, ?)`)
    for (const name of legacyNames) {
      const match = /^chat-([0-9a-f]{16})\.jsonl$/.exec(name)
      if (match?.[1] === undefined) continue
      const id = match[1]
      let eventSeq = 0
      const sourceName = legacySourceName(plan, name)
      sources.push(
        await streamLegacyLines(join(plan.root, name), sourceName, (line, lineNumber, raw) => {
          countLine()
          if (line === null) {
            reportCorruption(
              { file: sourceName, line: lineNumber, reason: 'UTF-8 inválido en transcript legacy' },
              raw,
              id,
              !deleted.has(id),
            )
            return
          }
          if (line.trim() === '') return
          let event: DurableChatEvent
          try {
            const compatible = chatEventSchema.parse(normalizeLegacyChatEvent(JSON.parse(line)).value)
            if (compatible.t === 'texto-parcial' || compatible.t === 'pensamiento') return
            event = durableChatEventSchema.parse(compatible)
            if (jsonSize(event) > MAX_INLINE_TOOL_PAYLOAD_LENGTH) throw new Error('evento demasiado grande')
          } catch {
            reportCorruption(
              { file: sourceName, line: lineNumber, reason: 'evento de transcript inválido' },
              raw,
              id,
              !deleted.has(id),
            )
            return
          }
          if (latest.has(id)) {
            stageEvent.run(id, ++eventSeq, JSON.stringify(event))
          } else if (!deleted.has(id)) {
            reportCorruption(
              { file: sourceName, line: lineNumber, reason: 'evento válido sin metadata de chat recuperable' },
              raw,
              id,
            )
          }
        }),
      )
    }

    let migrationValue = 'done'
    let reportBytes: Buffer | undefined
    if (corruptions.length > 0) {
      const quarantined = corruptions.filter(
        (corruption): corruption is LegacyCorruptionRecord & { raw: Buffer } =>
          corruption.raw !== null && (corruption.chatId === null || !deleted.has(corruption.chatId)),
      )
      const report: LegacyQuarantineReport = {
        schemaVersion: 2,
        migration: plan.markerKey,
        generatedAt: Date.now(),
        corruptLines: corruptions.map(({ file, line, reason }) => ({ file, line, reason })),
        sources,
        quarantinedRecords: quarantined.length,
        quarantinedBytes: quarantined.reduce((total, { raw }) => total + raw.length, 0),
      }
      reportBytes = Buffer.from(`${JSON.stringify(report, null, 2)}\n`, 'utf8')
      if (reportBytes.length > MAX_LEGACY_REPORT_BYTES) {
        throw new Error('el reporte de cuarentena legacy excede el límite seguro')
      }
      migrationValue = `${LEGACY_QUARANTINE_PREFIX}${sha256(reportBytes)}`
    }

    if (plan.rejectExistingChats) {
      const existing = db.prepare('SELECT 1 AS present FROM chats WHERE id = ?')
      for (const id of new Set([...latest.keys(), ...deleted])) {
        if (existing.get(id) !== undefined) {
          throw new Error(`el chat legacy ${id} colisiona con datos actuales; no se sobrescribió ninguna fuente`)
        }
      }
    }
    await plan.revalidate?.()
    if (reportBytes !== undefined) await this.#escribirReporteCuarentena(reportBytes, plan.reportName)

    this.#transaccion(db, () => {
      for (const info of latest.values()) this.#upsertInfo(db, info)
      for (const [id, info] of latest) {
        db.prepare('DELETE FROM chat_events WHERE chat_id = ?').run(id)
        db.prepare(
          `INSERT INTO chat_events (chat_id, seq, payload, created_at)
           SELECT chat_id, seq, payload, ? FROM ${LEGACY_EVENTS_TABLE}
           WHERE chat_id = ? ORDER BY seq`,
        ).run(info.createdAt, id)
      }
      const insertQuarantine = db.prepare(
        `INSERT OR REPLACE INTO legacy_quarantine
         (chat_id, source, line, reason, raw, sha256) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      for (const corruption of corruptions) {
        if (corruption.raw === null || (corruption.chatId !== null && deleted.has(corruption.chatId))) continue
        const owner = corruption.chatId !== null && latest.has(corruption.chatId) ? corruption.chatId : null
        insertQuarantine.run(
          owner,
          corruption.file,
          corruption.line,
          corruption.reason,
          corruption.raw,
          sha256(corruption.raw),
        )
      }
      for (const id of deleted) db.prepare('DELETE FROM chats WHERE id = ?').run(id)
      db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(plan.markerKey, migrationValue)
    })
    db.exec(`DROP TABLE IF EXISTS temp.${LEGACY_EVENTS_TABLE}`)

    const verified = db.prepare('SELECT value FROM meta WHERE key = ?').get(plan.markerKey) as Row | undefined
    if (verified?.value !== migrationValue) throw new Error('no se pudo verificar la migración JSONL')
    await plan.revalidate?.()
    await this.#limpiarLegacyConfirmado(plan, corruptions.length > 0)
    if (corruptions.length > 0) {
      console.warn(
        `estacion: migración JSONL omitió ${corruptions.length} línea(s) no importable(s); ` +
          `contenido recuperable en cuarentena privada y reporte ${join(this.raiz, plan.reportName)}`,
      )
    }
  }

  async #escribirReporteCuarentena(report: Buffer, reportName: string): Promise<void> {
    const path = join(this.raiz, reportName)
    const temporary = join(this.raiz, `.${reportName}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
    let temporaryHandle: Awaited<ReturnType<typeof open>> | undefined
    try {
      temporaryHandle = await open(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      )
      await temporaryHandle.writeFile(report)
      await temporaryHandle.chmod(0o600)
      await temporaryHandle.sync()
      await temporaryHandle.close()
      await rename(temporary, path)
      const directory = await open(this.raiz, constants.O_RDONLY | constants.O_DIRECTORY)
      try {
        await directory.sync()
      } finally {
        await directory.close()
      }
      const stat = await lstat(path)
      const uid = process.getuid?.()
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (uid !== undefined && stat.uid !== uid)) {
        throw new Error('el reporte de cuarentena no es un archivo real')
      }
      await chmod(path, 0o600)
    } catch (error) {
      if (temporaryHandle?.fd !== undefined && temporaryHandle.fd >= 0) {
        await temporaryHandle.close().catch(() => undefined)
      }
      await unlink(temporary).catch(() => undefined)
      throw error
    }
  }

  async #verificarCuarentenaLegacy(db: DatabaseSync, marker: string, plan: LegacyMigrationPlan): Promise<void> {
    const expected = marker.slice(LEGACY_QUARANTINE_PREFIX.length)
    if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error('hash de cuarentena legacy inválido')
    const reportPath = join(this.raiz, plan.reportName)
    const reportStat = await lstat(reportPath)
    const uid = process.getuid?.()
    if (
      !reportStat.isFile() ||
      reportStat.isSymbolicLink() ||
      reportStat.nlink !== 1 ||
      (uid !== undefined && reportStat.uid !== uid) ||
      reportStat.size > MAX_LEGACY_REPORT_BYTES
    ) {
      throw new Error('el reporte de cuarentena legacy no es un archivo privado real')
    }
    await chmod(reportPath, 0o600)
    const reportBytes = await readFile(reportPath)
    if (sha256(reportBytes) !== expected) throw new Error('el reporte de cuarentena legacy no coincide con su hash')
    const report = JSON.parse(reportBytes.toString('utf8')) as {
      schemaVersion?: unknown
      migration?: unknown
      corruptLines?: unknown
      sources?: unknown
      quarantinedRecords?: unknown
      quarantinedBytes?: unknown
    }
    if (
      (report.schemaVersion !== 1 && report.schemaVersion !== 2) ||
      report.migration !== plan.markerKey ||
      !Array.isArray(report.corruptLines) ||
      report.corruptLines.length === 0 ||
      !Array.isArray(report.sources)
    ) {
      throw new Error('el reporte de cuarentena legacy no tiene un formato válido')
    }
    for (const source of report.sources) {
      if (
        typeof source !== 'object' ||
        source === null ||
        typeof source.file !== 'string' ||
        typeof source.bytes !== 'number' ||
        typeof source.sha256 !== 'string' ||
        !belongsToLegacyPlan(plan, source.file)
      ) {
        throw new Error('el reporte de cuarentena legacy declara una fuente inválida')
      }
      if (!Number.isSafeInteger(source.bytes) || source.bytes < 0 || !/^[0-9a-f]{64}$/.test(source.sha256)) {
        throw new Error('el reporte de cuarentena legacy declara un hash inválido')
      }
    }
    if (report.schemaVersion === 2) {
      const expectedRecords = Number(report.quarantinedRecords)
      const expectedBytes = Number(report.quarantinedBytes)
      if (
        !Number.isSafeInteger(expectedRecords) ||
        expectedRecords < 0 ||
        !Number.isSafeInteger(expectedBytes) ||
        expectedBytes < 0 ||
        expectedBytes > MAX_LEGACY_QUARANTINE_BYTES
      ) {
        throw new Error('el reporte de cuarentena legacy declara un presupuesto inválido')
      }
      let records = 0
      let bytes = 0
      for (const row of db.prepare('SELECT source, raw, sha256 FROM legacy_quarantine ORDER BY id').iterate()) {
        if (typeof row.source !== 'string' || !belongsToLegacyPlan(plan, row.source)) continue
        const raw = row.raw
        if (!(raw instanceof Uint8Array) || typeof row.sha256 !== 'string' || sha256(raw) !== row.sha256) {
          throw new Error('la cuarentena legacy contiene un registro inválido')
        }
        records++
        bytes += raw.byteLength
        if (records > MAX_LEGACY_CORRUPTIONS || bytes > MAX_LEGACY_QUARANTINE_BYTES) {
          throw new Error('la cuarentena legacy excede el presupuesto seguro')
        }
      }
      // Las filas pueden disminuir legítimamente cuando el usuario borra el
      // chat propietario. Nunca pueden aparecer más registros ni más bytes
      // que los comprometidos por el reporte firmado en `meta`.
      if (records > expectedRecords || bytes > expectedBytes) {
        throw new Error('los datos de cuarentena legacy no coinciden con el reporte')
      }
    }
  }

  #resumenCuarentenaLegacyHuerfana(db: DatabaseSync): LegacyOrphanQuarantineSummary {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS orphan_records,
                COALESCE(SUM(length(raw)), 0) AS orphan_bytes
         FROM legacy_quarantine WHERE chat_id IS NULL`,
      )
      .get() as Row
    const orphanRecords = Number(row.orphan_records)
    const orphanBytes = Number(row.orphan_bytes)
    if (
      !Number.isSafeInteger(orphanRecords) ||
      orphanRecords < 0 ||
      !Number.isSafeInteger(orphanBytes) ||
      orphanBytes < 0
    ) {
      throw new Error('SQLite devolvió un resumen de cuarentena legacy inválido')
    }
    return { orphanRecords, orphanBytes }
  }

  #transaccion(db: DatabaseSync, body: () => void): void {
    db.exec('BEGIN IMMEDIATE')
    try {
      body()
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  async #truncateWal(db: DatabaseSync): Promise<boolean> {
    const deadline = Date.now() + this.purgeTimeoutMs
    const previousBusyTimeout = Number((db.prepare('PRAGMA busy_timeout').get() as Row).timeout)
    const checkpointTimeout = Math.min(this.purgeTimeoutMs, DEFAULT_PURGE_TIMEOUT_MS)
    db.exec(`PRAGMA busy_timeout = ${checkpointTimeout}`)
    try {
      do {
        const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as Row
        if (Number(checkpoint.busy) === 0) return true
        await new Promise((resolveDelay) => setTimeout(resolveDelay, Math.min(PURGE_RETRY_MS, this.purgeTimeoutMs)))
      } while (Date.now() < deadline)
      return false
    } finally {
      db.exec(`PRAGMA busy_timeout = ${previousBusyTimeout}`)
    }
  }

  async #recuperarPurgasPendientes(db: DatabaseSync): Promise<void> {
    const rows = db.prepare("SELECT key FROM meta WHERE key LIKE 'pending-chat-purge:%'").all() as Row[]
    const orphanQuarantinePending =
      db.prepare('SELECT 1 FROM meta WHERE key = ?').get(ORPHAN_QUARANTINE_PURGE_META_KEY) !== undefined
    if (rows.length === 0 && !orphanQuarantinePending) return
    const ids = rows.map((row) => {
      const id = String(row.key).slice(PURGE_META_PREFIX.length)
      assertChatId(id)
      return id
    })
    // Un marker puede proceder de la intención durable previa al cierre del
    // runtime, o de un DELETE ya confirmado cuyo WAL no pudo truncarse. Ambas
    // rutas convergen idempotentemente aquí antes de exponer cualquier lista.
    this.#transaccion(db, () => {
      for (const id of ids) {
        db.prepare('DELETE FROM legacy_quarantine WHERE chat_id = ?').run(id)
        db.prepare('DELETE FROM chats WHERE id = ?').run(id)
      }
      if (orphanQuarantinePending) db.prepare('DELETE FROM legacy_quarantine WHERE chat_id IS NULL').run()
    })
    if (!(await this.#truncateWal(db))) {
      throw new Error('SQLite conserva un WAL de borrado pendiente; cierre otros lectores y vuelva a abrir Estación')
    }
    this.#transaccion(db, () => {
      for (const row of rows) db.prepare('DELETE FROM meta WHERE key = ?').run(String(row.key))
      if (orphanQuarantinePending) db.prepare('DELETE FROM meta WHERE key = ?').run(ORPHAN_QUARANTINE_PURGE_META_KEY)
    })
    await this.#truncateWal(db)
  }

  async #protegerLegacy(root = this.raiz): Promise<void> {
    const files = await readdir(root).catch(() => [])
    const uid = process.getuid?.()
    for (const name of files) {
      if (
        name === LEGACY_INDEX ||
        name === LEGACY_QUARANTINE_REPORT ||
        name === CROSS_ROOT_QUARANTINE_REPORT ||
        /^chat-[0-9a-f]{16}\.jsonl$/.test(name)
      ) {
        const path = join(root, name)
        // Rechaza FIFO/dispositivos antes de `open(O_RDONLY)`, que podría
        // bloquear esperando un escritor. El fstat posterior vuelve a validar
        // el inode realmente abierto y cierra la carrera del pathname.
        const listed = await lstat(path)
        if (
          !listed.isFile() ||
          listed.isSymbolicLink() ||
          listed.nlink !== 1 ||
          (uid !== undefined && listed.uid !== uid)
        ) {
          throw new Error(`el dato legacy ${name} no es un archivo privado real`)
        }
        let handle: Awaited<ReturnType<typeof open>>
        try {
          handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        } catch (error) {
          throw new Error(`el dato legacy ${name} no se pudo abrir de forma segura`, { cause: error })
        }
        try {
          const stat = await handle.stat()
          if (!stat.isFile() || stat.nlink !== 1 || (uid !== undefined && stat.uid !== uid)) {
            throw new Error(`el dato legacy ${name} no es un archivo privado real`)
          }
          // Corrige permisos sobre el descriptor validado; no existe una
          // ventana lstat→chmod que pueda redirigir la operación a otro inode.
          await handle.chmod(0o600)
        } finally {
          await handle.close()
        }
      }
    }
  }

  async #rechazarArtefactosEnlazados(): Promise<void> {
    const uid = process.getuid?.()
    for (const suffix of ['', '-wal', '-shm']) {
      const path = `${this.rutaBaseDatos()}${suffix}`
      try {
        const stat = await lstat(path)
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (uid !== undefined && stat.uid !== uid)) {
          throw new Error(`el artefacto SQLite ${path} no es un archivo privado real`)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }

  async #limpiarLegacyConfirmado(plan: LegacyMigrationPlan, preserveReport = false): Promise<void> {
    await plan.revalidate?.()
    const files = await readdir(plan.root).catch(() => [])
    let removed = false
    for (const name of files) {
      if (name === LEGACY_INDEX || name === plan.reportName || /^chat-[0-9a-f]{16}\.jsonl$/.test(name)) {
        if (name === plan.reportName && preserveReport) continue
        await plan.revalidate?.()
        try {
          await unlink(join(plan.root, name))
          removed = true
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw new Error(`no se pudo retirar el legado ${name}`, { cause: error })
          }
        }
      }
    }
    if (removed) {
      await plan.revalidate?.()
      const directory = await open(plan.root, constants.O_RDONLY | constants.O_DIRECTORY)
      try {
        await directory.sync()
      } finally {
        await directory.close()
      }
    }
    await plan.revalidate?.()
  }

  async #asegurarPermisosDeBase(): Promise<void> {
    for (const suffix of ['', '-wal', '-shm']) {
      await chmod(`${this.rutaBaseDatos()}${suffix}`, 0o600).catch(() => {})
    }
  }
}
