import type { ChatInfo, SessionAttention, SessionInfo } from '@estacion/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { EstadoBloques } from '../src/renderer/bloques-store.js'
import { segmentosDeEstado, type ContextoEstado } from '../src/renderer/estado-segmentos.js'
import { AGENTES_POR_DEFECTO } from '../src/shared/config-tipos.js'
import { atencion } from './helpers/atencion.js'

const CLAUDE = AGENTES_POR_DEFECTO[0]!

function session(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 'bbbbbbbbbbbbbbbb',
    name: null,
    cwd: '/Users/test/inicio',
    title: 'zsh',
    liveCwd: '/Users/test/proyecto',
    command: null,
    createdAt: 1,
    alive: true,
    exitCode: null,
    ...overrides,
  }
}

function chat(overrides: Partial<ChatInfo> = {}): ChatInfo {
  return {
    id: 'aaaaaaaaaaaaaaaa',
    runtimeId: 'claude-agent-sdk',
    profile: 'managed-safe',
    sourceCwd: '/Users/test/proyecto',
    cwd: '/Users/test/proyecto',
    worktree: null,
    titulo: 'Revisar',
    name: null,
    ultimoMensaje: '',
    estado: 'waiting',
    createdAt: 1,
    ultimaActividad: 1,
    sessionId: null,
    ...overrides,
  }
}

function bloques(ultimo: EstadoBloques['ultimo']): EstadoBloques {
  return { hayMarcas: true, enPrompt: true, ultimo, cerrados: 1 }
}

function contexto(overrides: Partial<ContextoEstado> = {}): ContextoEstado {
  return {
    conexion: 'connected',
    home: '/Users/test',
    terminal: { session: session(), lanzamiento: null, bloques: null },
    chat: null,
    onAbrirAgentes: vi.fn(),
    onCopiarRuta: vi.fn(),
    ...overrides,
  }
}

const izquierda = (ctx: ContextoEstado) => segmentosDeEstado(ctx).izquierda.map(({ id, texto }) => [id, texto])
const segmento = (ctx: ContextoEstado, id: string) => {
  const { izquierda, derecha } = segmentosDeEstado(ctx)
  return [...izquierda, ...derecha].find((candidato) => candidato.id === id)
}

