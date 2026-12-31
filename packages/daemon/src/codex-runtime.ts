import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { unknownApprovalContext, type ApprovalContext, type ChatEvent, type ExecutionProfile } from '@estacion/protocol'
import type { TurnoOpciones } from './agent-adapter.js'
import {
  projectAgentSignalToLegacy,
  type AgentProviderSignal,
  type AgentRuntime,
  type AgentTurnOptions,
  type RuntimeDescriptor,
  type RuntimeProbe,
} from './agent-runtime.js'
import { prepareManagedCodexHome, syncManagedCodexAuth } from './codex-home.js'
import { buildAgentEnvironment } from './execution-policy.js'
import { comandoParaAprobar, redactSensitiveText, truncateUtf8 } from './redaction.js'

const MAX_LINE_BYTES = 1024 * 1024
const MAX_INCOMING_LINE_BYTES = 16 * 1024 * 1024
const MAX_QUEUE_BYTES = 8 * 1024 * 1024
const MAX_OUTGOING_QUEUE_BYTES = 8 * 1024 * 1024
const MAX_DETAIL_BYTES = 256 * 1024
const MAX_OUTPUT_ITEMS = 128
const MAX_APPROVAL_CONTEXT_ITEMS = 128
const MAX_APPROVAL_CONTEXT_BYTES = 256 * 1024
const REQUEST_TIMEOUT_MS = 30_000
const CLOSE_GRACE_MS = 750
const WRITE_DRAIN_TIMEOUT_MS = 1_000
const MAX_STRUCTURED_CONTEXT_ITEMS = 128
const MAX_NATIVE_ID_LENGTH = 256

type RpcId = string | number
type RpcMessage = Record<string, unknown>

interface CodexCoreEmission {
  signal: AgentProviderSignal | null
  legacyEvents: ChatEvent[]
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class CodexTransportError extends Error {
  constructor(
    message: string,
    readonly code: 'SPAWN' | 'PROTOCOL' | 'OVERLOADED' | 'TIMEOUT' | 'EXIT',
  ) {
    super(message)
    this.name = 'CodexTransportError'
  }
}

/**
 * Decoder incremental de JSONL. Cada byte se copia como máximo durante el
 * crecimiento geométrico y al entregar la línea; no concatena todo el prefijo
 * en cada fragmento que llegue desde stdout.
 */
export class JsonLineDecoder {
  #buffer = Buffer.alloc(0)
  #length = 0

  get bufferedBytes(): number {
    return this.#length
  }

  get allocatedBytes(): number {
    return this.#buffer.byteLength
  }

