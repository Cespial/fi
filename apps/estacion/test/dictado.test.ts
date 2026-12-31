import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { crearDictado, vocabularioDe } from '../src/main/dictado.js'
import { CONFIG_POR_DEFECTO, type Config } from '../src/shared/config-tipos.js'
import type { EventoDictado } from '../src/shared/dictado.js'

class AuxiliarFalso extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  kill = vi.fn()
  decir(...mensajes: unknown[]) {
    this.stdout.write(mensajes.map((mensaje) => `${JSON.stringify(mensaje)}\n`).join(''))
  }
  recibido(): unknown[] {
    const texto = String(this.stdin.read() ?? '')
    return texto
      .split('\n')
      .filter(Boolean)
      .map((linea) => JSON.parse(linea) as unknown)
  }
}

const auxiliares: AuxiliarFalso[] = []
let eventos: EventoDictado[]
let config: Config
let permiso: 'dado' | 'negado' | 'sin-pedir'
const pedirPermiso = vi.fn<() => Promise<boolean>>()
let dictado: ReturnType<typeof crearDictado>
/** Los flujos entregan en la siguiente vuelta. */
const vuelta = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => {
  vi.useFakeTimers()
  auxiliares.length = 0
  eventos = []
  permiso = 'dado'
  config = {
    ...CONFIG_POR_DEFECTO,
    dictado: { idioma: 'es-US', vocabulario: ['Kelsen'], correcciones: { trivia: 'Tribai' } },
  }
  dictado = crearDictado({
    lanzar: () => {
      const auxiliar = new AuxiliarFalso()
      auxiliares.push(auxiliar)
      return auxiliar
    },
    permiso: () => permiso,
    pedirPermiso,
    config: () => config,
    enviar: (evento) => eventos.push(evento),
  })
})
afterEach(() => {
  dictado.desmontar()
  vi.useRealTimers()
})

describe('un dictado', () => {
  it('va contando lo que entiende y entrega el texto limpio y corregido', async () => {
    dictado.empezar(1, false, 'feat/ley-rescate')
    const [auxiliar] = auxiliares
    expect(auxiliar!.recibido()).toEqual([
      { idioma: 'es-US', vocabulario: expect.arrayContaining(['Kelsen', 'ley rescate', 'commit']) as unknown },
    ])
    auxiliar!.decir({ t: 'escuchando' }, { t: 'parcial', firme: '', provisional: 'revisa trivia' })
    await vuelta()
    dictado.terminar(1)
    dictado.terminar(1)
    expect(auxiliar!.recibido()).toEqual([{ orden: 'terminar' }])
    auxiliar!.decir({ t: 'final', texto: 'Revisa\ntrivia\u001b' })
    await vuelta()
    expect(eventos).toEqual([
      { id: 1, t: 'escuchando' },
      { id: 1, t: 'parcial', firme: '', provisional: 'revisa Tribai' },
      { id: 1, t: 'final', texto: 'Revisa Tribai' },
    ])
    expect(auxiliar!.kill).toHaveBeenCalledOnce()
  })

  it('cambia los términos mal oídos, y solo en palabras que el auxiliar da por raras', async () => {
    dictado.empezar(1, false, 'feat/ley-rescate')
    const [auxiliar] = auxiliares
    auxiliar!.decir(
      { t: 'parcial', firme: 'Haz un conmit', provisional: 'con mi cuenta', raras: ['conmit'] },
      { t: 'final', texto: 'Haz un conmit de Kelssen con mi cuenta tribal', raras: ['conmit', 'Kelssen'] },
    )
    await vuelta()
    expect(eventos).toEqual([
      { id: 1, t: 'parcial', firme: 'Haz un commit', provisional: 'con mi cuenta' },
      { id: 1, t: 'final', texto: 'Haz un commit de Kelsen con mi cuenta tribal' },
    ])
  })

  it('las correcciones de la configuración mandan sobre los términos', async () => {
    config = { ...config, dictado: { ...config.dictado, correcciones: { conmit: 'convenio' } } }
    dictado.empezar(1, false, null)
    auxiliares[0]!.decir({ t: 'final', texto: 'el conmit', raras: ['conmit'] })
    await vuelta()
    expect(eventos).toEqual([{ id: 1, t: 'final', texto: 'el convenio' }])
  })

  it('cancelar mata el auxiliar y no dice nada más', async () => {
    dictado.empezar(1, false, null)
    dictado.cancelar(9)
    expect(auxiliares[0]!.kill).not.toHaveBeenCalled()
    dictado.cancelar(1)
    expect(auxiliares[0]!.kill).toHaveBeenCalledOnce()
    auxiliares[0]!.decir({ t: 'final', texto: 'tarde' })
    auxiliares[0]!.emit('close')
    await vuelta()
    expect(eventos).toEqual([])
  })

  it('empezar otro, o cerrar la ventana, termina el anterior', () => {
    dictado.empezar(1, false, null)
    dictado.empezar(2, false, null)
    expect(auxiliares[0]!.kill).toHaveBeenCalledOnce()
    expect(auxiliares[1]!.kill).not.toHaveBeenCalled()
    dictado.desmontar()
    expect(auxiliares[1]!.kill).toHaveBeenCalledOnce()
  })
})

