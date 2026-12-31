import { expect, test } from 'vitest'
import {
  agentesDeIntentos,
  AGENTES_POR_DEFECTO,
  fusionarProyectos,
  parseClientMessage,
  parseServerMessage,
  requestMessage,
  textoDeEncargoSchema,
  verificacionDeIntentos,
  type AgenteConfig,
  type EncargoVista,
} from '../src/index.js'

const ID = '0123456789abcdef'
const COMMIT = 'a'.repeat(40)
const encargo: EncargoVista = {
  id: ID,
  proyecto: 'web',
  nombreProyecto: 'Sitio web',
  carpeta: '/repo',
  base: COMMIT,
  titulo: 'Arregla la suma',
  cuando: 1,
  vueltas: 5,
  listo: null,
  visto: false,
  intentos: [
    {
      id: ID,
      agente: { id: 'claude', nombre: 'Claude' },
      rama: 'fi/2026-12-30-arregla-la-suma-claude',
      repo: null,
      estado: 'corriendo',
      sesion: ID,
      vuelta: 2,
      fin: null,
      ms: 0,
      commit: null,
      archivos: 0,
      binarios: 0,
      mas: 0,
      menos: 0,
      ignorados: 0,
      verificado: false,
      tocoPruebas: false,
      tocoDependencias: false,
      aparte: 0,
      marca: null,
      unido: false,
      nota: null,
    },
  ],
}

test('los intentos viajan enteros, y el encargo admite saltos de línea pero no controles', () => {
  expect(parseServerMessage({ t: 'attempts', encargos: [encargo] })).toEqual({ t: 'attempts', encargos: [encargo] })
  expect(() => parseServerMessage({ t: 'attempts', encargos: [{ ...encargo, titulo: 'a\u001b[2J' }] })).toThrow()
  const [intento] = encargo.intentos
  const conRama = { ...encargo, intentos: [{ ...intento!, rama: 'fi/x;rm -rf ~' }] }
  expect(() => parseServerMessage({ t: 'attempts', encargos: [conRama] })).toThrow()
  const empezar = {
    t: 'attempt-start' as const,
    proyecto: 'web',
    huella: 'b'.repeat(64),
    agentes: ['claude', 'codex'],
    encargo: 'Una línea\ny otra',
  }
  expect(parseClientMessage(requestMessage('r', empezar))).toMatchObject({ command: empezar })
  expect(() => parseClientMessage(requestMessage('r', { ...empezar, agentes: [] }))).toThrow()
  for (const malo of ['', ' \n ', 'a\rb', 'x'.repeat(8_001)]) {
    expect(textoDeEncargoSchema.safeParse(malo).success).toBe(false)
  }
})

test('se intenta con los agentes del proyecto que corren solos: Claude, Codex, y otro solo si se dijo cómo', () => {
  const propio: AgenteConfig = { ...AGENTES_POR_DEFECTO[3]!, id: 'propio', nombre: 'Propio', bucle: ['-p'] }
  const agentes = [...AGENTES_POR_DEFECTO, propio]
  const procesos = ['grok', 'gemini', 'propio', 'codex'].map((id) => ({ id, nombre: id, agente: id }))
  const bucles = [{ id: 'b', nombre: 'B', agente: 'claude', encargo: 'x', verificar: 'npm test', vueltas: 3 }]
  const { proyectos, avisos } = fusionarProyectos([{ id: 'p', nombre: 'P', carpeta: '~', procesos, bucles }], agentes)
  expect(avisos).toEqual([])
  expect(agentesDeIntentos(proyectos[0]!, agentes).map(({ id }) => id)).toEqual(['claude', 'codex', 'propio'])
  // Sin `verificar` propio, lo de su primer bucle.
  expect(verificacionDeIntentos(proyectos[0]!)).toMatchObject({ verificar: 'npm test', vueltas: 3 })
})

test('`verificar` y `preparar` del proyecto: el que no vale se avisa y no se lleva el proyecto', () => {
  const base = { id: 'p', nombre: 'P', carpeta: '~' }
  const leer = (extra: object) => fusionarProyectos([{ ...base, ...extra }], AGENTES_POR_DEFECTO)
  const bien = leer({ verificar: 'npm test', preparar: 'npm ci' })
  expect(bien.proyectos).toMatchObject([{ verificar: 'npm test', preparar: 'npm ci' }])
  expect(verificacionDeIntentos(bien.proyectos[0]!)).toMatchObject({ verificar: 'npm test', vueltas: 5 })
  const mal = leer({ verificar: 'a\nb', preparar: null })
  expect(mal.avisos).toEqual(['P, «verificar» no es válido.'])
  expect(verificacionDeIntentos(mal.proyectos[0]!)).toMatchObject({ verificar: null, vueltas: 1 })
})