  push(chunk: Uint8Array): Buffer[] {
    const input = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    const lines: Buffer[] = []
    let offset = 0
    while (offset < input.length) {
      const newline = input.indexOf(0x0a, offset)
      const end = newline < 0 ? input.length : newline
      this.#append(input.subarray(offset, end))
      if (newline < 0) break
      lines.push(Buffer.from(this.#buffer.subarray(0, this.#length)))
      this.#length = 0
      offset = newline + 1
    }
    return lines
  }

  #append(segment: Buffer): void {
    if (segment.length === 0) return
    const required = this.#length + segment.length
    if (required > MAX_INCOMING_LINE_BYTES) {
      throw new CodexTransportError('frame de app-server mayor a 16 MiB', 'PROTOCOL')
    }
    if (required > this.#buffer.length) {
      let capacity = Math.max(4_096, this.#buffer.length)
      while (capacity < required) capacity = Math.min(MAX_INCOMING_LINE_BYTES, capacity * 2)
      const grown = Buffer.allocUnsafe(capacity)
      if (this.#length > 0) this.#buffer.copy(grown, 0, 0, this.#length)
      this.#buffer = grown
    }
    segment.copy(this.#buffer, this.#length)
    this.#length = required
  }
}

/** @internal Exportado únicamente para canaries del transporte de app-server. */
export class JsonLineProcess {
  #child: ChildProcessWithoutNullStreams
  #decoder = new JsonLineDecoder()
  #stderr = ''
  #nextId = 1
  #pending = new Map<RpcId, PendingRequest>()
  #queue: Array<{ message: RpcMessage; bytes: number }> = []
  #queueBytes = 0
  #outgoingQueue: Buffer[] = []
  #outgoingBytes = 0
  #writing = false
  #drainTimer: ReturnType<typeof setTimeout> | undefined
  #drainHandler: (() => void) | undefined
  #waiters: Array<{ resolve: (message: RpcMessage) => void; reject: (error: Error) => void }> = []
  #fatalError: Error | null = null
  #closing = false
  #closePromise: Promise<void> | undefined
  #childClosed: Promise<void>

  constructor(executable: string, args: string[], env: Record<string, string>, cwd?: string) {
    this.#child = spawn(executable, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // macOS v1: un grupo propio permite terminar también helpers y shells
      // que sobrevivirían si solo muriere el proceso app-server.
      detached: process.platform !== 'win32',
    })
    this.#childClosed = new Promise((resolve) => this.#child.once('close', () => resolve()))
    this.#child.stdout.on('data', (chunk: Buffer) => this.#onData(chunk))
    this.#child.stderr.setEncoding('utf8')
    this.#child.stderr.on('data', (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-64 * 1024)
    })
    this.#child.stdin.on('error', (error) => {
      if (!this.#closing) this.#fail(new CodexTransportError(`stdin de app-server falló: ${error.message}`, 'EXIT'))
    })
    this.#child.on('error', (error) => this.#fail(new CodexTransportError(error.message, 'SPAWN')))
    this.#child.on('exit', (code, signal) => {
      if (this.#closing) return
      const detail = this.#stderr.trim()
      this.#fail(
        new CodexTransportError(
          `codex app-server terminó (${code ?? signal ?? 'desconocido'})${detail ? `: ${detail}` : ''}`,
          'EXIT',
        ),
      )
    })
  }

  request(method: string, params: unknown): Promise<unknown> {
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new CodexTransportError(`timeout esperando ${method}`, 'TIMEOUT'))
      }, REQUEST_TIMEOUT_MS)
      this.#pending.set(id, { resolve, reject, timer })
      try {
        this.#send({ method, id, params })
      } catch (error) {
        this.#pending.delete(id)
        clearTimeout(timer)
        reject(error as Error)
      }
    })
  }

  notify(method: string): void {
    this.#send({ method })
  }

  respond(id: RpcId, result: unknown): void {
    this.#send({ id, result })
  }

  respondError(id: RpcId, code: number, message: string): void {
    this.#send({ id, error: { code, message } })
  }

  next(): Promise<RpcMessage> {
    const queued = this.#queue.shift()
    if (queued) {
      this.#queueBytes -= queued.bytes
      return Promise.resolve(queued.message)
    }
    if (this.#fatalError) return Promise.reject(this.#fatalError)
    if (this.#closing) return Promise.reject(new CodexTransportError('transporte cerrado', 'EXIT'))
    return new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }))
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closing = true
    const error = new CodexTransportError('transporte cerrado', 'EXIT')
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.#pending.clear()
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error)
    this.#queue = []
    this.#queueBytes = 0
    this.#outgoingQueue = []
    this.#outgoingBytes = 0
    if (this.#drainTimer !== undefined) clearTimeout(this.#drainTimer)
    this.#drainTimer = undefined
    if (this.#drainHandler !== undefined) this.#child.stdin.removeListener('drain', this.#drainHandler)
    this.#drainHandler = undefined
    this.#child.stdin.destroy()
    this.#closePromise = this.#terminateAndWait()
    return this.#closePromise
  }

  async #terminateAndWait(): Promise<void> {
    this.#terminate('SIGTERM')
    const closedGracefully = await this.#waitForChildClose(CLOSE_GRACE_MS)
    if (!closedGracefully || this.#processGroupAlive()) this.#terminate('SIGKILL')

    if (!(await this.#waitForChildClose(CLOSE_GRACE_MS))) {
      throw new CodexTransportError('app-server no terminó después de SIGKILL', 'EXIT')
    }

    if (process.platform !== 'win32') {
      const deadline = Date.now() + CLOSE_GRACE_MS
      while (this.#processGroupAlive() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      if (this.#processGroupAlive()) {
        throw new CodexTransportError('el grupo de procesos de app-server sobrevivió a SIGKILL', 'EXIT')
      }
    }
  }

  #waitForChildClose(timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false
      const finish = (closed: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(closed)
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      void this.#childClosed.then(() => finish(true))
    })
  }

  #processGroupAlive(): boolean {
    if (this.#child.pid === undefined) return this.#child.exitCode === null && this.#child.signalCode === null
    try {
      process.kill(process.platform === 'win32' ? this.#child.pid : -this.#child.pid, 0)
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH'
    }
  }

  #terminate(signal: NodeJS.Signals): void {
    try {
      if (process.platform !== 'win32' && this.#child.pid !== undefined) {
        process.kill(-this.#child.pid, signal)
      } else {
        this.#child.kill(signal)
      }
    } catch {
      // Puede haber salido entre la comprobación y la señal. El fallback
      // cubre runtimes que no consiguieron crear el process group.
      try {
        this.#child.kill(signal)
      } catch {
        // Ya no existe ningún proceso que terminar.
      }
    }
  }

  #send(message: RpcMessage): void {
    if (this.#fatalError || this.#closing)
      throw this.#fatalError ?? new CodexTransportError('transporte cerrado', 'EXIT')
    const encoded = `${JSON.stringify(message)}\n`
    const bytes = Buffer.byteLength(encoded)
    if (bytes > MAX_LINE_BYTES) {
      throw new CodexTransportError('mensaje saliente mayor a 1 MiB', 'PROTOCOL')
    }
    if (this.#outgoingBytes + bytes > MAX_OUTGOING_QUEUE_BYTES) {
      const error = new CodexTransportError('app-server no drenó la cola saliente de 8 MiB', 'OVERLOADED')
      this.#fail(error)
      throw error
    }
    this.#outgoingQueue.push(Buffer.from(encoded))
    this.#outgoingBytes += bytes
    this.#pumpWrites()
  }

  #pumpWrites(): void {
    if (this.#writing || this.#fatalError || this.#closing) return
    const chunk = this.#outgoingQueue.shift()
    if (!chunk) return
    this.#writing = true
    let callbackDone = false
    let drainDone = true
    let completed = false
    const finish = () => {
      if (completed || !callbackDone || !drainDone) return
      completed = true
      if (this.#drainTimer !== undefined) clearTimeout(this.#drainTimer)
      this.#drainTimer = undefined
      this.#drainHandler = undefined
      this.#outgoingBytes -= chunk.length
      this.#writing = false
      this.#pumpWrites()
    }
    let accepted: boolean
    try {
      accepted = this.#child.stdin.write(chunk, (error) => {
        if (error) {
          this.#fail(new CodexTransportError(`stdin de app-server falló: ${error.message}`, 'EXIT'))
          return
        }
        callbackDone = true
        finish()
      })
    } catch (error) {
      this.#fail(
        new CodexTransportError(
          `stdin de app-server falló: ${error instanceof Error ? error.message : String(error)}`,
          'EXIT',
        ),
      )
      return
    }
    if (!accepted) {
      drainDone = false
      this.#drainHandler = () => {
        this.#drainHandler = undefined
        drainDone = true
        finish()
      }
      this.#child.stdin.once('drain', this.#drainHandler)
      this.#drainTimer = setTimeout(() => {
        this.#fail(new CodexTransportError('timeout drenando stdin de app-server', 'OVERLOADED'))
      }, WRITE_DRAIN_TIMEOUT_MS)
      this.#drainTimer.unref()
    }
  }

  #onData(chunk: Buffer): void {
    let lines: Buffer[]
    try {
      lines = this.#decoder.push(chunk)
    } catch (error) {
      this.#fail(error instanceof Error ? error : new Error(String(error)))
      return
    }

    for (const line of lines) {
      if (line.length === 0) continue
      let message: unknown
      try {
        message = JSON.parse(line.toString('utf8'))
      } catch {
        this.#fail(new CodexTransportError('app-server emitió JSON inválido', 'PROTOCOL'))
        return
      }
      if (typeof message !== 'object' || message === null || Array.isArray(message)) {
        this.#fail(new CodexTransportError('app-server emitió un mensaje inválido', 'PROTOCOL'))
        return
      }
      let normalized: RpcMessage
      try {
        normalized = normalizeIncomingMessage(message as RpcMessage, line.length)
      } catch (error) {
        this.#fail(error as Error)
        return
      }
      this.#dispatch(normalized, Math.min(line.length, Buffer.byteLength(JSON.stringify(normalized), 'utf8')))
    }
  }

  #dispatch(message: RpcMessage, bytes: number): void {
    const id = typeof message.id === 'string' || typeof message.id === 'number' ? message.id : null
    if (id !== null && ('result' in message || 'error' in message) && !('method' in message)) {
      const pending = this.#pending.get(id)
      if (!pending) return
      this.#pending.delete(id)
      clearTimeout(pending.timer)
      if ('error' in message) {
        pending.reject(
          new CodexTransportError(`app-server rechazó la petición: ${safeJson(message.error)}`, 'PROTOCOL'),
        )
      } else {
        pending.resolve(message.result)
      }
      return
    }

    const waiter = this.#waiters.shift()
    if (waiter) {
      waiter.resolve(message)
      return
    }
    this.#queue.push({ message, bytes })
    this.#queueBytes += bytes
    if (this.#queueBytes > MAX_QUEUE_BYTES) {
      this.#fail(new CodexTransportError('app-server excedió la cola de 8 MiB', 'OVERLOADED'))
    }
  }

  #fail(error: Error): void {
    if (this.#fatalError) return
    this.#fatalError = error
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.#pending.clear()
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error)
    this.#queue = []
    this.#queueBytes = 0
    if (!this.#closing) void this.close().catch(() => undefined)
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function nativeIdentifier(value: unknown, label: string): string | null {
  if (typeof value !== 'string' || value === '') return null
  if (value.length > MAX_NATIVE_ID_LENGTH) {
    throw new CodexTransportError(`${label} excede ${MAX_NATIVE_ID_LENGTH} caracteres`, 'PROTOCOL')
  }
  return value
}

function requiredNativeIdentifier(value: unknown, label: string): string {
  const id = nativeIdentifier(value, label)
  if (id === null) throw new CodexTransportError(`${label} no devolvió id`, 'PROTOCOL')
  return id
}

function safeJson(value: unknown): string {
  let json: string
  try {
    const serialized = JSON.stringify(value, null, 2)
    json = typeof serialized === 'string' ? serialized : String(value)
  } catch {
    json = String(value)
  }
  return truncateUtf8(redactSensitiveText(json), MAX_DETAIL_BYTES)
}

function boundedOutput(value: string): string {
  return truncateUtf8(redactSensitiveText(value), MAX_DETAIL_BYTES)
}

function boundedNumber(value: unknown): number {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : 0
}

function signalEmission(signal: AgentProviderSignal): CodexCoreEmission {
  return { signal, legacyEvents: projectAgentSignalToLegacy(signal) }
}

function legacyOnlyEmission(events: ChatEvent[]): CodexCoreEmission {
  return { signal: null, legacyEvents: events }
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? boundedOutput(value) : null
}

function reviewableCommand(command: unknown): { texto: string | null; motivo: string | null } {
  return typeof command === 'string' && command !== '' ? comandoParaAprobar(command) : { texto: null, motivo: null }
}

function uniqueBounded(values: string[]): string[] {
  return [...new Set(values.map(boundedOutput))].slice(0, MAX_STRUCTURED_CONTEXT_ITEMS)
}

function strings(value: unknown): string[] {
  if (typeof value === 'string' && value !== '') return [value]
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
}

function pathsFromChanges(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const paths: string[] = []
  for (const change of value.slice(0, MAX_STRUCTURED_CONTEXT_ITEMS)) {
    const item = record(change)
    paths.push(...strings(item.path), ...strings(item.filePath), ...strings(item.file_path))
  }
  return uniqueBounded(paths)
}

function pathsFromCommandActions(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const paths: string[] = []
  for (const action of value.slice(0, MAX_STRUCTURED_CONTEXT_ITEMS)) {
    const item = record(action)
    paths.push(...strings(item.path))
  }
  return uniqueBounded(paths)
}

function domainsFromCommandApproval(value: Record<string, unknown>): string[] | null {
  const domains = [
    ...strings(record(value.networkApprovalContext).host),
    ...(Array.isArray(value.proposedNetworkPolicyAmendments)
      ? value.proposedNetworkPolicyAmendments.flatMap((entry) => strings(record(entry).host))
      : []),
  ]
  return domains.length === 0 ? null : uniqueBounded(domains)
}

function diffFromChanges(value: unknown): string | null {
  if (!Array.isArray(value)) return null
  const diffs = value
    .slice(0, MAX_STRUCTURED_CONTEXT_ITEMS)
    .map((change) => optionalString(record(change).diff))
    .filter((diff): diff is string => diff !== null)
  return diffs.length === 0 ? null : boundedOutput(diffs.join('\n\n'))
}

function environmentChanges(value: unknown): ApprovalContext['cambiosEntorno'] {
  const source = record(value)
  const changes: NonNullable<ApprovalContext['cambiosEntorno']> = []
  let informed = false
  for (const key of ['env', 'environment']) {
    if (!(key in source)) continue
    informed = true
    const environment = record(source[key])
    for (const [name, next] of Object.entries(environment)) {
      changes.push({ nombre: boundedOutput(name), accion: next === null ? 'unset' : 'set' })
    }
  }
  for (const key of ['unsetEnv', 'unset_env']) {
    if (!(key in source)) continue
    informed = true
    for (const name of strings(source[key])) changes.push({ nombre: boundedOutput(name), accion: 'unset' })
  }
  if (changes.length === 0) return informed ? [] : null
  const seen = new Set<string>()
  return changes
    .filter((change) => {
      const signature = `${change.accion}:${change.nombre}`
      if (seen.has(signature)) return false
      seen.add(signature)
      return true
    })
    .slice(0, MAX_STRUCTURED_CONTEXT_ITEMS)
}

function itemApprovalContext(value: unknown): ApprovalContext {
  const item = record(value)
  const type = item.type
  if (type === 'commandExecution') {
    return {
      clasificacion: 'command-execution',
      herramienta: 'Bash',
      cwd: optionalString(item.cwd),
      comando: reviewableCommand(item.command).texto,
      diff: null,
      rutas: pathsFromCommandActions(item.commandActions),
      dominios: domainsFromCommandApproval(item),
      cambiosEntorno: environmentChanges(item),
      reglaAplicada: null,
    }
  }
  if (type === 'fileChange') {
    return {
      clasificacion: 'filesystem-write',
      herramienta: 'Edit',
      cwd: optionalString(item.cwd),
      comando: null,
      diff: diffFromChanges(item.changes),
      rutas: pathsFromChanges(item.changes),
      dominios: null,
      cambiosEntorno: null,
      reglaAplicada: null,
    }
  }
  return unknownApprovalContext(optionalString(item.tool) ?? optionalString(item.type) ?? 'no informado')
}

function codexPolicyRule(profile: TurnoOpciones['profile']): string {
  return (profile ?? 'managed-safe') === 'managed-safe'
    ? 'Codex approvalPolicy=untrusted (managed-safe)'
    : 'Codex approvalPolicy=on-request (native-compat)'
}

function permissionPaths(permissions: unknown): string[] | null {
  const fileSystem = record(record(permissions).fileSystem)
  if (Object.keys(fileSystem).length === 0) return null
  const paths: string[] = []
  for (const key of ['read', 'write']) paths.push(...strings(fileSystem[key]))
  if (Array.isArray(fileSystem.entries)) {
    for (const entry of fileSystem.entries.slice(0, MAX_STRUCTURED_CONTEXT_ITEMS)) {
      const path = record(record(entry).path)
      paths.push(...strings(path.path), ...strings(path.pattern), ...strings(path.value))
    }
  }
  return uniqueBounded(paths)
}

function permissionDomains(permissions: unknown): string[] | null {
  const network = record(record(permissions).network)
  if (!('domains' in network)) return null
  return uniqueBounded(strings(network.domains))
}

/**
 * Codex 0.149.0 puede incluir `aggregatedOutput` en `item/completed` aunque
 * ese único JSON supere 1 MiB. Solo esa forma exacta recibe el límite amplio:
 * cualquier otro frame grande continúa fallando cerrado.
 */
function normalizeIncomingMessage(message: RpcMessage, lineBytes: number): RpcMessage {
  if (lineBytes <= MAX_LINE_BYTES) return message
  if (message.method !== 'item/completed') {
    throw new CodexTransportError('frame grande no permitido por el contrato de app-server', 'PROTOCOL')
  }
  const params = record(message.params)
  const item = record(params.item)
  if (item.type !== 'commandExecution' || typeof item.aggregatedOutput !== 'string') {
    throw new CodexTransportError('frame grande no es un commandExecution completado', 'PROTOCOL')
  }
  return {
    ...message,
    params: {
      ...params,
      item: { ...item, aggregatedOutput: boundedOutput(item.aggregatedOutput) },
    },
  }
}

interface BufferedCommandOutput {
  text: string
  bytes: number
  truncated: boolean
}

/**
 * Contexto visual para aprobaciones, no estado del provider. Un app-server
 * defectuoso no puede convertir `item/started` en memoria sin límite ni hacer
 * que Estación pida permiso sin un detalle acotado y redactado.
 */
/** @internal Exportado para pruebas adversariales de los límites de memoria de aprobación. */
export class ApprovalContextBuffer {
  #items = new Map<
    string,
    { detail: string; context: ApprovalContext; hiddenCommandReason: string | null; bytes: number }
  >()
  #totalBytes = 0

  set(itemId: string, value: unknown): void {
    if (itemId === '') throw new CodexTransportError('contexto de aprobación sin itemId', 'PROTOCOL')
    const detail = safeJson(value)
    const bytes = Buffer.byteLength(detail, 'utf8')
    const previous = this.#items.get(itemId)
    if (previous === undefined && this.#items.size >= MAX_APPROVAL_CONTEXT_ITEMS) {
      throw new CodexTransportError('Codex excedió 128 contextos de aprobación simultáneos', 'OVERLOADED')
    }
    const projected = this.#totalBytes - (previous?.bytes ?? 0) + bytes
    if (projected > MAX_APPROVAL_CONTEXT_BYTES) {
      throw new CodexTransportError('Codex excedió 256 KiB de contexto de aprobación', 'OVERLOADED')
    }
    this.#items.set(itemId, {
      detail,
      context: itemApprovalContext(value),
      // Se evalúa aquí porque `context` ya guarda el comando redactado.
      hiddenCommandReason: reviewableCommand(record(value).command).motivo,
      bytes,
    })
    this.#totalBytes = projected
  }

  get(itemId: string): string | undefined {
    return this.#items.get(itemId)?.detail
  }

  hiddenCommandReason(itemId: string): string | null {
    return this.#items.get(itemId)?.hiddenCommandReason ?? null
  }

  context(itemId: string): ApprovalContext | undefined {
    const context = this.#items.get(itemId)?.context
    return context === undefined
      ? undefined
      : {
          ...context,
          rutas: context.rutas === null ? null : [...context.rutas],
          dominios: context.dominios === null ? null : [...context.dominios],
          cambiosEntorno:
            context.cambiosEntorno === null ? null : context.cambiosEntorno.map((change) => ({ ...change })),
        }
  }

  delete(itemId: string): void {
    const item = this.#items.get(itemId)
    if (item === undefined) return
    this.#items.delete(itemId)
    this.#totalBytes -= item.bytes
  }
}

