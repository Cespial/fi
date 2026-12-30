// @vitest-environment jsdom

import type { SessionAttention, SessionInfo } from '@estacion/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Lanzamiento } from '../src/renderer/agentes.js'
import {
  aclararCodex,
  CLAVE_ESPACIO,
  crearGuardado,
  escribirEspacio,
  leerEspacio,
  loQueCorria,
  planDeRestauracion,
  type EspacioGuardado,
  type TerminalEnCurso,
  type TerminalGuardada,
} from '../src/renderer/espacio-guardado.js'
import type { Disposicion } from '../src/renderer/paneles.js'
import type { AgenteConfig } from '../src/shared/config-tipos.js'

const REF = '0b9c1c1e-3c1f-4b7e-9d55-1a2b3c4d5e6f'
const lanzado = (cambios: Partial<AgenteConfig> = {}, modelo: string | null = null): Lanzamiento => ({
  agente: {
    id: 'cca',
    nombre: 'Claude',
    comando: 'cca',
    argumentos: ['auto'],
    flagModelo: '--model',
    modelos: ['opus'],
    integracion: 'claude',
    bucle: null,
    ...cambios,
  },
  modelo,
})
const CODEX = lanzado({ comando: 'codex', argumentos: ['--search'], integracion: 'codex' })
const atencion = (cambios: Partial<SessionAttention> = {}): SessionAttention => ({
  id: 'a'.repeat(16),
  state: 'busy',
  source: 'mark',
  reason: null,
  exitCode: null,
  since: 0,
  seq: 1,
  seen: true,
  agentSession: null,
  ...cambios,
})
const conversacion = (configDir: string | null) =>
  atencion({ state: 'done', source: 'hook', reason: 'turn', agentSession: { ref: REF, configDir } })
const sesion = (command: string | null): SessionInfo => ({
  id: 'a'.repeat(16),
  name: null,
  cwd: '/p',
  title: '',
  liveCwd: '/p',
  command,
  createdAt: 0,
  alive: true,
  exitCode: null,
})
type Caso = Partial<Omit<TerminalEnCurso, 'sesion'>> & { command?: string | null }
const guardada = ({ command = null, ...resto }: Caso) =>
  loQueCorria({ sesion: sesion(command), lanzamiento: null, atencion: null, cerrados: 0, ...resto })
const prefill = (caso: Caso) => guardada(caso).prefill

