import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Ejecucion } from '../src/rutinas/ejecucion.js'
import type { Definicion } from '../src/rutinas/definicion.js'
import { MAX_DIARIO_EN_TOTAL, Rutinas, type DepsRutinas } from '../src/rutinas/rutinas.js'

const MIN = 60_000
const HORA = 60 * MIN

let raiz: string
let home: string
let datos: string
let ahora: number
let bateria: boolean
let respuesta: Partial<Ejecucion>
let corridas: string[]
let fallos: string[]
/** El PATH que diría el shell del usuario. */
let ruta: string | null
const abiertas: Rutinas[] = []

const RUTINA = { id: 'r', nombre: 'Runner', agente: 'falso', cada: '30m', encargo: 'Mira.' }
const AGENTE = { id: 'falso', nombre: 'Falso', comando: 'claude', integracion: 'claude' }

function escribir(rutinas: unknown[], agente: Record<string, unknown> = {}, carpeta = '~/repo'): void {
  const config = {
    agentes: [{ ...AGENTE, ...agente }],
    proyectos: [{ id: 'p', nombre: 'Gobia', carpeta, rutinas }],
  }
  writeFileSync(join(home, '.fi/config.json'), JSON.stringify(config), { mode: 0o600 })
}

function crear(deps: Partial<DepsRutinas> = {}): Rutinas {
  const rutinas = new Rutinas({
    home,
    carpetaDeDatos: datos,
    entorno: {},
    avisarFallo: (mensaje) => fallos.push(mensaje),
    ahora: () => ahora,
    bateriaBaja: async () => bateria,
    rutaDelShell: async () => ruta,
    correr: async ({ clave }: Definicion) => {
      corridas.push(clave)
      return { resultado: 'nada', frase: '', registro: '/x/informe.txt', ...respuesta }
    },
    ...deps,
  })
  abiertas.push(rutinas)
  return rutinas
}

/** Un ejecutable que nadie llega a correr. */
function instalar(carpeta: string, nombre: string): string {
  mkdirSync(join(raiz, carpeta), { recursive: true })
  const archivo = join(raiz, carpeta, nombre)
  writeFileSync(archivo, '', { mode: 0o755 })
  return archivo
}

const vista = (rutinas: Rutinas, id = 'r') => rutinas.estado().rutinas.find(({ rutina }) => rutina === id)!
const activar = (rutinas: Rutinas, id = 'r') => rutinas.activar('p', id, vista(rutinas, id).huella)
/** Que termine lo que haya empezado. */
const asentar = () => new Promise((resolve) => setTimeout(resolve, 5))
/** Un tic del planificador, pasados `ms`. */
async function pasar(rutinas: Rutinas, ms: number): Promise<void> {
  ahora += ms
  await rutinas.tic()
  await asentar()
}

beforeEach(() => {
  raiz = realpathSync(mkdtempSync(join(tmpdir(), 'fi-rutinas-')))
  home = join(raiz, 'casa')
  datos = join(raiz, 'datos')
  for (const carpeta of [join(home, '.fi'), join(home, 'repo'), datos]) mkdirSync(carpeta, { recursive: true })
  ahora = new Date(2026, 11, 30, 10, 0).getTime()
  bateria = false
  respuesta = {}
  corridas = []
  fallos = []
  ruta = null
  escribir([RUTINA])
  const [claude, codex] = [instalar('bin', 'claude'), instalar('bin', 'codex')]
  writeFileSync(
    join(datos, 'rutinas.json'),
    JSON.stringify({ version: 1, dia: '', total: 0, rutinas: {}, bandeja: [], binarios: { claude, codex } }),
  )
})
afterEach(async () => {
  for (const rutinas of abiertas.splice(0)) await rutinas.cerrar()
  rmSync(raiz, { recursive: true, force: true })
})