/** Acumulador por turno: 256 KiB totales, 128 comandos y nunca emite deltas durables. */
/** @internal Exportado para pruebas adversariales del acumulador efímero de stdout. */
export class CommandOutputBuffer {
  #items = new Map<string, BufferedCommandOutput>()
  #totalBytes = 0

  append(itemId: string, delta: string): void {
    if (itemId === '' || delta === '') return
    let item = this.#items.get(itemId)
    if (!item) {
      if (this.#items.size >= MAX_OUTPUT_ITEMS) return
      item = { text: '', bytes: 0, truncated: false }
      this.#items.set(itemId, item)
    }
    if (item.truncated) return
    const remaining = MAX_DETAIL_BYTES - this.#totalBytes
    const deltaBytes = Buffer.byteLength(delta, 'utf8')
    if (remaining <= 0) {
      item.truncated = true
      return
    }
    const accepted = deltaBytes <= remaining ? delta : truncateUtf8(delta, remaining)
    const acceptedBytes = Buffer.byteLength(accepted, 'utf8')
    item.text += accepted
    item.bytes += acceptedBytes
    this.#totalBytes += acceptedBytes
    if (deltaBytes > remaining) item.truncated = true
  }

  consume(itemId: string): string | null {
    const item = this.#items.get(itemId)
    if (!item) return null
    this.#items.delete(itemId)
    this.#totalBytes -= item.bytes
    return boundedOutput(item.text)
  }
}

function grantedPermissions(value: unknown): Record<string, unknown> {
  const requested = record(value)
  const granted: Record<string, unknown> = {}
  if (typeof requested.network === 'object' && requested.network !== null) granted.network = requested.network
  if (typeof requested.fileSystem === 'object' && requested.fileSystem !== null) {
    granted.fileSystem = requested.fileSystem
  }
  return granted
}

function toolStart(item: Record<string, unknown>): ChatEvent | null {
  const type = item.type
  const id = String(item.id ?? '')
  if (type === 'commandExecution') {
    const command = boundedOutput(String(item.command ?? ''))
    return {
      t: 'uso-herramienta',
      id,
      nombre: 'Bash',
      resumen: command,
      detalle: safeJson({ command, cwd: item.cwd, actions: item.commandActions }),
    }
  }
  if (type === 'fileChange') {
    const changes = Array.isArray(item.changes) ? item.changes : []
    return {
      t: 'uso-herramienta',
      id,
      nombre: 'Edit',
      resumen: `${changes.length} archivo${changes.length === 1 ? '' : 's'}`,
      detalle: safeJson(changes),
    }
  }
  if (type === 'mcpToolCall' || type === 'dynamicToolCall') {
    const name =
      type === 'mcpToolCall'
        ? boundedOutput(`MCP ${String(item.server ?? '')}/${String(item.tool ?? '')}`)
        : boundedOutput(String(item.tool ?? 'Tool'))
    return { t: 'uso-herramienta', id, nombre: name, resumen: name, detalle: safeJson(item.arguments) }
  }
  if (type === 'webSearch') {
    return {
      t: 'uso-herramienta',
      id,
      nombre: 'WebSearch',
      resumen: boundedOutput(String(item.query ?? '')),
      detalle: safeJson(item),
    }
  }
  return null
}

function toolResult(item: Record<string, unknown>): ChatEvent | null {
  const type = item.type
  const id = String(item.id ?? '')
  if (type === 'commandExecution') {
    const output = String(item.aggregatedOutput ?? '')
    const exitCode = typeof item.exitCode === 'number' ? item.exitCode : null
    return {
      t: 'resultado-herramienta',
      id,
      estado: exitCode === 0 ? 'ok' : item.status === 'declined' ? 'denegado' : 'fallo',
      razon: null,
      resumen: exitCode === null ? boundedOutput(String(item.status ?? '')) : `exit ${exitCode}`,
      detalle: safeJson(output),
    }
  }
  if (type === 'fileChange' || type === 'mcpToolCall' || type === 'dynamicToolCall' || type === 'webSearch') {
    const failed =
      item.status === 'failed' || item.success === false || (item.error !== null && item.error !== undefined)
    return {
      t: 'resultado-herramienta',
      id,
      estado: failed ? 'fallo' : 'ok',
      razon: null,
      resumen: boundedOutput(String(item.status ?? (failed ? 'fallo' : 'ok'))),
      detalle: safeJson(item.result ?? item.error ?? item),
    }
  }
  return null
}

export function translateCodexNotification(message: RpcMessage): ChatEvent[] {
  const method = String(message.method ?? '')
  const params = record(message.params)
  if (method === 'item/agentMessage/delta') {
    return [{ t: 'texto-parcial', delta: boundedOutput(String(params.delta ?? '')) }]
  }
  if (method === 'item/reasoning/textDelta' || method === 'item/reasoning/summaryTextDelta') {
    return [{ t: 'pensamiento', texto: boundedOutput(String(params.delta ?? '')) }]
  }
  if (method === 'item/started') {
    const event = toolStart(record(params.item))
    return event ? [event] : []
  }
  if (method === 'item/completed') {
    const item = record(params.item)
    if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text !== '') {
      return [{ t: 'texto-final', texto: boundedOutput(item.text) }]
    }
    const event = toolResult(item)
    return event ? [event] : []
  }
  if (method === 'thread/tokenUsage/updated') {
    const usage = record(record(params.tokenUsage).total)
    return [
      {
        t: 'uso-tokens',
        totales: boundedNumber(usage.totalTokens),
        ventana: boundedNumber(record(params.tokenUsage).modelContextWindow),
      },
    ]
  }
  if (method === 'error') {
    const error = record(params.error)
    const message = boundedOutput(String(error.message ?? 'error de Codex'))
    return [{ t: 'error', mensaje: params.willRetry === true ? `${message} · Codex reintentará` : message }]
  }
  return []
}

