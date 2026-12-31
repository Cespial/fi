import { describe, expect, it } from 'vitest'
import { banderasDePermisos } from '../../daemon/src/bucle/agente.js'
import { initializeMessage, parseClientMessage, parseServerMessage, requestMessage } from '../src/messages.js'
import {
  AGENTES_POR_DEFECTO,
  dentroDeHorario,
  esListaDeProyectos,
  fusionarProyectos,
  minutosDeCada,
  modoRutina,
  type AgenteConfig,
} from '../src/proyectos.js'
import type { EntradaBandeja, RutinaVista } from '../src/rutinas.js'

const [CLAUDE, CODEX, GROK, GEMINI] = AGENTES_POR_DEFECTO as [AgenteConfig, AgenteConfig, AgenteConfig, AgenteConfig]
const rutina = { id: 'runner', nombre: 'Runner', agente: 'claude', cada: '30m', encargo: '¿Está frenado?' }
const proyecto = { id: 'gobia', nombre: 'Gobia', carpeta: '~/gobia' }
const leer = (rutinas: unknown, agentes = AGENTES_POR_DEFECTO) => fusionarProyectos([{ ...proyecto, rutinas }], agentes)

describe('definir una rutina', () => {
  it('lo que falta toma su valor por defecto, y cruza el IPC', () => {
    const { proyectos, avisos } = leer([rutina])
    expect(avisos).toEqual([])
    expect(proyectos[0]!.rutinas).toEqual([{ ...rutina, horario: null, maximoDiario: 24, minutos: 5 }])
    expect(esListaDeProyectos(proyectos)).toBe(true)
  })

  it('sin rutinas el proyecto no lleva el campo', () => {
    expect(leer([]).proyectos[0]).not.toHaveProperty('rutinas')
  })

  it.each([
    ['cada', '14m'],
    ['cada', '25h'],
    ['cada', '1.5h'],
    ['cada', 30],
    ['cada', undefined],
    ['horario', '7:00-22:00'],
    ['horario', '08:00-08:00'],
    ['horario', '08:00-24:00'],
    ['maximoDiario', 0],
    ['maximoDiario', 97],
    ['minutos', 31],
    ['encargo', ' '],
    ['encargo', 'x'.repeat(4_001)],
    ['encargo', 'a\u001b[2J'],
  ])('descarta %s = %j con su aviso', (campo, valor) => {
    const { proyectos, avisos } = leer([{ ...rutina, [campo]: valor }])
    expect(proyectos[0]!.rutinas).toBeUndefined()
    expect(avisos).toEqual([expect.stringMatching(new RegExp(`^Gobia, rutina 1: .*«${campo}»`))])
  })

  it('`activa` en el archivo no hace nada: activar es del usuario, en fi', () => {
    expect(leer([{ ...rutina, activa: true }]).proyectos[0]!.rutinas![0]).not.toHaveProperty('activa')
  })

  it('ocho por proyecto y dieciséis en total', () => {
    const muchas = Array.from({ length: 9 }, (_, i) => ({ ...rutina, id: `r${i}` }))
    const { proyectos, avisos } = fusionarProyectos(
      ['a', 'b', 'c'].map((id) => ({ ...proyecto, id, nombre: id, rutinas: muchas })),
      AGENTES_POR_DEFECTO,
    )
    expect(proyectos.map(({ rutinas }) => rutinas?.length)).toEqual([8, 8, undefined])
    expect(avisos).toContain('c, rutinas: solo se usan 16 entre todos los proyectos.')
  })

  it.each([
    ['15m', 15],
    ['24h', 1_440],
    ['1440m', 1_440],
    ['0h', null],
    ['015m', null],
  ])('cada %s', (cada, minutos) => expect(minutosDeCada(cada)).toBe(minutos))

  it('el horario es local, sin el final, y puede pasar por la medianoche', () => {
    const a = (hora: number, minuto = 0) => new Date(2026, 11, 30, hora, minuto)
    expect(dentroDeHorario(null, a(3))).toBe(true)
    expect([6, 7, 21, 22].map((hora) => dentroDeHorario('07:00-22:00', a(hora)))).toEqual([false, true, true, false])
    expect([21, 22, 5, 6].map((hora) => dentroDeHorario('22:00-06:00', a(hora)))).toEqual([false, true, true, false])
  })
})

