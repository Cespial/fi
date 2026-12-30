import { lstat, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { lineaDeSenal } from '@estacion/protocol'
import type { Senal } from '../src/atencion.js'
import { SessionManager } from '../src/session-manager.js'
import { iniciarSenalizacion, leerLineaDeSenal, SenalServer, type ReceptorSenal } from '../src/senal-server.js'

const ID = '0123456789abcdef'
const TOKEN = 'ab'.repeat(16)
const REF = '4f5a1f0e-3c5e-4a0b-9d0f-0123456789ab'
const hex = (texto: string) => Buffer.from(texto).toString('hex')

let path: string
let server: SenalServer
let recibidas: Senal[]
let comandos: Array<string | null>
let receptor: ReceptorSenal & { viva: boolean }

beforeEach(async () => {
  path = join(await mkdtemp(join(tmpdir(), 'fi-senal-')), 'senal-v1.sock')
  recibidas = []
  comandos = []
  receptor = {
    viva: true,
    tokenSenal: TOKEN,
    recibirSenal: (senal) => recibidas.push(senal),
    anotarComando: (comando) => comandos.push(comando),
  }
  server = new SenalServer((id) => (id === ID ? receptor : undefined))
  await server.listen(path)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await server.close()
})

/** Resuelve cuando el servidor cierra: para entonces ya decidió qué hacer con la línea. */
function enviar(...trozos: Array<string | Buffer>): Promise<void> {
  return new Promise((resolve) => {
    const socket = connect(path)
    socket.on('error', () => undefined)
    socket.once('close', () => resolve())
    socket.resume()
    for (const trozo of trozos) socket.write(trozo)
  })
}

test('entrega un evento válido, aunque llegue partido, y cierra enseguida', async () => {
  expect((await lstat(path)).mode & 0o777).toBe(0o600)
  const linea = lineaDeSenal(ID, TOKEN, 'permiso')
  await enviar(linea.slice(0, 20), linea.slice(20))
  await enviar(`1 ${ID} ${TOKEN} inicio ${REF} ${hex('/cuentas/ñ')}\n`)
  expect(recibidas).toEqual([
    { tipo: 'evento', evento: 'permiso', agente: null },
    { tipo: 'evento', evento: 'inicio', agente: { ref: REF, configDir: '/cuentas/ñ' } },
  ])
})

test('descarta token ajeno, sesión desconocida, evento desconocido y línea larga', async () => {
  await enviar(lineaDeSenal(ID, 'cd'.repeat(16), 'fin'))
  await enviar(lineaDeSenal('f'.repeat(16), TOKEN, 'fin'))
  await enviar(`1 ${ID} ${TOKEN} otro - -\n`)
  await enviar('x'.repeat(5_000))
  await enviar(`${'x'.repeat(5_000)}\n${lineaDeSenal(ID, TOKEN, 'fin')}`)
  expect(recibidas).toEqual([])
})

test('descarta lo que llega tras morir la sesión', async () => {
  receptor.viva = false
  await enviar(lineaDeSenal(ID, TOKEN, 'fin'))
  expect(recibidas).toEqual([])
})

test('una ráfaga se corta en 20 eventos por segundo', async () => {
  const reloj = vi.spyOn(Date, 'now').mockReturnValue(5_000)
  for (let i = 0; i < 25; i++) await enviar(lineaDeSenal(ID, TOKEN, 'prompt'))
  expect(recibidas).toHaveLength(20)
  reloj.mockReturnValue(6_000)
  await enviar(lineaDeSenal(ID, TOKEN, 'fin'))
  expect(recibidas).toHaveLength(21)
})

test('un comando se anota tal cual, sin contar como evento; lo que no cabe en un prompt lo borra', async () => {
  const comando = (texto: string | Buffer, token = TOKEN) =>
    enviar(Buffer.concat([Buffer.from(`1 ${ID} ${token} comando `), Buffer.from(texto), Buffer.from('\n')]))
  for (let i = 0; i < 25; i++) await comando(`echo ${i}`)
  expect(comandos.at(-1)).toBe('echo 24')
  await comando("  grep 'ñ  %s' a\\b | wc")
  await comando('x'.repeat(4_096))
  expect(comandos.slice(-2)).toEqual(["  grep 'ñ  %s' a\\b | wc", 'x'.repeat(4_096)])
  await comando('rm -rf x', 'cd'.repeat(16))
  expect(comandos).toHaveLength(27)
  for (const invalido of ['', 'a\tb', 'ls\r', Buffer.from([0x61, 0xff])]) await comando(invalido)
  expect(comandos.slice(27)).toEqual([null, null, null, null])
  receptor.viva = false
  await comando('ls')
  expect(comandos).toHaveLength(31)
  expect(recibidas).toEqual([])
})

test('no admite más de 16 conexiones y suelta a los 2 s a quien no escribe', async () => {
  const mudas: Socket[] = []
  try {
    const cierres: Array<Promise<void>> = []
    for (let i = 0; i < 16; i++) {
      const socket = connect(path)
      mudas.push(socket)
      socket.on('error', () => undefined)
      cierres.push(new Promise((resolve) => socket.once('close', () => resolve())))
      await new Promise<void>((resolve) => socket.once('connect', resolve))
    }
    await enviar(lineaDeSenal(ID, TOKEN, 'fin'))
    expect(recibidas).toEqual([])
    await Promise.all(cierres)
    await enviar(lineaDeSenal(ID, TOKEN, 'fin'))
    expect(recibidas).toHaveLength(1)
  } finally {
    for (const socket of mudas) socket.destroy()
  }
})

test.each([
  ['relativa', hex('cuentas')],
  ['con controles', hex('/a\nb')],
  ['más de 1.024 bytes', hex(`/${'a'.repeat(1_024)}`)],
  ['UTF-8 roto', '2fff'],
  ['hex impar', '2f6'],
])('rechaza una carpeta de configuración %s', (_nombre, dir) => {
  expect(leerLineaDeSenal(`1 ${ID} ${TOKEN} inicio ${REF} ${dir}`)).toBeNull()
})

test('acepta la carpeta más larga permitida y rechaza un ref que el cliente no leería', async () => {
  const dir = `/${'a'.repeat(1_023)}`
  await enviar(`1 ${ID} ${TOKEN} inicio ${REF} ${hex(dir)}\n`)
  expect(recibidas).toEqual([{ tipo: 'evento', evento: 'inicio', agente: { ref: REF, configDir: dir } }])
  expect(leerLineaDeSenal(`1 ${ID} ${TOKEN} inicio ${'-'.repeat(36)} -`)).toBeNull()
})

test('close suelta las conexiones abiertas y se puede repetir', async () => {
  const socket = connect(path)
  socket.on('error', () => undefined)
  await new Promise<void>((resolve) => socket.once('connect', resolve))
  const cerrado = new Promise<void>((resolve) => socket.once('close', () => resolve()))
  await server.close()
  await cerrado
  await server.close()
})

test('la señalización limpia lo heredado de otro fi y ofrece el socket', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fi-senal-')))
  process.env.FI_SENAL_SOCK = '/otro/daemon.sock'
  const senales = await iniciarSenalizacion(dir, join(dir, 'daemon-v3.sock'), () => undefined)
  try {
    expect(process.env.FI_SENAL_SOCK).toBeUndefined()
    expect(senales.entorno).toMatchObject({
      FI_SENAL_SOCK: join(dir, 'senal-v1.sock'),
      FI_CLAUDE_SETTINGS: join(dir, 'senales', 'claude-settings.json'),
    })
  } finally {
    await senales.close()
  }
})

