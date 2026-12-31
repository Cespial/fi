import { describe, expect, it } from 'vitest'
import {
  MAX_PTY_COLUMNS,
  MAX_PTY_ROWS,
  MAX_PTY_SNAPSHOT_BYTES,
  MAX_SESSION_LIST_TOTAL_BYTES,
  MAX_SESSION_LIST_TOTAL_ITEMS,
} from '@estacion/protocol'
import {
  crearErrorEstacion,
  leerErrorEstacion,
  MAX_SNAPSHOT_TERMINAL,
  MAX_LISTA_SESIONES_RENDERER,
  MAX_SESIONES_RENDERER,
  MAX_TEXTO_TERMINAL,
  validarIpcDesdeRenderer,
  validarIpcHaciaRenderer,
} from '../src/shared/ipc-seguro.js'
import { CONFIG_POR_DEFECTO } from '../src/shared/config-tipos.js'
import { entradaBandeja, rutinaVista } from './helpers/rutinas.js'

const ID = 'a1b2c3d4e5f60718'

describe('errores a través de contextBridge', () => {
  it('recupera code y retryable aunque el bridge descarte propiedades propias', () => {
    const original = crearErrorEstacion({
      message: 'capability ausente',
      code: 'UNSUPPORTED_CAPABILITY',
      retryable: false,
    })
    const copiedByElectron = new Error(original.message)
    copiedByElectron.name = original.name

    expect(leerErrorEstacion(copiedByElectron)).toEqual({
      message: 'capability ausente',
      code: 'UNSUPPORTED_CAPABILITY',
      retryable: false,
    })
  })

  it('no confía en un código arbitrario codificado en el nombre', () => {
    const error = new Error('fallo')
    error.name = 'EstacionError:INVENTADO:1'
    expect(leerErrorEstacion(error)).toEqual({ message: 'fallo', code: null, retryable: false })
  })
})

