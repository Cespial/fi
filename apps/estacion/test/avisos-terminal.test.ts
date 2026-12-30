import type { SessionAttention, SessionInfo } from '@estacion/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { crearAvisosTerminal } from '../src/main/avisos-terminal.js'
import { atencion } from './helpers/atencion.js'

const A = 'aaaaaaaaaaaaaaaa'
const B = 'bbbbbbbbbbbbbbbb'

function sesion(id: string, cambios: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    name: null,
    cwd: '/Users/x/gobia',
    title: 'pulsa aquí',
    liveCwd: '/Users/x/urgente',
    command: null,
    createdAt: 1,
    alive: true,
    exitCode: null,
    ...cambios,
  }
}

function crear() {
  let ahora = 1_000
  let foco = false
  const deps = {
    mostrar: vi.fn(),
    ponerInsignia: vi.fn(),
    marcarVista: vi.fn(),
    ventanaConFoco: () => foco,
    nombreDeProceso: vi.fn((): string | null => null),
    reloj: () => ahora,
  }
  const avisos = crearAvisosTerminal(deps)
  return {
    ...deps,
    avisos,
    publicar: (...estados: SessionAttention[]) =>
      avisos.alCambiar(
        estados,
        estados.map(({ id }) => sesion(id)),
        [],
      ),
    pasar: (ms: number) => {
      ahora += ms
      if (vi.isFakeTimers()) vi.advanceTimersByTime(ms)
    },
    enfocar: (valor: boolean) => {
      foco = valor
      avisos.alCambiarFoco()
    },
  }
}

describe('avisos de terminal: qué dicen', () => {
  it.each([
    ['Necesita tu permiso.', { state: 'needs-you', reason: 'permission' }],
    ['Necesita que inicies sesión.', { state: 'needs-you', reason: 'auth' }],
    ['Te hizo una pregunta.', { state: 'needs-you', reason: 'question' }],
    ['Espera tu respuesta.', { state: 'needs-you', reason: 'waiting' }],
    ['Pide tu atención.', { state: 'needs-you', reason: 'bell' }],
    ['Pide tu atención.', { state: 'needs-you', reason: null }],
    ['Terminó su turno.', { state: 'done', reason: 'turn' }],
    ['Terminó.', { state: 'done', reason: 'command', exitCode: 0 }],
    ['Terminó.', { state: 'done', reason: 'command', exitCode: null }],
    ['Terminó con error (código 255).', { state: 'done', reason: 'command', exitCode: 255 }],
    ['Se detuvo por un error.', { state: 'done', reason: 'error' }],
    ['Bucle en verde.', { state: 'done', reason: 'loop-ok' }],
    ['Bucle detenido sin quedar en verde.', { state: 'done', reason: 'loop-failed' }],
  ] as const)('%s', (cuerpo, cambios) => {
    const { publicar, mostrar } = crear()
    publicar(atencion(cambios))
    // El título sale de la carpeta de creación: ni `title` ni `liveCwd`, que los escribe el proceso.
    expect(mostrar.mock.calls).toEqual([[{ id: A, titulo: 'gobia', cuerpo }]])
  })

  it('usa el nombre del proceso de proyecto', () => {
    const { publicar, mostrar, nombreDeProceso } = crear()
    nombreDeProceso.mockReturnValue('Gobia · runner')
    publicar(atencion())
    expect(mostrar).toHaveBeenCalledWith(expect.objectContaining({ titulo: 'Gobia · runner' }))
  })
})

describe('avisos de terminal: cuándo suenan', () => {
  it('una vez por transición', () => {
    const { publicar, mostrar } = crear()
    publicar(atencion({ seq: 1 }))
    publicar(atencion({ seq: 1 }))
    expect(mostrar).toHaveBeenCalledTimes(1)
    publicar(atencion({ seq: 2, state: 'busy' }))
    publicar(atencion({ seq: 3 }))
    expect(mostrar).toHaveBeenCalledTimes(2)
  })

  it.each([
    { state: 'busy' },
    { state: 'idle' },
    { state: 'unknown' },
    { state: 'done', seen: true },
    { state: 'needs-you', seen: true },
  ] as const)('calla con %o', (cambios) => {
    const { publicar, mostrar } = crear()
    publicar(atencion(cambios))
    expect(mostrar).not.toHaveBeenCalled()
  })

  it('no anuncia como nuevo lo que pasó antes de abrir la ventana', () => {
    const { publicar, mostrar, ponerInsignia } = crear()
    publicar(atencion({ since: 999 }))
    expect(mostrar).not.toHaveBeenCalled()
    expect(ponerInsignia).toHaveBeenCalledWith(1)
  })

  it('tras reconectar no repite lo ya avisado', () => {
    const { avisos, publicar, mostrar } = crear()
    publicar(atencion())
    avisos.alCambiar(null, [], [])
    publicar(atencion())
    expect(mostrar).toHaveBeenCalledTimes(1)
  })

  it('espera a conocer la sesión en vez de perder el aviso', () => {
    const { avisos, publicar, mostrar } = crear()
    avisos.alCambiar([atencion()], [], [])
    expect(mostrar).not.toHaveBeenCalled()
    publicar(atencion())
    expect(mostrar).toHaveBeenCalledTimes(1)
  })
})