describe('activar', () => {
  it('una rutina escrita no corre hasta que el usuario la activa', async () => {
    escribir([{ ...RUTINA, activa: true }])
    const rutinas = crear()
    await pasar(rutinas, 24 * HORA)
    expect(corridas).toEqual([])
    expect(rutinas.hayActivas()).toBe(false)

    activar(rutinas)
    await asentar()
    expect(corridas).toEqual(['p/r'])
    expect(vista(rutinas)).toMatchObject({ activa: true, hoy: 1, ultima: { cuando: ahora, resultado: 'nada' } })
    expect(rutinas.hayActivas()).toBe(true)
  })

  it('exige la huella de la definición de ahora', () => {
    const rutinas = crear()
    const { huella } = vista(rutinas)
    escribir([{ ...RUTINA, encargo: 'Otra cosa.' }])
    expect(() => rutinas.activar('p', 'r', huella)).toThrow('su definición cambió')
    expect(() => rutinas.activar('p', 'no', huella)).toThrow('ya no está')
    expect(vista(rutinas).activa).toBe(false)
  })

  it.each<[string, () => void]>([
    ['el encargo', () => escribir([{ ...RUTINA, encargo: 'Borra.' }])],
    ['cada cuánto', () => escribir([{ ...RUTINA, cada: '15m' }])],
    ['el tope', () => escribir([{ ...RUTINA, maximoDiario: 96 }])],
    ['la CLI de su agente', () => escribir([RUTINA], { comando: 'codex', integracion: 'codex' })],
    ['sus argumentos', () => escribir([RUTINA], { argumentos: ['--model', 'opus'] })],
    ['la carpeta', () => escribir([RUTINA], {}, '~/otra')],
  ])('se apaga sola, y lo dice, si cambia %s', async (_que, cambiar) => {
    const rutinas = crear()
    activar(rutinas)
    await asentar()
    cambiar()
    await pasar(rutinas, HORA)
    expect(corridas).toHaveLength(1)
    expect(vista(rutinas).activa).toBe(false)
    expect(rutinas.estado().bandeja).toMatchObject([{ tipo: 'cambio', rutina: 'r', registro: null }])
    // Volver a lo de antes no la enciende: activarla otra vez sí, y retira el aviso.
    escribir([RUTINA])
    await pasar(rutinas, HORA)
    expect(corridas).toHaveLength(1)
    activar(rutinas)
    await asentar()
    expect(corridas).toHaveLength(2)
    expect(rutinas.estado().bandeja).toEqual([])
  })

  it('un enlace que pasa a apuntar a otra carpeta también la apaga', async () => {
    mkdirSync(join(home, 'otra'))
    symlinkSync(join(home, 'repo'), join(home, 'enlace'))
    escribir([RUTINA], {}, '~/enlace')
    const rutinas = crear()
    activar(rutinas)
    await asentar()
    unlinkSync(join(home, 'enlace'))
    symlinkSync(join(home, 'otra'), join(home, 'enlace'))
    await pasar(rutinas, HORA)
    expect(corridas).toHaveLength(1)
    expect(vista(rutinas).activa).toBe(false)
  })

  it('quitarla del archivo la apaga sin dejar nada; volver a escribirla no la enciende', async () => {
    const rutinas = crear()
    activar(rutinas)
    await asentar()
    escribir([])
    rutinas.recargar()
    expect(rutinas.estado()).toEqual({ rutinas: [], bandeja: [] })
    escribir([RUTINA])
    await pasar(rutinas, HORA)
    expect(vista(rutinas).activa).toBe(false)
    expect(corridas).toHaveLength(1)
  })

  it('con el archivo ajeno no hay rutinas; al arreglarlo siguen como estaban', async () => {
    const rutinas = crear()
    activar(rutinas)
    await asentar()
    chmodSync(join(home, '.fi/config.json'), 0o666)
    await pasar(rutinas, HORA)
    expect(rutinas.estado().rutinas).toEqual([])
    expect(corridas).toHaveLength(1)
    chmodSync(join(home, '.fi/config.json'), 0o600)
    await pasar(rutinas, MIN)
    expect(corridas).toHaveLength(2)
  })

  it('un error de sintaxis conserva lo anterior; sin archivo no hay ninguna', async () => {
    const rutinas = crear()
    activar(rutinas)
    await asentar()
    writeFileSync(join(home, '.fi/config.json'), '{,')
    await pasar(rutinas, HORA)
    expect(corridas).toHaveLength(2)
    unlinkSync(join(home, '.fi/config.json'))
    await pasar(rutinas, HORA)
    expect(corridas).toHaveLength(2)
    expect(rutinas.estado().rutinas).toEqual([])
  })

  it('pausarla la detiene hasta activarla otra vez', async () => {
    const rutinas = crear()
    activar(rutinas)
    await asentar()
    rutinas.pausar('p', 'r')
    await pasar(rutinas, HORA)
    expect(corridas).toHaveLength(1)
    expect(vista(rutinas)).toMatchObject({ activa: false, pausa: null })
  })
})