function codexItemKind(item: Record<string, unknown>): 'agent-message' | 'reasoning' | 'tool-call' | null {
  switch (item.type) {
    case 'agentMessage':
      return 'agent-message'
    case 'reasoning':
      return 'reasoning'
    case 'commandExecution':
    case 'fileChange':
    case 'mcpToolCall':
    case 'dynamicToolCall':
    case 'webSearch':
      return 'tool-call'
    default:
      return null
  }
}

function itemStartedPayload(item: Record<string, unknown>): Record<string, string | string[] | null> {
  const providerType = boundedOutput(String(item.type ?? 'unknown'))
  switch (item.type) {
    case 'commandExecution':
      return {
        providerType,
        tool: 'Bash',
        summary: boundedOutput(String(item.command ?? '')),
        cwd: optionalString(item.cwd),
        paths: pathsFromCommandActions(item.commandActions) ?? [],
        detail: safeJson({ command: item.command, cwd: item.cwd, actions: item.commandActions }),
      }
    case 'fileChange':
      return {
        providerType,
        tool: 'Edit',
        summary: `${Array.isArray(item.changes) ? item.changes.length : 0} archivo(s)`,
        cwd: optionalString(item.cwd),
        paths: pathsFromChanges(item.changes) ?? [],
        detail: safeJson(item.changes),
      }
    case 'mcpToolCall':
      return {
        providerType,
        tool: boundedOutput(`MCP ${String(item.server ?? '')}/${String(item.tool ?? '')}`),
        summary: boundedOutput(String(item.tool ?? '')),
        detail: safeJson(item.arguments),
      }
    case 'dynamicToolCall':
      return {
        providerType,
        tool: boundedOutput(String(item.tool ?? 'Tool')),
        summary: boundedOutput(String(item.tool ?? 'Tool')),
        detail: safeJson(item.arguments),
      }
    case 'webSearch':
      return {
        providerType,
        tool: 'WebSearch',
        summary: boundedOutput(String(item.query ?? '')),
        detail: safeJson({ query: item.query }),
      }
    default:
      return { providerType }
  }
}