describe('loQueCorria', () => {
  it('dice qué líneas reanudan un agente: ni procesos, ni bucles, ni otras CLI', () => {
    const reanuda = (caso: Caso) => [guardada(caso).reanuda, guardada(caso).agente]
    expect(reanuda({ lanzamiento: lanzado(), atencion: conversacion(null) })).toEqual([true, 'cca'])
    expect(reanuda({ atencion: conversacion('/c') })).toEqual([true, null])
    expect(reanuda({ lanzamiento: lanzado(), atencion: atencion() })).toEqual([true, 'cca'])
    expect(reanuda({ lanzamiento: CODEX })).toEqual([true, 'cca'])
    expect(reanuda({ lanzamiento: lanzado({ id: 'gemini', integracion: 'ninguna' }) })).toEqual([false, 'gemini'])
    // Aunque su línea sea igual que la que reanudaría a uno.
    expect(reanuda({ command: 'claude --continue', atencion: atencion() })).toEqual([false, null])
    expect(reanuda({ command: '"$FI_BUCLE" gobia/verde' })).toEqual([false, null])
    expect(reanuda({ lanzamiento: lanzado(), atencion: atencion({ state: 'idle' }) })).toEqual([false, null])
  })

  it('recuerda con qué se creó, salvo que después se abriera otro agente en ella', () => {
    const origen = (caso: Caso) => guardada(caso).origen
    expect(origen({})).toBeNull()
    expect(origen({ command: 'pnpm dev', cerrados: 2 })).toEqual({ cwd: '/p', command: 'pnpm dev' })
    expect(origen({ command: '"$FI_BUCLE" gobia/verde' })?.command).toBe('"$FI_BUCLE" gobia/verde')
    expect(origen({ command: 'cca auto', lanzamiento: lanzado() })?.command).toBe('cca auto')
    expect(origen({ command: 'pnpm dev', lanzamiento: lanzado() })).toBeNull()
  })

  it('un shell, un bucle o un comando ya terminado no dejan nada escrito', () => {
    expect(prefill({})).toBeNull()
    expect(prefill({ command: 'fi-bucle gobia/verde', atencion: atencion() })).toBeNull()
    expect(prefill({ command: '"$FI_BUCLE" gobia/verde', atencion: atencion() })).toBeNull()
    expect(prefill({ command: 'pnpm dev', atencion: atencion({ state: 'idle' }) })).toBeNull()
    expect(prefill({ command: 'pnpm dev', atencion: atencion({ state: 'done' }) })).toBeNull()
    // Sin estados (daemon anterior), lo dicen los comandos cerrados.
    expect(prefill({ command: 'pnpm dev', cerrados: 1 })).toBeNull()
  })

  it('reanuda la conversación de Claude en la carpeta de su cuenta, bien citada', () => {
    const de = (configDir: string) => prefill({ lanzamiento: lanzado(), atencion: conversacion(configDir) })
    expect(de('/c/.claude-2')).toBe(`CLAUDE_CONFIG_DIR=/c/.claude-2 claude --resume ${REF}`)
    expect(de("/c/mi cuenta's")).toBe(`CLAUDE_CONFIG_DIR='/c/mi cuenta'\\''s' claude --resume ${REF}`)
    expect(de('/c/$(id)')).toBe(`CLAUDE_CONFIG_DIR='/c/$(id)' claude --resume ${REF}`)
  })

  it('sin carpeta de cuenta reanuda con el agente que lanzó fi, o con claude', () => {
    const estado = { atencion: conversacion(null) }
    expect(prefill({ ...estado, lanzamiento: lanzado() })).toBe(`cca auto --resume ${REF}`)
    expect(prefill(estado)).toBe(`claude --resume ${REF}`)
    // Uno remoto lo sigue siendo, también con la carpeta de otra cuenta.
    const lanzamiento = lanzado({ remoto: true })
    expect(prefill({ ...estado, lanzamiento })).toBe(`cca auto --remote-control --resume ${REF}`)
    expect(prefill({ atencion: conversacion('/c'), lanzamiento })).toBe(
      `CLAUDE_CONFIG_DIR=/c claude --remote-control --resume ${REF}`,
    )
  })

  it('sin conversación conocida continúa la última de cada CLI', () => {
    const estado = { atencion: atencion() }
    expect(prefill({ ...estado, lanzamiento: lanzado({}, 'opus') })).toBe('cca auto --continue')
    expect(prefill({ ...estado, lanzamiento: CODEX })).toBe('codex --search resume --last')
  })

  it('otro agente o un proceso en curso conservan su línea', () => {
    const gemini = lanzado({ comando: 'gemini', argumentos: [], integracion: 'ninguna' }, 'opus')
    expect(prefill({ lanzamiento: gemini, cerrados: 3 })).toBe('gemini --model opus')
    // Grok lista las conversaciones de la carpeta al abrir; `--continue` llevaría dos terminales a la misma.
    const grok = lanzado({ comando: 'grok', argumentos: [], integracion: 'grok' })
    expect(guardada({ lanzamiento: grok })).toMatchObject({ prefill: 'grok', reanuda: false })
    expect(prefill({ command: 'pnpm dev', atencion: atencion() })).toBe('pnpm dev')
  })

  it('nunca lleva un salto de línea ni pasa del límite del protocolo', () => {
    expect(prefill({ atencion: conversacion('/c/a\nrm -rf x') })).toBeNull()
    expect(prefill({ command: 'a\u2028b' })).toBeNull()
    expect(prefill({ command: 'a'.repeat(4_097) })).toBeNull()
  })
})

const terminal = (id: string, cambios: Partial<TerminalGuardada> = {}): TerminalGuardada => ({
  id,
  carpeta: `/${id}`,
  nombre: null,
  prefill: null,
  reanuda: false,
  agente: null,
  origen: null,
  ...cambios,
})
const disposicion = (...sesiones: string[]): Disposicion => ({
  raiz: sesiones.length === 0 ? null : { tipo: 'hoja', id: 'h', sesion: sesiones.join('+') },
  foco: 'h',
})

