import { lstat, readdir } from 'node:fs/promises'

const MAX_STATE_ENTRIES = 100_000
const MAX_STATE_DEPTH = 64
const MAX_STATE_BYTES = 4 * 1024 * 1024 * 1024

/**
 * Comprueba estado creado por un runtime sin seguir enlaces. Los directorios
 * gestionados pueden contener transcripts y bases SQLite, pero nunca deben
 * convertirse en una puerta hacia rutas ajenas ni datos de otras cuentas.
 */
export async function isPrivateRuntimeState(path: string): Promise<boolean> {
  const uid = process.getuid?.()
  const pending: Array<{ path: string; depth: number }> = [{ path, depth: 0 }]
  let entries = 0
  let bytes = 0

  try {
    while (pending.length > 0) {
      const current = pending.pop()!
      if (++entries > MAX_STATE_ENTRIES || current.depth > MAX_STATE_DEPTH) return false
      const stat = await lstat(current.path)
      if (stat.isSymbolicLink() || (uid !== undefined && stat.uid !== uid) || (stat.mode & 0o077) !== 0) return false

      if (stat.isFile()) {
        if (stat.nlink !== 1) return false
        bytes += stat.size
        if (bytes > MAX_STATE_BYTES) return false
        continue
      }
      if (!stat.isDirectory()) return false

      for (const entry of await readdir(current.path)) {
        pending.push({ path: `${current.path}/${entry}`, depth: current.depth + 1 })
      }
    }
    return true
  } catch {
    // Desaparición o sustitución concurrente: no se conserva algo que ya no
    // coincide con lo inspeccionado.
    return false
  }
}
