import { mkdtemp } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import {
  encodeControl as encodeFrame,
  FrameDecoder,
  initializeMessage,
  requestMessage,
  unknownApprovalContext,
  type ClientCommand,
  type Frame,
} from '@estacion/protocol'
import type { ChatEvent } from '@estacion/protocol'
import type { AgentAdapter, PeticionAprobacion, RespuestaAprobacion, TurnoOpciones } from '../src/agent-adapter.js'
import { ChatStore } from '../src/chat-store.js'
import { ChatManager } from '../src/chat-manager.js'
import { ChatSession } from '../src/chat-session.js'
import { IpcServer } from '../src/ipc-server.js'
import { SessionManager } from '../src/session-manager.js'
import { FAKE_RUNTIME_ID, hostForAdapter } from './runtime-fake.js'

class AdapterFalso implements AgentAdapter {
  guion: ChatEvent[] = [{ t: 'texto-final', texto: 'hecho' }]
  /** Si está puesta, el turno pide aprobación y guarda lo que responda el usuario. */
  pedir: PeticionAprobacion | null = null
  ultimaRespuesta: RespuestaAprobacion | null = null

  async *ejecutarTurno(o: TurnoOpciones): AsyncIterable<ChatEvent> {
    if (this.pedir !== null) this.ultimaRespuesta = await o.pedirAprobacion(this.pedir)
    for (const evento of this.guion) yield evento
  }
}

let manager: SessionManager
let adapter: AdapterFalso
let store: ChatStore
let chats: ChatManager
let server: IpcServer
let socket: Socket
const received: Frame[] = []
let requestSequence = 0
const TEST_TOKEN = 'cd'.repeat(32)

interface TestChat {
  id: string
  cwd?: string
  name?: string | null
}

interface TestMessage {
  t: string
  code: string
  message: string
  chats: TestChat[]
  evento: ChatEvent
  eventos: ChatEvent[]
  ok: boolean
  error?: { code: string; message: string }
}

function controlMessage(frame: Frame): TestMessage | undefined {
  return frame.kind === 'control' ? (frame.message as TestMessage) : undefined
}

type TestClientCommand =
  Exclude<ClientCommand, { t: 'chat-create' }> | { t: 'chat-create'; cwd: string; prompt: string }

function encodeControl(command: TestClientCommand): Buffer {
  requestSequence++
  const complete: ClientCommand =
    command.t === 'chat-create' ? { ...command, runtimeId: FAKE_RUNTIME_ID, profile: 'native-compat' } : command
  return encodeFrame(requestMessage(`chat-test-${requestSequence}`, complete))
}

beforeEach(async () => {
  received.length = 0
  requestSequence = 0
  const dir = await mkdtemp(join(tmpdir(), 'estacion-chatipc-'))
  const path = join(dir, 'daemon.sock')
  manager = new SessionManager()
  adapter = new AdapterFalso()
  store = new ChatStore(join(dir, 'chats'))
  chats = new ChatManager(store, hostForAdapter(adapter), {})
  server = new IpcServer(manager, chats, { authToken: TEST_TOKEN })
  await server.listen(path)
  socket = connect(path)
  const decoder = new FrameDecoder()
  socket.on('data', (chunk) => received.push(...decoder.push(chunk)))
  await new Promise<void>((resolve) => socket.once('connect', resolve))
  const initialize = initializeMessage('initialize-chat-test', TEST_TOKEN)
  socket.write(
    encodeFrame({
      ...initialize,
      protocol: { major: 3, minor: 1 },
      // Esta suite protege también al cliente 3.1: la forma legacy queda
      // acotada al chat abierto aunque no conozca subscriptionId.
      capabilities: initialize.capabilities.filter((capability) => capability !== 'chat-subscriptions'),
    }),
  )
  await esperar((m) => m.t === 'initialized')
  received.length = 0
})

afterEach(async () => {
  socket.destroy()
  await server.close()
  manager.disposeAll()
  await chats.disposeAll()
})

