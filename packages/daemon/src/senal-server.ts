import { timingSafeEqual } from 'node:crypto'
import { chmod } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import {
  clearStaleSocket,
  ensureSocketDir,
  EVENTOS_SENAL,
  prefillSchema,
  sessionAttentionSchema,
  type EventoSenal,
  type SessionAttention,
} from '@estacion/protocol'
import type { Senal } from './atencion.js'
import { escribirArchivosDeSenal } from './senales-archivos.js'

const MAX_CONEXIONES = 16
const PLAZO_CONEXION_MS = 2_000
const MAX_EVENTOS_POR_SEGUNDO = 20
/** Tope de `CLAUDE_CONFIG_DIR`: con 320 sesiones retenidas la lista de estados sigue cabiendo en una trama. */
const MAX_CONFIG_DIR_BYTES = 1_024
/** Lo más largo es un comando de 4.096 bytes (un `dir` máximo ocupa 2.048 dígitos hex); lo demás cabe de sobra en 256. */
const MAX_LINEA_BYTES = 4_096 + 256
const LINEA = /^1 ([0-9a-f]{16}) ([0-9a-f]{32}) ([a-z-]{1,32}) ([0-9a-fA-F-]{36}|-) ((?:[0-9a-f]{2})+|-)$/
/** El texto va tal cual: es lo último de la línea. */
const LINEA_COMANDO = /^1 ([0-9a-f]{16}) ([0-9a-f]{32}) comando (.*)$/s

/** Lo que el servidor necesita de una sesión. */
export interface ReceptorSenal {
  readonly viva: boolean
  readonly tokenSenal: string
  recibirSenal(senal: Senal): void
  /** `null`: ejecutó algo que no se puede volver a escribir en un prompt. */
  anotarComando(comando: string | null): void
}

interface Remitente {
  sesion: string
  token: string
}

interface LineaSenal extends Remitente {
  evento: EventoSenal
  agente: SessionAttention['agentSession']
}

/** `latin1`: un carácter por byte, como llega del socket. `null` = no es UTF-8. */
function comoUtf8(latin1: string): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(latin1, 'latin1'))
  } catch {
    return null
  }
}

/** Lo que el shim de zsh dice al ejecutar cada línea. */
export function leerLineaDeComando(linea: string): (Remitente & { comando: string | null }) | null {
  const [, sesion, token, texto] = LINEA_COMANDO.exec(linea) ?? []
  if (sesion === undefined || token === undefined || texto === undefined) return null
  return { sesion, token, comando: prefillSchema.safeParse(comoUtf8(texto)).data ?? null }
}

/** `undefined` = ruta inválida: la línea entera se descarta. */
function leerConfigDir(hex: string): string | null | undefined {
  if (hex === '-') return null
  const bytes = Buffer.from(hex, 'hex')
  if (bytes.length > MAX_CONFIG_DIR_BYTES) return undefined
  try {
    const ruta = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    return ruta.startsWith('/') && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(ruta) ? ruta : undefined
  } catch {
    return undefined
  }
}

export function leerLineaDeSenal(linea: string): LineaSenal | null {
  const [, sesion, token, evento, ref, dir] = LINEA.exec(linea) ?? []
  if (sesion === undefined || token === undefined || ref === undefined || dir === undefined) return null
  if (!(EVENTOS_SENAL as readonly (string | undefined)[]).includes(evento)) return null
  const configDir = leerConfigDir(dir)
  if (configDir === undefined) return null
  // El mismo esquema con que la leerá el cliente: un uuid que no lo cumpla
  // cerraría su conexión con el daemon.
  const agente = sessionAttentionSchema.shape.agentSession.safeParse(ref === '-' ? null : { ref, configDir })
  if (!agente.success) return null
  return { sesion, token, evento: evento as EventoSenal, agente: agente.data }
}

/** Socket local por el que los hooks de Claude y `fi-bucle` dicen en qué van. Una línea por conexión. */
export class SenalServer {
  #server: Server | undefined
  #conexiones = new Set<Socket>()
  #ritmo = new WeakMap<ReceptorSenal, { desde: number; eventos: number }>()

  constructor(private readonly buscar: (id: string) => ReceptorSenal | undefined) {}

