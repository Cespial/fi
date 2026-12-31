import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it, vi } from 'vitest'
import type { TandaConversaciones } from '../src/shared/conversaciones.js'
import { escribirClaude, escribirCodex, idInventado } from './helpers/conversaciones-inventadas.js'

const hilo = vi.hoisted(() => ({ parentPort: null as unknown, workerData: null as unknown }))
vi.mock('node:worker_threads', () => ({
  get parentPort() {
    return hilo.parentPort
  },
  get workerData() {
    return hilo.workerData
  },
}))

const raiz = await mkdtemp(join(tmpdir(), 'fi-trabajador-'))
afterAll(() => rm(raiz, { recursive: true, force: true }))

it('contesta por tandas a la última búsqueda, con lo justo para pintar y retomar', async () => {
  const claude = join(raiz, 'claude')
  const codex = join(raiz, 'codex')
  const turnos = [{ usuario: 'hola', agente: 'el aguacate' }]
  for (const n of [1, 2]) await escribirClaude(claude, { n, carpeta: '/casa/app', fecha: 10_000 - n, turnos })
  await escribirCodex(codex, { n: 3, carpeta: '/casa', fecha: 5_000, usuario: 'hola', agente: 'aguacate' })
  const cuenta = join(raiz, '.claude-dos')
  await escribirClaude(cuenta, {
    n: 4,
    carpeta: '/casa/app',
    fecha: 1_000,
    turnos: [{ usuario: 'el informe' }, ...turnos],
    titulo: 'Fruta',
  })
  const puerto = Object.assign(new EventEmitter(), { postMessage: vi.fn<(tanda: TandaConversaciones) => void>() })
  hilo.parentPort = puerto
  hilo.workerData = {
    indice: join(raiz, 'indice.json'),
    claude: { carpeta: claude, porDefecto: true },
    codex: { carpeta: codex, porDefecto: false },
    cuentas: raiz,
  }
  await import('../src/main/conversaciones/trabajador.js')

  puerto.emit('message', { n: 1, consulta: 'agua', carpeta: null, arranques: ['el informe'] })
  puerto.emit('message', { n: 2, consulta: 'aguacate', carpeta: null, arranques: ['el informe'] })
  await vi.waitFor(() => expect(puerto.postMessage.mock.lastCall?.[0].fin).toBe('completa'))
  const tandas = puerto.postMessage.mock.calls.map(([tanda]) => tanda)
  expect(new Set(tandas.map(({ n }) => n))).toEqual(new Set([2]))
  const halladas = tandas.flatMap((tanda) => tanda.halladas)
  expect(halladas.map(({ id, configDir }) => [id, configDir])).toEqual([
    [idInventado(1), null],
    [idInventado(2), null],
    [idInventado(3), codex],
    [idInventado(4), cuenta],
  ])
  expect(halladas[0]).toEqual({
    id: idInventado(1),
    agente: 'claude',
    carpeta: '/casa/app',
    fecha: 9_999,
    titulo: 'hola',
    trozo: 'el aguacate',
    configDir: null,
  })
  expect(halladas[3]!.titulo).toBe('Fruta')
  puerto.postMessage.mockClear()
  puerto.emit('message', { n: 3, consulta: null, carpeta: null, arranques: ['el informe'] })
  await new Promise((seguir) => setTimeout(seguir, 50))
  expect(puerto.postMessage).not.toHaveBeenCalled()
})
