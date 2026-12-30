import { afterEach, expect, test, vi } from 'vitest'
import { LINEAS_DE_SCROLLBACK } from '@estacion/protocol'
import { PtyWriteQueueOverloadedError } from '../src/pty-host.js'
import {
  MAX_SESSION_INPUT_BYTES,
  SessionCapacityError,
  SessionCellCapacityError,
  SessionManager,
} from '../src/session-manager.js'

const manager = new SessionManager()
afterEach(() => manager.disposeAll())

function options(overrides = {}) {
  return { cwd: process.cwd(), command: null, cols: 80, rows: 24, ...overrides }
}

test('crea una sesión y la lista', () => {
  const session = manager.create(options())
  expect(manager.list()).toHaveLength(1)
  expect(manager.list()[0]).toMatchObject({ id: session.id, liveCwd: process.cwd() })
})

test('recupera una sesión por id y devuelve undefined si no existe', () => {
  const session = manager.create(options())
  expect(manager.get(session.id)).toBe(session)
  expect(manager.get('0000000000000000')).toBeUndefined()
})

test('avisa del cambio al crear', () => {
  const onChange = vi.fn()
  manager.onChange(onChange)
  manager.create(options())
  expect(onChange).toHaveBeenCalledTimes(1)
  expect(onChange.mock.calls[0]![0]).toHaveLength(1)
})

test('la sesión muerta permanece en la lista con su código de salida', async () => {
  const session = manager.create(options())
  session.write('exit 4\r')
  await vi.waitFor(
    () => {
      expect(manager.list()[0]).toMatchObject({ alive: false, exitCode: 4 })
    },
    { timeout: 5000 },
  )
  expect(manager.list()).toHaveLength(1)
})

test('acota el historial de sesiones muertas y conserva las más recientes', async () => {
  const bounded = new SessionManager({}, 2)
  const ids: string[] = []
  for (let index = 0; index < 3; index++) {
    const session = bounded.create(options())
    ids.push(session.id)
    session.write('exit 0\r')
    await vi.waitFor(() => expect(session.info().alive).toBe(false), { timeout: 5_000 })
    expect(bounded.list().filter((item) => !item.alive)).toHaveLength(Math.min(index + 1, 2))
  }
  expect(bounded.list().map((session) => session.id)).toEqual(ids.slice(-2))
  bounded.disposeAll()
})

test('rechaza nuevas PTYs al alcanzar el máximo vivo y libera cupo al terminar una', async () => {
  const bounded = new SessionManager({}, 2, 1)
  const first = bounded.create(options())

  expect(() => bounded.create(options())).toThrow(SessionCapacityError)
  try {
    bounded.create(options())
  } catch (error) {
    expect(error).toMatchObject({ code: 'OVERLOADED', maxLiveSessions: 1 })
  }

  first.write('exit 0\r')
  await vi.waitFor(() => expect(first.info().alive).toBe(false), { timeout: 5_000 })
  expect(() => bounded.create(options())).not.toThrow()
  bounded.disposeAll()
})

test('valida que el límite de PTYs vivas sea positivo', () => {
  expect(() => new SessionManager({}, 2, 0)).toThrow(/maxLiveSessions/)
})

test.each([
  ['retención negativa', () => new SessionManager({}, -1)],
  ['retención fraccional', () => new SessionManager({}, 1.5)],
  ['backlog nulo', () => new SessionManager({}, 2, 1, 0)],
  ['backlog fraccional', () => new SessionManager({}, 2, 1, 1.5)],
  ['celdas nulas', () => new SessionManager({}, 2, 1, 1, 0)],
  ['celdas fraccionales', () => new SessionManager({}, 2, 1, 1, 1.5)],
])('rechaza un límite inválido: %s', (_name, construct) => {
  expect(construct).toThrow(/entero/)
})

test('rechaza geometrías gigantes antes de crear node-pty/xterm', () => {
  const bounded = new SessionManager()
  expect(() => bounded.create(options({ cols: 10_000, rows: 10_000 }))).toThrow(/geometría PTY fuera de rango/)
  expect(() => bounded.create(options({ cols: 1_000, rows: 1_000 }))).toThrow(/geometría PTY fuera de rango/)
  expect(bounded.list()).toEqual([])
  bounded.disposeAll()
})

