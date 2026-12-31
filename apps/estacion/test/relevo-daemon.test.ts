import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

type Escucha = (valor: never) => void

/** El daemon contesta lo que diga `respuestas`; el proceso con el socket es de verdad. */
const falso = vi.hoisted(() => ({
  respuestas: [] as Array<{
    sesiones?: unknown[]
    chats?: unknown[]
    rutinas?: Array<{ corriendo: boolean }>
    antes?: () => unknown
  }>,
  conectar: async (): Promise<void> => undefined,
  clientes: [] as Array<{ emitir: (canal: string, valor: unknown) => void; close: () => void }>,
}))

vi.mock('@estacion/client', () => ({
  DaemonClient: class {
    readonly escuchas = new Map<string, Set<Escucha>>()
    close = vi.fn()
    constructor() {
      falso.clientes.push(this)
    }
    connect = () => falso.conectar()
    readonly suscribir = (canal: string) => (cb: Escucha) => {
      const lista = this.escuchas.get(canal) ?? new Set()
      this.escuchas.set(canal, lista.add(cb))
      return () => lista.delete(cb)
    }
    emitir = (canal: string, valor: unknown) => {
      for (const cb of [...(this.escuchas.get(canal) ?? [])]) cb(valor as never)
    }
    onSessions = this.suscribir('sessions')
    onChats = this.suscribir('chats')
    onRoutines = this.suscribir('rutinas')
    hasCapability = () => falso.respuestas[0]?.rutinas !== undefined
    onStatus = this.suscribir('status')
    onError = this.suscribir('error')
    list = () => undefined
    chatList = () => {
      const { sesiones, chats, rutinas, antes } = falso.respuestas.shift() ?? {}
      void Promise.resolve(antes?.()).then(() => {
        if (sesiones) this.emitir('sessions', sesiones)
        if (chats) this.emitir('chats', chats)
        if (rutinas) this.emitir('rutinas', { rutinas, bandeja: [] })
      })
    }
  },
}))

import { cerrarDaemon } from '../src/main/relevo-daemon.js'

const LIBRE = { sesiones: [] as Array<{ alive: boolean }>, chats: [{ estado: 'waiting' }] }
const SI_LIBRE = { aunqueEsteOcupado: false }

let carpeta: string
let socket: string
const procesos: ChildProcess[] = []

/** Un proceso que tiene el socket. `alCerrar`: qué hace con SIGTERM. */
async function levantar(nombre = 'termd.mjs', alCerrar = 'process.exit(0)'): Promise<ChildProcess> {
  const guion = join(carpeta, nombre)
  await writeFile(
    guion,
    `import { createServer } from 'node:net'
const servidor = createServer(() => {})
process.on('SIGTERM', () => { ${alCerrar} })
servidor.listen(${JSON.stringify(socket)}, () => console.log('listo'))
`,
  )
  const proceso = spawn(process.execPath, [guion], { stdio: ['ignore', 'pipe', 'inherit'] })
  procesos.push(proceso)
  await once(proceso.stdout!, 'data')
  return proceso
}
const vivo = (proceso: ChildProcess) => proceso.exitCode === null && proceso.signalCode === null

beforeEach(async () => {
  // Un socket Unix no admite la ruta de `tmpdir()`, demasiado larga.
  carpeta = await realpath(await mkdtemp('/tmp/fi-relevo-'))
  socket = join(carpeta, 'daemon-v3.sock')
  falso.respuestas = []
  falso.clientes = []
  falso.conectar = async () => undefined
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const proceso of procesos.splice(0)) proceso.kill('SIGKILL')
  await rm(carpeta, { recursive: true, force: true })
})