describe('validarIpcDesdeRenderer', () => {
  it('acepta el contrato válido y rechaza argumentos extra', () => {
    expect(validarIpcDesdeRenderer('estacion:attach', [ID, 80, 24])).toBe(true)
    expect(validarIpcDesdeRenderer('estacion:attach', [ID, 80, 24, 'extra'])).toBe(false)
    expect(validarIpcDesdeRenderer('estacion:list', [])).toBe(true)
    expect(validarIpcDesdeRenderer('estacion:list', [true])).toBe(false)
    expect(validarIpcDesdeRenderer('estacion:accessibility-support-enabled', [])).toBe(true)
    expect(validarIpcDesdeRenderer('estacion:accessibility-support-enabled', [true])).toBe(false)
    expect(validarIpcDesdeRenderer('estacion:menu-fila', [ID])).toBe(true)
    expect(validarIpcDesdeRenderer('estacion:menu-fila', ['terminal', ID])).toBe(false)
    for (const canal of ['estacion:actualizacion-pendiente', 'estacion:actualizacion-terminar']) {
      expect(validarIpcDesdeRenderer(canal, [])).toBe(true)
      expect(validarIpcDesdeRenderer(canal, [true])).toBe(false)
    }
    expect(validarIpcDesdeRenderer('estacion:attached-ack', [ID, 1])).toBe(true)
    expect(validarIpcDesdeRenderer('estacion:output-ack', [ID, 1, 7])).toBe(true)
    expect(validarIpcDesdeRenderer('estacion:output-ack', [ID, 1, 0])).toBe(false)
  })

  it('rechaza ids, dimensiones y rutas manipuladas', () => {
    expect(validarIpcDesdeRenderer('estacion:kill', ['../../socket'])).toBe(false)
    expect(validarIpcDesdeRenderer('estacion:resize', [ID, 0, 24])).toBe(false)
    expect(validarIpcDesdeRenderer('estacion:create', [{ cwd: 'relativa', command: null, cols: 80, rows: 24 }])).toBe(
      false,
    )
    expect(validarIpcDesdeRenderer('estacion:create', [{ cwd: '/tmp\0otra', command: null, cols: 80, rows: 24 }])).toBe(
      false,
    )
    expect(validarIpcDesdeRenderer('estacion:resize', [ID, MAX_PTY_COLUMNS, MAX_PTY_ROWS])).toBe(true)
    expect(validarIpcDesdeRenderer('estacion:resize', [ID, MAX_PTY_COLUMNS + 1, MAX_PTY_ROWS])).toBe(false)
    expect(validarIpcDesdeRenderer('estacion:resize', [ID, MAX_PTY_COLUMNS, MAX_PTY_ROWS + 1])).toBe(false)
  })

  it('aplica límites a texto y bytes antes de llegar al demonio', () => {
    expect(validarIpcDesdeRenderer('estacion:input', [ID, 'x'.repeat(MAX_TEXTO_TERMINAL)])).toBe(true)
    expect(validarIpcDesdeRenderer('estacion:input', [ID, 'x'.repeat(MAX_TEXTO_TERMINAL + 1)])).toBe(false)
    expect(validarIpcDesdeRenderer('estacion:input', [ID, '😀'.repeat(MAX_TEXTO_TERMINAL / 4)])).toBe(true)
    expect(validarIpcDesdeRenderer('estacion:input', [ID, '😀'.repeat(MAX_TEXTO_TERMINAL / 4 + 1)])).toBe(false)
    expect(validarIpcDesdeRenderer('estacion:portapapeles-escribir', ['😀'.repeat(MAX_TEXTO_TERMINAL / 4 + 1)])).toBe(
      false,
    )
    expect(validarIpcDesdeRenderer('estacion:input-bytes', [ID, new Uint8Array(MAX_TEXTO_TERMINAL + 1)])).toBe(false)
  })

  it('acota de dónde venían las terminales reabiertas', () => {
    const origen = { id: ID, cwd: '/tmp', command: 'pnpm dev' }
    const vale = (...origenes: unknown[]) => validarIpcDesdeRenderer('estacion:origenes', [origenes])
    expect(vale()).toBe(true)
    expect(vale(origen)).toBe(true)
    expect(vale({ ...origen, id: '../x' })).toBe(false)
    expect(vale({ ...origen, cwd: 'relativa' })).toBe(false)
    expect(vale({ ...origen, command: 'x'.repeat(4_097) })).toBe(false)
    expect(vale(null)).toBe(false)
    expect(vale(...Array(65).fill(origen))).toBe(false)
  })

  it('acota las terminales visibles y las carpetas consultadas', () => {
    expect(validarIpcDesdeRenderer('estacion:visibles', [[]])).toBe(true)
    expect(validarIpcDesdeRenderer('estacion:visibles', [Array(8).fill(ID)])).toBe(true)
    expect(validarIpcDesdeRenderer('estacion:visibles', [Array(9).fill(ID)])).toBe(false)
    expect(validarIpcDesdeRenderer('estacion:visibles', [['../socket']])).toBe(false)
    expect(validarIpcDesdeRenderer('estacion:visibles', [ID])).toBe(false)
    expect(validarIpcDesdeRenderer('estacion:rama-git', ['/tmp'])).toBe(true)
    expect(validarIpcDesdeRenderer('estacion:rama-git', ['tmp'])).toBe(false)
    expect(validarIpcDesdeRenderer('estacion:rama-git', ['/tmp', '/x'])).toBe(false)
    expect(validarIpcDesdeRenderer('estacion:carpetas-que-existen', [['/tmp']])).toBe(true)
    expect(validarIpcDesdeRenderer('estacion:carpetas-que-existen', [['tmp']])).toBe(false)
    expect(validarIpcDesdeRenderer('estacion:carpetas-que-existen', [Array(17).fill('/tmp')])).toBe(false)
  })

  it('el prefill es una línea y excluye a command', () => {
    const crear = (cambios: Record<string, unknown>) =>
      validarIpcDesdeRenderer('estacion:create', [{ cwd: '/tmp', command: null, cols: 80, rows: 24, ...cambios }])
    expect(crear({ prefill: 'claude --continue' })).toBe(true)
    expect(crear({ prefill: 'x'.repeat(4_096) })).toBe(true)
    expect(crear({ prefill: 'x'.repeat(4_097) })).toBe(false)
    expect(crear({ prefill: '' })).toBe(false)
    expect(crear({ prefill: 'ls\r' })).toBe(false)
    expect(crear({ prefill: 'a\u2028b' })).toBe(false)
    expect(crear({ prefill: null })).toBe(false)
    expect(crear({ command: 'ls', prefill: 'ls' })).toBe(false)
  })

  it('el arranque acompaña a un comando, admite saltos y se mide en bytes', () => {
    const crear = (cambios: Record<string, unknown>) =>
      validarIpcDesdeRenderer('estacion:create', [{ cwd: '/tmp', command: 'cca auto', cols: 80, rows: 24, ...cambios }])
    expect(crear({ arranque: 'Lee:\n\ta' })).toBe(true)
    expect(crear({ arranque: 'é'.repeat(2_048) })).toBe(true)
    expect(crear({ arranque: 'é'.repeat(2_049) })).toBe(false)
    expect(crear({ command: null, arranque: 'a' })).toBe(false)
    for (const arranque of ['', 'a\r', 'a\0', '\u001b[A', null, 7]) expect(crear({ arranque })).toBe(false)
    expect(validarIpcDesdeRenderer('estacion:admite-arranque', [])).toBe(true)
    expect(validarIpcDesdeRenderer('estacion:admite-arranque', [1])).toBe(false)
  })

  it('el último comando se pide por el id de su terminal', () => {
    expect(validarIpcDesdeRenderer('estacion:ultimo-comando', [ID])).toBe(true)
    expect(validarIpcDesdeRenderer('estacion:ultimo-comando', ['otro'])).toBe(false)
    expect(validarIpcDesdeRenderer('estacion:ultimo-comando', [])).toBe(false)
  })

  it('rechaza canales no expuestos y tipos incorrectos', () => {
    expect(validarIpcDesdeRenderer('electron:eval', [])).toBe(false)
    expect(validarIpcDesdeRenderer('estacion:menu-contextual', ['sí'])).toBe(false)
  })
})

