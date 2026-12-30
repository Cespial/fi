import { randomBytes } from 'node:crypto'
import { delimiter } from 'node:path'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { unknownApprovalContext, type ApprovalContext, type ChatEvent } from '@estacion/protocol'
import type { AgentAdapter, TurnoOpciones } from './agent-adapter.js'
import { buildAgentEnvironment, evaluatePreToolUse, sandboxFor } from './execution-policy.js'

/** Herramienta que el agente usa para preguntar; su aprobación es otro flujo. */
const HERRAMIENTA_PREGUNTA = 'AskUserQuestion'
const HERRAMIENTAS_MANAGED_SAFE = [
  'Bash',
  'Read',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'Glob',
  'Grep',
  HERRAMIENTA_PREGUNTA,
] as const
const MAX_CONTEXT_ITEMS = 128

interface ClaudePermissionContext {
  toolUseID?: unknown
  title?: unknown
  description?: unknown
  blockedPath?: unknown
  matchedAskRule?: { source?: unknown; toolName?: unknown; ruleContent?: unknown }
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function unique(values: string[]): string[] {
  return [...new Set(values)].slice(0, MAX_CONTEXT_ITEMS)
}

function clasificarHerramienta(nombre: string): ApprovalContext['clasificacion'] {
  if (nombre === 'Bash') return 'command-execution'
  if (['Read', 'Glob', 'Grep'].includes(nombre)) return 'filesystem-read'
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(nombre)) return 'filesystem-write'
  if (nombre === 'WebFetch' || nombre === 'WebSearch') return 'network-access'
  if (nombre.startsWith('mcp__') || nombre.startsWith('MCP')) return 'external-tool'
  return 'unknown'
}

function rutasClaude(nombre: string, entrada: Record<string, unknown>): string[] | null {
  if (!['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep'].includes(nombre)) return null
  const values: string[] = []
  let informed = false
  for (const key of ['file_path', 'notebook_path', 'path', 'directory']) {
    const value = entrada[key]
    if (typeof value === 'string') {
      informed = true
      if (value !== '') values.push(value)
    }
  }
  for (const key of ['paths', 'file_paths']) {
    const value = entrada[key]
    if (Array.isArray(value)) {
      informed = true
      values.push(...value.filter((entry): entry is string => typeof entry === 'string' && entry !== ''))
    }
  }
  return values.length === 0 ? (informed ? [] : null) : unique(values)
}

function dominiosClaude(nombre: string, entrada: Record<string, unknown>): string[] | null {
  if (nombre !== 'WebFetch' && nombre !== 'WebSearch') return null
  const domains: string[] = []
  let informed = false
  for (const key of ['domain', 'hostname']) {
    const value = entrada[key]
    if (typeof value === 'string') {
      informed = true
      if (value !== '') domains.push(value)
    }
  }
  for (const key of ['domains', 'hostnames']) {
    const value = entrada[key]
    if (Array.isArray(value)) {
      informed = true
      domains.push(...value.filter((entry): entry is string => typeof entry === 'string' && entry !== ''))
    }
  }
  for (const key of ['url', 'uri']) {
    const value = entrada[key]
    if (typeof value !== 'string' || value === '') continue
    try {
      const hostname = new URL(value).hostname
      if (hostname !== '') domains.push(hostname)
    } catch {
      // El provider informó una URL, pero no un dominio que podamos afirmar.
    }
  }
  return domains.length === 0 ? (informed ? [] : null) : unique(domains)
}

