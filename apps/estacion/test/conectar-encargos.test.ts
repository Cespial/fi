import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mirada, Peticion } from '../src/main/encargos/mirar.js'
import type { EstadoEncargos } from '../src/shared/encargos.js'
import { encargo } from './helpers/encargos.js'

const electron = vi.hoisted(() => ({
  oyentes: new Map<string, (...args: unknown[]) => unknown>(),
  datos: '',
  fork: vi.fn(),
}))
vi.mock('electron', () => ({
  app: { getPath: () => electron.datos },
  ipcMain: {
    on: (canal: string, oyente: (...args: unknown[]) => void) => electron.oyentes.set(canal, oyente),
    handle: (canal: string, manejador: (...args: unknown[]) => unknown) => electron.oyentes.set(canal, manejador),
    removeHandler: (canal: string) => electron.oyentes.delete(canal),
    removeListener: (canal: string) => electron.oyentes.delete(canal),
  },
  utilityProcess: { fork: electron.fork },
}))
const { conectarEncargos } = await import('../src/main/conectar-encargos.js')

interface Lanzada {
  peticion: Peticion
  contestar: (mirada: Mirada | null) => void
  matar: ReturnType<typeof vi.fn<() => void>>
}
const mirada = (cambios: Partial<Mirada> = {}): Mirada => ({
  problema: null,
  encargos: [],
  firmas: {},
  llegando: false,
  ...cambios,
})
const llega = (canal: string, ...args: unknown[]) => electron.oyentes.get(`estacion:${canal}`)!({}, ...args)