describe('crearGuardado', () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000 }))
  afterEach(() => vi.useRealTimers())

  const [a, b, c] = [terminal('a'), terminal('b'), terminal('c')]
  function montar() {
    const escribir = vi.fn<(e: EspacioGuardado) => void>()
    const guardado = crearGuardado(escribir)
    guardado.actualizar([a, b, c], disposicion('a', 'b'))
    vi.advanceTimersByTime(500)
    const ultimo = () => escribir.mock.lastCall![0]
    return { escribir, guardado, ultimo, ids: () => ultimo().terminales.map(({ id }) => id) }
  }

  it('agrupa los cambios de medio segundo en una escritura', () => {
    const { escribir, guardado, ultimo } = montar()
    expect(ultimo()).toEqual({ v: 1, guardado: 1_500, terminales: [a, b, c], disposicion: disposicion('a', 'b') })
    guardado.actualizar([a, b], disposicion('a'))
    guardado.actualizar([c, a, b], disposicion('c'))
    vi.advanceTimersByTime(499)
    expect(escribir).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(escribir).toHaveBeenCalledTimes(2)
    expect(ultimo()).toMatchObject({ terminales: [c, a, b], disposicion: disposicion('c') })
  })

  it('una baja espera 10 s en su sitio y con la disposición de antes', () => {
    const { guardado, ultimo, ids } = montar()
    guardado.actualizar([a, c], disposicion('a'))
    vi.advanceTimersByTime(9_999)
    expect(ids()).toEqual(['a', 'b', 'c'])
    expect(ultimo().disposicion).toEqual(disposicion('a', 'b'))
    vi.advanceTimersByTime(501)
    expect(ids()).toEqual(['a', 'c'])
    expect(ultimo().disposicion).toEqual(disposicion('a'))
  })

  it('las bajas seguidas no reinician la espera y la que vuelve no se pierde', () => {
    const { guardado, ids } = montar()
    guardado.actualizar([b, c], disposicion())
    vi.advanceTimersByTime(6_000)
    guardado.actualizar([c], disposicion())
    vi.advanceTimersByTime(1_000)
    expect(ids()).toEqual(['a', 'b', 'c'])
    guardado.actualizar([b, c], disposicion())
    vi.advanceTimersByTime(20_000)
    expect(ids()).toEqual(['b', 'c'])
  })

  it('al congelar escribe ya lo pendiente y ninguna baja se aplica', () => {
    const { escribir, guardado, ids } = montar()
    guardado.actualizar([a, c], disposicion('a'))
    guardado.congelar()
    expect(escribir).toHaveBeenCalledTimes(2)
    guardado.actualizar([], disposicion())
    vi.advanceTimersByTime(60_000)
    expect(ids()).toEqual(['a', 'b', 'c'])
  })

  it('cerrar una terminal desde fi la retira al instante, aunque el daemon aún la liste', () => {
    const { guardado, ids } = montar()
    guardado.cerrar('b')
    guardado.actualizar([a, b, c], disposicion('a', 'b'))
    vi.advanceTimersByTime(500)
    expect(ids()).toEqual(['a', 'c'])
    guardado.actualizar([a, c], disposicion('a'))
    guardado.cerrar('a')
    guardado.cerrar('c')
    vi.advanceTimersByTime(500)
    expect(ids()).toEqual([])
  })

  it('una primera lista vacía no pisa lo guardado la vez anterior', () => {
    const escribir = vi.fn()
    const guardado = crearGuardado(escribir)
    guardado.actualizar([], disposicion())
    guardado.congelar()
    vi.advanceTimersByTime(60_000)
    expect(escribir).not.toHaveBeenCalled()
  })
})