async function esperar<T = TestMessage>(predicado: (m: TestMessage) => boolean, timeoutMs = 5000): Promise<T> {
  const limite = Date.now() + timeoutMs
  while (Date.now() < limite) {
    const hit = received.map(controlMessage).find((message) => message && predicado(message))
    if (hit) return hit as T
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`no llegó la trama esperada; recibido: ${JSON.stringify(received)}`)
}

test('chat-list responde con la lista vacía', async () => {
  socket.write(encodeControl({ t: 'chat-list' }))
  const mensaje = await esperar<{ chats: unknown[] }>((m) => m.t === 'chats')
  expect(mensaje.chats).toEqual([])
})

test('chat-create falla con códigos tipados para runtime desconocido y managed-safe sin worktree', async () => {
  socket.write(
    encodeFrame(
      requestMessage('runtime-desconocido', {
        t: 'chat-create',
        cwd: process.cwd(),
        prompt: 'x',
        runtimeId: 'missing-runtime',
        profile: 'native-compat',
      }),
    ),
  )
  const unknown = await esperar<TestMessage>((m) => m.t === 'response' && m.error?.code === 'UNKNOWN_RUNTIME')
  expect(unknown.ok).toBe(false)

  socket.write(
    encodeFrame(
      requestMessage('managed-sin-worktree', {
        t: 'chat-create',
        cwd: process.cwd(),
        prompt: 'x',
        runtimeId: FAKE_RUNTIME_ID,
        profile: 'managed-safe',
      }),
    ),
  )
  const managed = await esperar<TestMessage>((m) => m.t === 'response' && m.error?.code === 'MANAGED_WORKTREE_REQUIRED')
  expect(managed.ok).toBe(false)
})