describe('dónde está la CLI', () => {
  it('se enseña al activar y forma parte de lo que se confirma', async () => {
    const rutinas = crear()
    expect(vista(rutinas).comando).toMatch(new RegExp(`^${join(raiz, 'bin/claude')} -p `))
    activar(rutinas)
    await asentar()
    // Otra, antes en el PATH: no corre hasta que el usuario la vea.
    instalar('otro', 'claude')
    ruta = `${join(raiz, 'otro')}:${join(raiz, 'bin')}`
    await pasar(rutinas, HORA)
    expect(corridas).toHaveLength(1)
    expect(vista(rutinas)).toMatchObject({ activa: false, comando: expect.stringContaining(join(raiz, 'otro/claude')) })
    expect(rutinas.estado().bandeja).toMatchObject([{ tipo: 'cambio' }])
  })

  it('actualizar la CLI, tras un enlace o en el mismo archivo, no la apaga', async () => {
    const enlace = join(raiz, 'enlaces/claude')
    mkdirSync(join(raiz, 'enlaces'))
    symlinkSync(instalar('versiones', '1.0'), enlace)
    ruta = join(raiz, 'enlaces')
    const rutinas = crear()
    rutinas.iniciar()
    await vi.waitFor(() => expect(vista(rutinas).comando).toContain(enlace))
    activar(rutinas)
    await asentar()
    unlinkSync(enlace)
    symlinkSync(instalar('versiones', '2.0'), enlace)
    await pasar(rutinas, HORA)
    writeFileSync(join(raiz, 'versiones/2.0'), 'otra', { mode: 0o755 })
    await pasar(rutinas, HORA)
    expect(corridas).toHaveLength(3)
    expect(vista(rutinas).activa).toBe(true)
  })

  it.each([
    ['el shell no contesta', null],
    ['no aparece', '/no/existe:relativa'],
  ])('si %s, sigue valiendo la última conocida, también tras un relevo', async (_caso, dice) => {
    const antes = crear()
    activar(antes)
    await asentar()
    await antes.cerrar()
    ruta = dice
    const despues = crear()
    expect(vista(despues).activa).toBe(true)
    await pasar(despues, HORA)
    expect(corridas).toHaveLength(2)
  })

  it('sin saber dónde está no se activa ni se corre; al encontrarla hay que confirmarla', async () => {
    unlinkSync(join(datos, 'rutinas.json'))
    const rutinas = crear()
    const { huella } = vista(rutinas)
    expect(() => rutinas.activar('p', 'r', huella)).toThrow('no se encontró «claude»')
    await asentar()
    ruta = join(raiz, 'bin')
    await expect(rutinas.correrAhora('p', 'r', huella)).rejects.toThrow('no se encontró «claude»')
    await vi.waitFor(() => expect(vista(rutinas).comando).toContain(join(raiz, 'bin/claude')))
    expect(() => rutinas.activar('p', 'r', huella)).toThrow('su definición cambió')
    activar(rutinas)
    await asentar()
    expect(corridas).toHaveLength(1)
  })
})

