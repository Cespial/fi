import type { SessionAttention, SessionInfo } from '@estacion/protocol'
import { describe, expect, it } from 'vitest'
import {
  bucleTerminado,
  comandoTerminado,
  lineaDeBucle,
  lineaDeProceso,
  nombreDeProceso,
  procesoDeSesion,
  sesionDeBucle,
  sesionDeProceso,
  textoVisible,
} from '../src/renderer/proyectos.js'
import { atencion } from './helpers/atencion.js'
import type { AgenteConfig, BucleConfig, ProcesoConfig, ProyectoConfig } from '../src/shared/config-tipos.js'

const HOME = '/Users/x'
const CCA: AgenteConfig = {
  id: 'cca',
  nombre: 'Claude',
  comando: 'cca',
  argumentos: ['auto'],
  flagModelo: '--model',
  modelos: [],
  integracion: 'claude',
  bucle: null,
}
const AGENTE: ProcesoConfig = { id: 'agente', nombre: 'Claude', comando: null, agente: 'cca', soloLectura: false }
const DEV: ProcesoConfig = { id: 'dev', nombre: 'dev', comando: 'pnpm dev', agente: null, soloLectura: false }
const VERDE: BucleConfig = {
  id: 'verde',
  nombre: 'Verde',
  agente: 'cca',
  encargo: 'x',
  verificar: 'pnpm test',
  vueltas: 5,
  minutosAgente: 45,
  minutosVerificar: 15,
}
const proyecto = (id: string, carpeta: string): ProyectoConfig => ({
  id,
  nombre: id,
  carpeta,
  procesos: [AGENTE, DEV],
  bucles: [VERDE],
})
const GOBIA = proyecto('gobia', '~/dev/gobia/')
const sesion = (cambios: Partial<SessionInfo> = {}): SessionInfo => ({
  id: 'a'.repeat(16),
  name: null,
  cwd: '/Users/x/dev/gobia',
  title: '',
  liveCwd: '/otra',
  command: 'pnpm dev',
  createdAt: 0,
  alive: true,
  exitCode: null,
  ...cambios,
})
/** La que fi escribía antes de que la integración la añadiera la terminal. */
const ANTERIOR = 'cca auto --settings "$FI_CLAUDE_SETTINGS"'

describe('lineaDeProceso', () => {
  it('es el comando tal cual, o la línea corta del agente', () => {
    expect(lineaDeProceso(DEV, [CCA])).toBe('pnpm dev')
    expect(lineaDeProceso(AGENTE, [CCA])).toBe('cca auto')
    expect(lineaDeProceso(AGENTE, [])).toBeNull()
  })
})

describe('identidad de un proceso', () => {
  const corriendo = () => false

  it('es la sesión viva con la carpeta de creación y la línea exactas', () => {
    const buena = sesion({ id: 'b'.repeat(16) })
    const sesiones = [
      sesion({ alive: false }),
      sesion({ cwd: '/otra', liveCwd: '/Users/x/dev/gobia' }),
      sesion({ command: 'pnpm dev ' }),
      sesion({ command: null }),
      buena,
      sesion({ id: 'c'.repeat(16) }),
    ]
    expect(sesionDeProceso(GOBIA, DEV, sesiones, HOME, [CCA], corriendo)?.sesion).toBe(buena)
    expect(sesionDeProceso(GOBIA, AGENTE, sesiones, HOME, [CCA], corriendo)).toBeNull()
  })

  it('prefiere la que sigue corriendo; si todas terminaron, la más reciente', () => {
    const [a, b, c] = ['a', 'b', 'c'].map((letra, createdAt) => sesion({ id: letra.repeat(16), createdAt }))
    const con = (...terminadas: Array<SessionInfo | undefined>) =>
      sesionDeProceso(GOBIA, DEV, [a!, c!, b!], HOME, [CCA], (s) => terminadas.includes(s))
    expect(con(a, c)).toEqual({ sesion: b, terminada: false })
    expect(con(a, b, c)).toEqual({ sesion: c, terminada: true })
  })

  it('reconoce al agente por su línea corta y por la anterior, y a ninguno si ya no está configurado', () => {
    for (const command of ['cca auto', ANTERIOR]) {
      const s = sesion({ command })
      expect(sesionDeProceso(GOBIA, AGENTE, [s], HOME, [CCA], corriendo)?.sesion).toBe(s)
      expect(procesoDeSesion(s, [GOBIA], HOME, [CCA])).toEqual({ proyecto: GOBIA, proceso: AGENTE })
    }
    // Un shell a secas (`command: null`) no es el proceso de un agente que falta.
    expect(sesionDeProceso(GOBIA, AGENTE, [sesion({ command: null })], HOME, [], corriendo)).toBeNull()
  })

  it('da nombre a la terminal, viva o muerta', () => {
    const otro = proyecto('otro', '/otro')
    expect(nombreDeProceso(sesion({ alive: false }), [otro, GOBIA], HOME, [CCA])).toBe('gobia · dev')
    expect(nombreDeProceso(sesion({ command: null }), [otro, GOBIA], HOME, [CCA])).toBeNull()
  })
})