test('chat-create responde solo después de aceptar durablemente su prompt inicial', async () => {
  let aceptar!: () => void
  const pendiente = new Promise<void>((resolve) => {
    aceptar = resolve
  })
  const iniciar = vi.spyOn(ChatSession.prototype, 'iniciar').mockReturnValueOnce(pendiente)
  try {
    socket.write(
      encodeFrame(
        requestMessage('create-autoritativo', {
          t: 'chat-create',
          cwd: process.cwd(),
          prompt: 'prompt durable',
          runtimeId: FAKE_RUNTIME_ID,
          profile: 'native-compat',
        }),
      ),
    )
    await vi.waitFor(() => expect(iniciar).toHaveBeenCalledWith('prompt durable'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(
      received
        .map(controlMessage)
        .some(
          (message) =>
            message?.t === 'response' && (message as TestMessage & { id?: string }).id === 'create-autoritativo',
        ),
    ).toBe(false)

    aceptar()
    await esperar(
      (m) => m.t === 'response' && (m as TestMessage & { id?: string }).id === 'create-autoritativo' && m.ok,
    )
  } finally {
    iniciar.mockRestore()
  }
})

test('chat-create retira el chat vacío si el prompt inicial no alcanza la frontera durable', async () => {
  const iniciar = vi.spyOn(ChatSession.prototype, 'iniciar').mockRejectedValueOnce(new Error('disco ocupado'))
  try {
    socket.write(
      encodeFrame(
        requestMessage('create-rechazado', {
          t: 'chat-create',
          cwd: process.cwd(),
          prompt: 'conservar en el formulario',
          runtimeId: FAKE_RUNTIME_ID,
          profile: 'native-compat',
        }),
      ),
    )
    const response = await esperar<TestMessage & { id?: string }>(
      (message) => message.t === 'response' && (message as TestMessage & { id?: string }).id === 'create-rechazado',
    )
    expect(response).toMatchObject({ ok: false, error: { message: 'disco ocupado' } })
    await vi.waitFor(async () => {
      expect(await store.listar()).toEqual([])
    })
  } finally {
    iniciar.mockRestore()
  }
})

test('cliente 3.1 conserva replay/live legacy, acotado al chat activo', async () => {
  socket.write(encodeControl({ t: 'chat-create', cwd: process.cwd(), prompt: 'hola agente' }))
  const lista = await esperar<{ chats: TestChat[] }>((m) => m.t === 'chats' && m.chats.length === 1)
  expect(lista.chats[0]).toMatchObject({ cwd: process.cwd() })

  const evento = await esperar<{ evento: ChatEvent }>((m) => m.t === 'chat-event' && m.evento.t === 'texto-final')
  expect(evento.evento).toEqual({ t: 'texto-final', texto: 'hecho' })
  expect(evento).not.toHaveProperty('subscriptionId')
})

test('chat-abrir devuelve el transcript persistido', async () => {
  socket.write(encodeControl({ t: 'chat-create', cwd: process.cwd(), prompt: 'primera' }))
  const lista = await esperar<{ chats: TestChat[] }>((m) => m.t === 'chats' && m.chats.length === 1)
  const id: string = lista.chats[0]!.id
  await esperar((m) => m.t === 'chat-event' && m.evento.t === 'texto-final')

  socket.write(encodeControl({ t: 'chat-abrir', id }))
  const transcript = await esperar<{ eventos: ChatEvent[] }>((m) => m.t === 'chat-transcript')
  expect(transcript.eventos[0]).toEqual({ t: 'turno-usuario', texto: 'primera' })
})

test('un chat persistido revive: se abre y responde tras perder el manager', async () => {
  socket.write(encodeControl({ t: 'chat-create', cwd: process.cwd(), prompt: 'antes del reinicio' }))
  const lista = await esperar<{ chats: TestChat[] }>((m) => m.t === 'chats' && m.chats.length === 1)
  const id: string = lista.chats[0]!.id
  await esperar((m) => m.t === 'chat-event' && m.evento.t === 'texto-final')

  // Simula el reinicio del demonio: manager nuevo sobre el MISMO store.
  await chats.disposeAll()
  const revividos = new ChatManager(store, hostForAdapter(adapter), {})
  ;(server as unknown as { chats: ChatManager }).chats = revividos

  socket.write(encodeControl({ t: 'chat-abrir', id }))
  const transcript = await esperar<{ eventos: ChatEvent[] }>((m) => m.t === 'chat-transcript')
  expect(transcript.eventos[0]).toEqual({ t: 'turno-usuario', texto: 'antes del reinicio' })
})

test('chat-renombrar cambia el nombre y vuelve en la lista', async () => {
  socket.write(encodeControl({ t: 'chat-create', cwd: process.cwd(), prompt: 'algo' }))
  const lista = await esperar<{ chats: TestChat[] }>((m) => m.t === 'chats' && m.chats.length === 1)
  const id: string = lista.chats[0]!.id

  socket.write(encodeControl({ t: 'chat-renombrar', id, name: 'mi chat' }))
  await esperar((m) => m.t === 'chats' && m.chats[0]?.name === 'mi chat')
})

test('un mensaje de chat sobre un id desconocido responde error', async () => {
  socket.write(encodeControl({ t: 'chat-input', id: '0000000000000000', texto: 'eco' }))
  const error = await esperar<TestMessage>((m) => m.t === 'response' && m.ok === false)
  expect(error.error).toMatchObject({ code: 'UNKNOWN_RESOURCE', message: expect.stringContaining('desconocido') })
})

test('chat-input no responde de forma optimista: espera la aceptación autoritativa', async () => {
  socket.write(encodeControl({ t: 'chat-create', cwd: process.cwd(), prompt: '' }))
  const lista = await esperar<{ chats: TestChat[] }>((m) => m.t === 'chats' && m.chats.length === 1)
  const chat = await chats.obtener(lista.chats[0]!.id)
  expect(chat).toBeDefined()

  let aceptar!: () => void
  const pendiente = new Promise<void>((resolve) => {
    aceptar = resolve
  })
  const iniciar = vi.spyOn(chat!, 'iniciar').mockReturnValueOnce(pendiente)
  received.length = 0
  socket.write(
    encodeFrame(requestMessage('chat-input-autoritativo', { t: 'chat-input', id: chat!.id, texto: 'durable' })),
  )

  await vi.waitFor(() => expect(iniciar).toHaveBeenCalledWith('durable'))
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(
    received
      .map(controlMessage)
      .some(
        (message) =>
          message?.t === 'response' && (message as TestMessage & { id?: string }).id === 'chat-input-autoritativo',
      ),
  ).toBe(false)

  aceptar()
  await esperar((m) => m.t === 'response' && (m as TestMessage & { id?: string }).id === 'chat-input-autoritativo')
  expect(iniciar).toHaveBeenCalledTimes(1)
})

test('chat-input convierte un rechazo de aceptación en error correlacionado sin ACK optimista', async () => {
  socket.write(encodeControl({ t: 'chat-create', cwd: process.cwd(), prompt: '' }))
  const lista = await esperar<{ chats: TestChat[] }>((m) => m.t === 'chats' && m.chats.length === 1)
  const chat = await chats.obtener(lista.chats[0]!.id)
  vi.spyOn(chat!, 'iniciar').mockRejectedValueOnce(new Error('preflight rechazado'))
  received.length = 0

  socket.write(
    encodeFrame(requestMessage('chat-input-rechazado', { t: 'chat-input', id: chat!.id, texto: 'conservar' })),
  )
  const response = await esperar<TestMessage & { id?: string }>(
    (m) => m.t === 'response' && (m as TestMessage & { id?: string }).id === 'chat-input-rechazado',
  )
  expect(response).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'preflight rechazado' } })
})