describe('pausar la que está corriendo', () => {
  /** La orden de detener y el final de cada corrida, a mano. */
  function lenta() {
    const enCurso: Array<{ detener: AbortSignal; acabar: (ejecucion: Ejecucion) => void }> = []
    const rutinas = crear({
      correr: ({ clave }, detener) => {
        corridas.push(clave)
        return new Promise((acabar) => enCurso.push({ detener, acabar }))
      },
    })
    return { rutinas, enCurso }
  }

  it('la detiene, y lo que llegue a decir se descarta', async () => {
    const { rutinas, enCurso } = lenta()
    activar(rutinas)
    await asentar()
    rutinas.pausar('p', 'r')
    expect(enCurso[0]!.detener.aborted).toBe(true)
    enCurso[0]!.acabar({ resultado: 'atencion', frase: 'Tarde.', registro: null })
    await asentar()
    expect(rutinas.corriendo).toBe(false)
    expect(rutinas.estado().bandeja).toEqual([])
    expect(vista(rutinas)).toMatchObject({ activa: false, ultima: { resultado: 'detenida' } })
  })

  it('también la que se mandó correr sin estar activa', async () => {
    const { rutinas, enCurso } = lenta()
    await rutinas.correrAhora('p', 'r', vista(rutinas).huella)
    rutinas.pausar('p', 'r')
    expect(enCurso[0]!.detener.aborted).toBe(true)
    enCurso[0]!.acabar({ resultado: 'detenida', frase: '', registro: null })
    await asentar()
    expect(vista(rutinas)).toMatchObject({ activa: false, corriendo: false, ultima: { resultado: 'detenida' } })
  })

  it('no detiene la de otra rutina, y al activarla de nuevo espera a que acabe de morir', async () => {
    escribir([RUTINA, { ...RUTINA, id: 's' }])
    const { rutinas, enCurso } = lenta()
    activar(rutinas)
    await asentar()
    rutinas.pausar('p', 's')
    expect(enCurso[0]!.detener.aborted).toBe(false)
    rutinas.pausar('p', 'r')
    activar(rutinas)
    await asentar()
    expect(corridas).toHaveLength(1)
    enCurso[0]!.acabar({ resultado: 'detenida', frase: '', registro: null })
    await asentar()
    await pasar(rutinas, MIN)
    expect(corridas).toHaveLength(2)
    enCurso[1]!.acabar({ resultado: 'nada', frase: '', registro: null })
    await asentar()
  })
})