describe('validarIpcHaciaRenderer', () => {
  it('acepta los errores locales tipados que el cliente puede devolver por invoke', () => {
    for (const code of ['CLIENT_DISCONNECTED', 'REQUEST_TIMEOUT', 'REQUEST_OUTCOME_UNKNOWN']) {
      expect(
        validarIpcHaciaRenderer('estacion:error', [
          { message: 'fallo', code, retryable: code === 'CLIENT_DISCONNECTED' },
        ]),
      ).toBe(true)
    }
    expect(
      validarIpcHaciaRenderer('estacion:error', [{ message: 'fallo', code: 'CLIENT_OUTCOME_MAYBE', retryable: false }]),
    ).toBe(false)
  })

  it('valida listas y evita que datos con ids falsos entren al DOM', () => {
    const sesion = {
      id: ID,
      name: null,
      cwd: '/tmp',
      title: '',
      liveCwd: '/tmp',
      command: null,
      createdAt: 1,
      alive: true,
      exitCode: null,
    }
    expect(validarIpcHaciaRenderer('estacion:sessions', [[sesion]])).toBe(true)
    expect(validarIpcHaciaRenderer('estacion:sessions', [[{ ...sesion, id: '<script>' }]])).toBe(false)
    const muchas = Array.from({ length: 1_025 }, (_, index) => ({
      ...sesion,
      id: index.toString(16).padStart(16, '0'),
    }))
    expect(MAX_SESIONES_RENDERER).toBe(MAX_SESSION_LIST_TOTAL_ITEMS)
    expect(MAX_LISTA_SESIONES_RENDERER).toBe(MAX_SESSION_LIST_TOTAL_BYTES)
    expect(validarIpcHaciaRenderer('estacion:sessions', [muchas])).toBe(true)
  })

  it('rechaza output sobredimensionado y canales desconocidos', () => {
    expect(validarIpcHaciaRenderer('estacion:output', [ID, 1, 1, new Uint8Array([1, 2])])).toBe(true)
    expect(validarIpcHaciaRenderer('estacion:output', [ID, 1, 1, new Uint8Array(MAX_TEXTO_TERMINAL + 1)])).toBe(false)
    expect(validarIpcHaciaRenderer('estacion:pty-resync', [ID, 'timeout de xterm'])).toBe(true)
    expect(validarIpcHaciaRenderer('estacion:accessibility-support-changed', [true])).toBe(true)
    expect(validarIpcHaciaRenderer('estacion:accessibility-support-changed', ['true'])).toBe(false)
    expect(validarIpcHaciaRenderer('estacion:desconocido', [])).toBe(false)
    expect(
      validarIpcHaciaRenderer('estacion:error', [{ message: 'sin sitio', code: 'OVERLOADED', retryable: true }]),
    ).toBe(true)
    expect(validarIpcHaciaRenderer('estacion:error', [{ message: 'x', code: 'INVENTADO', retryable: false }])).toBe(
      false,
    )
  })

  it('alinea los límites PTY con el protocolo', () => {
    expect(MAX_SNAPSHOT_TERMINAL).toBe(MAX_PTY_SNAPSHOT_BYTES)
    expect(validarIpcHaciaRenderer('estacion:attached', [ID, 'x'.repeat(MAX_PTY_SNAPSHOT_BYTES), 1])).toBe(true)
    expect(validarIpcHaciaRenderer('estacion:attached', [ID, 'x'.repeat(MAX_PTY_SNAPSHOT_BYTES + 1), 1])).toBe(false)
  })

  it('valida los estados de atención y admite null', () => {
    const estado = {
      id: ID,
      state: 'done',
      source: 'mark',
      reason: 'command',
      exitCode: 1,
      since: 1,
      seq: 1,
      seen: false,
      agentSession: null,
    }
    const valida = (...args: unknown[]) => validarIpcHaciaRenderer('estacion:atencion', args)
    expect(valida(null)).toBe(true)
    expect(valida([])).toBe(true)
    expect(valida([estado])).toBe(true)
    expect(valida([{ ...estado, title: 'x' }])).toBe(false)
    expect(valida(Array(513).fill(estado))).toBe(false)
    expect(valida()).toBe(false)
    expect(valida(undefined)).toBe(false)
  })

  it('rutinas y bandeja: la forma exacta del protocolo, y sus topes', () => {
    const vista = rutinaVista()
    const entrada = entradaBandeja()
    const valida = (...args: unknown[]) => validarIpcHaciaRenderer('estacion:rutinas', args)
    expect(valida(null)).toBe(true)
    expect(valida({ rutinas: [vista], bandeja: [entrada] })).toBe(true)
    expect(valida({ rutinas: [], bandeja: [{ ...entrada, frase: 'dos\nlíneas' }] })).toBe(false)
    expect(valida({ rutinas: [], bandeja: [{ ...entrada, registro: 'x' }] })).toBe(false)
    expect(valida({ rutinas: Array(17).fill(vista), bandeja: [] })).toBe(false)
    expect(valida({ rutinas: [], bandeja: Array(65).fill(entrada) })).toBe(false)
    expect(valida({ rutinas: [] })).toBe(false)
    expect(valida()).toBe(false)
  })

  it('valida la configuración completa con los mismos límites que el archivo', () => {
    const valida = (cambios: Record<string, unknown>) =>
      validarIpcHaciaRenderer('estacion:config', [{ ...CONFIG_POR_DEFECTO, ...cambios }])
    const agente = CONFIG_POR_DEFECTO.agentes[0]!

    expect(valida({})).toBe(true)
    expect(valida({ tema: 'claro', color: true })).toBe(true)
    expect(valida({ agentes: [{ ...agente, argumentos: ['--x'], flagModelo: null, modelos: ['m'] }] })).toBe(true)

    const proyecto = { id: 'gobia', nombre: 'Gobia', carpeta: '~/gobia', procesos: [], bucles: [] }
    expect(valida({ proyectos: [proyecto], avisos: ['proyectos[1]: debe ser un objeto'] })).toBe(true)

    expect(valida({ proyectos: undefined })).toBe(false)
    expect(valida({ proyectos: [{ ...proyecto, carpeta: '../x' }] })).toBe(false)
    expect(valida({ proyectos: [proyecto, proyecto] })).toBe(false)
    expect(valida({ avisos: undefined })).toBe(false)
    expect(valida({ avisos: ['a\nb'] })).toBe(false)
    expect(valida({ agentes: [{ ...agente, integracion: 'otra' }] })).toBe(false)
    expect(valida({ tema: 'sepia' })).toBe(false)
    expect(valida({ dictado: { idioma: 'x', vocabulario: [], correcciones: {} } })).toBe(false)
    expect(valida({ color: 1 })).toBe(false)
    expect(valida({ agentes: undefined })).toBe(false)
    expect(valida({ agentes: [] })).toBe(false)
    expect(valida({ agentes: [agente, agente] })).toBe(false)
    expect(valida({ agentes: [{ ...agente, comando: 'claude\nid' }] })).toBe(false)
    expect(valida({ agentes: [{ id: 'a', nombre: 'A', comando: 'a' }] })).toBe(false)
    expect(valida({ agentes: Array.from({ length: 17 }, (_, i) => ({ ...agente, id: `a${i}` })) })).toBe(false)
  })
})