test('chat-borrar saca el chat de la lista', async () => {
  socket.write(encodeControl({ t: 'chat-create', cwd: process.cwd(), prompt: 'temporal' }))
  const lista = await esperar<{ chats: TestChat[] }>((m) => m.t === 'chats' && m.chats.length === 1)
  socket.write(encodeControl({ t: 'chat-borrar', id: lista.chats[0]!.id }))
  await esperar((m) => m.t === 'chats' && m.chats.length === 0)
})

test('borrar durante una aprobación drena el turno y el chat no resucita', async () => {
  adapter.pedir = {
    id: 'apr-delete',
    herramientaId: 'tu-delete',
    nombre: 'Bash',
    titulo: 'esperando permiso',
    descripcion: '',
    detalle: 'echo no',
    contexto: unknownApprovalContext('Bash'),
    esPregunta: false,
    opciones: [],
  }
  socket.write(encodeControl({ t: 'chat-create', cwd: process.cwd(), prompt: 'espera' }))
  const lista = await esperar<{ chats: TestChat[] }>((m) => m.t === 'chats' && m.chats.length === 1)
  const id: string = lista.chats[0]!.id
  await esperar((m) => m.t === 'chat-event' && m.evento.t === 'pide-aprobacion')

  socket.write(encodeControl({ t: 'chat-borrar', id }))
  await esperar((m) => m.t === 'chats' && m.chats.length === 0)
  await new Promise((resolve) => setTimeout(resolve, 100))

  expect(await store.listar()).toEqual([])
  expect(await store.leer(id)).toEqual([])
  expect(await chats.obtener(id)).toBeUndefined()
  expect(adapter.ultimaRespuesta).toMatchObject({ permitir: false })
})

test('listar no reemite metadata persistida mientras DELETE está en vuelo', async () => {
  const chat = await chats.crear({
    cwd: process.cwd(),
    prompt: '',
    runtimeId: FAKE_RUNTIME_ID,
    profile: 'native-compat',
  })
  await chat.enviar('')
  await expect.poll(() => store.listar()).toHaveLength(1)

  const original = store.borrar.bind(store)
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  store.borrar = async (id) => {
    await gate
    return original(id)
  }

  const deleting = chats.borrar(chat.id)
  await expect.poll(() => chats.listar()).toEqual([])
  release()
  await deleting
  expect(await chats.listar()).toEqual([])
})