describe('conectar la carpeta de encargos', () => {
  let lanzadas: Lanzada[]
  let carpeta: string | null
  let soltar: () => void
  const enviar = vi.fn<(estado: EstadoEncargos) => void>()
  const ultimo = () => enviar.mock.lastCall![0]
  const pasar = (ms: number) => vi.advanceTimersByTimeAsync(ms)
  const conectar = (deLaVentana = true) => {
    soltar = conectarEncargos(
      () => deLaVentana,
      () => carpeta,
      enviar,
      (peticion) => {
        let contestar: Lanzada['contestar'] = () => {}
        const promesa = new Promise<Mirada | null>((resolver) => (contestar = resolver))
        // Como un proceso: al matarlo ya no contesta.
        const lanzada = { peticion, contestar, matar: vi.fn(() => contestar(null)) }
        lanzadas.push(lanzada)
        return { mirada: promesa, matar: lanzada.matar }
      },
    )
  }
  /** La lectura de lo visto es de disco: el reloj falso no la mueve. */
  const lanzadasSon = (cuantas: number) => vi.waitFor(() => expect(lanzadas).toHaveLength(cuantas))

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    electron.datos = await mkdtemp(join(tmpdir(), 'fi-vistos-'))
    // Las copias van al HOME: nunca al de quien corre las pruebas.
    vi.stubEnv('HOME', electron.datos)
    lanzadas = []
    carpeta = '~/encargos'
    enviar.mockClear()
    electron.fork.mockReset()
  })
  afterEach(async () => {
    soltar()
    vi.useRealTimers()
    vi.unstubAllEnvs()
    await rm(electron.datos, { recursive: true, force: true })
  })

  it('sin carpeta configurada no lanza nada', async () => {
    carpeta = null
    conectar()
    llega('encargos-mirar', null)
    await pasar(120_000)
    expect(lanzadas).toHaveLength(0)
  })

  it('mira al pedirlo, otra vez a los 2,5 s si algo está llegando, y luego cada minuto', async () => {
    conectar()
    llega('encargos-mirar', null)
    await lanzadasSon(1)
    expect(lanzadas[0]!.peticion).toEqual({
      raiz: join(homedir(), 'encargos'),
      anteriores: {},
      vistos: [],
      forzar: null,
    })
    lanzadas[0]!.contestar(mirada({ firmas: { 'Tribai/iva.md': '20-1000' }, llegando: true }))
    await pasar(2_500)
    await lanzadasSon(2)
    expect(lanzadas[1]!.peticion.anteriores).toEqual({ 'Tribai/iva.md': '20-1000' })
    lanzadas[1]!.contestar(mirada({ encargos: [encargo()] }))
    await vi.waitFor(() => expect(ultimo().encargos).toHaveLength(1))
    await pasar(20_000)
    expect(lanzadas).toHaveLength(2)
    await pasar(40_000)
    await lanzadasSon(3)
  })

  it('uno que nunca se está quieto no la tiene mirando sin parar', async () => {
    conectar()
    llega('encargos-mirar', null)
    for (let i = 1; i <= 12; i++) {
      await lanzadasSon(i)
      lanzadas.at(-1)!.contestar(mirada({ llegando: true }))
      await pasar(2_500)
    }
    await pasar(10_000)
    expect(lanzadas).toHaveLength(12)
  })

  it('si Drive no contesta, mata la lectura, lo dice y vuelve a intentarlo', async () => {
    conectar()
    llega('encargos-mirar', null)
    await lanzadasSon(1)
    await pasar(15_000)
    expect(lanzadas[0]!.matar).toHaveBeenCalled()
    await vi.waitFor(() => expect(ultimo().problema).toBe('plazo'))
    await pasar(45_000)
    await lanzadasSon(2)
    lanzadas[1]!.contestar(null)
    await vi.waitFor(() => expect(ultimo().problema).toBe('carpeta'))
  })

  it('traer uno de Drive tiene más plazo, y si falla no se lleva a los demás', async () => {
    conectar()
    llega('encargos-mirar', null)
    await lanzadasSon(1)
    lanzadas[0]!.contestar(mirada({ encargos: [encargo()] }))
    await vi.waitFor(() => expect(ultimo().encargos).toHaveLength(1))
    llega('encargos-mirar', 'Tribai/iva.md')
    await lanzadasSon(2)
    expect(lanzadas[1]!.peticion.forzar).toBe('Tribai/iva.md')
    await pasar(20_000)
    expect(lanzadas[1]!.matar).not.toHaveBeenCalled()
    await pasar(40_000)
    await vi.waitFor(() => expect(ultimo()).toMatchObject({ problema: 'plazo', encargos: [{ id: 'Tribai/iva.md' }] }))
  })

  it('lo visto se guarda en los datos de fi y se recuerda', async () => {
    conectar()
    llega('encargos-mirar', null)
    await lanzadasSon(1)
    llega('encargo-visto', 'Tribai/iva.md', '20-1000')
    // Contestó sin saber que se acababa de ver.
    lanzadas[0]!.contestar(mirada({ encargos: [encargo(), encargo({ id: 'Tribai/b.md' })] }))
    await vi.waitFor(() => expect(ultimo().encargos.map(({ id }) => id)).toEqual(['Tribai/b.md']))
    const archivo = join(electron.datos, 'encargos-vistos.json')
    await vi.waitFor(async () => expect(JSON.parse(await readFile(archivo, 'utf8'))).toEqual(['Tribai/iva.md 20-1000']))
    soltar()
    conectar()
    llega('encargos-mirar', null)
    await lanzadasSon(2)
    expect(lanzadas[1]!.peticion.vistos).toEqual(['Tribai/iva.md 20-1000'])
  })

  it('copia lo que enseñó, no lo que haya ahora en Drive', async () => {
    conectar()
    llega('encargos-mirar', null)
    await lanzadasSon(1)
    const este = encargo()
    lanzadas[0]!.contestar(mirada({ encargos: [este, encargo({ id: 'Tribai/x.gdoc', estado: 'gdoc', ruta: null })] }))
    await vi.waitFor(() => expect(ultimo().encargos).toHaveLength(2))
    const ruta = await llega('encargo-copiar', este.id, este.huella)
    expect(ruta).toContain(join(electron.datos, '.fi/encargos/'))
    expect(await readFile(ruta as string, 'utf8')).toBe(este.texto)
    // Otro texto que el de la lista, uno que no se abre, uno que no está y un mensaje mal formado.
    expect(await llega('encargo-copiar', este.id, 'f'.repeat(16))).toBeNull()
    expect(await llega('encargo-copiar', 'Tribai/x.gdoc', este.huella)).toBeNull()
    expect(await llega('encargo-copiar', 'Tribai/no.md', este.huella)).toBeNull()
    await expect(llega('encargo-copiar', este.id, '../x')).rejects.toThrow()
  })

  it('un archivo de vistos roto es como si no hubiera ninguno', async () => {
    await writeFile(join(electron.datos, 'encargos-vistos.json'), '{')
    conectar()
    llega('encargos-mirar', null)
    await lanzadasSon(1)
    expect(lanzadas[0]!.peticion.vistos).toEqual([])
  })

  it('al cambiar de carpeta se olvida la anterior, aunque se estuviera mirando', async () => {
    conectar()
    llega('encargos-mirar', null)
    await lanzadasSon(1)
    carpeta = '/otra'
    llega('encargos-mirar', null)
    expect(lanzadas[0]!.matar).toHaveBeenCalled()
    await lanzadasSon(2)
    expect(lanzadas[1]!.peticion.raiz).toBe('/otra')
    lanzadas[1]!.contestar(mirada({ encargos: [encargo()] }))
    await vi.waitFor(() => expect(ultimo().encargos).toHaveLength(1))
    carpeta = null
    llega('encargos-mirar', null)
    expect(ultimo().encargos).toEqual([])
  })

  it('no atiende a otra ventana ni mensajes mal formados', async () => {
    conectar(false)
    llega('encargos-mirar', null)
    llega('encargo-visto', 'Tribai/iva.md', '20-1000')
    soltar()
    conectar()
    llega('encargos-mirar')
    llega('encargo-visto', 'Tribai/iva.md', '../x')
    await pasar(1_000)
    expect(enviar).not.toHaveBeenCalled()
    expect(lanzadas).toHaveLength(0)
  })

  it('de verdad, cada mirada es un proceso que se mata al contestar', async () => {
    const proceso = { once: vi.fn(), postMessage: vi.fn(), kill: vi.fn() }
    electron.fork.mockReturnValue(proceso)
    soltar = conectarEncargos(
      () => true,
      () => carpeta,
      enviar,
    )
    llega('encargos-mirar', null)
    await vi.waitFor(() => expect(proceso.postMessage).toHaveBeenCalled())
    expect(electron.fork.mock.calls[0]![0]).toMatch(/encargos\.js$/)
    const alContestar = proceso.once.mock.calls.find(([evento]) => evento === 'message')![1] as (m: Mirada) => void
    alContestar(mirada({ encargos: [encargo()] }))
    await vi.waitFor(() => expect(ultimo().encargos).toHaveLength(1))
    expect(proceso.kill).toHaveBeenCalled()
  })
})