function cambiosEntornoClaude(entrada: Record<string, unknown>): ApprovalContext['cambiosEntorno'] {
  const changes: NonNullable<ApprovalContext['cambiosEntorno']> = []
  let informed = false
  for (const key of ['env', 'environment']) {
    const value = entrada[key]
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    informed = true
    for (const [name, next] of Object.entries(value)) {
      changes.push({ nombre: name, accion: next === null ? 'unset' : 'set' })
    }
  }
  for (const key of ['unset_env', 'unsetEnv']) {
    const value = entrada[key]
    if (!Array.isArray(value)) continue
    informed = true
    for (const name of value)
      if (typeof name === 'string' && name !== '') changes.push({ nombre: name, accion: 'unset' })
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
    .slice(0, MAX_CONTEXT_ITEMS)
}

function reglaClaude(profile: TurnoOpciones['profile'], ctx: ClaudePermissionContext): string | null {
  const rule = ctx.matchedAskRule
  if (rule !== undefined) {
    const source = stringValue(rule.source) ?? 'fuente no informada'
    const tool = stringValue(rule.toolName) ?? 'herramienta no informada'
    const content = stringValue(rule.ruleContent)
    return content === null ? `${source}: ${tool}` : `${source}: ${tool} (${content})`
  }
  return (profile ?? 'managed-safe') === 'managed-safe'
    ? 'Estación managed-safe: aprobación explícita por invocación'
    : null
}

function contextoClaude(
  nombre: string,
  entrada: Record<string, unknown>,
  ctx: ClaudePermissionContext,
  opciones: TurnoOpciones,
): ApprovalContext {
  const diff = stringValue(entrada.diff) ?? stringValue(entrada.patch)
  const inputPaths = rutasClaude(nombre, entrada)
  const blockedPath = stringValue(ctx.blockedPath)
  return {
    clasificacion: clasificarHerramienta(nombre),
    herramienta: nombre === '' ? 'no informado' : nombre,
    cwd: stringValue(entrada.cwd) ?? opciones.cwd,
    comando: nombre === 'Bash' ? stringValue(entrada.command) : null,
    diff,
    rutas: blockedPath === null ? inputPaths : unique([...(inputPaths ?? []), blockedPath]),
    dominios: dominiosClaude(nombre, entrada),
    cambiosEntorno: cambiosEntornoClaude(entrada),
    reglaAplicada: reglaClaude(opciones.profile, ctx),
  }
}

function comoTexto(contenido: unknown): string {
  if (typeof contenido === 'string') return contenido
  if (Array.isArray(contenido)) {
    return contenido
      .map((parte) =>
        typeof parte === 'object' && parte !== null && 'text' in parte ? String((parte as { text: unknown }).text) : '',
      )
      .join('')
  }
  return contenido === undefined || contenido === null ? '' : JSON.stringify(contenido)
}

function resumirLineas(texto: string): string {
  const lineas = texto === '' ? 0 : texto.split('\n').length
  return `${lineas} ${lineas === 1 ? 'línea' : 'líneas'}`
}

/** Resumen de una línea para la cabecera de la tarjeta de herramienta. */
function resumirEntrada(nombre: string, entrada: Record<string, unknown>): string {
  if (typeof entrada.file_path === 'string') return entrada.file_path
  if (typeof entrada.command === 'string') return entrada.command
  if (typeof entrada.pattern === 'string') return entrada.pattern
  if (typeof entrada.description === 'string') return entrada.description
  return nombre
}

interface ClaudeSdkMessage {
  type?: unknown
  subtype?: unknown
  session_id?: unknown
  event?: {
    type?: unknown
    delta?: { type?: unknown; text?: unknown; thinking?: unknown }
  }
  message?: {
    content?: Array<{
      type?: unknown
      text?: unknown
      id?: unknown
      name?: unknown
      input?: unknown
      tool_use_id?: unknown
      is_error?: unknown
      content?: unknown
    }>
  }
  usage?: { input_tokens?: unknown; output_tokens?: unknown }
  total_cost_usd?: unknown
}

/**
 * Traducción pura de un mensaje del SDK al vocabulario propio. Es la única
 * función que conoce el formato de Claude: se prueba con fixtures, sin CLI.
 */
export function traducir(msg: unknown): ChatEvent[] {
  if (typeof msg !== 'object' || msg === null || !('type' in msg)) return []
  const m = msg as ClaudeSdkMessage

  if (m.type === 'system' && m.subtype === 'init' && typeof m.session_id === 'string') {
    return [{ t: 'sesion-agente', sessionId: m.session_id }]
  }

  if (m.type === 'stream_event') {
    const evento = m.event
    if (evento?.type !== 'content_block_delta') return []
    if (evento.delta?.type === 'text_delta') return [{ t: 'texto-parcial', delta: String(evento.delta.text) }]
    if (evento.delta?.type === 'thinking_delta') return [{ t: 'pensamiento', texto: String(evento.delta.thinking) }]
    return []
  }

  if (m.type === 'assistant') {
    const eventos: ChatEvent[] = []
    for (const bloque of m.message?.content ?? []) {
      if (bloque.type === 'text' && bloque.text !== '') {
        eventos.push({ t: 'texto-final', texto: String(bloque.text) })
      } else if (bloque.type === 'tool_use') {
        const entrada = (bloque.input ?? {}) as Record<string, unknown>
        eventos.push({
          t: 'uso-herramienta',
          id: String(bloque.id),
          nombre: String(bloque.name),
          resumen: resumirEntrada(String(bloque.name), entrada),
          detalle: JSON.stringify(entrada, null, 2),
        })
      }
    }
    return eventos
  }

  if (m.type === 'user') {
    const eventos: ChatEvent[] = []
    for (const bloque of m.message?.content ?? []) {
      if (bloque.type !== 'tool_result') continue
      const detalle = comoTexto(bloque.content)
      eventos.push({
        t: 'resultado-herramienta',
        id: String(bloque.tool_use_id),
        estado: bloque.is_error === true ? 'fallo' : 'ok',
        razon: null,
        resumen: resumirLineas(detalle),
        detalle,
      })
    }
    return eventos
  }

  if (m.type === 'result') {
    if (m.subtype !== 'success') {
      return [
        { t: 'error', mensaje: `el turno terminó con ${String(m.subtype)}` },
        { t: 'turno-completo', costoUsd: null },
      ]
    }
    const uso = m.usage ?? {}
    const totales = Number(uso.input_tokens ?? 0) + Number(uso.output_tokens ?? 0)
    return [
      { t: 'uso-tokens', totales, ventana: 0 },
      { t: 'turno-completo', costoUsd: typeof m.total_cost_usd === 'number' ? m.total_cost_usd : null },
    ]
  }

  return []
}

type OpcionesSdk = NonNullable<Parameters<typeof query>[0]['options']>

/**
 * Opciones de `query()` como función pura: se verifica el contrato (modo de
 * permisos, resume, parciales) sin lanzar el CLI. Práctica `buildCommandArgs`
 * de Crystal.
 */
export function opcionesDeQuery(o: TurnoOpciones): OpcionesSdk {
  const profile = o.profile ?? 'managed-safe'
  const env = buildAgentEnvironment(profile, process.env, o.env)

  if (profile === 'managed-safe') {
    const configDir = env.ESTACION_AGENT_CLAUDE_CONFIG_DIR
    if (configDir === undefined || configDir === '') {
      throw new Error('Claude managed-safe requiere un CLAUDE_CONFIG_DIR privado')
    }
    const managedTemp = env.ESTACION_AGENT_TMPDIR
    if (managedTemp === undefined || managedTemp === '') {
      throw new Error('Claude managed-safe requiere un TMPDIR privado')
    }
    env.CLAUDE_CONFIG_DIR = configDir
    env.TMPDIR = managedTemp
    // Separamos settings/transcripts del usuario sin cambiar la identidad del
    // Keychain. Vacío significa el servicio estándar `Claude Code-credentials`;
    // una ruta conserva el hash usado por una instalación personalizada.
    env.CLAUDE_SECURESTORAGE_CONFIG_DIR = env.ESTACION_AGENT_CLAUDE_SECURESTORAGE_CONFIG_DIR ?? ''
    const managedEnvironment: ReadonlyArray<[string, string]> = [
      ['ESTACION_AGENT_ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY'],
      ['ESTACION_AGENT_ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'],
      ['ESTACION_AGENT_ANTHROPIC_BASE_URL', 'ANTHROPIC_BASE_URL'],
    ]
    for (const [source, target] of managedEnvironment) {
      if (env[source] !== undefined) env[target] = env[source]
      delete env[source]
    }
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
    env.GIT_CONFIG_NOSYSTEM = '1'
    env.GIT_CONFIG_GLOBAL = '/dev/null'
    env.GIT_TERMINAL_PROMPT = '0'
    // El mapa del host contiene credenciales para varios runtimes. Después de
    // traducir solo las claves Anthropic, se purga TODO el namespace interno:
    // Bash nunca debe ver secretos OpenAI/Kimi/etc. ni nombres de plumbing.
    for (const key of Object.keys(env)) if (key.startsWith('ESTACION_AGENT_')) delete env[key]
  }

  const opciones: OpcionesSdk = {
    cwd: o.cwd,
    env,
    includePartialMessages: true,
    // Obligatorio: en 'auto' o 'bypassPermissions' canUseTool no se invoca.
    permissionMode: 'default',
    maxTurns: 100,
  }
  if (profile === 'managed-safe') {
    const sandbox = sandboxFor(o.cwd, {
      readOnlyRoots: [...(o.managedFilesystem?.readOnlyRoots ?? []), ...env.PATH!.split(delimiter)],
      writeRoots: [...(o.managedFilesystem?.writeRoots ?? []), env.TMPDIR!],
    })
    opciones.settingSources = []
    // `allowedTools` solo controla autoaprobación; no limita qué herramientas
    // existen. `tools` es la allowlist real y deliberadamente excluye Agent,
    // Task, Skill, WebSearch y WebFetch, que el host no anuncia ni confina.
    opciones.tools = [...HERRAMIENTAS_MANAGED_SAFE]
    opciones.allowedTools = []
    opciones.maxBudgetUsd = 5
    opciones.mcpServers = {}
    opciones.strictMcpConfig = true
    opciones.plugins = []
    opciones.skills = []
    opciones.sandbox = sandbox
    opciones.settings = {
      autoMemoryEnabled: false,
      autoDreamEnabled: false,
      enableAllProjectMcpServers: false,
    }
    opciones.managedSettings = {
      disableSideloadFlags: true,
      permissions: {
        defaultMode: 'default',
        disableBypassPermissionsMode: 'disable',
      },
      sandbox,
    }
    opciones.hooks = {
      PreToolUse: [
        {
          hooks: [
            async (input) => {
              if (input.hook_event_name !== 'PreToolUse') {
                return { continue: false, stopReason: 'evento de hook inesperado' }
              }
              // Un hook que lanza no bloquea la herramienta en el CLI: el error
              // tiene que convertirse aquí en una denegación explícita.
              return evaluatePreToolUse(o.cwd, input).catch((error: unknown) => ({
                continue: true,
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse' as const,
                  permissionDecision: 'deny' as const,
                  permissionDecisionReason: `Estación no pudo evaluar la ruta: ${error instanceof Error ? error.message : String(error)}`,
                },
              }))
            },
          ],
        },
      ],
    }
  } else {
    opciones.settingSources = ['user', 'project', 'local']
  }
  if (o.resume !== null) opciones.resume = o.resume
  return opciones
}