describe('planificar', () => {
  it('corre al vencer su intervalo, no antes', async () => {
    const rutinas = crear()
    activar(rutinas)
    await asentar()
    await pasar(rutinas, 29 * MIN)
    expect(corridas).toHaveLength(1)
    await pasar(rutinas, MIN)
    expect(corridas).toHaveLength(2)
  })

  it('tras dormir el Mac corre una vez, no las que se perdió', async () => {
    const rutinas = crear()
    activar(rutinas)
    await asentar()
    await pasar(rutinas, 8 * HORA)
    for (let i = 0; i < 5; i++) await pasar(rutinas, MIN)
    expect(corridas).toHaveLength(2)
  })

  it('una a la vez en todo fi, primero la más atrasada', async () => {
    escribir([RUTINA, { ...RUTINA, id: 's', cada: '1h' }])
    const pendientes: Array<() => void> = []
    const rutinas = crear({
      correr: ({ clave }) => {
        corridas.push(clave)
        return new Promise((resolve) =>
          pendientes.push(() => resolve({ resultado: 'nada', frase: '', registro: null })),
        )
      },
    })
    activar(rutinas)
    activar(rutinas, 's')
    await asentar()
    await pasar(rutinas, MIN)
    expect(corridas).toEqual(['p/r'])
    expect(rutinas.corriendo).toBe(true)
    expect(vista(rutinas).corriendo).toBe(true)
    await expect(rutinas.correrAhora('p', 's', vista(rutinas, 's').huella)).rejects.toThrow('ya hay una rutina')
    pendientes.shift()!()
    await asentar()
    await pasar(rutinas, MIN)
    expect(corridas).toEqual(['p/r', 'p/s'])
    pendientes.shift()!()
    await asentar()
    // `s` venció hace menos que `r`.
    await pasar(rutinas, 3 * HORA)
    expect(corridas.at(-1)).toBe('p/r')
    pendientes.shift()!()
    await asentar()
  })

  it('fuera de su horario no corre', async () => {
    escribir([{ ...RUTINA, horario: '07:00-11:00' }])
    const rutinas = crear()
    activar(rutinas)
    await asentar()
    await pasar(rutinas, HORA)
    expect(corridas).toHaveLength(1)
    await pasar(rutinas, 20 * HORA)
    expect(corridas).toHaveLength(2)
  })

  it('respeta su tope diario y sigue al día siguiente', async () => {
    escribir([{ ...RUTINA, maximoDiario: 2 }])
    const rutinas = crear()
    activar(rutinas)
    await asentar()
    for (let i = 0; i < 4; i++) await pasar(rutinas, HORA)
    expect(corridas).toHaveLength(2)
    await expect(rutinas.correrAhora('p', 'r', vista(rutinas).huella)).rejects.toThrow('tope de hoy')
    await pasar(rutinas, 11 * HORA)
    expect(corridas).toHaveLength(3)
    expect(vista(rutinas).hoy).toBe(1)
  })

  it('y el tope global, aunque se apague y se encienda', async () => {
    escribir([
      { ...RUTINA, maximoDiario: 96 },
      { ...RUTINA, id: 's', maximoDiario: 96 },
    ])
    const rutinas = crear()
    for (let i = 0; i < MAX_DIARIO_EN_TOTAL + 5; i++) {
      activar(rutinas, i % 2 === 0 ? 'r' : 's')
      await asentar()
    }
    expect(corridas).toHaveLength(MAX_DIARIO_EN_TOTAL)
  })

  it('con la batería baja no corre, tampoco a mano, y no gasta el tope', async () => {
    bateria = true
    const rutinas = crear()
    activar(rutinas)
    await asentar()
    await expect(rutinas.correrAhora('p', 'r', vista(rutinas).huella)).rejects.toThrow('batería')
    expect(corridas).toEqual([])
    bateria = false
    await pasar(rutinas, MIN)
    expect(vista(rutinas).hoy).toBe(1)
  })

  it('un reloj corregido hacia atrás no la deja esperando', async () => {
    const rutinas = crear()
    activar(rutinas)
    await asentar()
    await pasar(rutinas, -10 * HORA + MIN)
    expect(corridas).toHaveLength(2)
  })

  it('un reloj que vuelve un momento al día anterior no reinicia las cuentas', async () => {
    escribir([{ ...RUTINA, maximoDiario: 1 }])
    ahora = new Date(2027, 0, 1, 0, 5).getTime()
    const rutinas = crear()
    activar(rutinas)
    await asentar()
    await pasar(rutinas, -10 * MIN)
    await pasar(rutinas, 10 * MIN)
    expect(corridas).toHaveLength(1)
    expect(vista(rutinas).hoy).toBe(1)
    await pasar(rutinas, 24 * HORA)
    expect(corridas).toHaveLength(2)
  })

  it('un reloj que estuvo adelantado varios días no deja las cuentas esperando', async () => {
    escribir([{ ...RUTINA, maximoDiario: 1 }])
    const rutinas = crear()
    ahora += 30 * 24 * HORA
    activar(rutinas)
    await asentar()
    await pasar(rutinas, -30 * 24 * HORA)
    expect(corridas).toHaveLength(2)
  })

  it('correr ahora no la activa', async () => {
    const rutinas = crear()
    await rutinas.correrAhora('p', 'r', vista(rutinas).huella)
    await asentar()
    await pasar(rutinas, HORA)
    expect(corridas).toEqual(['p/r'])
    expect(vista(rutinas)).toMatchObject({ activa: false, hoy: 1 })
  })

  it('el reloj propio mira cada minuto y ve los cambios del archivo', async () => {
    const rutinas = crear()
    rutinas.iniciar()
    activar(rutinas)
    await vi.waitFor(() => expect(corridas).toHaveLength(1))
    escribir([{ ...RUTINA, encargo: 'Otra.' }])
    await vi.waitFor(() => expect(rutinas.estado().bandeja).toMatchObject([{ tipo: 'cambio' }]))
  })
})