function itemTerminalStatus(
  item: Record<string, unknown>,
): Extract<AgentProviderSignal, { type: 'item.completed' }>['status'] {
  if (item.status === 'declined' || item.status === 'denied') return 'denied'
  if (item.status === 'interrupted' || item.status === 'cancelled') return 'interrupted'
  if (item.status === 'failed' || item.success === false || (item.error !== null && item.error !== undefined)) {
    return 'failed'
  }
  return 'completed'
}

function itemCompletedPayload(
  item: Record<string, unknown>,
): Record<string, string | number | boolean | null | string[]> {
  const providerType = boundedOutput(String(item.type ?? 'unknown'))
  if (item.type === 'agentMessage') {
    return { providerType, text: boundedOutput(String(item.text ?? '')) }
  }
  if (item.type === 'reasoning') {
    return {
      providerType,
      text: boundedOutput(String(item.text ?? item.summary ?? '')),
      detail: safeJson({ summary: item.summary, content: item.content }),
    }
  }
  if (item.type === 'commandExecution') {
    return {
      providerType,
      tool: 'Bash',
      status: boundedOutput(String(item.status ?? '')),
      exitCode: typeof item.exitCode === 'number' && Number.isFinite(item.exitCode) ? item.exitCode : null,
      output: boundedOutput(String(item.aggregatedOutput ?? '')),
    }
  }
  if (item.type === 'fileChange') {
    return {
      providerType,
      tool: 'Edit',
      status: boundedOutput(String(item.status ?? '')),
      paths: pathsFromChanges(item.changes) ?? [],
      detail: safeJson(item.result ?? item.error ?? item.changes),
    }
  }
  const tool =
    item.type === 'mcpToolCall'
      ? boundedOutput(`MCP ${String(item.server ?? '')}/${String(item.tool ?? '')}`)
      : item.type === 'dynamicToolCall'
        ? boundedOutput(String(item.tool ?? 'Tool'))
        : 'WebSearch'
  return {
    providerType,
    tool,
    status: boundedOutput(String(item.status ?? '')),
    detail: safeJson(item.result ?? item.error ?? item),
  }
}

function assertNotificationCorrelation(
  params: Record<string, unknown>,
  nativeThreadId: string,
  nativeTurnId: string,
): void {
  const informedThreadId = nativeIdentifier(params.threadId, 'threadId de notificación')
  const informedTurnId = nativeIdentifier(params.turnId, 'turnId de notificación')
  if (informedThreadId !== null && informedThreadId !== nativeThreadId) {
    throw new CodexTransportError('notificación de Codex pertenece a otro thread', 'PROTOCOL')
  }
  if (informedTurnId !== null && informedTurnId !== nativeTurnId) {
    throw new CodexTransportError('notificación de Codex pertenece a otro turno', 'PROTOCOL')
  }
}

/** Traduce solo datos acotados/redactados y conserva exclusivamente IDs nativos informados. */
export function translateCodexProviderNotification(
  message: RpcMessage,
  nativeThreadId: string,
  nativeTurnId: string,
): AgentProviderSignal[] {
  const method = String(message.method ?? '')
  const params = record(message.params)
  assertNotificationCorrelation(params, nativeThreadId, nativeTurnId)

  if (
    method === 'item/agentMessage/delta' ||
    method === 'item/reasoning/textDelta' ||
    method === 'item/reasoning/summaryTextDelta' ||
    method === 'item/commandExecution/outputDelta' ||
    method === 'item/fileChange/patchUpdated'
  ) {
    const nativeItemId = nativeIdentifier(params.itemId, 'itemId de notificación')
    if (nativeItemId === null) return []
    const itemKind =
      method === 'item/agentMessage/delta'
        ? 'agent-message'
        : method.includes('/reasoning/')
          ? 'reasoning'
          : 'tool-call'
    let payload: Record<string, string | string[] | null>
    if (method === 'item/fileChange/patchUpdated') {
      payload = {
        paths: pathsFromChanges(params.changes) ?? [],
        diff: diffFromChanges(params.changes),
      }
    } else if (method === 'item/commandExecution/outputDelta') {
      payload = { output: boundedOutput(String(params.delta ?? '')) }
    } else {
      payload = { text: boundedOutput(String(params.delta ?? '')) }
    }
    const legacyEvent = translateCodexNotification(message)[0]
    return [
      {
        type: 'item.delta',
        nativeThreadId,
        nativeTurnId,
        nativeItemId,
        itemKind,
        payload,
        ...(legacyEvent === undefined ? {} : { legacyEvent }),
      },
    ]
  }

  if (method === 'item/started' || method === 'item/completed') {
    const item = record(params.item)
    const nativeItemId = nativeIdentifier(item.id, 'item id')
    const itemKind = codexItemKind(item)
    if (nativeItemId === null || itemKind === null) return []
    const legacyEvent = translateCodexNotification(message)[0]
    if (method === 'item/started') {
      return [
        {
          type: 'item.started',
          nativeThreadId,
          nativeTurnId,
          nativeItemId,
          itemKind,
          status: 'streaming',
          payload: itemStartedPayload(item),
          ...(legacyEvent === undefined ? {} : { legacyEvent }),
        },
      ]
    }
    return [
      {
        type: 'item.completed',
        nativeThreadId,
        nativeTurnId,
        nativeItemId,
        itemKind,
        status: itemTerminalStatus(item),
        payload: itemCompletedPayload(item),
        ...(legacyEvent === undefined ? {} : { legacyEvent }),
      },
    ]
  }

  if (method === 'thread/tokenUsage/updated') {
    const usage = record(record(params.tokenUsage).total)
    const totalTokens = boundedNumber(usage.totalTokens)
    const contextWindow = boundedNumber(record(params.tokenUsage).modelContextWindow)
    const legacyEvent = translateCodexNotification(message)[0]
    return [
      {
        type: 'usage.updated',
        nativeThreadId,
        nativeTurnId,
        totalTokens,
        contextWindow,
        payload: { totalTokens, contextWindow },
        ...(legacyEvent === undefined ? {} : { legacyEvent }),
      },
    ]
  }

  if (method === 'error') {
    const error = record(params.error)
    const willRetry = params.willRetry === true
    const messageText = boundedOutput(String(error.message ?? 'error de Codex'))
    return [
      {
        type: 'runtime.error',
        nativeThreadId,
        nativeTurnId,
        message: willRetry ? `${messageText} · Codex reintentará` : messageText,
        willRetry,
        payload: { message: messageText, willRetry },
      },
    ]
  }
  return []
}

