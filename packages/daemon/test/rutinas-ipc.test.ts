import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { join } from 'node:path'
import {
  encodeControl as encodeFrame,
  FrameDecoder,
  initializeMessage,
  requestMessage,
  type ClientCommand,
} from '@estacion/protocol'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { IpcServer } from '../src/ipc-server.js'
import { Rutinas } from '../src/rutinas/rutinas.js'
import { SessionManager } from '../src/session-manager.js'

const TOKEN = '12'.repeat(32)
let raiz: string
let rutinas: Rutinas
let manager: SessionManager
let server: IpcServer
const sockets: Socket[] = []

type Mensaje = Record<string, unknown> & { t: string }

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
  // Uno anterior ni siquiera la ofrece; este la ofrece de más y tampoco la obtiene.
  socket.write(encodeFrame({ ...inicio, protocol: { major: 3, minor: minor ?? inicio.protocol.minor } }))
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
    socket.write(encodeFrame(requestMessage(id, comando)))
    return esperar((mensaje) => mensaje.t === 'response' && mensaje.id === id)
  }
  const deRutinas = () => recibidos.filter(({ t }) => t === 'routines')
  return { capabilities, pedir, deRutinas }
}

beforeEach(async () => {
  raiz = realpathSync(mkdtempSync('/tmp/fi-rut-'))
  mkdirSync(join(raiz, '.fi'))
  writeFileSync(
    join(raiz, '.fi/config.json'),
    JSON.stringify({
      proyectos: [
        {
          id: 'p',
          nombre: 'P',
          carpeta: '~',
          rutinas: [{ id: 'r', nombre: 'R', agente: 'claude', cada: '15m', encargo: 'Mira.' }],
        },
      ],
    }),
    { mode: 0o600 },
  )
  // Nadie lo llega a correr.
  writeFileSync(
    join(raiz, 'rutinas.json'),
    JSON.stringify({ version: 1, dia: '', total: 0, rutinas: {}, bandeja: [], binarios: { claude: '/bin/false' } }),
  )
  rutinas = new Rutinas({
    home: raiz,
    carpetaDeDatos: raiz,
    entorno: {},
    avisarFallo: () => {},
    bateriaBaja: async () => false,
    rutaDelShell: async () => null,
    correr: async () => ({ resultado: 'atencion', frase: 'Mira.', registro: '/x' }),
  })
  manager = new SessionManager({})
  server = new IpcServer(manager, { authToken: TOKEN }, rutinas)
  await server.listen(join(raiz, 'd.sock'))
})
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy()
  await server.close()
  await rutinas.cerrar()
  manager.disposeAll()
  rmSync(raiz, { recursive: true, force: true })
})

test('activar, correr y ver: cada cambio llega entero a todos los clientes', async () => {
  const uno = await cliente()
  const otro = await cliente()
  expect(uno.capabilities).toContain('routines')
  await uno.pedir({ t: 'list' })
  await vi.waitFor(() => expect(uno.deRutinas()).toHaveLength(1))
  const { huella } = rutinas.estado().rutinas[0]!
  const ref = { proyecto: 'p', rutina: 'r' }
  expect(await uno.pedir({ t: 'routine-set', ...ref, huella })).toMatchObject({ ok: true })
  await vi.waitFor(() => expect(otro.deRutinas().at(-1)).toMatchObject({ bandeja: [{ frase: 'Mira.' }] }))
  expect(await uno.pedir({ t: 'inbox-seen', id: rutinas.estado().bandeja[0]!.id })).toMatchObject({ ok: true })
  await vi.waitFor(() => expect(otro.deRutinas().at(-1)).toMatchObject({ bandeja: [] }))
  expect(await uno.pedir({ t: 'routine-run', ...ref, huella })).toMatchObject({ ok: true })
  await vi.waitFor(() => expect(uno.deRutinas().at(-1)).toMatchObject({ rutinas: [{ hoy: 2, corriendo: false }] }))
  expect(await uno.pedir({ t: 'routine-set', ...ref, huella: null })).toMatchObject({ ok: true })
  expect(rutinas.estado().rutinas[0]!.activa).toBe(false)
})

test('un rechazo dice por qué', async () => {
  const { pedir } = await cliente()
  expect(await pedir({ t: 'routine-set', proyecto: 'p', rutina: 'r', huella: '0'.repeat(64) })).toMatchObject({
    ok: false,
    error: { code: 'UNKNOWN_RESOURCE', message: 'su definición cambió; revísala y confírmala otra vez' },
  })
})

test('la mesa se negocia desde 3.16 y responde por el resultado, sin avisar de un error', async () => {
  const id = '0'.repeat(16)
  const nuevo = await cliente()
  expect(nuevo.capabilities).toContain('desk')
  expect(await nuevo.pedir({ t: 'peek', id })).toMatchObject({
    ok: true,
    result: { type: 'peek', lineas: [], responde: false },
  })
  const responder = { t: 'reply', id, seq: 0, texto: 'hola' } as const
  expect(await nuevo.pedir(responder)).toMatchObject({ ok: true, result: { type: 'reply', rechazo: 'aqui-no' } })

  const viejo = await cliente(15)
  expect(viejo.capabilities).not.toContain('desk')
  for (const comando of [responder, { t: 'peek', id }] as const) {
    expect(await viejo.pedir(comando)).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED_CAPABILITY' } })
  }
})

test('un cliente 3.12 negocia sin rutinas: no recibe nada y sus órdenes se rechazan', async () => {
  const { capabilities, pedir, deRutinas } = await cliente(12)
  expect(capabilities).not.toContain('routines')
  await pedir({ t: 'list' })
  expect(await pedir({ t: 'inbox-seen', id: '0'.repeat(16) })).toMatchObject({
    ok: false,
    error: { code: 'UNSUPPORTED_CAPABILITY' },
  })
  expect(deRutinas()).toEqual([])
})
