import { execFile } from 'node:child_process'
import { DaemonClient } from '@estacion/client'
import { isSocketLive } from '@estacion/protocol'

const CONSULTA_MS = 5_000
const SOLTAR_SOCKET_MS = 5_000
/** El daemon se da 15 s para cerrar sus procesos antes de salir por su cuenta. */
const SALIR_MS = 17_000
const POLL_MS = 50

/**
 * `dudoso`: no se pudo comprobar qué es o qué hace, y no se tocó. `no-cierra`:
 * recibió la señal, pero sigue atendiendo su socket.
 */
export type Cierre = 'cerrado' | 'ocupado' | 'dudoso' | 'no-cierra'

function ejecutar(programa: string, argumentos: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(programa, argumentos, { timeout: CONSULTA_MS, encoding: 'utf8' }, (error, salida) => {
      if (error) reject(error)
      else resolve(salida)
    })
  })
}

/** El único proceso de este usuario que tiene ESE socket, y solo si es un termd. */
async function pidDelDaemon(path: string, entrada: string): Promise<number | null> {
  const uid = String(process.getuid!())
  const pids = (await ejecutar('/usr/sbin/lsof', ['-t', '-a', '-U', '-u', uid, '--', path])).trim().split(/\s+/)
  const pid = Number(pids[0])
  if (pids.length !== 1 || !Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return null
  const linea = await ejecutar('/bin/ps', ['-ww', '-o', 'uid=', '-o', 'command=', '-p', String(pid)])
  const [, dueno, comando] = /^\s*(\d+)\s+(.+?)\s*$/.exec(linea) ?? []
  if (dueno !== uid || comando === undefined) return null
  // El de otra versión, o el de Estación, vive en otra carpeta con el mismo nombre.
  return comando.endsWith('/termd.mjs') || comando.endsWith(` ${entrada}`) ? pid : null
}

/** Le pregunta al daemon por sus terminales, chats y rutinas. Rechaza si no contesta a todo. */
function estaOcupado(client: DaemonClient): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let sesiones: boolean | undefined
    let chats: boolean | undefined
    // Un daemon sin rutinas no las menciona.
    let rutinas: boolean | undefined = client.hasCapability('routines') ? undefined : false
    const terminar = (concluir: () => void) => {
      clearTimeout(plazo)
      for (const baja of bajas) baja()
      concluir()
    }
    const revisar = () => {
      if (sesiones === undefined || chats === undefined || rutinas === undefined) return
      const ocupado = sesiones || chats || rutinas
      terminar(() => resolve(ocupado))
    }
    const plazo = setTimeout(() => terminar(() => reject(new Error('el daemon no contestó'))), CONSULTA_MS)
    const bajas = [
      client.onSessions((lista) => {
        // Una que terminó también cuenta: su resultado sigue en pantalla hasta que se cierre.
        sesiones = lista.length > 0
        revisar()
      }),
      client.onChats((lista) => {
        chats = lista.some(({ estado }) => estado !== 'waiting')
        revisar()
      }),
      client.onRoutines((estado) => {
        // La que está corriendo; las demás esperan en disco al daemon siguiente.
        rutinas = estado.rutinas.some(({ corriendo }) => corriendo)
        revisar()
      }),
      client.onError((error) => terminar(() => reject(error))),
      client.onStatus(() => terminar(() => reject(new Error('el daemon se desconectó')))),
    ]
    client.list()
    client.chatList()
  })
}

function existe(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/** Espera hasta que `listo` o hasta el plazo; dice si llegó a estarlo. */
async function esperar(plazoMs: number, listo: () => boolean | Promise<boolean>): Promise<boolean> {
  const limite = Date.now() + plazoMs
  while (!(await listo())) {
    if (Date.now() >= limite) return false
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
  return true
}

/**
 * Cierra con SIGTERM, nunca con SIGKILL, el daemon que atiende `path`. La misma
 * conexión sigue abierta de principio a fin: si se cae, el proceso identificado
 * pudo cambiar y no se le manda nada. Nunca rechaza.
 */
export async function cerrarDaemon(
  path: string,
  entrada: string,
  { aunqueEsteOcupado }: { aunqueEsteOcupado: boolean },
): Promise<Cierre> {
  const client = new DaemonClient(path)
  let perdido = false
  let pid: number | null
  try {
    await client.connect()
    client.onStatus(() => {
      perdido = true
    })
    if (!aunqueEsteOcupado && (await estaOcupado(client))) return 'ocupado'
    pid = await pidDelDaemon(path, entrada)
    if (pid === null) return 'dudoso'
    // Identificarlo tarda: se vuelve a preguntar justo antes de la señal por si
    // apareció una terminal mientras tanto.
    if (!aunqueEsteOcupado && (await estaOcupado(client))) return 'ocupado'
    if (perdido) throw new Error('el daemon se desconectó')
    process.kill(pid, 'SIGTERM')
  } catch (error) {
    // Si murió solo, no queda nada que cerrar.
    if (!(await isSocketLive(path).catch(() => true))) return 'cerrado'
    console.warn('no se cerró el daemon anterior:', error)
    return 'dudoso'
  } finally {
    client.close()
  }

  const proceso = pid
  try {
    if (!(await esperar(SOLTAR_SOCKET_MS, async () => !existe(proceso) || !(await isSocketLive(path))))) {
      return 'no-cierra'
    }
  } catch (error) {
    console.warn('no se pudo comprobar el cierre del daemon anterior:', error)
    return 'no-cierra'
  }
  // Suelta el socket enseguida; el bloqueo de instancia, al acabar con sus procesos.
  await esperar(SALIR_MS, () => !existe(proceso))
  return 'cerrado'
}