test('cobra celdas globales en create y resize sin mutar el tamaño al rechazar', () => {
  const initialBudget = 80 * (25 + LINEAS_DE_SCROLLBACK)
  const bounded = new SessionManager({}, 2, 64, MAX_SESSION_INPUT_BYTES, initialBudget * 2)
  const first = bounded.create(options({ cols: 80, rows: 25 }))
  bounded.create(options({ cols: 80, rows: 25 }))

  expect(() => bounded.create(options({ cols: 1, rows: 1 }))).toThrow(SessionCellCapacityError)
  expect(() => bounded.resize(first.id, 100, 30)).toThrow(SessionCellCapacityError)
  expect(first.cellCount()).toBe(2_000)
  expect(bounded.resize(first.id, 40, 25)).toBe(true)
  expect(first.cellCount()).toBe(1_000)
  bounded.disposeAll()
})

test('acota el backlog real de node-pty aunque el child no lea stdin', () => {
  const bounded = new SessionManager({}, 2, 64, 40)
  const session = bounded.create(options({ command: 'sleep 30' }))
  expect(bounded.write(session.id, Buffer.alloc(15))).toBe(true)
  expect(bounded.write(session.id, Buffer.alloc(15))).toBe(true)

  let failure: unknown
  try {
    bounded.write(session.id, Buffer.alloc(2))
  } catch (error) {
    failure = error
  }
  expect(failure).toBeInstanceOf(PtyWriteQueueOverloadedError)
  expect(failure).toMatchObject({ code: 'OVERLOADED', maxPendingBytes: 40 })
  expect(bounded.get(session.id)).toBeUndefined()
  expect(bounded.list()).toHaveLength(0)
  bounded.disposeAll()
})

test('rechaza un comando inicial que por sí solo excede el presupuesto PTY', () => {
  const bounded = new SessionManager({}, 2, 64, 8)
  expect(() => bounded.create(options({ command: '12345678' }))).toThrow(PtyWriteQueueOverloadedError)
  expect(bounded.list()).toHaveLength(0)
})

test('el presupuesto mide backlog pendiente, no bytes acumulados de por vida', async () => {
  const bounded = new SessionManager({}, 2, 64, 16)
  const session = bounded.create(options())
  for (let index = 0; index < 20; index++) {
    expect(bounded.write(session.id, Buffer.from('x'))).toBe(true)
    await vi.waitFor(() => expect(session.pendingInputBytes()).toBe(0), { timeout: 5_000 })
  }
  expect(session.info().alive).toBe(true)
  bounded.disposeAll()
})

test('miles de consultas DSR sin nadie que lea las respuestas no matan la sesión ni el daemon', async () => {
  const bounded = new SessionManager({}, 2, 64, 512)
  try {
    const session = bounded.create(
      options({ command: `printf '\\033[6n%.0s' {1..5000}; echo fin-$((40 + 2)); exec cat` }),
    )
    let salida = ''
    session.onOutput((datos) => (salida += datos))
    await vi.waitFor(() => expect(salida).toContain('fin-42'), { timeout: 10_000 })
    // Las respuestas que no caben se descartan; lo que se teclea después llega.
    session.write('sigo-viva\r')
    await vi.waitFor(() => expect(salida).toContain('sigo-viva'), { timeout: 10_000 })
    expect(session.info().alive).toBe(true)
  } finally {
    bounded.disposeAll()
  }
})

test('avisa del cambio cuando una sesión muere', async () => {
  const onChange = vi.fn()
  const session = manager.create(options())
  manager.onChange(onChange)
  session.write('exit 0\r')
  await vi.waitFor(() => expect(onChange).toHaveBeenCalled(), { timeout: 5000 })
})

test('kill saca la sesión de la lista', () => {
  const session = manager.create(options())
  manager.kill(session.id)
  expect(manager.list()).toHaveLength(0)
})

test('operaciones sobre sesiones desconocidas o terminadas fallan sin mutar el manager', async () => {
  expect(manager.write('0000000000000000', 'x')).toBe(false)
  expect(manager.resize('0000000000000000', 80, 24)).toBe(false)
  expect(() => manager.kill('0000000000000000')).not.toThrow()
  expect(manager.hasLiveSessions()).toBe(false)

  const session = manager.create(options())
  expect(manager.hasLiveSessions()).toBe(true)
  session.write('exit 0\r')
  await vi.waitFor(() => expect(session.info().alive).toBe(false), { timeout: 5_000 })
  expect(manager.hasLiveSessions()).toBe(false)
  expect(manager.write(session.id, 'x')).toBe(false)
  expect(manager.resize(session.id, 80, 24)).toBe(false)
})