test('chat-detener sobre un chat vivo no rompe nada y responde a un id desconocido', async () => {
  socket.write(encodeControl({ t: 'chat-create', cwd: process.cwd(), prompt: 'algo' }))
  const lista = await esperar<{ chats: TestChat[] }>((m) => m.t === 'chats' && m.chats.length === 1)
  socket.write(encodeControl({ t: 'chat-detener', id: lista.chats[0]!.id }))
  socket.write(encodeControl({ t: 'chat-detener', id: '0000000000000000' }))
  const error = await esperar<{ message: string }>((m) => m.t === 'error')
  expect(error.message).toContain('desconocido')
})

test('chat-aprobar y chat-responder sobre un id desconocido responden error', async () => {
  socket.write(
    encodeControl({ t: 'chat-aprobar', id: '0000000000000000', aprobacionId: 'a', permitir: true, razon: null }),
  )
  await esperar((m) => m.t === 'error' && m.message.includes('desconocido'))
  received.length = 0
  socket.write(encodeControl({ t: 'chat-responder', id: '0000000000000000', preguntaId: 'p', respuesta: 'sí' }))
  await esperar((m) => m.t === 'error' && m.message.includes('desconocido'))
})

test('abrir dos veces el mismo chat no duplica sus eventos', async () => {
  socket.write(encodeControl({ t: 'chat-create', cwd: process.cwd(), prompt: 'una vez' }))
  const lista = await esperar<{ chats: TestChat[] }>((m) => m.t === 'chats' && m.chats.length === 1)
  const id: string = lista.chats[0]!.id
  await esperar((m) => m.t === 'chat-event' && m.evento.t === 'texto-final')

  socket.write(encodeControl({ t: 'chat-abrir', id }))
  await esperar((m) => m.t === 'chat-transcript')
  socket.write(encodeControl({ t: 'chat-abrir', id }))
  // `esperar` encuentra el PRIMER frame que matchea: como ya hay un
  // 'chat-transcript' en `received`, hace falta contar hasta el segundo en
  // vez de re-esperar por el mismo tipo de mensaje.
  await expect
    .poll(() => received.filter((f) => controlMessage(f)?.t === 'chat-transcript').length, { timeout: 5000 })
    .toBeGreaterThanOrEqual(2)
  received.length = 0

  // Un turno más: cada evento debe llegar UNA vez, no una por enganche.
  socket.write(encodeControl({ t: 'chat-input', id, texto: 'otra vez' }))
  await esperar((m) => m.t === 'chat-event' && m.evento.t === 'texto-final')
  await new Promise((r) => setTimeout(r, 200))
  const finales = received.filter(
    (f) => controlMessage(f)?.t === 'chat-event' && controlMessage(f)?.evento.t === 'texto-final',
  )
  expect(finales).toHaveLength(1)
})

test('chat-aprobar permite de verdad la herramienta pendiente', async () => {
  adapter.pedir = {
    id: 'apr-1',
    herramientaId: 'tu_1',
    nombre: 'Bash',
    titulo: 'Claude quiere correr algo',
    descripcion: '',
    detalle: 'npm test',
    contexto: unknownApprovalContext('Bash'),
    esPregunta: false,
    opciones: [],
  }
  socket.write(encodeControl({ t: 'chat-create', cwd: process.cwd(), prompt: 'corre las pruebas' }))
  const lista = await esperar<{ chats: TestChat[] }>((m) => m.t === 'chats' && m.chats.length === 1)
  const id: string = lista.chats[0]!.id
  const solicitud = await esperar<{ evento: Extract<ChatEvent, { t: 'pide-aprobacion' }> }>(
    (m) => m.t === 'chat-event' && m.evento.t === 'pide-aprobacion',
  )

  socket.write(encodeControl({ t: 'chat-aprobar', id, aprobacionId: solicitud.evento.id, permitir: true, razon: null }))
  await esperar((m) => m.t === 'chat-event' && m.evento.t === 'texto-final')
  expect(adapter.ultimaRespuesta).toEqual({ permitir: true })
})