describe('avisos de terminal: la que estás mirando', () => {
  it('visible y con foco no suena: se marca vista una vez', () => {
    const { avisos, publicar, enfocar, mostrar, marcarVista } = crear()
    avisos.alCambiarVisibles([A])
    enfocar(true)
    publicar(atencion({ seq: 7 }))
    publicar(atencion({ seq: 7 }))
    expect(marcarVista.mock.calls).toEqual([[A, 7]])
    // Ni suena después, si la ventana pierde el foco antes de que el daemon conteste.
    enfocar(false)
    publicar(atencion({ seq: 7 }))
    expect(mostrar).not.toHaveBeenCalled()
  })

  it('visible sin foco, o con foco pero en otra terminal, sí suena', () => {
    const { avisos, publicar, enfocar, mostrar, marcarVista } = crear()
    avisos.alCambiarVisibles([A])
    publicar(atencion())
    enfocar(true)
    marcarVista.mockClear()
    publicar(atencion({ seen: true }), atencion({ id: B }))
    expect(mostrar.mock.calls.map(([aviso]) => aviso.id)).toEqual([A, B])
    expect(marcarVista).not.toHaveBeenCalled()
  })

  it('al volver a la ventana o a la terminal se marca lo pendiente', () => {
    const { avisos, publicar, enfocar, marcarVista } = crear()
    publicar(atencion(), atencion({ id: B, state: 'busy' }))
    enfocar(true)
    expect(marcarVista).not.toHaveBeenCalled()
    avisos.alCambiarVisibles([A, B])
    expect(marcarVista.mock.calls).toEqual([[A, 1]])
  })

  it('si la conexión cayó, vuelve a marcarla', () => {
    const { avisos, publicar, enfocar, marcarVista } = crear()
    avisos.alCambiarVisibles([A])
    enfocar(true)
    publicar(atencion())
    avisos.alCambiar(null, [], [])
    publicar(atencion())
    expect(marcarVista).toHaveBeenCalledTimes(2)
  })
})

describe('avisos de terminal: topes', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it.each(['mark', 'sequence'] as const)('con señales %s espera 10 s por terminal y avisa al cumplirse', (source) => {
    const { publicar, pasar, mostrar } = crear()
    publicar(atencion({ source, seq: 1 }))
    pasar(4_000)
    publicar(atencion({ source, seq: 2 }))
    expect(mostrar).toHaveBeenCalledTimes(1)
    // Otra terminal no espera por esta.
    publicar(atencion({ source, seq: 2 }), atencion({ id: B, source }))
    expect(mostrar).toHaveBeenCalledTimes(2)
    pasar(5_999)
    expect(mostrar).toHaveBeenCalledTimes(2)
    pasar(1)
    expect(mostrar).toHaveBeenCalledTimes(3)
    pasar(60_000)
    expect(mostrar).toHaveBeenCalledTimes(3)
  })

  it('lo que se vio o dejó de pedir algo mientras esperaba ya no suena', () => {
    const { publicar, pasar, mostrar } = crear()
    publicar(atencion({ source: 'sequence', seq: 1 }))
    publicar(atencion({ source: 'sequence', seq: 2 }))
    publicar(atencion({ source: 'sequence', seq: 2, seen: true }))
    pasar(60_000)
    expect(mostrar).toHaveBeenCalledTimes(1)
  })

  it('seis por minuto entre todas; el resto sale al abrirse un hueco', () => {
    const { publicar, pasar, mostrar } = crear()
    const terminadas = Array.from({ length: 8 }, (_, i) => atencion({ id: String(i).repeat(16), state: 'done' }))
    publicar(...terminadas)
    expect(mostrar).toHaveBeenCalledTimes(6)
    pasar(59_999)
    expect(mostrar).toHaveBeenCalledTimes(6)
    pasar(1)
    expect(mostrar).toHaveBeenCalledTimes(8)
  })

  it('un agente que te necesita suena siempre, aunque el cupo esté lleno', () => {
    const { publicar, mostrar } = crear()
    const terminadas = Array.from({ length: 7 }, (_, i) => atencion({ id: String(i).repeat(16), state: 'done' }))
    publicar(...terminadas, atencion({ source: 'hook', reason: 'permission' }))
    expect(mostrar).toHaveBeenCalledWith(expect.objectContaining({ id: A, cuerpo: 'Necesita tu permiso.' }))
    expect(mostrar).toHaveBeenCalledTimes(7)
  })

  it('una terminal que pita sin parar no se queda con los huecos de las demás', () => {
    const { publicar, pasar, mostrar } = crear()
    for (let seq = 1; seq <= 6; seq++) {
      publicar(atencion({ source: 'sequence', seq }))
      pasar(10_000)
    }
    // Quedan huecos contados: el siguiente es de quien no ha avisado.
    mostrar.mockClear()
    for (let seq = 7; seq <= 12; seq++)
      publicar(atencion({ source: 'sequence', seq }), atencion({ id: B, state: 'done' }))
    expect(mostrar.mock.calls[0]![0]).toMatchObject({ id: B })
  })

  it('sin daemon no queda ningún aviso programado', () => {
    const { avisos, publicar, pasar, mostrar } = crear()
    publicar(atencion({ source: 'sequence', seq: 1 }))
    publicar(atencion({ source: 'sequence', seq: 2 }))
    avisos.alCambiar(null, [], [])
    expect(vi.getTimerCount()).toBe(0)
    pasar(60_000)
    expect(mostrar).toHaveBeenCalledTimes(1)
  })
})

it('la insignia cuenta las que te necesitan y se retira al quedar en cero o sin daemon', () => {
  const { avisos, publicar, ponerInsignia } = crear()
  publicar(atencion({ state: 'done' }))
  expect(ponerInsignia).not.toHaveBeenCalled()
  publicar(atencion(), atencion({ id: B, seen: true }))
  publicar(atencion(), atencion({ id: B, seen: true }))
  publicar(atencion({ state: 'idle' }))
  publicar(atencion({ seq: 3 }))
  avisos.alCambiar(null, [], [])
  expect(ponerInsignia.mock.calls).toEqual([[2], [0], [1], [0]])
})