test('resize valida geometría incluso cuando la sesión no existe', () => {
  expect(() => manager.resize('0000000000000000', 0, 24)).toThrow(RangeError)
  expect(() => manager.resize('0000000000000000', 80, Number.NaN)).toThrow(RangeError)
})

test('darse de baja del cambio detiene los avisos', () => {
  const onChange = vi.fn()
  const unsubscribe = manager.onChange(onChange)
  unsubscribe()
  manager.create(options())
  expect(onChange).not.toHaveBeenCalled()
})

test('la emisión no reentra ni entrega estados fuera de orden', () => {
  const vistosPorA: number[] = []
  const vistosPorB: number[] = []
  let yaCreo = false

  manager.onChange((sessions) => {
    vistosPorA.push(sessions.length)
    if (!yaCreo) {
      yaCreo = true
      manager.create(options()) // crea desde dentro del propio callback
    }
  })
  manager.onChange((sessions) => vistosPorB.push(sessions.length))

  manager.create(options())

  // Ambos acaban viendo el estado final...
  expect(vistosPorA.at(-1)).toBe(2)
  expect(vistosPorB.at(-1)).toBe(2)
  // ...y ninguno ve la lista retroceder. Sin la guarda, B recibe [2, 1]:
  // primero la emisión anidada con el estado nuevo, después la externa con el viejo.
  expect(vistosPorA).toEqual([...vistosPorA].sort((x, y) => x - y))
  expect(vistosPorB).toEqual([...vistosPorB].sort((x, y) => x - y))
})

test('el extraEnv del constructor llega al shell de cada sesión', async () => {
  const conEnv = new SessionManager({ ESTACION_PRUEBA_ENV: 'valor-inyectado-manager' })
  const session = conEnv.create(options())
  session.write('echo $ESTACION_PRUEBA_ENV\r')
  await vi.waitFor(
    async () => {
      expect(await session.snapshot()).toContain('valor-inyectado-manager')
    },
    { timeout: 5000 },
  )
  conEnv.disposeAll()
})

test('un renombre dispara onChange con el nombre nuevo', () => {
  const session = manager.create(options())
  const onChange = vi.fn()
  manager.onChange(onChange)
  session.rename('renombrada')
  expect(onChange).toHaveBeenCalledTimes(1)
  expect(onChange.mock.calls[0]![0][0]).toMatchObject({ name: 'renombrada' })
})

test('la atención avisa al crear, al cambiar y al cerrar, y olvida la sesión cerrada', () => {
  const alCambiar = vi.fn()
  const baja = manager.onAtencion(alCambiar)
  const session = manager.create(options())
  expect(alCambiar).toHaveBeenCalledTimes(1)
  expect(manager.atencion()).toMatchObject([{ id: session.id, state: 'unknown' }])

  session.recibirSenal({ tipo: 'aviso' })
  expect(alCambiar).toHaveBeenCalledTimes(2)
  manager.kill(session.id)
  expect(alCambiar).toHaveBeenCalledTimes(3)
  expect(manager.atencion()).toEqual([])

  baja()
  manager.create(options())
  expect(alCambiar).toHaveBeenCalledTimes(3)
})

test('retirar una sesión terminada por tope también cambia la atención', async () => {
  const sinMemoria = new SessionManager({}, 0)
  try {
    const session = sinMemoria.create(options())
    const alCambiar = vi.fn()
    sinMemoria.onAtencion(alCambiar)
    session.kill()
    await vi.waitFor(() => expect(alCambiar).toHaveBeenCalled(), { timeout: 5_000 })
    expect(sinMemoria.atencion()).toEqual([])
  } finally {
    sinMemoria.disposeAll()
  }
})

test('el prefill también cuenta en el presupuesto de entrada', () => {
  const corto = new SessionManager({}, 1, 1, 4)
  expect(() => corto.create(options({ prefill: 'abcde' }))).toThrow(PtyWriteQueueOverloadedError)
})