describe('bucles', () => {
  it.each(['fi-bucle gobia/verde', '"$FI_BUCLE" gobia/verde'])('se reconocen por carpeta y línea: %s', (command) => {
    expect(lineaDeBucle(GOBIA, VERDE)).toBe('fi-bucle gobia/verde')
    const viva = sesion({ command })
    const buscar = (...sesiones: SessionInfo[]) => sesionDeBucle(GOBIA, VERDE, sesiones, HOME, () => false)
    expect(buscar(sesion({ command, alive: false }), viva)?.sesion).toBe(viva)
    expect(buscar(sesion({ command, cwd: '/otra' }))).toBeNull()
  })

  it('dan nombre a su terminal', () => {
    const s = sesion({ command: 'fi-bucle gobia/verde' })
    expect(nombreDeProceso(s, [proyecto('gobia', '/otra'), GOBIA], HOME, [CCA])).toBe('gobia · bucle Verde')
    expect(nombreDeProceso({ ...s, command: 'fi-bucle gobia/otro' }, [GOBIA], HOME, [CCA])).toBeNull()
  })

  it('acaban con su propia señal, que no viene del shell', () => {
    expect(bucleTerminado(atencion({ state: 'done', source: 'hook', reason: 'loop-ok' }))).toBe(true)
    expect(bucleTerminado(atencion({ state: 'idle', source: 'hook' }))).toBe(true)
    expect(bucleTerminado(atencion({ state: 'busy', source: 'mark' }))).toBe(false)
    expect(bucleTerminado(null)).toBe(false)
  })
})

describe('comandoTerminado', () => {
  const con = (state: SessionAttention['state'], source: SessionAttention['source']) =>
    comandoTerminado({
      id: 'a'.repeat(16),
      state,
      source,
      reason: null,
      exitCode: null,
      since: 0,
      seq: 1,
      seen: true,
      agentSession: null,
    })

  it('solo lo dicen las marcas del shell: un turno terminado no es un proceso terminado', () => {
    expect([con('idle', 'mark'), con('done', 'mark')]).toEqual([true, true])
    expect([con('busy', 'mark'), con('done', 'hook'), con('idle', 'hook'), con('unknown', 'none')]).toEqual([
      false,
      false,
      false,
      false,
    ])
    expect(comandoTerminado(null)).toBe(false)
  })
})

describe('textoVisible', () => {
  it('deja una línea sin controles ni bidireccionales y recorta sin partir emojis', () => {
    expect(textoVisible(' a\n\tb\u202e\u0007c ', 10)).toBe('a bc')
    expect(textoVisible('😀😀😀', 2)).toBe('😀😀…')
  })
})