function approvalRequestedEmission(
  nativeThreadId: string,
  nativeTurnId: string,
  providerRequestId: string,
  providerQuestionId: string | null,
  requestOrdinal: number | null,
  nativeItemId: string | null,
  request: Parameters<TurnoOpciones['pedirAprobacion']>[0],
): CodexCoreEmission {
  return signalEmission({
    type: 'approval.requested',
    nativeThreadId,
    nativeTurnId,
    providerRequestId,
    nativeItemId,
    providerQuestionId,
    requestOrdinal,
    itemKind: 'approval',
    status: 'waiting-approval',
    payload: {
      name: boundedOutput(request.nombre),
      title: boundedOutput(request.titulo),
      description: boundedOutput(request.descripcion),
      detail: boundedOutput(request.detalle),
      context: request.contexto,
      isQuestion: request.esPregunta,
      options: request.opciones.map(boundedOutput).slice(0, 20),
      secretAnswer: request.respuestaSecreta === true,
      scope: request.alcance ?? null,
    },
  })
}

function approvalResolvedEmission(
  nativeThreadId: string,
  nativeTurnId: string,
  providerRequestId: string,
  providerQuestionId: string | null,
  requestOrdinal: number | null,
  nativeItemId: string | null,
  status: 'completed' | 'failed' | 'denied',
  decision: 'allowed' | 'answered' | 'denied' | 'invalid-response',
  reason: string | null,
): CodexCoreEmission {
  return signalEmission({
    type: 'approval.resolved',
    nativeThreadId,
    nativeTurnId,
    providerRequestId,
    nativeItemId,
    providerQuestionId,
    requestOrdinal,
    itemKind: 'approval',
    status,
    payload: { decision, reason: reason === null ? null : boundedOutput(reason) },
  })
}

async function* handleServerRequest(
  rpc: JsonLineProcess,
  message: RpcMessage,
  options: TurnoOpciones,
  approvalContext: ApprovalContextBuffer,
  nativeThreadId: string,
  nativeTurnId: string,
): AsyncGenerator<CodexCoreEmission> {
  const id = message.id
  if (typeof id !== 'string' && typeof id !== 'number') return
  const method = String(message.method ?? '')
  const params = record(message.params)

  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    const providerRequestId = requiredNativeIdentifier(String(id), 'request de aprobación')
    const nativeItemId = nativeIdentifier(params.itemId, 'itemId de aprobación')
    const itemId = String(params.itemId ?? id)
    const changes = approvalContext.get(itemId)
    const buffered = approvalContext.context(itemId)
    const isCommand = method === 'item/commandExecution/requestApproval'
    const commandPaths = pathsFromCommandActions(params.commandActions)
    const commandDomains = domainsFromCommandApproval(params)
    const explicitPaths = [
      ...(buffered?.rutas ?? []),
      ...(commandPaths ?? []),
      ...strings(params.path),
      ...strings(params.paths),
      ...strings(params.grantRoot),
    ]
    // El texto y el motivo viajan juntos: vienen del mismo comando.
    const requested = reviewableCommand(params.command)
    const { texto: comando, motivo: comandoNoMostrable } = !isCommand
      ? { texto: null, motivo: null }
      : requested.texto !== null
        ? requested
        : { texto: buffered?.comando ?? null, motivo: approvalContext.hiddenCommandReason(itemId) }
    const contexto: ApprovalContext = {
      clasificacion: isCommand
        ? commandDomains === null
          ? 'command-execution'
          : 'network-access'
        : 'filesystem-write',
      herramienta: isCommand ? 'Bash' : 'Edit',
      cwd: optionalString(params.cwd) ?? buffered?.cwd ?? boundedOutput(options.cwd),
      comando,
      diff: isCommand ? null : (buffered?.diff ?? null),
      rutas: explicitPaths.length === 0 ? (buffered?.rutas ?? null) : uniqueBounded(explicitPaths),
      dominios:
        commandDomains === null && (buffered?.dominios === undefined || buffered.dominios === null)
          ? null
          : uniqueBounded([...(buffered?.dominios ?? []), ...(commandDomains ?? [])]),
      cambiosEntorno: buffered?.cambiosEntorno ?? environmentChanges(params),
      reglaAplicada: codexPolicyRule(options.profile),
    }
    const request: Parameters<TurnoOpciones['pedirAprobacion']>[0] = {
      id: String(id),
      herramientaId: itemId,
      nombre: isCommand ? 'Bash' : 'Edit',
      titulo: isCommand
        ? contexto.comando === null
          ? 'Codex quiere ejecutar un comando no informado'
          : `Codex quiere ejecutar ${contexto.comando}`
        : 'Codex quiere modificar archivos',
      descripcion: [params.reason, params.cwd, params.grantRoot]
        .filter((part) => typeof part === 'string' && part !== '')
        .join(' · '),
      detalle: safeJson({ ...params, changes }),
      contexto,
      esPregunta: false,
      opciones: [],
      ...(comandoNoMostrable === null ? {} : { comandoNoMostrable }),
    }
    yield approvalRequestedEmission(nativeThreadId, nativeTurnId, providerRequestId, null, null, nativeItemId, request)
    const response = await options.pedirAprobacion(request)
    yield approvalResolvedEmission(
      nativeThreadId,
      nativeTurnId,
      providerRequestId,
      null,
      null,
      nativeItemId,
      response.permitir ? 'completed' : 'denied',
      response.permitir ? 'allowed' : 'denied',
      response.permitir ? null : response.razon,
    )
    rpc.respond(id, { decision: response.permitir ? 'accept' : 'decline' })
    return
  }

  if (method === 'item/permissions/requestApproval') {
    const providerRequestId = requiredNativeIdentifier(String(id), 'request de permisos')
    const nativeItemId = nativeIdentifier(params.itemId, 'itemId de permisos')
    const permissions = params.permissions
    const request: Parameters<TurnoOpciones['pedirAprobacion']>[0] = {
      id: String(id),
      herramientaId: String(params.itemId ?? id),
      nombre: 'Permissions',
      titulo: 'Codex solicita permisos adicionales',
      descripcion: [params.reason, params.cwd].filter((part) => typeof part === 'string' && part !== '').join(' · '),
      detalle: safeJson(permissions),
      contexto: {
        clasificacion: 'permission-escalation',
        herramienta: 'Permissions',
        cwd: optionalString(params.cwd) ?? boundedOutput(options.cwd),
        comando: null,
        diff: null,
        rutas: permissionPaths(permissions),
        dominios: permissionDomains(permissions),
        cambiosEntorno: null,
        reglaAplicada: codexPolicyRule(options.profile),
      },
      esPregunta: false,
      opciones: [],
      // El protocolo oficial hace sticky cualquier subset concedido durante
      // el resto del turno incluso si `scope` se omite. La UI debe decirlo.
      alcance: 'turn',
    }
    yield approvalRequestedEmission(nativeThreadId, nativeTurnId, providerRequestId, null, null, nativeItemId, request)
    const response = await options.pedirAprobacion(request)
    yield approvalResolvedEmission(
      nativeThreadId,
      nativeTurnId,
      providerRequestId,
      null,
      null,
      nativeItemId,
      response.permitir ? 'completed' : 'denied',
      response.permitir ? 'allowed' : 'denied',
      response.permitir ? null : response.razon,
    )
    rpc.respond(id, {
      permissions: response.permitir ? grantedPermissions(params.permissions) : {},
      scope: 'turn',
      strictAutoReview: true,
    })
    return
  }

  if (method === 'item/tool/requestUserInput') {
    const providerRequestId = requiredNativeIdentifier(String(id), 'request de pregunta')
    const nativeItemId = nativeIdentifier(params.itemId, 'itemId de pregunta')
    const questions = Array.isArray(params.questions) ? params.questions.map(record) : []
    if (questions.length === 0 || questions.length > 20) {
      rpc.respondError(id, -32602, 'Codex emitió una lista de preguntas inválida')
      return
    }
    const answers: Record<string, { answers: string[] }> = {}
    for (const [index, question] of questions.entries()) {
      const questionId = String(question.id ?? `answer-${index}`)
      const providerQuestionId = nativeIdentifier(question.id, 'question id')
      const request: Parameters<TurnoOpciones['pedirAprobacion']>[0] = {
        id: `${String(id)}-${index}`,
        herramientaId: String(params.itemId ?? id),
        nombre: 'AskUserQuestion',
        titulo: boundedOutput(String(question.question ?? 'Codex necesita información')),
        descripcion: boundedOutput(String(question.header ?? '')),
        detalle: safeJson(question),
        contexto: {
          ...unknownApprovalContext('AskUserQuestion'),
          cwd: boundedOutput(options.cwd),
          reglaAplicada: codexPolicyRule(options.profile),
        },
        esPregunta: true,
        opciones: Array.isArray(question.options)
          ? question.options
              .map((entry) => boundedOutput(String(record(entry).label ?? entry)))
              .filter(Boolean)
              .slice(0, 20)
          : [],
        respuestaSecreta: question.isSecret === true || question.secret === true,
      }
      yield approvalRequestedEmission(
        nativeThreadId,
        nativeTurnId,
        providerRequestId,
        providerQuestionId,
        index,
        nativeItemId,
        request,
      )
      const response = await options.pedirAprobacion(request)
      if (response.esRespuesta !== true) {
        const reason = response.permitir ? 'respuesta inválida' : response.razon
        yield approvalResolvedEmission(
          nativeThreadId,
          nativeTurnId,
          providerRequestId,
          providerQuestionId,
          index,
          nativeItemId,
          response.permitir ? 'failed' : 'denied',
          response.permitir ? 'invalid-response' : 'denied',
          reason,
        )
        rpc.respondError(id, -32001, reason)
        return
      }
      yield approvalResolvedEmission(
        nativeThreadId,
        nativeTurnId,
        providerRequestId,
        providerQuestionId,
        index,
        nativeItemId,
        'completed',
        'answered',
        null,
      )
      answers[questionId] = { answers: [response.respuesta] }
    }
    rpc.respond(id, { answers })
    return
  }

  // No se inventa una capacidad o concesión para una petición desconocida.
  rpc.respondError(id, -32601, `Estación no soporta la petición ${method}`)
}

