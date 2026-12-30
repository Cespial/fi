import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { fusionarEjecutables } from '@estacion/protocol/proyectos'
import { arranqueDeProceso, cabeArranque } from '../src/renderer/arranque.js'
import type { AgenteConfig, ProcesoConfig, ProyectoConfig } from '../src/shared/config-tipos.js'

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
const CLAUDE: ProcesoConfig = { id: 'agente', nombre: 'Claude', comando: null, agente: 'cca', soloLectura: false }
const DEV: ProcesoConfig = { ...CLAUDE, id: 'dev', comando: 'pnpm dev', agente: null }
const GOBIA: ProyectoConfig = { id: 'gobia', nombre: 'La Gobia', carpeta: '~/dev/gobia/', procesos: [], bucles: [] }

const componer = (
  global: string | null,
  arranque?: string | false,
  {
    agente = {},
    proceso = CLAUDE,
    carpeta = GOBIA.carpeta,
  }: Partial<Record<'agente', Partial<AgenteConfig>>> & {
    proceso?: ProcesoConfig
    carpeta?: string
  } = {},
) => arranqueDeProceso(global, { ...GOBIA, carpeta, arranque }, proceso, [{ ...CCA, ...agente }], '/Users/x')

describe('arranqueDeProceso', () => {
  it('une el global y el del proyecto con una línea en blanco; `false` lo apaga', () => {
    expect(componer(null)).toBeNull()
    expect(componer('Lee.')).toBe('Lee.')
    expect(componer(null, 'Mira.')).toBe('Mira.')
    expect(componer('Lee.', 'Mira.')).toBe('Lee.\n\nMira.')
    expect(componer('Lee.', false)).toBeNull()
  })

  it('sustituye el id y la carpeta, sin releer lo sustituido', () => {
    expect(componer('{proyecto}.md en {carpeta}, {otro}', '{proyecto}-duet')).toBe(
      'gobia.md en /Users/x/dev/gobia, {otro}\n\ngobia-duet',
    )
    expect(componer('{carpeta}', undefined, { carpeta: "/a/{proyecto}/$&$'" })).toBe("/a/{proyecto}/$&$'")
  })

  it('solo para agentes integrados que empiezan de cero', () => {
    expect(componer('Lee.', undefined, { proceso: DEV })).toBeNull()
    expect(componer('Lee.', undefined, { proceso: { ...CLAUDE, agente: 'ya-no-esta' } })).toBeNull()
    expect(componer('Lee.', undefined, { agente: { integracion: 'ninguna' } })).toBeNull()
    for (const argumento of ['--resume', '--resume=x', '-r', '--continue', '-c']) {
      expect(componer('Lee.', undefined, { agente: { argumentos: ['auto', argumento] } })).toBeNull()
    }
    const codex = (...argumentos: string[]) =>
      componer('Lee.', undefined, { agente: { integracion: 'codex', argumentos } })
    expect(codex('resume', '--last')).toBeNull()
    expect(codex('-c', 'a=b')).toBe('Lee.')
  })

  it('el límite es en bytes', () => {
    expect(cabeArranque('é'.repeat(2_048))).toBe(true)
    expect(cabeArranque(`${'é'.repeat(2_048)}a`)).toBe(false)
  })
})

it('la configuración de ejemplo es válida y todos sus encargos caben', () => {
  const texto = readFileSync(new URL('../../../ejemplos/config.json', import.meta.url), 'utf8')
  const { agentes, proyectos, arranque, avisos } = fusionarEjecutables(JSON.parse(texto))
  expect(avisos).toEqual([])
  for (const proyecto of proyectos) {
    for (const proceso of proyecto.procesos.filter(({ agente }) => agente !== null)) {
      const encargo = arranqueDeProceso(arranque, proyecto, proceso, agentes, '/Users/un-nombre-largo')
      expect(encargo).toContain(`${proyecto.id}.md`)
      expect(cabeArranque(encargo!)).toBe(true)
    }
  }
})
