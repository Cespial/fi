import { writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { unknownApprovalContext, type ChatEvent, type RuntimeDescriptor } from '@estacion/protocol'
import type { TurnoOpciones } from '../../../packages/daemon/src/agent-adapter.js'
import { AgentHost, type AgentRuntime } from '../../../packages/daemon/src/agent-runtime.js'
import { ChatManager } from '../../../packages/daemon/src/chat-manager.js'
import { ChatStore } from '../../../packages/daemon/src/chat-store.js'
import { IpcServer } from '../../../packages/daemon/src/ipc-server.js'
import type { DaemonConfiguration, DaemonResources } from '../../../packages/daemon/src/main.js'
import { iniciarSenalizacion } from '../../../packages/daemon/src/senal-server.js'
import { SessionManager } from '../../../packages/daemon/src/session-manager.js'
import { WorktreeManager } from '../../../packages/daemon/src/worktree-manager.js'
import {
  ESCENAS_DIRECTAS,
  EVENTOS_HERRAMIENTAS,
  PROMPT_HERRAMIENTAS,
  PROMPT_PREGUNTA,
  PROMPT_TRABAJANDO,
} from './helpers/escenas-capturas.js'
import { exigirDatosAislados } from './helpers/datos-aislados.mjs'

/** El build de producción falla si este marcador aparece dentro de termd.mjs. */
export const E2E_FAKE_PROVIDER_MARKER = 'ESTACION_E2E_FAKE_PROVIDER_V1'
const RUNTIME_ID = 'claude-agent-sdk'

const capabilities: RuntimeDescriptor['capabilities'] = {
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

function wait(ms: number, abort: AbortSignal): Promise<void> {
  if (abort.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      abort.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    timer.unref?.()
    abort.addEventListener('abort', done, { once: true })
  })
}

async function waitForAbort(abort: AbortSignal): Promise<void> {
  if (abort.aborted) return
  await new Promise<void>((resolve) => abort.addEventListener('abort', () => resolve(), { once: true }))
}

class E2EFakeRuntime implements AgentRuntime {
  #turn = 0

  descriptor(): RuntimeDescriptor {
    return {
      runtimeId: RUNTIME_ID,
      displayName: 'E2E Fake Runtime',
      version: '1.0.0-e2e',
      providerIds: ['e2e-fake'],
      models: [],
      capabilities,
    }
  }

  async probe() {
    return { runtimeId: RUNTIME_ID, available: true, version: '1.0.0-e2e', error: null }
  }

  async *startTurn(options: TurnoOpciones): AsyncIterable<ChatEvent> {
    const turn = ++this.#turn
    const toolId = `e2e-tool-${turn}`
    if (options.resume === null) {
      // El contador vuelve a cero cuando el supervisor reemplaza el daemon.
      // El worktree, en cambio, identifica de forma estable y única al chat.
      yield { t: 'sesion-agente', sessionId: `e2e-session-${basename(options.cwd)}` }
    }

    // Da tiempo a que el renderer reciba chat-created y establezca la
    // suscripción. Los eventos durables se recuperarían igualmente por replay;
    // este retraso hace observable también el delta efímero real.
    await wait(120, options.abort)
    if (options.abort.aborted) return

    if (yield* this.#escenaDeCapturas(options, turn)) return

    if (options.prompt.includes('E2E_INTERRUPT') || options.prompt.includes('E2E_DELETE')) {
      yield {
        t: 'texto-parcial',
        delta: options.prompt.includes('E2E_DELETE') ? 'E2E_DELETE_STREAMING' : 'E2E_INTERRUPT_STREAMING',
      }
      await waitForAbort(options.abort)
      return
    }

    yield { t: 'texto-parcial', delta: 'E2E_STREAM_' }
    await wait(40, options.abort)
    if (options.abort.aborted) return
    yield { t: 'texto-parcial', delta: 'VISIBLE' }

    if (options.prompt.includes('E2E_APPROVE') || options.prompt.includes('E2E_DENY')) {
      yield {
        t: 'uso-herramienta',
        id: toolId,
        nombre: 'Bash',
        resumen: 'printf E2E',
        detalle: `cwd=${options.cwd}\ncommand=printf E2E`,
      }
      const response = await options.pedirAprobacion({
        id: `provider-approval-${turn}`,
        herramientaId: toolId,
        nombre: 'Bash',
        titulo: 'Ejecutar acción E2E',
        descripcion: 'printf E2E',
        detalle: `cwd=${options.cwd}\ncommand=printf E2E`,
        contexto: {
          ...unknownApprovalContext('Bash'),
          clasificacion: 'command-execution',
          cwd: options.cwd,
          comando: 'printf E2E',
          rutas: [],
          reglaAplicada: 'provider fake E2E',
        },
        esPregunta: false,
        opciones: [],
        alcance: 'once',
      })
      if (options.abort.aborted) return
      const allowed = response.esRespuesta !== true && response.permitir
      yield {
        t: 'resultado-herramienta',
        id: toolId,
        estado: allowed ? 'ok' : 'denegado',
        razon: allowed ? null : 'La solicitud fue denegada.',
        resumen: allowed ? 'acción E2E resuelta' : 'acción E2E denegada',
        detalle: 'el provider falso no ejecuta efectos',
      }
      yield {
        t: 'texto-final',
        texto: allowed ? 'E2E_APPROVAL_ALLOWED' : 'E2E_APPROVAL_DENIED',
      }
      yield { t: 'turno-completo', costoUsd: null }
      return
    }

    if (options.prompt.includes('E2E_QUESTION')) {
      yield {
        t: 'uso-herramienta',
        id: toolId,
        nombre: 'AskUserQuestion',
        resumen: 'elige un color',
        detalle: 'pregunta determinista del provider E2E',
      }
      await options.pedirAprobacion({
        id: `provider-question-${turn}`,
        herramientaId: toolId,
        nombre: 'AskUserQuestion',
        titulo: '¿Qué color prefieres?',
        descripcion: '',
        detalle: 'La respuesta no debe persistirse.',
        contexto: {
          ...unknownApprovalContext('AskUserQuestion'),
          cwd: options.cwd,
          reglaAplicada: 'provider fake E2E',
        },
        esPregunta: true,
        opciones: ['Azul', 'Verde'],
        respuestaSecreta: true,
        alcance: 'once',
      })
      if (options.abort.aborted) return
      yield {
        t: 'resultado-herramienta',
        id: toolId,
        estado: 'respondido',
        razon: null,
        resumen: 'respuesta recibida',
        detalle: 'el contenido de la respuesta no se expone',
      }
      yield { t: 'texto-final', texto: 'E2E_QUESTION_ANSWERED' }
      yield { t: 'turno-completo', costoUsd: null }
      return
    }

    yield { t: 'texto-final', texto: 'E2E_STREAM_FINAL' }
    yield { t: 'turno-completo', costoUsd: null }
  }

  /** Guiones de `capturas.e2e.ts`. Devuelve `false` si el prompt no es suyo. */
  async *#escenaDeCapturas(options: TurnoOpciones, turn: number): AsyncGenerator<ChatEvent, boolean> {
    const directa = ESCENAS_DIRECTAS[options.prompt]
    if (directa !== undefined) {
      yield* directa
      return true
    }

    if (options.prompt === PROMPT_TRABAJANDO) {
      yield { t: 'texto-parcial', delta: 'Reviso el historial del repositorio y agrupo los cambios por área…' }
      await waitForAbort(options.abort)
      return true
    }

    if (options.prompt === PROMPT_HERRAMIENTAS) {
      yield* EVENTOS_HERRAMIENTAS
      const toolId = 'captura-bash-2'
      yield { t: 'uso-herramienta', id: toolId, nombre: 'Bash', resumen: 'npx vitest run', detalle: 'npx vitest run' }
      const response = await options.pedirAprobacion({
        id: `provider-approval-${turn}`,
        herramientaId: toolId,
        nombre: 'Bash',
        titulo: 'Volver a correr las pruebas',
        descripcion: 'npx vitest run',
        detalle: 'npx vitest run',
        contexto: {
          ...unknownApprovalContext('Bash'),
          clasificacion: 'command-execution',
          cwd: options.cwd,
          comando: 'npx vitest run',
          rutas: [],
          reglaAplicada: 'Los comandos piden aprobación',
        },
        esPregunta: false,
        opciones: [],
        alcance: 'once',
      })
      if (options.abort.aborted) return true
      const allowed = response.esRespuesta !== true && response.permitir
      yield {
        t: 'resultado-herramienta',
        id: toolId,
        estado: allowed ? 'ok' : 'denegado',
        razon: null,
        resumen: 'npx vitest run',
        detalle: allowed ? 'Tests  10 passed (10)' : '',
      }
      yield { t: 'texto-final', texto: allowed ? 'Listo: pasan las 10 pruebas.' : 'No volví a correr las pruebas.' }
      yield { t: 'turno-completo', costoUsd: null }
      return true
    }

    if (options.prompt === PROMPT_PREGUNTA) {
      await options.pedirAprobacion({
        id: `provider-question-${turn}`,
        herramientaId: `captura-pregunta-${turn}`,
        nombre: 'AskUserQuestion',
        titulo: '¿Para quién escribo la nota?',
        descripcion: '',
        detalle: '',
        contexto: { ...unknownApprovalContext('AskUserQuestion'), cwd: options.cwd },
        esPregunta: true,
        opciones: ['Usuarios', 'Equipo de desarrollo'],
        alcance: 'once',
      })
      return true
    }

    return false
  }
}

async function createResources(
  configuration: DaemonConfiguration,
  zshEnvironment: Record<string, string>,
  onFatal: (error: Error) => void,
): Promise<DaemonResources> {
  let sesiones: SessionManager | undefined = undefined
  const senales = await iniciarSenalizacion(configuration.dataDir, configuration.path, (id) => sesiones?.get(id))
  const manager = new SessionManager({ ...zshEnvironment, ...senales.entorno })
  sesiones = manager
  const agentHost = new AgentHost()
  agentHost.register(new E2EFakeRuntime())
  const chats = new ChatManager(
    new ChatStore(join(configuration.dataDir, 'chats')),
    agentHost,
    configuration.agentEnvironment,
    new WorktreeManager(join(configuration.dataDir, 'worktrees')),
    onFatal,
  )
  return { manager, agentHost, chats, senales, server: new IpcServer(manager, chats) }
}

const userData = process.env.ESTACION_USER_DATA_DIR
if (!userData) throw new Error('ESTACION_USER_DATA_DIR es obligatorio en E2E')
await writeFile(join(userData, 'e2e-daemon.pid'), `${process.pid}\n`, { mode: 0o600 })

try {
  exigirDatosAislados()
  // main.ts ya posee el bootstrap supervisado. Su guarda VITEST evita que el
  // import dinámico arranque primero los runtimes de producción; se elimina
  // antes de construir la configuración que verá el runtime E2E.
  const previousVitest = process.env.VITEST
  process.env.VITEST = 'electron-e2e'
  const { bootstrapDaemon } = await import('../../../packages/daemon/src/main.js')
  if (previousVitest === undefined) delete process.env.VITEST
  else process.env.VITEST = previousVitest
  await bootstrapDaemon({ dependencies: { createResources } })
} catch (error) {
  const diagnostic = error instanceof Error ? (error.stack ?? error.message) : String(error)
  await writeFile(join(userData, 'e2e-daemon-error.log'), `${diagnostic}\n`, { mode: 0o600 })
  throw error
}