function extractThread(result: unknown): { nativeThreadId: string; modelId: string | null } {
  const response = record(result)
  const thread = record(response.thread)
  const nativeThreadId = requiredNativeIdentifier(thread.id, 'thread/start')
  let modelId: string | null = null
  for (const candidate of [thread.model, thread.modelId, response.model]) {
    if (typeof candidate !== 'string' || candidate === '') continue
    modelId = requiredNativeIdentifier(candidate, 'modelo de Codex')
    break
  }
  return { nativeThreadId, modelId }
}

function extractTurnId(result: unknown): string {
  return requiredNativeIdentifier(record(record(result).turn).id, 'turn/start')
}

function execVersion(executable: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      ['--version'],
      {
        timeout: REQUEST_TIMEOUT_MS,
        env: buildAgentEnvironment('managed-safe'),
      },
      (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout.trim())
      },
    )
  })
}

export class CodexRuntime implements AgentRuntime {
  #managedHomeQueue: Promise<void> = Promise.resolve()

  constructor(
    private readonly executable = process.env.ESTACION_CODEX_EXECUTABLE ?? 'codex',
    private readonly managedHome?: { path: string; authSourceHome: string },
  ) {}

  descriptor(): RuntimeDescriptor {
    return {
      runtimeId: 'codex-app-server',
      displayName: 'Codex',
      version: 'discovered',
      providerIds: ['openai'],
      models: [],
      capabilities: {
        streaming: true,
        structuredTools: true,
        approvals: true,
        approvalScopes: ['once', 'turn'],
        // app-server expone solicitudes de aprobación, pero algunas políticas
        // nativas pueden resolverlas sin una intercepción por invocación.
        perToolApprovalGuaranteed: false,
        resume: true,
        fork: false,
        checkpoints: false,
        usage: true,
        cost: false,
        modelSwitch: false,
        subagents: false,
        // El sandbox workspace-write de 0.149.0 permite lecturas externas y
        // carga `.codex/config.toml` del proyecto antes de que Estación pueda
        // interceptar procesos MCP. No se certifica como managed-safe.
        nativeSandbox: false,
      },
    }
  }