describe.skipIf(process.platform !== 'darwin')('cerrar el daemon anterior', () => {
  test('libre: lo cierra y espera a que salga', async () => {
    const daemon = await levantar('termd.mjs', 'servidor.close(); setTimeout(() => process.exit(0), 400)')
    falso.respuestas = [LIBRE, LIBRE]
    await expect(cerrarDaemon(socket, '/otra/termd.mjs', SI_LIBRE)).resolves.toBe('cerrado')
    await vi.waitFor(() => expect(daemon.exitCode).toBe(0))
    expect(falso.clientes[0]!.close).toHaveBeenCalled()
  })

  test('las rutinas que solo esperan no lo retienen: siguen en el daemon siguiente', async () => {
    const daemon = await levantar()
    const conRutinas = { ...LIBRE, rutinas: [{ corriendo: false }] }
    falso.respuestas = [conRutinas, conRutinas]
    await expect(cerrarDaemon(socket, '/otra/termd.mjs', SI_LIBRE)).resolves.toBe('cerrado')
    await vi.waitFor(() => expect(daemon.exitCode).toBe(0))
  })

  test.each([
    ['una terminal viva', { ...LIBRE, sesiones: [{ alive: true }] }],
    ['una terminal terminada sin cerrar', { ...LIBRE, sesiones: [{ alive: false }] }],
    ['un turno en curso', { ...LIBRE, chats: [{ estado: 'working' }] }],
    ['una rutina corriendo', { ...LIBRE, rutinas: [{ corriendo: false }, { corriendo: true }] }],
    ['un turno que espera aprobación', { ...LIBRE, chats: [{ estado: 'needs-approval' }] }],
  ])('con %s no lo toca', async (_caso, respuesta) => {
    const daemon = await levantar()
    falso.respuestas = [respuesta]
    await expect(cerrarDaemon(socket, '/otra/termd.mjs', SI_LIBRE)).resolves.toBe('ocupado')
    expect(vivo(daemon)).toBe(true)
  })

  test('una terminal que aparece mientras se identifica el proceso lo salva', async () => {
    const daemon = await levantar()
    falso.respuestas = [LIBRE, { ...LIBRE, sesiones: [{ alive: true }] }]
    await expect(cerrarDaemon(socket, '/otra/termd.mjs', SI_LIBRE)).resolves.toBe('ocupado')
    expect(vivo(daemon)).toBe(true)
  })

  test('confirmado por el usuario, lo cierra aunque esté ocupado', async () => {
    const daemon = await levantar()
    await expect(cerrarDaemon(socket, '/otra/termd.mjs', { aunqueEsteOcupado: true })).resolves.toBe('cerrado')
    await vi.waitFor(() => expect(daemon.exitCode).toBe(0))
  })

  test('un proceso que no es un termd no se cierra, salvo que sea la entrada de esta app', async () => {
    const otro = await levantar('no-termd.mjs')
    falso.respuestas = [LIBRE, LIBRE, LIBRE, LIBRE]
    await expect(cerrarDaemon(socket, '/otra/termd.mjs', SI_LIBRE)).resolves.toBe('dudoso')
    expect(vivo(otro)).toBe(true)
    await expect(cerrarDaemon(socket, join(carpeta, 'no-termd.mjs'), SI_LIBRE)).resolves.toBe('cerrado')
  })

  test('si no se puede conectar o preguntar, no lo cierra', async () => {
    const daemon = await levantar()
    falso.conectar = async () => {
      throw new Error('token inválido')
    }
    await expect(cerrarDaemon(socket, '/otra/termd.mjs', SI_LIBRE)).resolves.toBe('dudoso')
    falso.conectar = async () => undefined
    falso.respuestas = [{ sesiones: [], antes: () => falso.clientes.at(-1)!.emitir('error', new Error('lista rota')) }]
    await expect(cerrarDaemon(socket, '/otra/termd.mjs', SI_LIBRE)).resolves.toBe('dudoso')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    falso.respuestas = [{ sesiones: [] }]
    const sinRespuesta = cerrarDaemon(socket, '/otra/termd.mjs', SI_LIBRE)
    await vi.advanceTimersByTimeAsync(5_000)
    vi.useRealTimers()
    await expect(sinRespuesta).resolves.toBe('dudoso')
    expect(vivo(daemon)).toBe(true)
  })

  test('si se cae la conexión, el proceso identificado puede ser otro: no lo cierra', async () => {
    const daemon = await levantar()
    // El usuario ya confirmó, así que solo queda la conexión como garantía.
    setTimeout(() => falso.clientes[0]!.emitir('status', 'disconnected'), 5)
    await expect(cerrarDaemon(socket, '/otra/termd.mjs', { aunqueEsteOcupado: true })).resolves.toBe('dudoso')
    expect(vivo(daemon)).toBe(true)
  })

  test('si muere solo mientras se le pregunta, ya está cerrado', async () => {
    const daemon = await levantar()
    const morir = async () => {
      daemon.kill('SIGKILL')
      await once(daemon, 'exit')
      falso.clientes[0]!.emitir('status', 'disconnected')
    }
    falso.respuestas = [{ antes: morir }]
    await expect(cerrarDaemon(socket, '/otra/termd.mjs', SI_LIBRE)).resolves.toBe('cerrado')
  })

  test('si no cierra a tiempo se queda con él, sin SIGKILL', async () => {
    const daemon = await levantar('termd.mjs', '')
    falso.respuestas = [LIBRE, LIBRE]
    const matar = vi.spyOn(process, 'kill')
    await expect(cerrarDaemon(socket, '/otra/termd.mjs', SI_LIBRE)).resolves.toBe('no-cierra')
    expect(matar.mock.calls.filter(([, senal]) => senal !== 0)).toEqual([[daemon.pid, 'SIGTERM']])
    expect(vivo(daemon)).toBe(true)
  }, 10_000)
})
