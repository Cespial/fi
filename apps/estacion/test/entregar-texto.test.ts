import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ofrecerAcceso } from '../src/renderer/acceso-terminal.js'
import { publicarAtencion } from '../src/renderer/atencion-store.js'
import { entregarTexto } from '../src/renderer/entregar-texto.js'
import { recibirDictado } from '../src/renderer/insertar-dictado.js'
import { atencion } from './helpers/atencion.js'
import { SESSION_A } from './helpers/estacion-falsa.js'

const TEXTO = 'Encargo recibido por archivo. Lee esto y dime qué harías.'
let pantalla: string
let admite: boolean
let quieta: number
let soltar: Array<() => void>
const recibir = vi.fn((texto: string) => {
  pantalla += texto
  return true
})
const estado = (cambios: Parameters<typeof atencion>[0]) => publicarAtencion([atencion({ id: SESSION_A, ...cambios })])
const pasar = (ms: number) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  recibir.mockClear()
  pantalla = ''
  admite = true
  quieta = 10_000
  publicarAtencion(null)
  soltar = [
    recibirDictado(SESSION_A, recibir),
    ofrecerAcceso(SESSION_A, {
      admitePegado: () => admite,
      quietaHace: () => quieta,
      pantalla: () => pantalla,
      elegido: () => null,
    }),
  ]
})
afterEach(() => {
  for (const una of soltar) una()
  vi.useRealTimers()
})

it('nunca escribe en el prompt del shell, ni antes de que arranque el agente ni después de que salga', async () => {
  const entrega = entregarTexto(SESSION_A, TEXTO)
  estado({ state: 'idle', source: 'mark' })
  await pasar(5_000)
  expect(recibir).not.toHaveBeenCalled()
  estado({ state: 'busy', source: 'mark' })
  quieta = 0
  await pasar(400)
  estado({ state: 'idle', source: 'mark' })
  quieta = 10_000
  await pasar(400)
  expect(await entrega).toBe(false)
  expect(recibir).not.toHaveBeenCalled()
})

it('con un agente que dice su estado, en cuanto espera; y una sola vez', async () => {
  const entrega = entregarTexto(SESSION_A, TEXTO)
  estado({ state: 'busy', source: 'mark' })
  quieta = 400
  await pasar(1_000)
  expect(recibir).not.toHaveBeenCalled()
  estado({ state: 'idle', source: 'hook' })
  await pasar(1_000)
  expect(await entrega).toBe(true)
  expect(recibir.mock.calls).toEqual([[TEXTO]])
  expect(TEXTO).not.toMatch(/[\r\n]/)
})

it('con uno que no lo dice, cuando pide pegado y se queda quieto', async () => {
  admite = false
  const entrega = entregarTexto(SESSION_A, TEXTO)
  estado({ state: 'busy', source: 'mark' })
  await pasar(3_000)
  expect(recibir).not.toHaveBeenCalled()
  admite = true
  await pasar(400)
  expect(await entrega).toBe(true)
})

it('mientras pregunta algo espera, también más de un minuto', async () => {
  const entrega = entregarTexto(SESSION_A, TEXTO)
  estado({ state: 'needs-you', source: 'sequence', reason: 'waiting' })
  await pasar(120_000)
  expect(recibir).not.toHaveBeenCalled()
  estado({ state: 'idle', source: 'hook' })
  await pasar(1_000)
  expect(await entrega).toBe(true)
})

it('no se mete en una conversación ya empezada', async () => {
  const entrega = entregarTexto(SESSION_A, TEXTO)
  estado({ state: 'busy', source: 'hook' })
  await pasar(400)
  expect(await entrega).toBe(false)
  expect(recibir).not.toHaveBeenCalled()
})

it('si no se ve aparecer lo dice, y no lo escribe otra vez', async () => {
  recibir.mockImplementationOnce(() => true)
  const entrega = entregarTexto(SESSION_A, TEXTO)
  estado({ state: 'idle', source: 'hook' })
  await pasar(4_000)
  expect(await entrega).toBe(false)
  expect(recibir).toHaveBeenCalledTimes(1)
})

it('le vale ver el final, o que la CLI lo haya plegado', async () => {
  for (const visto of ['… Lee esto y dime  qué\nharías. │', '[Pasted text #1]']) {
    recibir.mockImplementationOnce(() => {
      pantalla = visto
      return true
    })
    const entrega = entregarTexto(SESSION_A, TEXTO)
    estado({ state: 'idle', source: 'hook' })
    await pasar(1_000)
    expect(await entrega).toBe(true)
  }
})

it('un agente que no llega a estar listo se deja al minuto', async () => {
  const entrega = entregarTexto(SESSION_A, TEXTO)
  await pasar(60_000)
  expect(await entrega).toBe(false)
})