describe('segmentosDeEstado: terminal', () => {
  it('sin lanzamiento de fi no nombra un agente ni un modelo, y la carpeta va primero', () => {
    // El título y el comando ajeno no son prueba de nada: no se interpretan.
    const ctx = contexto({
      terminal: {
        session: session({ title: 'claude', command: 'claude --model opus' }),
        lanzamiento: null,
        bloques: null,
      },
    })
    expect(izquierda(ctx)).toEqual([['directorio', '~/proyecto']])
  })

  it('con lanzamiento muestra el agente en minúscula y el modelo pedido', () => {
    const ctx = contexto({
      terminal: { session: session(), lanzamiento: { agente: CLAUDE, modelo: 'sonnet' }, bloques: null },
    })
    expect(izquierda(ctx)).toEqual([
      ['agente', 'claude'],
      ['modelo', 'sonnet'],
      ['directorio', '~/proyecto'],
    ])
    expect(segmento(ctx, 'agente')?.principal).toBe(true)
    expect(segmento(ctx, 'modelo')?.titulo).toBe('Modelo pedido al abrir')
  })

  it('omite el modelo si fi abrió el agente sin pasar uno', () => {
    const ctx = contexto({
      terminal: { session: session(), lanzamiento: { agente: CLAUDE, modelo: null }, bloques: null },
    })
    expect(segmento(ctx, 'modelo')).toBeUndefined()
  })

  it('un proceso terminado ya no es el agente', () => {
    const ctx = contexto({
      terminal: {
        session: session({ alive: false, exitCode: 127 }),
        lanzamiento: { agente: CLAUDE, modelo: 'sonnet' },
        // Su último comando sería el propio `exit`: el código ya lo dice el proceso.
        bloques: bloques({ exit: 1 }),
        rama: 'main',
      },
    })
    expect(izquierda(ctx)).toEqual([
      ['directorio', '~/proyecto'],
      ['proceso', 'cerró · código 127'],
    ])
  })

  it.each([null, 0])('un proceso terminado con código %s solo dice que cerró', (exitCode) => {
    const terminal = { session: session({ alive: false, exitCode }), lanzamiento: null, bloques: null }
    expect(segmento(contexto({ terminal }), 'proceso')?.texto).toBe('cerró')
  })

  it('la rama va tras la carpeta', () => {
    const terminal = {
      session: session(),
      lanzamiento: null,
      bloques: bloques({ exit: 1 }),
      rama: 'fi/uno',
    }
    expect(izquierda(contexto({ terminal }))).toEqual([
      ['directorio', '~/proyecto'],
      ['rama', 'fi/uno'],
      ['ultimo', 'código 1'],
    ])
  })

  it('durante un bucle dice bucle y cómo va, no shell', () => {
    const terminal = {
      session: session(),
      lanzamiento: null,
      bloques: null,
      bucle: true,
      atencion: atencion({ state: 'busy', source: 'hook' }),
    }
    expect(izquierda(contexto({ terminal }))).toEqual([
      ['agente', 'bucle'],
      ['directorio', '~/proyecto'],
      ['estado', 'trabaja'],
    ])
  })

  it('del último comando solo dice su código, y solo si falló', () => {
    const con = (ultimo: EstadoBloques['ultimo']) =>
      segmento(contexto({ terminal: { session: session(), lanzamiento: null, bloques: bloques(ultimo) } }), 'ultimo')
    expect(con({ exit: 1 })).toMatchObject({ texto: 'código 1', principal: true })
    for (const exit of [0, null]) expect(con({ exit })).toBeUndefined()
    expect(con(null)).toBeUndefined()
  })

  it('dice «remoto» solo con un agente remoto en marcha', () => {
    const con = (agente: typeof CLAUDE, alive = true) =>
      segmento(
        contexto({ terminal: { session: session({ alive }), lanzamiento: { agente, modelo: null }, bloques: null } }),
        'remoto',
      )
    expect(con({ ...CLAUDE, remoto: true })).toMatchObject({
      texto: 'remoto',
      titulo: expect.stringContaining('Anthropic'),
    })
    expect(con({ ...CLAUDE, remoto: true }, false)).toBeUndefined()
    expect(con(CLAUDE)).toBeUndefined()
    expect(con({ ...AGENTES_POR_DEFECTO[1]!, remoto: true })).toBeUndefined()
  })

  it('agente abre el selector y directorio copia la ruta completa', () => {
    const ctx = contexto({
      terminal: { session: session(), lanzamiento: { agente: CLAUDE, modelo: null }, bloques: null },
    })
    expect(segmento(ctx, 'directorio')?.principal).toBe(false)
    expect(segmento(contexto(), 'directorio')?.principal).toBe(true)
    segmento(ctx, 'agente')?.onClick?.()
    segmento(ctx, 'directorio')?.onClick?.()
    expect(ctx.onAbrirAgentes).toHaveBeenCalledOnce()
    expect(ctx.onCopiarRuta).toHaveBeenCalledWith('/Users/test/proyecto')
  })
})

describe('segmentosDeEstado: derecha', () => {
  it('en reposo está vacía', () => {
    expect(segmentosDeEstado(contexto()).derecha).toEqual([])
  })

  it('una desconexión lo dice entera', () => {
    expect(segmento(contexto({ conexion: 'disconnected' }), 'daemon')).toMatchObject({
      texto: 'sin conexión · reintentando',
      principal: true,
      titulo: 'Sin conexión con el daemon; reintentando',
    })
  })

  it('la actualización pendiente se queda, en gris, mientras haya un daemon que relevar', () => {
    const onTerminarActualizacion = vi.fn()
    const pendiente = segmento(contexto({ onTerminarActualizacion }), 'actualizacion')
    expect(pendiente).toMatchObject({ texto: 'actualización pendiente', titulo: 'Terminar la actualización…' })
    expect(pendiente?.principal).toBeUndefined()
    pendiente?.onClick?.()
    expect(onTerminarActualizacion).toHaveBeenCalledOnce()
    expect(segmento(contexto({ onTerminarActualizacion: null }), 'actualizacion')).toBeUndefined()
    expect(segmento(contexto({ onTerminarActualizacion, conexion: 'disconnected' }), 'actualizacion')).toBeUndefined()
  })

  it.each([
    [['uno'], '1 aviso', 'config.json\nuno'],
    [['uno', 'dos'], '2 avisos', 'config.json\nuno\ndos'],
  ])('los avisos de config.json %j se quedan a mano, enteros', (avisosConfig, texto, titulo) => {
    const onVerAvisosConfig = vi.fn()
    const ctx = contexto({ avisosConfig, onVerAvisosConfig })
    expect(segmento(ctx, 'avisos')).toMatchObject({ texto, titulo })
    segmento(ctx, 'avisos')?.onClick?.()
    expect(onVerAvisosConfig).toHaveBeenCalledOnce()
    expect(segmento(contexto({ avisosConfig: [] }), 'avisos')).toBeUndefined()
  })

  it('sin selección la izquierda queda vacía', () => {
    expect(izquierda(contexto({ terminal: null }))).toEqual([])
  })
})