  async probe(profile: ExecutionProfile = 'managed-safe'): Promise<RuntimeProbe> {
    try {
      const version = await execVersion(this.executable)
      if (
        profile === 'managed-safe' &&
        this.managedHome !== undefined &&
        process.env.OPENAI_API_KEY === undefined &&
        !(await this.#prepareManagedHome())
      ) {
        return {
          runtimeId: 'codex-app-server',
          available: false,
          version,
          error:
            'Codex está instalado pero no autenticado; inicia sesión con el CLI oficial o configura OPENAI_API_KEY',
        }
      }
      return { runtimeId: 'codex-app-server', available: true, version, error: null }
    } catch (error) {
      return {
        runtimeId: 'codex-app-server',
        available: false,
        version: null,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async *startTurn(options: TurnoOpciones): AsyncIterable<ChatEvent> {
    for await (const emission of this.#runTurn(options)) yield* emission.legacyEvents
  }

  async *startAgentTurn(options: AgentTurnOptions): AsyncIterable<AgentProviderSignal> {
    if (options.thread.providerId !== 'openai') {
      throw new CodexTransportError(`Codex no sirve el provider ${options.thread.providerId}`, 'PROTOCOL')
    }
    if (options.resume !== null && options.resume !== options.thread.nativeThreadId) {
      throw new CodexTransportError('resume legacy diverge del nativeThreadId autoritativo', 'PROTOCOL')
    }
    const runtimeOptions: TurnoOpciones = {
      prompt: options.prompt,
      cwd: options.cwd,
      resume: options.thread.nativeThreadId,
      env: options.env,
      ...(options.profile === undefined ? {} : { profile: options.profile }),
      ...(options.managedFilesystem === undefined ? {} : { managedFilesystem: options.managedFilesystem }),
      abort: options.abort,
      pedirAprobacion: options.pedirAprobacion,
    }
    for await (const emission of this.#runTurn(runtimeOptions)) {
      if (emission.signal !== null) yield emission.signal
    }
  }

  async *#runTurn(options: TurnoOpciones): AsyncGenerator<CodexCoreEmission> {
    if (options.abort.aborted) throw new CodexTransportError('turno abortado antes de iniciar', 'EXIT')
    const profile = options.profile ?? 'managed-safe'
    const env = buildAgentEnvironment(profile, process.env, options.env)
    const args = ['app-server', '--stdio']
    let processCwd = options.cwd
    if (profile === 'managed-safe') {
      const managedTemp = env.ESTACION_AGENT_TMPDIR
      if (managedTemp === undefined || managedTemp === '') {
        throw new CodexTransportError('Codex managed-safe requiere un TMPDIR privado', 'SPAWN')
      }
      for (const [source, target] of [
        ['ESTACION_AGENT_OPENAI_API_KEY', 'OPENAI_API_KEY'],
        ['ESTACION_AGENT_OPENAI_BASE_URL', 'OPENAI_BASE_URL'],
      ] as const) {
        if (env[source] !== undefined) env[target] = env[source]
      }
      env.TMPDIR = managedTemp
      // El host mantiene un mapa común, pero cada adapter recibe únicamente
      // sus secretos. Ningún prefijo interno puede llegar al provider/tool.
      for (const key of Object.keys(env)) if (key.startsWith('ESTACION_AGENT_')) delete env[key]
      if (!this.managedHome) {
        throw new CodexTransportError('Codex managed-safe requiere un CODEX_HOME privado', 'SPAWN')
      }
      // El home gestionado también contiene la configuración endurecida y es
      // el cwd del proceso: hay que prepararlo incluso cuando autentica por
      // API key (el `||` con cortocircuito dejaba un cwd inexistente).
      const homeAuthenticated = await this.#prepareManagedHome()
      const authenticated = Boolean(env.OPENAI_API_KEY) || homeAuthenticated
      if (!authenticated) {
        throw new CodexTransportError(
          'Codex no está autenticado; inicia sesión con el CLI oficial o configura OPENAI_API_KEY',
          'SPAWN',
        )
      }
      env.CODEX_HOME = this.managedHome.path
      processCwd = this.managedHome.path
      args.push('--strict-config', '-c', 'analytics.enabled=false', '-c', 'shell_environment_policy.inherit="none"')
    }
    if (options.abort.aborted) throw new CodexTransportError('turno abortado antes de lanzar Codex', 'EXIT')
    const rpc = new JsonLineProcess(this.executable, args, env, processCwd)
    let nativeThreadId = options.resume
    let nativeTurnId: string | null = null
    const approvalContext = new ApprovalContextBuffer()
    const commandOutput = new CommandOutputBuffer()
    const abortBeforeTurn = () => {
      void rpc.close().catch(() => undefined)
    }
    if (options.abort.aborted) void rpc.close().catch(() => undefined)
    options.abort.addEventListener('abort', abortBeforeTurn, { once: true })

    try {
      await rpc.request('initialize', {
        clientInfo: { name: 'estacion', title: 'Estación', version: '0.1.0' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      })
      rpc.notify('initialized')

      const threadOptions = {
        cwd: options.cwd,
        runtimeWorkspaceRoots: [options.cwd],
        approvalPolicy: profile === 'managed-safe' ? 'untrusted' : 'on-request',
        approvalsReviewer: 'user',
        sandbox: 'workspace-write',
      }
      let thread: { nativeThreadId: string; modelId: string | null }
      if (nativeThreadId === null) {
        thread = extractThread(await rpc.request('thread/start', threadOptions))
      } else {
        thread = extractThread(
          await rpc.request('thread/resume', { threadId: nativeThreadId, ...threadOptions, excludeTurns: true }),
        )
      }
      nativeThreadId = thread.nativeThreadId
      yield signalEmission({ type: 'thread.ready', nativeThreadId, modelId: thread.modelId })

      nativeTurnId = extractTurnId(
        await rpc.request('turn/start', {
          threadId: nativeThreadId,
          input: [{ type: 'text', text: options.prompt, text_elements: [] }],
          cwd: options.cwd,
          runtimeWorkspaceRoots: [options.cwd],
          approvalPolicy: threadOptions.approvalPolicy,
        }),
      )
      yield signalEmission({
        type: 'turn.started',
        nativeThreadId,
        nativeTurnId,
        payload: { modelId: thread.modelId },
      })
      options.abort.removeEventListener('abort', abortBeforeTurn)

      const onAbort = () => {
        if (nativeTurnId === null || nativeThreadId === null) return
        void rpc.request('turn/interrupt', { threadId: nativeThreadId, turnId: nativeTurnId }).catch(() => undefined)
        const forcedClose = setTimeout(() => {
          void rpc.close().catch(() => undefined)
        }, CLOSE_GRACE_MS)
        forcedClose.unref()
      }
      if (options.abort.aborted) onAbort()
      else options.abort.addEventListener('abort', onAbort, { once: true })
      try {
        for (;;) {
          const message = await rpc.next()
          if ('id' in message && 'method' in message) {
            for await (const emission of handleServerRequest(
              rpc,
              message,
              options,
              approvalContext,
              nativeThreadId,
              nativeTurnId,
            )) {
              yield emission
            }
            continue
          }
          const params = record(message.params)
          if (message.method === 'item/fileChange/patchUpdated') {
            approvalContext.set(String(params.itemId ?? ''), {
              type: 'fileChange',
              cwd: params.cwd,
              changes: params.changes,
            })
          } else if (message.method === 'item/commandExecution/outputDelta') {
            commandOutput.append(String(params.itemId ?? ''), String(params.delta ?? ''))
          } else if (message.method === 'item/started') {
            const item = record(params.item)
            approvalContext.set(String(item.id ?? ''), item)
          } else if (message.method === 'item/completed') {
            const item = record(params.item)
            const itemId = String(item.id ?? '')
            if (item.type === 'commandExecution') {
              const streamed = commandOutput.consume(itemId)
              if ((item.aggregatedOutput === null || item.aggregatedOutput === '') && streamed !== null) {
                message.params = { ...params, item: { ...item, aggregatedOutput: streamed } }
              }
            }
            approvalContext.delete(itemId)
          }

          if (message.method === 'turn/completed') {
            const turn = record(record(message.params).turn)
            const informedTurnId = nativeIdentifier(turn.id, 'turn/completed')
            if (informedTurnId !== null && informedTurnId !== nativeTurnId) {
              throw new CodexTransportError('terminal de Codex pertenece a otro turno', 'PROTOCOL')
            }
            if (turn.status === 'completed') {
              yield signalEmission({
                type: 'turn.completed',
                nativeThreadId,
                nativeTurnId,
                payload: { providerStatus: 'completed', modelId: thread.modelId },
              })
            } else if (turn.status === 'failed') {
              const messageText = boundedOutput(String(record(turn.error).message ?? 'el turno de Codex falló'))
              yield signalEmission({
                type: 'turn.failed',
                nativeThreadId,
                nativeTurnId,
                message: messageText,
                payload: { providerStatus: 'failed', message: messageText, modelId: thread.modelId },
              })
            } else if (turn.status === 'interrupted') {
              const messageText = 'el turno de Codex fue interrumpido'
              yield signalEmission({
                type: 'turn.interrupted',
                nativeThreadId,
                nativeTurnId,
                message: messageText,
                payload: { providerStatus: 'interrupted', message: messageText, modelId: thread.modelId },
              })
            } else {
              const providerStatus = boundedOutput(String(turn.status))
              const messageText = `estado terminal de Codex desconocido: ${providerStatus}`
              yield signalEmission({
                type: 'turn.failed',
                nativeThreadId,
                nativeTurnId,
                message: messageText,
                payload: { providerStatus, message: messageText, modelId: thread.modelId },
              })
            }
            return
          }

          const signals = translateCodexProviderNotification(message, nativeThreadId, nativeTurnId)
          if (signals.length === 0) {
            const legacyEvents = translateCodexNotification(message)
            if (legacyEvents.length > 0) yield legacyOnlyEmission(legacyEvents)
          } else {
            for (const signal of signals) yield signalEmission(signal)
          }
        }
      } finally {
        options.abort.removeEventListener('abort', onAbort)
      }
    } finally {
      options.abort.removeEventListener('abort', abortBeforeTurn)
      await rpc.close()
    }
  }

  async #prepareManagedHome(): Promise<boolean> {
    if (this.managedHome === undefined) return false
    const operation = this.#managedHomeQueue.then(async () => {
      // Cada spawn vuelve a sanear el home. El app-server no puede dejar un
      // config.toml/rules/symlink que una futura sesión managed-safe herede.
      await prepareManagedCodexHome(this.managedHome!.path, this.managedHome!.authSourceHome)
      // Un logout del CLI oficial elimina la copia privada y el probe deja de
      // anunciar un runtime autenticado.
      return syncManagedCodexAuth(this.managedHome!.path, this.managedHome!.authSourceHome)
    })
    this.#managedHomeQueue = operation.then(
      () => undefined,
      () => undefined,
    )
    return operation
  }
}