describe('planDeRestauracion', () => {
  const DIA = 86_400_000
  const espacio = (cambios: object = {}) => ({
    v: 1,
    guardado: 0,
    terminales: [terminal('a')],
    disposicion: 'tal cual',
    ...cambios,
  })

  it('devuelve lo guardado hasta los 14 días, con la disposición sin validar', () => {
    expect(planDeRestauracion(espacio(), 14 * DIA)).toEqual({ ...espacio(), omitidas: 0 })
    expect(planDeRestauracion(espacio(), 14 * DIA + 1)).toBeNull()
  })

  it.each([
    null,
    'texto',
    [],
    espacio({ v: 2 }),
    espacio({ guardado: null }),
    espacio({ terminales: {} }),
    espacio({ terminales: [] }),
  ])('ignora lo que no reconoce: %j', (leido) => {
    expect(planDeRestauracion(leido, 0)).toBeNull()
  })

  it('descarta solo las terminales inválidas, y nunca deja pasar un prefill con salto de línea', () => {
    const buena = terminal('a', { prefill: 'cca auto --continue', nombre: 'mía' })
    const malas = [
      null,
      { ...buena, id: 7 },
      { ...buena, carpeta: 'relativa' },
      { ...buena, nombre: 3 },
      { ...buena, prefill: 'rm -rf x\n' },
      { ...buena, prefill: '' },
    ]
    expect(planDeRestauracion(espacio({ terminales: [...malas, buena] }), 0)?.terminales).toEqual([buena])
  })

  it('acepta lo que guardó una versión sin origen, y descarta un origen que no reconoce', () => {
    const vieja = { id: 'a', carpeta: '/a', nombre: null, prefill: 'pnpm dev' }
    const plan = planDeRestauracion(espacio({ terminales: [vieja, { ...vieja, origen: { cwd: 3 }, agente: 1 }] }), 0)
    const esperada = terminal('a', { prefill: 'pnpm dev' })
    expect(plan?.terminales).toEqual([esperada, esperada])
  })

  it('se queda con las 16 primeras y dice cuántas omitió', () => {
    const terminales = Array.from({ length: 18 }, (_, i) => terminal(`t${i}`))
    const plan = planDeRestauracion(espacio({ terminales }), 0)
    expect(plan?.terminales).toEqual(terminales.slice(0, 16))
    expect(plan?.omitidas).toBe(2)
  })
})

describe('localStorage', () => {
  // La versión de Node que corre las pruebas puede no traer uno utilizable.
  beforeEach(() => {
    const datos = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (clave: string) => datos.get(clave) ?? null,
      setItem: (clave: string, valor: string) => void datos.set(clave, valor),
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('ida y vuelta; vacío, corrupto o lleno no lanzan', () => {
    expect(leerEspacio()).toBeNull()
    const guardado: EspacioGuardado = { v: 1, guardado: 5, terminales: [terminal('a')], disposicion: disposicion('a') }
    escribirEspacio(guardado)
    expect(leerEspacio()).toEqual(guardado)
    localStorage.setItem(CLAVE_ESPACIO, '{roto')
    expect(leerEspacio()).toBeNull()
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('lleno')
    })
    expect(() => escribirEspacio(guardado)).not.toThrow()
  })
})

describe('aclararCodex', () => {
  const guardada = (id: string, carpeta: string, prefill: string | null, reanuda = true): TerminalGuardada => ({
    id,
    carpeta,
    nombre: null,
    prefill,
    reanuda,
    agente: reanuda ? 'codex' : null,
    origen: null,
  })
  const lineas = (...terminales: TerminalGuardada[]) =>
    aclararCodex(terminales).map(({ prefill, reanuda }) => [prefill, reanuda])

  it('con dos en la misma carpeta escribe el selector: la última conversación solo es de una', () => {
    expect(
      lineas(
        guardada('a', '/p', 'codex --search resume --last'),
        guardada('b', '/p', 'codex resume --last'),
        guardada('c', '/q', 'codex resume --last'),
        guardada('d', '/p', 'claude --continue'),
        guardada('e', '/p', null, false),
      ),
    ).toEqual([
      ['codex --search resume', false],
      ['codex resume', false],
      ['codex resume --last', true],
      ['claude --continue', true],
      [null, false],
    ])
  })

  it('conserva el agente: al reiniciar otra vez se sabe qué era', () => {
    const dos = [guardada('a', '/p', 'codex resume --last'), guardada('b', '/p', 'codex resume --last')]
    expect(aclararCodex(dos)).toMatchObject([{ agente: 'codex' }, { agente: 'codex' }])
  })
})