test('chat-responder hace llegar al agente la respuesta escrita por el usuario', async () => {
  adapter.pedir = {
    id: 'preg-1',
    herramientaId: 'tu_9',
    nombre: 'AskUserQuestion',
    titulo: '¿con qué base de datos?',
    descripcion: '',
    detalle: '',
    contexto: unknownApprovalContext('AskUserQuestion'),
    esPregunta: true,
    opciones: ['postgres', 'sqlite'],
  }
  socket.write(encodeControl({ t: 'chat-create', cwd: process.cwd(), prompt: 'elige la base' }))
  const lista = await esperar<{ chats: TestChat[] }>((m) => m.t === 'chats' && m.chats.length === 1)
  const id: string = lista.chats[0]!.id
  const solicitud = await esperar<{ evento: Extract<ChatEvent, { t: 'pide-respuesta' }> }>(
    (m) => m.t === 'chat-event' && m.evento.t === 'pide-respuesta',
  )

  socket.write(encodeControl({ t: 'chat-responder', id, preguntaId: solicitud.evento.id, respuesta: 'postgres' }))
  await esperar((m) => m.t === 'chat-event' && m.evento.t === 'texto-final')
  // Esta aserción es la que protege el arreglo: si la respuesta se descartara,
  // el agente recibiría un permiso a secas y esto fallaría.
  expect(adapter.ultimaRespuesta).toEqual({ permitir: true, respuesta: 'postgres', esRespuesta: true })
})

test('chat-aprobar denegando transmite la razón al agente', async () => {
  adapter.pedir = {
    id: 'apr-2',
    herramientaId: 'tu_2',
    nombre: 'Bash',
    titulo: 'Claude quiere borrar algo',
    descripcion: '',
    detalle: 'rm -rf /',
    contexto: unknownApprovalContext('Bash'),
    esPregunta: false,
    opciones: [],
  }
  socket.write(encodeControl({ t: 'chat-create', cwd: process.cwd(), prompt: 'borra todo' }))
  const lista = await esperar<{ chats: TestChat[] }>((m) => m.t === 'chats' && m.chats.length === 1)
  const id: string = lista.chats[0]!.id
  const solicitud = await esperar<{ evento: Extract<ChatEvent, { t: 'pide-aprobacion' }> }>(
    (m) => m.t === 'chat-event' && m.evento.t === 'pide-aprobacion',
  )

  socket.write(
    encodeControl({
      t: 'chat-aprobar',
      id,
      aprobacionId: solicitud.evento.id,
      permitir: false,
      razon: 'ni de broma',
    }),
  )
  await esperar((m) => m.t === 'chat-event' && m.evento.t === 'texto-final')
  expect(adapter.ultimaRespuesta).toEqual({ permitir: false, razon: 'ni de broma' })
})

test('revivir el mismo chat dos veces a la vez devuelve una sola sesión', async () => {
  socket.write(encodeControl({ t: 'chat-create', cwd: process.cwd(), prompt: 'para revivir' }))
  const lista = await esperar<{ chats: TestChat[] }>((m) => m.t === 'chats' && m.chats.length === 1)
  const id: string = lista.chats[0]!.id
  await esperar((m) => m.t === 'chat-event' && m.evento.t === 'texto-final')

  await chats.disposeAll()
  const revividos = new ChatManager(store, hostForAdapter(adapter), {})
  const [a, b] = await Promise.all([revividos.obtener(id), revividos.obtener(id)])
  expect(a).toBeDefined()
  expect(a).toBe(b)
})
