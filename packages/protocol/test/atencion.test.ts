import { describe, expect, it } from 'vitest'
import {
  initializeMessage,
  lineaDeSenal,
  parseClientMessage,
  parseServerMessage,
  requestMessage,
  sessionAttentionSchema,
  type ClientCommand,
  type SessionAttention,
} from '../src/index.js'

const ID = '0123456789abcdef'
const estado: SessionAttention = {
  id: ID,
  state: 'needs-you',
  source: 'hook',
  reason: 'permission',
  exitCode: null,
  since: 1_767_000_000_000,
  seq: 3,
  seen: false,
  agentSession: { ref: '3f2b8c1e-5d4a-4b6f-9c7d-1a2b3c4d5e6f', configDir: '/Users/x/.claude-2' },
}

describe('session-attention', () => {
  it('acepta el estado completo y el mínimo', () => {
    expect(sessionAttentionSchema.parse(estado)).toEqual(estado)
    const minimo = { ...estado, state: 'unknown', source: 'none', reason: null, since: 0, seq: 0, agentSession: null }
    expect(sessionAttentionSchema.parse(minimo)).toEqual(minimo)
    expect(sessionAttentionSchema.parse({ ...estado, source: 'sequence', reason: 'auth' }).reason).toBe('auth')
  })

  it.each([
    ['id ajeno al formato', { id: '../socket' }],
    ['estado desconocido', { state: 'thinking' }],
    ['origen desconocido', { source: 'screen' }],
    ['motivo desconocido', { reason: 'texto del proceso' }],
    ['código fuera de rango', { exitCode: 256 }],
    ['secuencia negativa', { seq: -1 }],
    ['campo de más', { title: 'texto del proceso' }],
    ['referencia que no es uuid', { agentSession: { ref: '--flag', configDir: null } }],
    ['campo de más en la sesión del agente', { agentSession: { ...estado.agentSession, prompt: 'x' } }],
  ])('rechaza %s', (_caso, cambios) => {
    expect(sessionAttentionSchema.safeParse({ ...estado, ...cambios }).success).toBe(false)
  })

  it('viaja como una lista completa de hasta 512 estados', () => {
    const mensaje = { t: 'session-attention', states: [estado] }
    expect(parseServerMessage(mensaje)).toEqual(mensaje)
    expect(parseServerMessage({ ...mensaje, states: [] })).toEqual({ ...mensaje, states: [] })
    expect(() => parseServerMessage({ ...mensaje, states: Array(513).fill(estado) })).toThrow()
    expect(() => parseServerMessage({ ...mensaje, extra: 1 })).toThrow()
  })

  it('la app la ofrece y `sessions` sigue rechazando campos de más', () => {
    expect(initializeMessage('init', '12'.repeat(32)).capabilities).toContain('session-attention')
    const session = {
      id: ID,
      name: null,
      cwd: '/repo',
      title: '',
      liveCwd: '/repo',
      command: null,
      createdAt: 1,
      alive: true,
      exitCode: null,
    }
    expect(parseServerMessage({ t: 'sessions', sessions: [session] })).toMatchObject({ t: 'sessions' })
    expect(() => parseServerMessage({ t: 'sessions', sessions: [{ ...session, attention: estado }] })).toThrow()
  })
})

describe('attention-seen', () => {
  it('lleva el id y la secuencia vista, y nada más', () => {
    const mensaje = requestMessage('r', { t: 'attention-seen', id: ID, seq: 3 })
    expect(parseClientMessage(mensaje)).toEqual(mensaje)
    expect(() => parseClientMessage({ ...mensaje, command: { ...mensaje.command, seq: 1.5 } })).toThrow()
    expect(() => parseClientMessage({ ...mensaje, command: { ...mensaje.command, state: 'idle' } })).toThrow()
  })
})

describe('create con prefill', () => {
  const crear = (cambios: Record<string, unknown>) => {
    const command = { t: 'create', cwd: '/repo', command: null, cols: 80, rows: 24, ...cambios } as ClientCommand
    return parseClientMessage(requestMessage('r', command))
  }

  it('es opcional: la forma anterior sigue siendo válida', () => {
    expect(crear({})).toMatchObject({ command: { command: null } })
    expect(crear({ command: 'claude' })).toMatchObject({ command: { command: 'claude' } })
  })

  it('acepta una línea de hasta 4096 caracteres', () => {
    expect(crear({ prefill: 'claude --continue' })).toMatchObject({ command: { prefill: 'claude --continue' } })
    expect(crear({ prefill: 'x'.repeat(4_096) })).toBeDefined()
  })

  it.each([
    ['vacío', ''],
    ['largo', 'x'.repeat(4_097)],
    ['con salto de línea', 'a\nb'],
    ['con retorno de carro', 'a\r'],
    ['con escape', '\u001b[201~'],
    ['con separador de línea Unicode', 'a\u2028b'],
    ['con separador de párrafo Unicode', 'a\u2029b'],
  ])('rechaza un prefill %s', (_caso, prefill) => {
    expect(() => crear({ prefill })).toThrow()
  })

  it('no admite command y prefill juntos', () => {
    expect(() => crear({ command: 'claude', prefill: 'ls' })).toThrow(/prefill/)
  })
})

describe('create con arranque', () => {
  const crear = (cambios: Record<string, unknown>) => {
    const command = { t: 'create', cwd: '/repo', command: 'cca auto', cols: 80, rows: 24, ...cambios } as ClientCommand
    return parseClientMessage(requestMessage('r', command))
  }

  it('admite saltos y tabuladores, y se mide en bytes', () => {
    expect(crear({ arranque: 'Lee:\n\t«a»' })).toMatchObject({ command: { arranque: 'Lee:\n\t«a»' } })
    expect(crear({ arranque: 'x'.repeat(4_096) })).toBeDefined()
    expect(crear({ arranque: 'é'.repeat(2_048) })).toBeDefined()
    expect(() => crear({ arranque: 'é'.repeat(2_049) })).toThrow()
  })

  it.each([
    ['vacío', { arranque: '' }],
    ['largo', { arranque: 'x'.repeat(4_097) }],
    ['con retorno de carro', { arranque: 'a\r' }],
    ['con escape', { arranque: '\u001b[201~' }],
    ['con nulo', { arranque: 'a\0b' }],
    ['sin comando', { command: null, arranque: 'a' }],
  ])('rechaza uno %s', (_caso, cambios) => {
    expect(() => crear(cambios)).toThrow()
  })
})

describe('lineaDeSenal', () => {
  it('escribe la línea v1 sin sesión de agente', () => {
    expect(lineaDeSenal(ID, 'ab'.repeat(16), 'bucle-ok')).toBe(`1 ${ID} ${'ab'.repeat(16)} bucle-ok - -\n`)
  })
})
