// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionAttention } from '@estacion/protocol'
import {
  retomar,
  useConversaciones,
  type ContextoConversaciones,
  type PropsConversaciones,
} from '../src/renderer/conversaciones.js'
import { lineaParaReanudar } from '../src/renderer/agentes.js'
import { PaletaComandos, type PropsProyectos } from '../src/renderer/PaletaComandos.js'
import type { Reabierta } from '../src/renderer/reabiertas.js'
import { AGENTES_POR_DEFECTO, type AgenteConfig, type ProyectoConfig } from '../src/shared/config-tipos.js'
import type { ConversacionHallada } from '../src/shared/conversaciones.js'
import { idInventado } from './helpers/conversaciones-inventadas.js'
import { createStation, session, SESSION_A, SESSION_B } from './helpers/estacion-falsa.js'

const HOME = '/Users/test'
const hallada = (n: number, cambios: Partial<ConversacionHallada> = {}): ConversacionHallada => ({
  id: idInventado(n),
  agente: 'claude',
  carpeta: `${HOME}/dev/tienda`,
  fecha: Date.now(),
  titulo: `encargo ${n}`,
  trozo: null,
  configDir: null,
  ...cambios,
})
const TIENDA: ProyectoConfig = {
  id: 'tienda',
  nombre: 'Tienda',
  carpeta: '~/dev/tienda',
  procesos: [],
  bucles: [],
  rutinas: [],
}
const atencion = (id: string, cambios: Partial<SessionAttention>): SessionAttention => ({
  id,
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

let station: ReturnType<typeof createStation>
beforeEach(() => {
  station = createStation()
  Object.defineProperty(window, 'estacion', { configurable: true, value: station.api })
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    this.removeAttribute('open')
  }
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('la línea que reanuda', () => {
  const [claude, codex] = AGENTES_POR_DEFECTO as [AgenteConfig, AgenteConfig]
  const id = idInventado(1)
  it('usa el agente configurado si llama a la CLI', () => {
    const conModelo = { ...claude, argumentos: ['--model', 'opus'] }
    expect(lineaParaReanudar('claude', conModelo, id, null)).toBe(`claude --model opus --resume ${id}`)
    expect(lineaParaReanudar('codex', codex, id, null)).toBe(`codex resume ${id}`)
  })
  it('una envoltura podría elegir otra cuenta: se llama a la CLI, con el seguimiento remoto que tuviera', () => {
    const cca = { ...claude, comando: 'cca', argumentos: ['auto'] }
    expect(lineaParaReanudar('claude', cca, id, null)).toBe(`claude --resume ${id}`)
    expect(lineaParaReanudar('claude', { ...cca, remoto: true }, id, null)).toBe(
      `claude --remote-control --resume ${id}`,
    )
    expect(lineaParaReanudar('codex', undefined, id, null)).toBe(`codex resume ${id}`)
  })
  it('dice de qué cuenta es si no es la de siempre', () => {
    const suya = '/otra casa'
    expect(lineaParaReanudar('claude', claude, id, suya)).toBe(`CLAUDE_CONFIG_DIR='/otra casa' claude --resume ${id}`)
    expect(lineaParaReanudar('codex', codex, id, suya)).toBe(`CODEX_HOME='/otra casa' codex resume ${id}`)
  })
})

describe('retomar', () => {
  const contexto = (cambios: Partial<ContextoConversaciones> = {}): ContextoConversaciones => ({
    proyectos: [TIENDA],
    agentes: AGENTES_POR_DEFECTO,
    sesiones: [session(SESSION_A), session(SESSION_B)],
    estados: [],
    home: HOME,
    avisarEnBarra: vi.fn(),
    mostrar: vi.fn(),
    crear: vi.fn(),
    reabiertas: new Map(),
    dejarEscrita: vi.fn(),
    ...cambios,
  })

  it('deja la línea escrita en su carpeta, sin comando', async () => {
    const ctx = contexto()
    await retomar(hallada(1), 'derecha', ctx)
    expect(ctx.crear).toHaveBeenCalledWith(
      { cwd: `${HOME}/dev/tienda`, command: null, prefill: `claude --resume ${idInventado(1)}` },
      'derecha',
    )
    expect(ctx.dejarEscrita).toHaveBeenCalledWith(`${HOME}/dev/tienda`, {
      prefill: `claude --resume ${idInventado(1)}`,
      agente: 'claude',
    })
    expect(ctx.avisarEnBarra).not.toHaveBeenCalled()
  })

  it('si la carpeta ya no existe lo dice y abre en la personal', async () => {
    station.api.carpetasQueExisten.mockResolvedValue([])
    const ctx = contexto()
    await retomar(hallada(1), 'foco', ctx)
    expect(ctx.avisarEnBarra).toHaveBeenCalledWith('~/dev/tienda ya no existe · abierta en tu carpeta personal')
    expect(ctx.crear).toHaveBeenCalledWith(expect.objectContaining({ cwd: HOME }), 'foco')
  })

  it('si está abierta, la enfoca: por los hooks de Claude o por la línea que corre', async () => {
    const ref = idInventado(1)
    const conHooks = contexto({
      estados: [atencion(SESSION_B, { source: 'hook', agentSession: { ref, configDir: null } })],
    })
    await retomar(hallada(1), 'foco', conHooks)
    expect(conHooks.mostrar).toHaveBeenCalledWith(SESSION_B, 'foco')
    expect(conHooks.crear).not.toHaveBeenCalled()

    station.api.ultimoComando.mockResolvedValue(`codex resume ${ref}`)
    const porLinea = contexto({ estados: [atencion(SESSION_A, {})] })
    await retomar(hallada(1, { agente: 'codex' }), 'foco', porLinea)
    expect(porLinea.mostrar).toHaveBeenCalledWith(SESSION_A, 'foco')

    // La misma línea, ya terminada.
    const terminada = contexto({ estados: [atencion(SESSION_A, { state: 'idle' })] })
    await retomar(hallada(1, { agente: 'codex' }), 'foco', terminada)
    expect(terminada.crear).toHaveBeenCalled()
  })

  it('escrita y sin enviar también es estar abierta, salvo que se tocara lo escrito', async () => {
    const escrita: Reabierta = {
      prefill: `CLAUDE_CONFIG_DIR=/c claude --resume ${idInventado(1)}`,
      reanuda: true,
      agente: 'claude',
      origen: null,
      fase: 'escrita',
      tocada: false,
    }
    const con = async (cambios: Partial<Reabierta>) => {
      const ctx = contexto({ reabiertas: new Map([[SESSION_B, { ...escrita, ...cambios }]]) })
      await retomar(hallada(1), 'foco', ctx)
      return vi.mocked(ctx.mostrar).mock.calls
    }
    expect(await con({})).toEqual([[SESSION_B, 'foco']])
    expect(await con({ tocada: true })).toEqual([])
    expect(await con({ fase: 'enviada' })).toEqual([])
  })

  it('con un daemon anterior no se podría dejar escrita: no abre nada', async () => {
    const ctx = contexto({ estados: null })
    await retomar(hallada(1), 'foco', ctx)
    expect(ctx.crear).not.toHaveBeenCalled()
    expect(ctx.avisarEnBarra).toHaveBeenCalled()
  })

  it('el hook junta las tandas de la última búsqueda y desecha las demás', () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useConversaciones(contexto()))
    const ids = () => result.current.halladas.map(({ id }) => id)
    const llega = (n: number, cuales: number[], fin: 'completa' | null = null) =>
      act(() => station.emit('conversaciones', { n, halladas: cuales.map((uno) => hallada(uno)), fin }))
    act(() => result.current.onBuscar('iva', TIENDA))
    expect(station.api.buscarConversaciones).toHaveBeenLastCalledWith(1, 'iva', `${HOME}/dev/tienda`)
    llega(1, [1])
    llega(1, [2], 'completa')
    expect(ids()).toEqual([idInventado(1), idInventado(2)])
    expect(result.current.fin).toBe('completa')

    act(() => result.current.onBuscar('iva r', null))
    llega(1, [3])
    expect(ids()).toHaveLength(2)
    llega(2, [4])
    expect(ids()).toEqual([idInventado(4)])

    act(() => result.current.onBuscar('iva re', null))
    act(() => void vi.advanceTimersByTime(200))
    expect(ids()).toEqual([])
    expect(result.current.fin).toBeNull()

    act(() => {
      result.current.onDejar()
    })
    expect(station.api.buscarConversaciones).toHaveBeenLastCalledWith(4, null, null)
    expect(result.current.fin).toBe('completa')
  })

  it('nombra cada una por su proyecto, o por su carpeta', () => {
    const { result } = renderHook(() => useConversaciones(contexto()))
    const lugar = (carpeta: string) => result.current.lugarDe(hallada(1, { carpeta }))
    expect(lugar(`${HOME}/dev/tienda/web`)).toBe('Tienda')
    expect(lugar(`${HOME}/dev/tiendas`)).toBe('tiendas')
    expect(lugar(HOME)).toBe('~')
  })
})

describe('⌘P con conversaciones', () => {
  const montar = (cambios: Partial<PropsConversaciones> = {}, proyectos = [TIENDA]) => {
    const deConversaciones: PropsConversaciones = {
      halladas: [hallada(1, { trozo: 'el IVA\u202e y la retefuente' }), hallada(2)],
      fin: 'completa',
      onBuscar: vi.fn(),
      onDejar: vi.fn(),
      onRetomar: vi.fn(),
      lugarDe: () => 'Tienda',
      ...cambios,
    }
    const deProyectos: PropsProyectos = {
      proyectos,
      home: HOME,
      estadoDeProceso: () => null,
      estadoDeBucle: () => null,
      puedeIniciarBucles: true,
      conInforme: () => false,
      onAbrirProceso: vi.fn(),
      onAbrirTodo: vi.fn(),
      onAbrirCarpeta: vi.fn(),
      onIniciarBucle: vi.fn(),
    }
    const vista = render(
      <PaletaComandos
        modo="proyectos"
        comandos={[]}
        agentes={[]}
        onAbrirAgente={vi.fn()}
        onCerrar={vi.fn()}
        deProyectos={deProyectos}
        deConversaciones={deConversaciones}
      />,
    )
    return { deConversaciones, vista }
  }
  const campo = () => screen.getByRole('combobox')
  const escribir = (value: string) => fireEvent.change(campo(), { target: { value } })
  const opciones = () => screen.getAllByRole('option').map((opcion) => opcion.textContent)

  it('vacío es el de siempre; al escribir, primero los proyectos y debajo las conversaciones', () => {
    const { deConversaciones } = montar()
    expect(opciones()).toEqual(['Tienda~/dev/tienda'])
    expect(deConversaciones.onBuscar).toHaveBeenLastCalledWith('', null)
    escribir('tie')
    expect(deConversaciones.onBuscar).toHaveBeenLastCalledWith('tie', null)
    expect(opciones()).toEqual([
      'Tienda~/dev/tienda',
      'encargo 1el IVA y la retefuenteTienda · ahora',
      'encargo 2Tienda · ahora',
    ])
  })

  it('↵ retoma y ⌘↵ lo hace al lado', () => {
    const { deConversaciones } = montar()
    escribir('iva')
    expect(screen.getByRole('button', { name: '↵ retomar' })).toBeInTheDocument()
    fireEvent.keyDown(campo(), { key: 'Enter' })
    expect(deConversaciones.onRetomar).toHaveBeenLastCalledWith(expect.objectContaining({ id: idInventado(1) }), 'foco')
    cleanup()
    const otra = montar()
    escribir('iva')
    fireEvent.keyDown(campo(), { key: 'Enter', metaKey: true })
    expect(otra.deConversaciones.onRetomar).toHaveBeenLastCalledWith(expect.anything(), 'derecha')
  })

  it('dentro de un proyecto busca solo en él, y no repite su nombre', () => {
    const { deConversaciones, vista } = montar()
    fireEvent.keyDown(campo(), { key: 'Enter' })
    escribir('iva')
    expect(deConversaciones.onBuscar).toHaveBeenLastCalledWith('iva', TIENDA)
    expect(opciones()[1]).toBe('encargo 2ahora')
    vista.unmount()
    expect(deConversaciones.onDejar).toHaveBeenCalled()
  })

  it('dice que busca, que no hay o que no dio tiempo; sin proyectos también busca', () => {
    montar({ halladas: [], fin: null })
    escribir('iva')
    expect(screen.getByRole('status')).toHaveTextContent('Buscando en tus conversaciones…')
    cleanup()
    montar({ halladas: [], fin: 'parcial' })
    escribir('iva')
    expect(screen.getByRole('status')).toHaveTextContent('Sin resultados para «iva» en lo que dio tiempo a revisar')
    cleanup()
    montar({}, [])
    expect(screen.getByRole('status')).toHaveTextContent('Un proyecto es una carpeta')
    escribir('iva')
    expect(opciones()).toHaveLength(2)
  })
})