describe('segmentosDeEstado: atención', () => {
  const conAtencion = (cambios: Partial<SessionAttention>) =>
    contexto({
      terminal: {
        session: session(),
        lanzamiento: { agente: CLAUDE, modelo: 'sonnet' },
        bloques: null,
        atencion: atencion(cambios),
      },
    })

  it.each(['hook', 'sequence'] as const)('dice que trabaja al final, si consta (%s)', (source) => {
    const ctx = conAtencion({ state: 'busy', source })
    expect(izquierda(ctx)).toEqual([
      ['agente', 'claude'],
      ['modelo', 'sonnet'],
      ['directorio', '~/proyecto'],
      ['estado', 'trabaja'],
    ])
  })

  it.each([
    ['un comando en curso', { state: 'busy', source: 'mark' }],
    ['la que espera a la vista', { state: 'needs-you' }],
    ['idle', { state: 'idle' }],
    ['unknown', { state: 'unknown' }],
    ['done', { state: 'done' }],
  ] as const)('no añade nada: %s', (_caso, cambios) => {
    expect(segmento(conAtencion(cambios), 'estado')).toBeUndefined()
  })

  it('cuenta las que te necesitan y lleva a la siguiente', () => {
    const onSiguienteAtencion = vi.fn()
    const ctx = contexto({ atencion: { necesitan: 2 }, onSiguienteAtencion })
    expect(segmento(ctx, 'atencion')).toMatchObject({ texto: '2 te necesitan', titulo: 'Ir a la siguiente (⌘U)' })
    segmento(ctx, 'atencion')?.onClick?.()
    expect(onSiguienteAtencion).toHaveBeenCalledOnce()
    expect(segmento(contexto({ atencion: { necesitan: 0 } }), 'atencion')).toBeUndefined()
  })

  it.each([
    ['Gobia · Claude', 'Gobia · Claude te necesita'],
    ['x'.repeat(40), `${'x'.repeat(28)}… te necesita`],
    ['a\u202eb', 'ab te necesita'],
    ['\u202e', '1 te necesita'],
  ])('con una sola dice quién: %j', (nombre, texto) => {
    const una = { necesitan: 1, nombre }
    expect(segmento(contexto({ atencion: una }), 'atencion')?.texto).toBe(texto)
    expect(segmento(contexto({ atencion: { ...una, necesitan: 2 } }), 'atencion')?.texto).toBe('2 te necesitan')
  })

  it('una terminal de solo lectura lo dice', () => {
    const terminal = { session: session(), lanzamiento: null, bloques: null, soloLectura: true }
    expect(segmento(contexto({ terminal }), 'solo-lectura')).toMatchObject({ texto: 'solo lectura' })
  })
})

describe('segmentosDeEstado: chat', () => {
  it('muestra runtime, perfil, estado, rama y contexto, sin modelo', () => {
    const worktree = { branch: 'estacion/x' } as ChatInfo['worktree']
    const ctx = contexto({
      terminal: null,
      chat: {
        info: chat({ estado: 'needs-approval', worktree }),
        runtimeName: 'Claude Agent SDK',
        uso: { totales: 84_000, ventana: 200_000 },
      },
    })
    expect(izquierda(ctx)).toEqual([
      ['agente', 'Claude Agent SDK'],
      ['perfil', 'managed-safe'],
      ['estado', 'necesita aprobación'],
      ['rama', 'estacion/x'],
      ['contexto', '42 %'],
    ])
    expect(segmento(ctx, 'estado')?.principal).toBe(true)
  })

  it.each([null, { totales: 10, ventana: 0 }])('sin rama ni uso medible los omite', (uso) => {
    const ctx = contexto({ terminal: null, chat: { info: chat(), runtimeName: 'Codex', uso } })
    expect(izquierda(ctx).map(([id]) => id)).toEqual(['agente', 'perfil', 'estado'])
  })
})
