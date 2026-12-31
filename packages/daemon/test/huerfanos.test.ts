import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ejecutar, identificar, terminarHuerfano } from '../src/bucle/proceso.js'
import { leerGuardado } from '../src/rutinas/estado.js'
import { Rutinas, type DepsRutinas } from '../src/rutinas/rutinas.js'

let raiz: string
/** Solo lo que lanzan estas pruebas. */
let pids: number[]

beforeEach(() => {
  raiz = realpathSync(mkdtempSync(join(tmpdir(), 'fi-huerfanos-')))
  pids = []
})
afterEach(() => {
  for (const pid of pids) if (vive(pid)) process.kill(pid, 'SIGKILL')
  rmSync(raiz, { recursive: true, force: true })
})

function vive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Un agente en su propio grupo, con un hijo que ignora la señal amable. */
async function agenteSuelto(): Promise<{ pid: number; hijo: number }> {
  const archivo = join(raiz, 'hijo')
  const guion = `sh -c 'trap "" TERM; while :; do sleep 1; done' & echo $! > '${archivo}'; wait`
  const { pid } = spawn('/bin/sh', ['-c', guion], { detached: true, stdio: 'ignore' })
  pids.push(pid!)
  await vi.waitFor(() => expect(readFileSync(archivo, 'utf8')).toMatch(/\n$/), { timeout: 5_000 })
  const hijo = Number(readFileSync(archivo, 'utf8'))
  pids.push(hijo)
  return { pid: pid!, hijo }
}

it('termina el agente huérfano con todo su grupo', async () => {
  const { pid, hijo } = await agenteSuelto()
  await terminarHuerfano((await identificar(pid))!, 300)
  expect([vive(pid), vive(hijo)]).toEqual([false, false])
})

it('si el pid es ahora de otro proceso no toca nada', async () => {
  const { pid, hijo } = await agenteSuelto()
  await terminarHuerfano({ pid, inicio: 'Thu Jan  1 00:00:00 1970' }, 300)
  expect([vive(pid), vive(hijo)]).toEqual([true, true])
  // Ni a uno que no es la cabeza de su grupo, como los que lanza `ejecutar`.
  await terminarHuerfano((await identificar(hijo))!, 300)
  expect([vive(pid), vive(hijo)]).toEqual([true, true])
  expect(await identificar(2 ** 30)).toBeNull()
})

it('si el daemon muere antes de apuntar al agente, el agente no llega a empezar', async () => {
  // Hace de daemon: otro proceso de verdad, para poder matarlo justo entre el lanzamiento y el apunte.
  const daemon = join(raiz, 'daemon.mjs')
  const proceso = JSON.stringify(fileURLToPath(new URL('../src/bucle/proceso.ts', import.meta.url)))
  const agente = JSON.stringify(['/bin/sh', '-c', `echo sí > '${join(raiz, 'empezó')}'; exec sleep 30`])
  const contents = `import { ejecutar } from ${proceso}
    await ejecutar(${agente}, {
      carpeta: ${JSON.stringify(raiz)}, entorno: {}, entrada: 'Mira.', limiteMs: 30_000, graciaMs: 300,
      detener: new AbortController().signal, alRecibir() {},
      alEmpezar: (pid) => { console.log(pid); return new Promise(() => {}) },
    })`
  buildSync({ stdin: { contents, resolveDir: raiz }, bundle: true, platform: 'node', format: 'esm', outfile: daemon })
  const falso = spawn(process.execPath, [daemon], { stdio: ['ignore', 'pipe', 'inherit'] })
  pids.push(falso.pid!)
  const [salida] = (await once(falso.stdout, 'data')) as [Buffer]
  const pid = Number(salida.toString())
  pids.push(pid)
  falso.kill('SIGKILL')
  await vi.waitFor(() => expect(vive(pid)).toBe(false), { timeout: 5_000 })
  expect(existsSync(join(raiz, 'empezó'))).toBe(false)
})

const configurar = () => {
  mkdirSync(join(raiz, 'casa/.fi'), { recursive: true })
  mkdirSync(join(raiz, 'casa/repo'))
  const config = {
    agentes: [{ id: 'c', nombre: 'C', comando: 'claude', integracion: 'claude' }],
    proyectos: [
      {
        id: 'p',
        nombre: 'P',
        carpeta: '~/repo',
        rutinas: [{ id: 'r', nombre: 'R', agente: 'c', cada: '15m', encargo: 'Mira.' }],
      },
    ],
  }
  writeFileSync(join(raiz, 'casa/.fi/config.json'), JSON.stringify(config), { mode: 0o600 })
  // Nadie lo llega a correr.
  writeFileSync(
    join(raiz, 'rutinas.json'),
    JSON.stringify({ version: 1, dia: '', total: 0, rutinas: {}, bandeja: [], binarios: { claude: '/bin/false' } }),
  )
}
const crear = (correr: DepsRutinas['correr']) =>
  new Rutinas({
    home: join(raiz, 'casa'),
    carpetaDeDatos: raiz,
    entorno: {},
    avisarFallo: () => {},
    bateriaBaja: async () => false,
    rutaDelShell: async () => null,
    correr,
  })
const guardado = () => leerGuardado(join(raiz, 'rutinas.json'))

it('mientras corre queda apuntado quién es, y al acabar se olvida', async () => {
  configurar()
  let alSoltarlo: unknown
  const rutinas = crear(async (_definicion, detener, alEmpezar) => {
    await ejecutar(['/bin/sleep', '30'], {
      carpeta: raiz,
      entorno: {},
      limiteMs: 30_000,
      graciaMs: 300,
      detener,
      alRecibir: () => {},
      alEmpezar: (pid) => {
        pids.push(pid)
        return alEmpezar(pid).then(() => {
          alSoltarlo = guardado().agente
        })
      },
    })
    return { resultado: 'detenida', frase: '', registro: null }
  })
  rutinas.activar('p', 'r', rutinas.estado().rutinas[0]!.huella)
  await vi.waitFor(() => expect(guardado().agente).not.toBeNull(), { timeout: 5_000 })
  expect(guardado().agente).toEqual(await identificar(pids[0]!))
  await vi.waitFor(() => expect(alSoltarlo).toEqual(guardado().agente))
  rutinas.pausar('p', 'r')
  await vi.waitFor(() => expect(rutinas.corriendo).toBe(false), { timeout: 5_000 })
  expect(guardado().agente).toBeNull()
  await rutinas.cerrar()
})

it('al arrancar tras una caída lo termina antes de correr otra', async () => {
  configurar()
  const { pid, hijo } = await agenteSuelto()
  const vivoAlCorrer: boolean[] = []
  const antes = crear(async () => ({ resultado: 'nada', frase: '', registro: null }))
  const { huella } = antes.estado().rutinas[0]!
  await antes.cerrar()
  const estado = { huella, hoy: 1, inicio: null, ultima: null, errores: 0, pausa: null }
  writeFileSync(
    join(raiz, 'rutinas.json'),
    JSON.stringify({ ...guardado(), rutinas: { 'p/r': estado }, agente: await identificar(pid) }),
  )
  const despues = crear(async () => {
    vivoAlCorrer.push(vive(pid) || vive(hijo))
    return { resultado: 'nada', frase: '', registro: null }
  })
  despues.iniciar()
  await vi.waitFor(() => expect(vivoAlCorrer).toEqual([false]), { timeout: 12_000 })
  expect(guardado().agente).toBeNull()
  await despues.cerrar()
})