export class ClaudeAdapter implements AgentAdapter {
  constructor(private readonly queryFn: typeof query = query) {}

  async *ejecutarTurno(o: TurnoOpciones): AsyncIterable<ChatEvent> {
    const abortController = new AbortController()
    // La señal puede venir ya abortada: el listener no dispararía nunca.
    if (o.abort.aborted) abortController.abort()
    else o.abort.addEventListener('abort', () => abortController.abort(), { once: true })

    const q = this.queryFn({
      prompt: o.prompt,
      options: {
        ...opcionesDeQuery(o),
        abortController,
        canUseTool: async (nombre, entrada, ctx) => {
          const esPregunta = nombre === HERRAMIENTA_PREGUNTA
          if (esPregunta) {
            const questions = (
              entrada as {
                questions?: Array<{
                  question?: string
                  header?: string
                  options?: Array<{ label?: string }>
                  multiSelect?: boolean
                }>
              }
            ).questions
            if (!Array.isArray(questions) || questions.length === 0 || questions.length > 4) {
              return { behavior: 'deny' as const, message: 'AskUserQuestion emitió preguntas inválidas' }
            }
            const answers: Record<string, string> = {}
            for (const question of questions) {
              const text = String(question.question ?? '').trim()
              if (text === '') return { behavior: 'deny' as const, message: 'AskUserQuestion no incluyó el texto' }
              const response = await o.pedirAprobacion({
                id: randomBytes(8).toString('hex'),
                herramientaId: String(ctx?.toolUseID ?? ''),
                nombre,
                titulo: text,
                descripcion: String(question.header ?? ''),
                detalle: '',
                contexto: {
                  ...unknownApprovalContext(nombre),
                  cwd: o.cwd,
                  reglaAplicada: reglaClaude(o.profile, ctx ?? {}),
                },
                esPregunta: true,
                opciones: (question.options ?? []).map((option) => String(option.label ?? '')).filter(Boolean),
              })
              if (response.esRespuesta !== true) {
                return {
                  behavior: 'deny' as const,
                  message: response.permitir ? 'respuesta de usuario inválida' : response.razon,
                }
              }
              answers[text] = response.respuesta
            }
            return {
              behavior: 'allow' as const,
              updatedInput: { ...(entrada as Record<string, unknown>), answers },
            }
          }

          const respuesta = await o.pedirAprobacion({
            id: randomBytes(8).toString('hex'),
            herramientaId: String(ctx?.toolUseID ?? ''),
            nombre,
            titulo: String(ctx?.title ?? nombre),
            descripcion: String(ctx?.description ?? ''),
            detalle: JSON.stringify(entrada, null, 2),
            contexto: contextoClaude(nombre, entrada, ctx ?? {}, o),
            esPregunta: false,
            opciones: [],
          })
          if (respuesta.esRespuesta === true) {
            return { behavior: 'deny' as const, message: 'respuesta inesperada para una aprobación' }
          }
          return respuesta.permitir
            ? { behavior: 'allow' as const, updatedInput: respuesta.entradaActualizada ?? entrada }
            : { behavior: 'deny' as const, message: respuesta.razon }
        },
      },
    })

    for await (const msg of q) {
      for (const evento of traducir(msg)) yield evento
    }
  }
}
