import { readFile, rename, writeFile } from 'node:fs/promises'
import { z } from 'zod'

const registroSchema = z.object({ pid: z.number().int().gt(1), build: z.string().min(1).max(128) })

/** Junto al socket: de qué build es el daemon que lo tiene. */
export function daemonBuildPath(socket: string): string {
  return `${socket.replace(/\.sock$/, '')}.build`
}

/** Lo escribe el propio daemon, con el bloqueo de instancia en la mano y antes de escuchar. */
export async function writeDaemonBuild(socket: string, build: string, pid = process.pid): Promise<void> {
  const path = daemonBuildPath(socket)
  const temporal = `${path}.${pid}.tmp`
  await writeFile(temporal, `${JSON.stringify({ pid, build })}\n`, { mode: 0o600 })
  await rename(temporal, path)
}

/**
 * `null` si el daemon no dejó registro. Uno de un proceso que ya no existe
 * tampoco cuenta: detrás pudo arrancar un daemon anterior, que no escribe el suyo.
 */
export async function readDaemonBuild(socket: string): Promise<string | null> {
  try {
    const { pid, build } = registroSchema.parse(JSON.parse(await readFile(daemonBuildPath(socket), 'utf8')))
    process.kill(pid, 0)
    return build
  } catch {
    return null
  }
}