describe('un auxiliar que falla', () => {
  it('si muere a mitad, se dice y se conserva lo entendido', async () => {
    dictado.empezar(1, false, null)
    auxiliares[0]!.decir({ t: 'escuchando' }, { t: 'parcial', firme: 'Hola.', provisional: 'qué tal' })
    await vuelta()
    auxiliares[0]!.emit('close')
    auxiliares[0]!.emit('error')
    expect(eventos.slice(2)).toEqual([{ id: 1, t: 'error', motivo: 'fallo', texto: 'Hola. qué tal' }])
  })

  it('si no arranca o no termina, no se espera para siempre', async () => {
    dictado.empezar(1, false, null)
    await vi.advanceTimersByTimeAsync(15_000)
    dictado.empezar(2, false, null)
    auxiliares[1]!.decir({ t: 'escuchando' })
    await vi.advanceTimersByTimeAsync(60_000)
    dictado.terminar(2)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(eventos.filter(({ t }) => t === 'error').map(({ id }) => id)).toEqual([1, 2])
    expect(auxiliares.every(({ kill }) => kill.mock.calls.length === 1)).toBe(true)
  })

  it.each([
    ['lo que no es JSON', 'hola\n'],
    ['un tipo desconocido', '{"t":"ejecutar"}\n'],
    ['un valor que no es un objeto', '7\n'],
    ['un texto que no lo es', '{"t":"final","texto":7}\n'],
    ['unas palabras raras que no lo son', '{"t":"final","texto":"a","raras":[7]}\n'],
    ['un texto enorme', `${JSON.stringify({ t: 'final', texto: 'a'.repeat(70_000) })}\n`],
    ['una línea sin fin', 'a'.repeat(300_000)],
    ['una línea enorme', `${' '.repeat(300_000)}{"t":"escuchando"}\n`],
  ])('no se fía de %s', async (_caso, salida) => {
    dictado.empezar(1, false, null)
    auxiliares[0]!.stdout.write(salida)
    await vuelta()
    expect(eventos).toEqual([{ id: 1, t: 'error', motivo: 'fallo', texto: '' }])
    expect(auxiliares[0]!.kill).toHaveBeenCalledOnce()
  })

  it('una corrección con guion o barra no rompe el dictado', async () => {
    config = { ...config, dictado: { ...config.dictado, correcciones: { 'e-mail': 'correo', 'y/o': 'o' } } }
    dictado.empezar(1, false, null)
    auxiliares[0]!.decir({ t: 'final', texto: 'manda un E-mail y/o llama' })
    await vuelta()
    expect(eventos).toEqual([{ id: 1, t: 'final', texto: 'manda un correo o llama' }])
  })

  it('si atender lo que dice lanza, mata el auxiliar y conserva lo entendido sin corregir', async () => {
    config = { ...config, dictado: { ...config.dictado, correcciones: null as never } }
    dictado.empezar(1, false, null)
    auxiliares[0]!.decir({ t: 'parcial', firme: 'Hola.', provisional: 'qué tal' })
    await vuelta()
    dictado.empezar(2, false, null)
    auxiliares[1]!.decir({ t: 'final', texto: 'todo dicho' })
    await vuelta()
    expect(eventos).toEqual([
      { id: 1, t: 'error', motivo: 'fallo', texto: 'Hola. qué tal' },
      { id: 2, t: 'error', motivo: 'fallo', texto: 'todo dicho' },
    ])
    expect(auxiliares.map(({ kill }) => kill.mock.calls.length)).toEqual([1, 1])
  })

  it('explica lo que sabe explicar', async () => {
    dictado.empezar(1, false, null)
    auxiliares[0]!.decir({ t: 'error', codigo: 'sin-modelo' })
    await vuelta()
    dictado.empezar(2, false, null)
    auxiliares[1]!.decir({ t: 'error', codigo: 'otro' })
    await vuelta()
    expect(eventos).toMatchObject([{ motivo: 'sin-modelo' }, { motivo: 'fallo' }])
  })
})

