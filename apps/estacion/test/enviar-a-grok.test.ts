import { beforeEach, expect, it, vi } from 'vitest'
import { recortarParaGrok } from '../src/shared/encargos.js'

const electron = vi.hoisted(() => ({
  manejadores: new Map<string, (...args: unknown[]) => unknown>(),
  nombre: vi.fn(() => 'Grok Bot'),
  abrir: vi.fn(async (_url: string) => undefined),
}))
vi.mock('electron', () => ({
  app: { getApplicationNameForProtocol: electron.nombre },
  shell: { openExternal: electron.abrir },
  ipcMain: { handle: (canal: string, cb: (...args: unknown[]) => unknown) => electron.manejadores.set(canal, cb) },
}))
const { registrarEnvioAGrok, urlDeGrok } = await import('../src/main/enviar-a-grok.js')
let confiable = true
registrarEnvioAGrok(() => confiable)
const invocar = async (canal: string, ...args: unknown[]) => electron.manejadores.get(`estacion:${canal}`)!({}, ...args)

beforeEach(() => {
  confiable = true
  electron.abrir.mockClear()
})

it('el enlace lleva el texto entero, sin que nada de él sea otro parámetro', async () => {
  const texto = 'línea 1\n&id=otro#x ?text=no «ñ» 👩‍💻'
  const url = new URL(urlDeGrok(texto))
  expect(url.protocol + url.host + url.pathname).toBe('grokbot:app/v1/prompt')
  expect([...url.searchParams]).toEqual([['text', texto]])
  expect(url.hash).toBe('')
  await invocar('enviar-a-grok', texto)
  expect(electron.abrir).toHaveBeenCalledWith(urlDeGrok(texto))
})

it('solo está si algo atiende el enlace', async () => {
  expect(await invocar('grok-disponible')).toBe(true)
  electron.nombre.mockReturnValueOnce('')
  expect(await invocar('grok-disponible')).toBe(false)
})

it('no abre nada vacío, demasiado largo ni de otra ventana', async () => {
  await expect(invocar('enviar-a-grok', ' ')).rejects.toThrow()
  await expect(invocar('enviar-a-grok', 'a'.repeat(1_001))).rejects.toThrow()
  confiable = false
  await expect(invocar('enviar-a-grok', 'hola')).rejects.toThrow()
  expect(electron.abrir).not.toHaveBeenCalled()
})

it('recorta a 1.000 sin partir un emoji ni dejar controles', () => {
  expect(recortarParaGrok(' a\r\nb\u001b[0m\tc ')).toEqual({ texto: 'a\nb[0m\tc', recortado: false })
  const largo = recortarParaGrok(`${'a'.repeat(999)}😀b`)
  expect(largo).toEqual({ texto: 'a'.repeat(999), recortado: true })
  expect(() => urlDeGrok(recortarParaGrok('\ud800x').texto)).not.toThrow()
})