  async listen(path: string): Promise<void> {
    await ensureSocketDir(path)
    await clearStaleSocket(path)
    const server = createServer((socket) => this.#atender(socket))
    server.maxConnections = MAX_CONEXIONES
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(path, () => {
        server.off('error', reject)
        resolve()
      })
    })
    // Sin oyente, un error posterior del socket tumbaría el daemon y sus terminales.
    server.on('error', (error) => console.warn(`termd: falló el socket de señales (${error.message})`))
    this.#server = server
    await chmod(path, 0o600)
  }

  async close(): Promise<void> {
    const server = this.#server
    this.#server = undefined
    if (server === undefined) return
    const cerrado = new Promise<void>((resolve) => server.close(() => resolve()))
    for (const socket of this.#conexiones) socket.destroy()
    await cerrado
  }

  #atender(socket: Socket): void {
    this.#conexiones.add(socket)
    const plazo = setTimeout(() => socket.destroy(), PLAZO_CONEXION_MS)
    socket.once('close', () => {
      clearTimeout(plazo)
      this.#conexiones.delete(socket)
    })
    socket.on('error', () => socket.destroy())
    let recibido = ''
    const leer = (trozo: Buffer) => {
      recibido += trozo.toString('latin1')
      const fin = recibido.indexOf('\n')
      if (fin === -1 && recibido.length <= MAX_LINEA_BYTES) return
      socket.off('data', leer)
      if (fin !== -1 && fin <= MAX_LINEA_BYTES) this.#recibir(recibido.slice(0, fin))
      // `nc` espera a que cerremos: hacerlo ya le devuelve el control al hook.
      socket.destroy()
    }
    socket.on('data', leer)
  }

  #recibir(texto: string): void {
    const comando = leerLineaDeComando(texto)
    // Fuera del cupo de eventos: no avisa a nadie, y perder uno dejaría el anterior como último.
    if (comando !== null) return this.#autenticar(comando)?.anotarComando(comando.comando)
    const linea = leerLineaDeSenal(texto)
    if (linea === null) return
    const receptor = this.#autenticar(linea)
    if (receptor === undefined || !this.#dentroDelRitmo(receptor)) return
    receptor.recibirSenal({ tipo: 'evento', evento: linea.evento, agente: linea.agente })
  }

  #autenticar({ sesion, token }: Remitente): ReceptorSenal | undefined {
    const receptor = this.buscar(sesion)
    if (receptor === undefined || !receptor.viva) return undefined
    return timingSafeEqual(Buffer.from(receptor.tokenSenal, 'hex'), Buffer.from(token, 'hex')) ? receptor : undefined
  }

  #dentroDelRitmo(receptor: ReceptorSenal): boolean {
    const ahora = Date.now()
    const ritmo = this.#ritmo.get(receptor)
    if (ritmo === undefined || ahora - ritmo.desde >= 1_000) {
      this.#ritmo.set(receptor, { desde: ahora, eventos: 1 })
      return true
    }
    ritmo.eventos++
    return ritmo.eventos <= MAX_EVENTOS_POR_SEGUNDO
  }
}

/** Lo que el lanzador pudo heredar de otra terminal de fi apunta a OTRO daemon. */
const VARIABLES_DE_SENAL = ['FI_SENAL_SOCK', 'FI_SENAL_TOKEN', 'FI_CLAUDE_SETTINGS', 'FI_BUCLE'] as const

export interface Senalizacion {
  /** Variables para las terminales. Sin socket no hay `FI_SENAL_SOCK`; sin `fi-bucle.mjs`, no hay `FI_BUCLE`. */
  readonly entorno: Record<string, string>
  close(): Promise<void>
}

/** Nunca lanza: sin señales fi pierde los estados ciertos, no las terminales. */
export async function iniciarSenalizacion(
  dataDir: string,
  socketDelDaemon: string,
  buscar: (id: string) => ReceptorSenal | undefined,
): Promise<Senalizacion> {
  for (const nombre of VARIABLES_DE_SENAL) delete process.env[nombre]
  const entorno = await escribirArchivosDeSenal(dataDir)
  const servidor = new SenalServer(buscar)
  const path = join(dirname(socketDelDaemon), 'senal-v1.sock')
  try {
    await servidor.listen(path)
    entorno.FI_SENAL_SOCK = path
  } catch (error) {
    console.warn(`termd: sin señales de agentes (${(error as Error).message})`)
    await servidor.close()
  }
  return { entorno, close: () => servidor.close() }
}