describe('límites de tiempo', () => {
  it('en manos libres, un minuto sin nada nuevo lo termina', async () => {
    dictado.empezar(1, true, null)
    const auxiliar = auxiliares[0]!
    auxiliar.recibido()
    auxiliar.decir({ t: 'escuchando' })
    await vi.advanceTimersByTimeAsync(50_000)
    auxiliar.decir({ t: 'parcial', firme: '', provisional: 'hola' })
    await vi.advanceTimersByTimeAsync(50_000)
    // Repetir lo mismo no es hablar.
    auxiliar.decir({ t: 'parcial', firme: '', provisional: 'hola' })
    await vuelta()
    expect(auxiliar.recibido()).toEqual([])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(auxiliar.recibido()).toEqual([{ orden: 'terminar' }])
  })

  it('a los diez minutos termina, se hable o no', async () => {
    dictado.empezar(1, false, null)
    const auxiliar = auxiliares[0]!
    auxiliar.decir({ t: 'escuchando' })
    await vi.advanceTimersByTimeAsync(599_000)
    auxiliar.recibido()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(auxiliar.recibido()).toEqual([{ orden: 'terminar' }])
  })
})

describe('permiso', () => {
  it('negado: lo dice sin lanzar nada', () => {
    permiso = 'negado'
    dictado.empezar(1, false, null)
    expect(eventos).toEqual([{ id: 1, t: 'error', motivo: 'sin-permiso', texto: '' }])
    expect(auxiliares).toEqual([])
  })

  it('la primera vez lo pide, y se dicta a la siguiente', async () => {
    permiso = 'sin-pedir'
    pedirPermiso.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('x'))
    for (const id of [1, 2, 3]) {
      dictado.empezar(id, false, null)
      await vuelta()
    }
    expect(eventos).toMatchObject([{ motivo: 'permiso-dado' }, { motivo: 'sin-permiso' }, { motivo: 'sin-permiso' }])
    expect(auxiliares).toEqual([])
  })
})

it('el vocabulario: lo propio primero, sin repetir, de una o dos palabras y con tope', () => {
  const proyecto = (nombre: string) => ({
    id: 'p',
    nombre,
    carpeta: '/tmp',
    procesos: [{ id: 'd', nombre: 'Servidor web', comando: 'x' }],
    bucles: [],
  })
  const vocabulario = vocabularioDe(
    {
      ...config,
      dictado: { ...config.dictado, vocabulario: ['Tribai', 'COMMIT'] },
      proyectos: [proyecto('Gobia'), proyecto('Un nombre muy largo')] as unknown as Config['proyectos'],
    },
    'main',
  )
  expect(vocabulario.slice(0, 5)).toEqual(['Tribai', 'COMMIT', 'Gobia', 'Servidor web', 'Claude'])
  expect(vocabulario).toContain('main')
  expect(vocabulario).not.toContain('Un nombre muy largo')
  expect(vocabulario.filter((termino) => termino.toLowerCase() === 'commit')).toHaveLength(1)
  const muchos = Array.from({ length: 100 }, (_, i) => `t${i}`)
  expect(vocabularioDe({ ...config, dictado: { ...config.dictado, vocabulario: muchos } }, null)).toEqual(muchos)
})