describe('relevo del daemon', () => {
  it('conserva activación, cuentas y bandeja, y no repite la que ya corrió', async () => {
    respuesta = { resultado: 'atencion', frase: 'Está frenado.' }
    const antes = crear()
    activar(antes)
    await asentar()
    await antes.cerrar()
    const archivo = join(datos, 'rutinas.json')
    expect(statSync(archivo).mode & 0o777).toBe(0o600)

    const despues = crear()
    expect(despues.estado()).toEqual(antes.estado())
    await pasar(despues, 10 * MIN)
    expect(corridas).toHaveLength(1)
    await pasar(despues, 20 * MIN)
    expect(corridas).toHaveLength(2)
  })

  it('una cortada a medias no se repite, ni cuenta como error', async () => {
    const antes = crear({
      correr: ({ clave }, detener) => {
        corridas.push(clave)
        return new Promise((resolve) =>
          detener.addEventListener('abort', () => resolve({ resultado: 'detenida', frase: '', registro: null })),
        )
      },
    })
    activar(antes)
    await asentar()
    // Lo que vería un daemon nuevo si este muriera ahora mismo.
    const caido = JSON.parse(readFileSync(join(datos, 'rutinas.json'), 'utf8'))
    expect(caido).toMatchObject({ total: 1, rutinas: { 'p/r': { inicio: ahora, hoy: 1 } } })
    await antes.cerrar()
    const despues = crear()
    expect(vista(despues)).toMatchObject({ activa: true, pausa: null, ultima: { resultado: 'detenida' } })
    await pasar(despues, MIN)
    expect(corridas).toHaveLength(1)
  })

  it('un archivo de estado que no se entiende lo apaga todo', async () => {
    const antes = crear()
    activar(antes)
    await asentar()
    await antes.cerrar()
    writeFileSync(join(datos, 'rutinas.json'), '{"version":1,"rutinas":{"p/r":{"huella":"x"}}}')
    expect(vista(crear()).activa).toBe(false)
  })

  it('si no puede apuntar la ejecución, no corre', async () => {
    const rutinas = crear()
    activar(rutinas)
    await asentar()
    rmSync(datos, { recursive: true })
    await pasar(rutinas, HORA)
    expect(corridas).toHaveLength(1)
    expect(fallos.length).toBeGreaterThan(0)
    mkdirSync(datos)
  })
})

