import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IpcMainEvent } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CONFIG_POR_DEFECTO } from '../src/shared/config-tipos.js'
import type { EventoDictado } from '../src/shared/dictado.js'

const electron = vi.hoisted(() => {
  const oyentes = new Map<string, (...args: unknown[]) => void>()
  return {
    oyentes,
    app: { isPackaged: false },
    ipcMain: {
      on: (canal: string, oyente: (...args: unknown[]) => void) => oyentes.set(canal, oyente),
      removeListener: (canal: string) => oyentes.delete(canal),
    },
    systemPreferences: { getMediaAccessStatus: vi.fn(), askForMediaAccess: vi.fn() },
  }
})
vi.mock('electron', () => electron)

import { conectarDictado, dictadoDisponible } from '../src/main/conectar-dictado.js'

/** macOS revisa un ejecutable recién escrito antes de lanzarlo: con el equipo cargado pasa del segundo. */
const LANZAR = { timeout: 10_000 }
let carpeta: string
let desmontar: (() => void) | undefined
const eventos: EventoDictado[] = []
const emitir = (canal: string, ...args: unknown[]) => electron.oyentes.get(canal)?.({}, ...args)

beforeEach(() => {
  carpeta = mkdtempSync(join(tmpdir(), 'fi-dictado-'))
  eventos.length = 0
  electron.app.isPackaged = false
  vi.stubEnv('NODE_ENV', 'test')
  vi.stubEnv('SECRETO_AJENO', 'x')
})
afterEach(() => {
  desmontar?.()
  vi.unstubAllEnvs()
  rmSync(carpeta, { recursive: true, force: true })
})

it('en pruebas solo dicta con un auxiliar falso, y nunca pide el micrófono', async () => {
  vi.stubEnv('FI_DICTADO_AUXILIAR', '')
  expect(dictadoDisponible()).toBe(false)
  const ruta = join(carpeta, 'falso')
  writeFileSync(
    ruta,
    `#!/bin/sh\nread peticion\nprintf '%s ' "$#" > '${carpeta}/args'\nenv >> '${carpeta}/args'\necho '{"t":"final","texto":"hola"}'\n`,
  )
  chmodSync(ruta, 0o755)
  vi.stubEnv('FI_DICTADO_AUXILIAR', ruta)
  expect(dictadoDisponible()).toBe(true)

  let suya = false
  desmontar = conectarDictado(
    (_evento: IpcMainEvent) => suya,
    () => CONFIG_POR_DEFECTO,
    (evento) => eventos.push(evento),
  )
  emitir('estacion:dictado-empezar', 1, false, null)
  suya = true
  // Ni argumentos de más ni rutas: por aquí no se le puede pasar nada al auxiliar.
  emitir('estacion:dictado-empezar', 1, false, '--archivo /tmp/a.wav')
  emitir('estacion:dictado-empezar', 1, false, null, '--archivo')
  emitir('estacion:dictado-empezar', 2, false, null)
  await vi.waitFor(() => expect(eventos).toEqual([{ id: 2, t: 'final', texto: 'hola' }]), LANZAR)
  const recibido = readFileSync(join(carpeta, 'args'), 'utf8')
  expect(recibido).toMatch(/^0 /)
  expect(recibido).not.toContain('SECRETO_AJENO')
  expect(electron.systemPreferences.getMediaAccessStatus).not.toHaveBeenCalled()
  expect(electron.systemPreferences.askForMediaAccess).not.toHaveBeenCalled()
  desmontar()
  expect(electron.oyentes.size).toBe(0)
})

it.skipIf(process.platform !== 'darwin')(
  'fuera de pruebas exige macOS 26 y el auxiliar compilado, y mira el permiso',
  async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('FI_DICTADO_AUXILIAR', '/bin/echo')
    electron.app.isPackaged = true
    const proceso = process as unknown as { getSystemVersion?: () => string; resourcesPath?: string }
    proceso.resourcesPath = carpeta
    proceso.getSystemVersion = () => '15.6'
    expect(dictadoDisponible()).toBe(false)
    proceso.getSystemVersion = () => '26.0'
    // Empaquetada, la variable de las pruebas no cuenta.
    expect(dictadoDisponible()).toBe(false)
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(carpeta, 'dictado'))
    writeFileSync(join(carpeta, 'dictado/fi-dictado'), '#!/bin/sh\n', { mode: 0o755 })
    expect(dictadoDisponible()).toBe(true)

    desmontar = conectarDictado(
      () => true,
      () => CONFIG_POR_DEFECTO,
      (evento) => eventos.push(evento),
    )
    electron.systemPreferences.getMediaAccessStatus.mockReturnValueOnce('denied').mockReturnValueOnce('not-determined')
    electron.systemPreferences.askForMediaAccess.mockResolvedValueOnce(true)
    emitir('estacion:dictado-empezar', 1, false, null)
    emitir('estacion:dictado-empezar', 2, false, null)
    await vi.waitFor(() => expect(eventos).toMatchObject([{ motivo: 'sin-permiso' }, { motivo: 'permiso-dado' }]))
    electron.systemPreferences.getMediaAccessStatus.mockReturnValueOnce('granted')
    emitir('estacion:dictado-empezar', 3, false, null)
    await vi.waitFor(() => expect(eventos.at(-1)).toMatchObject({ id: 3, motivo: 'fallo' }), LANZAR)
    delete proceso.getSystemVersion
    delete proceso.resourcesPath
  },
)