describe('lo que restringe a cada CLI', () => {
  const argumentos = (agente: AgenteConfig) => {
    const modo = modoRutina(agente)
    if ('motivo' in modo) throw new Error(modo.motivo)
    return modo.argumentos
  }

  it('Claude: solo herramientas de leer, sin comandos, red, MCP, hooks ni ajustes del usuario', () => {
    expect(argumentos(CLAUDE)).toEqual(
      expect.arrayContaining([
        '--restricted',
        '--tools=Read,Grep,Glob',
        '--strict-mcp-config',
        '--disallowedTools=mcp__*',
        '--permission-mode=dontAsk',
        '--permission-prompts=none',
        '--settings={"disableAllHooks":true}',
      ]),
    )
  })

  it('Codex: caja de arena de solo lectura, sin hooks, reglas ni configuración que la abran', () => {
    const linea = argumentos(CODEX).join(' ')
    expect(linea).toContain('exec --sandbox read-only')
    for (const cierre of [
      'features.hooks=false',
      '--ignore-user-config',
      '--ignore-rules',
      'approval_policy="never"',
      'web_search="disabled"',
    ]) {
      expect(linea).toContain(cierre)
    }
  })

  it('Grok no tiene rutinas, y se dice por qué', () => {
    const { proyectos, avisos } = leer([{ ...rutina, agente: 'grok' }])
    expect(proyectos[0]!.rutinas).toBeUndefined()
    expect(avisos).toEqual([
      'Gobia, rutina 1: Grok no tiene rutinas: sus hooks ejecutarían comandos y su caja de arena puede no aplicarse.',
    ])
    expect(modoRutina(GROK)).toHaveProperty('motivo')
  })

  it.each([
    [CLAUDE, 'cca', ['auto']],
    [CLAUDE, '~/bin/claude', []],
    [CODEX, '/opt/codex', []],
  ])('un lanzador propio no se ofrece, y dice qué usar: %#', (agente, comando, argumentos) => {
    expect(modoRutina({ ...agente, comando, argumentos })).toEqual({
      motivo: `fi no puede comprobar que «${comando}» respete los límites; usa un agente con «${agente.comando}»`,
    })
  })

  it.each([CLAUDE, CODEX])('$nombre: las únicas banderas de permisos son las que cierran', (agente) => {
    const lista = argumentos(agente)
    expect(['--permission-mode', '--permission-prompts', '--sandbox']).toEqual(
      expect.arrayContaining(banderasDePermisos(lista)),
    )
    expect(lista.join(' ')).not.toMatch(
      /dangerously|bypass|full-access|workspace-write|yolo|always-approve|acceptEdits/,
    )
  })

  it('sin restricción conocida no se ofrece, y se explica', () => {
    const { proyectos, avisos } = leer([{ ...rutina, agente: 'gemini' }])
    expect(proyectos[0]!.rutinas).toBeUndefined()
    expect(avisos).toEqual(['Gobia, rutina 1: fi no sabe limitar a Gemini a solo leer.'])
    expect(modoRutina({ ...GEMINI, bucle: ['-p'] })).toHaveProperty('motivo')
  })

  it.each([[['--model', 'opus']], [['--model=opus', '--effort', 'high']], [[]]])('admite %j', (lista) => {
    expect(modoRutina({ ...CLAUDE, argumentos: lista })).toHaveProperty('argumentos')
  })

  it.each([
    [['--dangerously-skip-permissions'], '--dangerously-skip-permissions'],
    [['--mcp-config', 'x.json'], '--mcp-config'],
    [['mcp'], 'mcp'],
    [['--model', '--yolo'], '--model'],
    [['--model'], '--model'],
    [['--model', 'opus', 'mcp'], 'mcp'],
    [['-c', 'sandbox_mode="danger-full-access"'], '-c'],
    [['--settings=x.json'], '--settings=x.json'],
  ])('con %j no puede asegurar nada', (lista, ajeno) => {
    expect(modoRutina({ ...CLAUDE, argumentos: lista })).toEqual({
      motivo: `con «${ajeno}», fi no puede asegurar que Claude solo lea`,
    })
  })
})

describe('mensajes de rutinas', () => {
  const huella = 'a'.repeat(64)
  const vista: RutinaVista = {
    proyecto: 'gobia',
    rutina: 'runner',
    nombreProyecto: 'Gobia',
    nombre: 'Runner',
    agente: 'Claude',
    comando: 'claude -p',
    permite: 'leer',
    carpeta: '/x',
    encargo: 'Mira.\nY di.',
    cada: '30m',
    horario: null,
    maximoDiario: 24,
    minutos: 5,
    huella,
    activa: true,
    corriendo: false,
    pausa: null,
    ultima: { cuando: 1, resultado: 'nada' },
    hoy: 1,
  }
  const entrada: EntradaBandeja = {
    id: '0'.repeat(16),
    tipo: 'atencion',
    proyecto: 'gobia',
    rutina: 'runner',
    nombreProyecto: 'Gobia',
    nombre: 'Runner',
    frase: 'Está frenado.',
    cuando: 1,
    registro: '/x/informe.txt',
  }

  it('se ofrece la capability y los mensajes van y vuelven', () => {
    expect(initializeMessage('i', 'a'.repeat(64)).capabilities).toContain('routines')
    const mensaje = { t: 'routines', rutinas: [vista], bandeja: [entrada] }
    expect(parseServerMessage(mensaje)).toEqual(mensaje)
    const ref = { proyecto: 'gobia', rutina: 'runner' }
    for (const comando of [
      { t: 'routine-set', ...ref, huella },
      { t: 'routine-set', ...ref, huella: null },
      { t: 'routine-run', ...ref, huella },
      { t: 'inbox-seen', id: entrada.id },
    ] as const) {
      expect(parseClientMessage(requestMessage('r', comando))).toMatchObject({ command: comando })
    }
  })

  it.each([
    { frase: 'a\nb' },
    { frase: '\u001b[31m' },
    { frase: 'x'.repeat(201) },
    { registro: 'relativo.txt' },
    { registro: '/x\n/y' },
  ])('rechaza una entrada con %j', (cambio) => {
    expect(() => parseServerMessage({ t: 'routines', rutinas: [], bandeja: [{ ...entrada, ...cambio }] })).toThrow()
  })
})