describe('bandeja', () => {
  it('la atención queda hasta verla; una nueva de la misma rutina la sustituye', async () => {
    respuesta = { resultado: 'atencion', frase: 'Uno.' }
    const cambios = vi.fn()
    const rutinas = crear()
    rutinas.onCambio(cambios)
    activar(rutinas)
    await asentar()
    respuesta = {}
    await pasar(rutinas, HORA)
    expect(rutinas.estado().bandeja).toMatchObject([{ tipo: 'atencion', frase: 'Uno.', registro: '/x/informe.txt' }])
    respuesta = { resultado: 'atencion', frase: 'Dos.' }
    await pasar(rutinas, HORA)
    const [entrada, ...otras] = rutinas.estado().bandeja
    expect(entrada).toMatchObject({ frase: 'Dos.', cuando: ahora })
    expect(otras).toEqual([])
    cambios.mockClear()
    rutinas.vista(entrada!.id)
    expect(rutinas.estado().bandeja).toEqual([])
    expect(cambios).toHaveBeenCalledTimes(1)
    // Ver no relanza nada.
    expect(corridas).toHaveLength(3)
  })

  it('tres errores seguidos la pausan; uno bueno entre medias vuelve a empezar', async () => {
    respuesta = { resultado: 'error', frase: 'agotó el tiempo (5 min)' }
    const rutinas = crear()
    activar(rutinas)
    await asentar()
    await pasar(rutinas, HORA)
    respuesta = {}
    await pasar(rutinas, HORA)
    respuesta = { resultado: 'error', frase: 'agotó el tiempo (5 min)' }
    await pasar(rutinas, HORA)
    await pasar(rutinas, HORA)
    expect(vista(rutinas).pausa).toBeNull()
    await pasar(rutinas, HORA)
    expect(vista(rutinas)).toMatchObject({ activa: true, pausa: 'errores' })
    expect(rutinas.estado().bandeja).toMatchObject([
      { tipo: 'errores', frase: 'Pausada hasta mañana tras 3 errores: agotó el tiempo (5 min)' },
    ])
    await pasar(rutinas, HORA)
    expect(corridas).toHaveLength(6)
    respuesta = {}
    activar(rutinas)
    await asentar()
    expect(vista(rutinas).pausa).toBeNull()
    expect(rutinas.estado().bandeja).toEqual([])
  })

  it('pausada por errores, prueba una vez al día siguiente: si sale bien, sigue', async () => {
    respuesta = { resultado: 'error', frase: 'sin red' }
    const rutinas = crear()
    activar(rutinas)
    await asentar()
    await pasar(rutinas, HORA)
    await pasar(rutinas, HORA)
    expect(vista(rutinas).pausa).toBe('errores')
    // Espera viva: el daemon no se apaga y mañana la prueba.
    expect(rutinas.hayActivas()).toBe(true)

    await pasar(rutinas, 24 * HORA)
    for (let i = 0; i < 3; i++) await pasar(rutinas, HORA)
    expect(corridas).toHaveLength(4)
    expect(vista(rutinas).pausa).toBe('errores')
    expect(rutinas.estado().bandeja).toMatchObject([{ frase: 'Pausada hasta mañana tras 4 errores: sin red' }])

    respuesta = {}
    await pasar(rutinas, 24 * HORA)
    await pasar(rutinas, HORA)
    expect(corridas).toHaveLength(6)
    expect(vista(rutinas).pausa).toBeNull()
    expect(rutinas.estado().bandeja).toEqual([])
  })

  it('la cuota la pausa hasta mañana y lo dice una vez', async () => {
    respuesta = { resultado: 'cuota', frase: 'límite de uso' }
    const rutinas = crear()
    activar(rutinas)
    await asentar()
    await pasar(rutinas, 2 * HORA)
    expect(corridas).toHaveLength(1)
    expect(vista(rutinas).pausa).toBe('cuota')
    // Espera viva: el daemon no se apaga.
    expect(rutinas.hayActivas()).toBe(true)
    expect(rutinas.estado().bandeja).toMatchObject([{ tipo: 'cuota' }])
    respuesta = {}
    await pasar(rutinas, 13 * HORA)
    expect(corridas).toHaveLength(2)
    expect(vista(rutinas).pausa).toBeNull()
  })

  it('a mano y sin activar, un error se dice pero no pausa nada', async () => {
    respuesta = { resultado: 'error', frase: 'no terminó con su veredicto' }
    const rutinas = crear()
    await rutinas.correrAhora('p', 'r', vista(rutinas).huella)
    await asentar()
    expect(rutinas.estado().bandeja).toMatchObject([
      { tipo: 'errores', frase: 'No terminó bien: no terminó con su veredicto' },
    ])
    expect(vista(rutinas).pausa).toBeNull()
  })
})