test('si el socket no se puede abrir, no lanza ni lo anuncia', async () => {
  const aviso = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const dir = await mkdtemp(join(tmpdir(), 'fi-senal-'))
  const archivo = join(dir, 'archivo')
  await writeFile(archivo, '')
  const senales = await iniciarSenalizacion(archivo, join(archivo, 'daemon-v3.sock'), () => undefined)
  expect(senales.entorno).toEqual({ FI_CLAUDE_SETTINGS: '{}' })
  expect(aviso).toHaveBeenCalledWith(expect.stringContaining('sin señales de agentes'))
  await senales.close()
})

test('de punta a punta: el hook generado, corrido dentro de una terminal, cambia su estado', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const dir = await mkdtemp(join(tmpdir(), 'fi-senal-'))
  const sesiones: { manager?: SessionManager } = {}
  const senales = await iniciarSenalizacion(dir, join(dir, 'daemon-v3.sock'), (id) => sesiones.manager?.get(id))
  const manager = (sesiones.manager = new SessionManager(senales.entorno))
  try {
    const session = manager.create({
      cwd: dir,
      command: `echo '{"session_id":"${REF}"}' | CLAUDE_CONFIG_DIR=/cuentas/dos ./senales/fi-senal inicio; ./senales/fi-senal permiso`,
      cols: 80,
      rows: 24,
      esperaPromptMs: 50,
    })
    await vi.waitFor(
      () =>
        expect(session.atencion()).toMatchObject({
          state: 'needs-you',
          source: 'hook',
          reason: 'permission',
          agentSession: { ref: REF, configDir: '/cuentas/dos' },
        }),
      { timeout: 10_000 },
    )
  } finally {
    manager.disposeAll()
    await senales.close()
  }
})
