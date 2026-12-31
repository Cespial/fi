import { vi } from 'vitest'
import type { Respuesta, SessionInfo, Vistazo } from '@estacion/protocol'
import type { ResultadoDeRespuesta } from '../../src/shared/ipc-seguro.js'
import type { MiradaCarpeta } from '../../src/shared/proyecto-nuevo.js'
import { intentoVista, planDeIntentos } from './intentos.js'

export const SESSION_A = '1111111111111111'
export const SESSION_B = '2222222222222222'
export const SESSION_C = '3333333333333333'

export function session(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    name: null,
    cwd: '/tmp/project',
    title: `zsh-${id.at(0)}`,
    liveCwd: `/tmp/project-${id.at(0)}`,
    command: null,
    createdAt: id === SESSION_A ? 1 : id === SESSION_B ? 2 : 3,
    alive: true,
    exitCode: null,
    ...overrides,
  }
}

export function createStation() {
  const listeners = new Map<string, Set<(...args: never[]) => void>>()
  const subscribe = (name: string) => (callback: (...args: never[]) => void) => {
    const current = listeners.get(name) ?? new Set<(...args: never[]) => void>()
    current.add(callback)
    listeners.set(name, current)
    return vi.fn(() => current.delete(callback))
  }
  const api = {
    home: '/Users/test',
    list: vi.fn(),
    create: vi.fn(),
    admiteArranque: vi.fn(async () => true),
    ultimoComando: vi.fn(async (_id: string) => null as string | null),
    admiteMesa: vi.fn(async () => true),
    vistazo: vi.fn(async (_id: string) => null as Vistazo | null),
    responder: vi.fn(async (_id: string, _respuesta: Respuesta) => null as ResultadoDeRespuesta),
    atencionVista: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
    attachedAck: vi.fn(),
    outputAck: vi.fn(),
    input: vi.fn(),
    inputBytes: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    rename: vi.fn(),
    visibles: vi.fn(),
    origenes: vi.fn(),
    carpetasQueExisten: vi.fn(async (rutas: string[]) => rutas),
    buscarConversaciones: vi.fn(),
    onConversaciones: subscribe('conversaciones'),
    ramaGit: vi.fn(async (_carpeta: string) => null as string | null),
    mirarCarpeta: vi.fn(async (_carpeta: string) => null as MiradaCarpeta),
    anadirProyecto: vi.fn(async (_carpeta: string, _huella: string) => 'nuevo'),
    quitarProyecto: vi.fn(async (_id: string, _carpeta: string) => undefined),
    abrirConfig: vi.fn(async () => undefined),
    clear: vi.fn(),
    onSessions: subscribe('sessions'),
    onAtencion: subscribe('atencion'),
    onRutinas: subscribe('rutinas'),
    onEncargos: subscribe('encargos'),
    mirarEncargos: vi.fn(),
    encargoVisto: vi.fn(),
    copiarEncargo: vi.fn(
      async (_id: string, huella: string) => `/Users/test/.fi/encargos/${huella}.md` as string | null,
    ),
    grokDisponible: vi.fn(async () => false),
    enviarAGrok: vi.fn(async (_texto: string) => undefined),
    activarRutina: vi.fn(async () => undefined),
    correrRutina: vi.fn(async () => undefined),
    bandejaVista: vi.fn(),
    onIntentos: subscribe('intentos'),
    planDeIntentos: vi.fn(async (_proyecto: string) => planDeIntentos()),
    empezarIntentos: vi.fn(async () => undefined),
    revisarIntento: vi.fn(async (_id: string) => intentoVista()),
    descartarIntento: vi.fn(async () => undefined),
    intentosVistos: vi.fn(),
    onAttached: subscribe('attached'),
    onOutput: subscribe('output'),
    onPtyResync: subscribe('pty-resync'),
    onStatus: subscribe('status'),
    onError: subscribe('error'),
    onMenu: subscribe('menu'),
    onConfig: subscribe('config'),
    pedirConfig: vi.fn(),
    abrirUrl: vi.fn(),
    menuContextual: vi.fn(),
    menuFila: vi.fn(),
    leerPortapapeles: vi.fn(),
    escribirPortapapeles: vi.fn(),
    dictadoDisponible: vi.fn(async () => false),
    dictadoEmpezar: vi.fn(),
    dictadoTerminar: vi.fn(),
    dictadoCancelar: vi.fn(),
    onDictado: subscribe('dictado'),
    actualizacionPendiente: vi.fn(async () => false),
    terminarActualizacion: vi.fn(async () => undefined),
  }
  const emit = (name: string, ...args: unknown[]) => {
    for (const listener of listeners.get(name) ?? []) listener(...(args as never[]))
  }
  return { api, emit, listeners }
}
