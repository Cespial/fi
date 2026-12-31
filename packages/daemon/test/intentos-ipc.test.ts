import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { join } from 'node:path'
import {
  encodeControl,
  FrameDecoder,
  initializeMessage,
  MINOR_INTENTOS,
  requestMessage,
  type ClientCommand,
  type EncargoVista,
} from '@estacion/protocol'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { IntentoRechazado, type Intentos } from '../src/intentos/intentos.js'
import { IpcServer } from '../src/ipc-server.js'
import { SessionManager } from '../src/session-manager.js'

const TOKEN = '12'.repeat(32)
const ID = '0123456789abcdef'
const COMMIT = 'a'.repeat(40)
const intento: EncargoVista['intentos'][number] = {
  id: ID,
  agente: { id: 'claude', nombre: 'Claude' },
  rama: 'fi/x-claude',
  repo: '/x.git',
  estado: 'terminado',
  sesion: null,
  vuelta: 1,
  fin: 'verde',
  ms: 10,
  commit: COMMIT,
  archivos: 1,
  binarios: 0,
  mas: 1,
  menos: 0,
  ignorados: 0,
  verificado: true,
  tocoPruebas: false,
  tocoDependencias: false,
  aparte: 0,
  marca: 'c'.repeat(64),
  unido: false,
  nota: null,
}
const encargo: EncargoVista = {
  id: ID,
  proyecto: 'p',
  nombreProyecto: 'P',
  carpeta: '/p',
  base: COMMIT,
  titulo: 'X',
  cuando: 1,
  vueltas: 1,
  listo: 2,
  visto: false,
  intentos: [intento],
}
const plan = {
  huella: 'b'.repeat(64),
  agentes: [{ id: 'claude', nombre: 'Claude', comando: 'claude -p' }],
  commit: COMMIT,
  rama: 'main',
  sinGuardar: false,
  preparar: null,
  verificar: null,
  vueltas: 1,
  minutosAgente: 45,
  libres: 3,
}

type Mensaje = Record<string, unknown> & { t: string }
let raiz: string
let manager: SessionManager
let server: IpcServer
let cambiar: () => void
const sockets: Socket[] = []
const falsos = {
  estado: () => [encargo],
  onCambio: (oyente: () => void) => {
    cambiar = oyente
    return () => {}
  },
  planear: vi.fn(async () => plan),
  empezar: vi.fn(async () => undefined),
  revisar: vi.fn(async () => intento),
  descartar: vi.fn(async (_id: string, _commit: string | null) => undefined),
  marcarVisto: vi.fn(),
}

async function cliente(minor?: number) {
  const socket = connect(join(raiz, 'd.sock'))
  sockets.push(socket)
  const decoder = new FrameDecoder()
  const recibidos: Mensaje[] = []
  socket.on('data', (trozo) => {
    for (const frame of decoder.push(trozo)) if (frame.kind === 'control') recibidos.push(frame.message as Mensaje)
  })
  await new Promise<void>((resolve) => socket.once('connect', resolve))
  const inicio = initializeMessage('i', TOKEN)
  socket.write(encodeControl({ ...inicio, protocol: { major: 3, minor: minor ?? inicio.protocol.minor } }))
  const esperar = (hallar: (mensaje: Mensaje) => boolean) =>
    vi.waitFor(() => {
      const mensaje = recibidos.find(hallar)
      expect(mensaje).toBeDefined()
      return mensaje!
    })
  const { capabilities } = await esperar(({ t }) => t === 'initialized')
  let peticion = 0
  const pedir = async (comando: ClientCommand) => {
    const id = `r${++peticion}`
    socket.write(encodeControl(requestMessage(id, comando)))
    return esperar((mensaje) => mensaje.t === 'response' && mensaje.id === id)
  }
  return { capabilities, pedir, deIntentos: () => recibidos.filter(({ t }) => t === 'attempts') }
}

beforeEach(async () => {
  vi.clearAllMocks()
  raiz = realpathSync(mkdtempSync('/tmp/fi-int-'))
  manager = new SessionManager({})
  server = new IpcServer(manager, { authToken: TOKEN }, undefined, falsos as unknown as Intentos)
  await server.listen(join(raiz, 'd.sock'))
})
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy()
  await server.close()
  manager.disposeAll()
  rmSync(raiz, { recursive: true, force: true })
})

test('cada orden llega a los intentos y su respuesta vuelve; los cambios, enteros y a quien los negoció', async () => {
  const { capabilities, pedir, deIntentos } = await cliente()
  expect(capabilities).toContain('attempts')
  // Sin rutinas en este daemon, eso no se ofrece.
  expect(capabilities).not.toContain('routines')
  await pedir({ t: 'list' })
  await vi.waitFor(() => expect(deIntentos()).toEqual([{ t: 'attempts', encargos: [encargo] }]))
  cambiar()
  await vi.waitFor(() => expect(deIntentos()).toHaveLength(2))
  expect(await pedir({ t: 'attempt-plan', proyecto: 'p' })).toMatchObject({ ok: true, result: { plan } })
  const pedido = { proyecto: 'p', huella: plan.huella, agentes: ['claude'], encargo: 'X' }
  expect(await pedir({ t: 'attempt-start', ...pedido })).toMatchObject({ ok: true })
  expect(falsos.empezar).toHaveBeenCalledWith(expect.objectContaining(pedido))
  expect(await pedir({ t: 'attempt-review', id: ID })).toMatchObject({ ok: true, result: { intento } })
  expect(await pedir({ t: 'attempt-discard', id: ID, marca: 'c'.repeat(64) })).toMatchObject({ ok: true })
  expect(falsos.descartar).toHaveBeenCalledWith(ID, 'c'.repeat(64))
  expect(await pedir({ t: 'attempt-seen', encargo: ID })).toMatchObject({ ok: true })
  expect(falsos.marcarVisto).toHaveBeenCalledWith(ID)
})

test('un rechazo dice por qué; un fallo propio no se disfraza de rechazo', async () => {
  const { pedir } = await cliente()
  falsos.planear.mockRejectedValueOnce(new IntentoRechazado('el repositorio no tiene ningún commit'))
  expect(await pedir({ t: 'attempt-plan', proyecto: 'p' })).toMatchObject({
    ok: false,
    error: { code: 'UNKNOWN_RESOURCE', message: 'el repositorio no tiene ningún commit' },
  })
  falsos.planear.mockRejectedValueOnce(new Error('ups'))
  expect(await pedir({ t: 'attempt-plan', proyecto: 'p' })).toMatchObject({
    ok: false,
    error: { code: 'INTERNAL_ERROR' },
  })
})

test('un cliente anterior negocia sin intentos: no recibe nada y sus órdenes se rechazan', async () => {
  const { capabilities, pedir, deIntentos } = await cliente(MINOR_INTENTOS - 1)
  expect(capabilities).not.toContain('attempts')
  await pedir({ t: 'list' })
  expect(await pedir({ t: 'attempt-plan', proyecto: 'p' })).toMatchObject({
    ok: false,
    error: { code: 'UNSUPPORTED_CAPABILITY' },
  })
  expect(deIntentos()).toEqual([])
})
