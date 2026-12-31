import { randomBytes } from 'node:crypto'
import { access, chmod, lstat, mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertCurrentUserOwns, type EventoSenal } from '@estacion/protocol'

// La salida estándar de un hook `SessionStart` entra en la conversación: el
// script la cierra antes de hacer nada.
const FI_SENAL = `#!/bin/sh
# Generado por termd; se sobreescribe en cada arranque. Nunca escribe en stdout ni falla.
exec >/dev/null 2>&1
[ -n "$FI_SENAL_SOCK" ] && [ -n "$FI_SENAL_TOKEN" ] && [ -n "$ESTACION_SESSION" ] || exit 0
PATH=/usr/bin:/bin
LC_ALL=C
export PATH LC_ALL
ref=-; dir=-
if [ "$1" = inicio ] || [ "$1" = salida ]; then
  r=$(sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\\([0-9a-fA-F-]\\{36\\}\\)".*/\\1/p' | head -n 1)
  [ -n "$r" ] && ref=$r
  [ "$1" = inicio ] && [ -n "$CLAUDE_CONFIG_DIR" ] && dir=$(printf %s "$CLAUDE_CONFIG_DIR" | od -An -v -tx1 | tr -d ' \\n')
fi
printf '1 %s %s %s %s %s\\n' "$ESTACION_SESSION" "$FI_SENAL_TOKEN" "$1" "$ref" "$dir" | nc -U -w 1 "$FI_SENAL_SOCK"
exit 0
`

const HOOKS: ReadonlyArray<{ hook: string; matcher?: string; evento: EventoSenal }> = [
  { hook: 'SessionStart', evento: 'inicio' },
  { hook: 'UserPromptSubmit', evento: 'prompt' },
  { hook: 'Notification', matcher: 'permission_prompt', evento: 'permiso' },
  { hook: 'Notification', matcher: 'elicitation_dialog', evento: 'pregunta' },
  { hook: 'Notification', matcher: 'idle_prompt', evento: 'inactivo' },
  { hook: 'Stop', evento: 'fin' },
  { hook: 'StopFailure', evento: 'fallo' },
  { hook: 'SessionEnd', evento: 'salida' },
]

/** Entre comillas simples, para sh y zsh. */
export function citar(texto: string): string {
  return `'${texto.replaceAll("'", `'\\''`)}'`
}

/** `tema`: el de fi. El que el usuario tenga puede ser para otra terminal, y sobre el fondo contrario no se lee. */
function ajustesDeClaude(fiSenal: string, theme: 'dark' | 'light'): string {
  const hooks: Record<string, unknown[]> = {}
  for (const { hook, matcher, evento } of HOOKS) {
    const entrada = {
      ...(matcher === undefined ? {} : { matcher }),
      hooks: [{ type: 'command', command: `${citar(fiSenal)} ${evento}`, timeout: 5 }],
    }
    ;(hooks[hook] ??= []).push(entrada)
  }
  return `${JSON.stringify({ theme, hooks }, null, 2)}\n`
}

async function directorioPrivado(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const stat = await lstat(path)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`directorio inseguro: ${path}`)
  assertCurrentUserOwns(stat.uid, path)
  await chmod(path, 0o700)
}

/** Un `rename` sustituye el nombre sin seguir enlaces, y nadie llega a ver el archivo a medias. */
async function reemplazar(path: string, contenido: string, modo: number): Promise<void> {
  const temporal = `${path}.${randomBytes(8).toString('hex')}`
  try {
    const handle = await open(temporal, 'wx', modo)
    try {
      await handle.writeFile(contenido)
      await handle.chmod(modo)
    } finally {
      await handle.close()
    }
    await rename(temporal, path)
  } catch (error) {
    await rm(temporal, { force: true })
    throw error
  }
}

/** Junto a `claude-helper.mjs`, tanto en `dist` como dentro de la app empaquetada. */
export function rutaDeFiBucle(): string {
  const modulo = new URL(import.meta.url)
  return fileURLToPath(
    modulo.pathname.endsWith('.ts') ? new URL('../dist/fi-bucle.mjs', modulo) : new URL('./fi-bucle.mjs', modulo),
  )
}

/**
 * Escribe en cada arranque `senales/` y `bin/fi-bucle`, y devuelve las variables que
 * apuntan a ellos. Nunca lanza: `--settings` acepta JSON, así que `{}` deja a Claude como estaba.
 */
export async function escribirArchivosDeSenal(
  dataDir: string,
  entradaDelBucle: string = rutaDeFiBucle(),
): Promise<Record<string, string>> {
  const entorno: Record<string, string> = { FI_CLAUDE_SETTINGS: '{}' }
  const fiSenal = join(dataDir, 'senales', 'fi-senal')
  const ajustes = join(dataDir, 'senales', 'claude-settings.json')
  const ajustesClaro = join(dataDir, 'senales', 'claude-settings-claro.json')
  try {
    await directorioPrivado(dirname(fiSenal))
    await reemplazar(fiSenal, FI_SENAL, 0o755)
    await reemplazar(ajustes, ajustesDeClaude(fiSenal, 'dark'), 0o600)
    await reemplazar(ajustesClaro, ajustesDeClaude(fiSenal, 'light'), 0o600)
    entorno.FI_CLAUDE_SETTINGS = ajustes
    entorno.FI_CLAUDE_SETTINGS_CLARO = ajustesClaro
  } catch (error) {
    console.warn(`termd: sin hooks de Claude (${(error as Error).message})`)
  }
  const fiBucle = join(dataDir, 'bin', 'fi-bucle')
  // Sin el ejecutable, la terminal del bucle debe decir algo mejor que «command not found».
  const ejecutar = await access(entradaDelBucle).then(
    () => `ELECTRON_RUN_AS_NODE=1 exec ${citar(process.execPath)} ${citar(entradaDelBucle)} "$@"`,
    () => `echo 'fi-bucle: falta en esta instalación de fi; vuelve a instalarla.' >&2; exit 2`,
  )
  try {
    await directorioPrivado(dirname(fiBucle))
    await reemplazar(
      fiBucle,
      `#!/bin/sh
# Generado por termd; se sobreescribe en cada arranque.
${ejecutar}
`,
      0o755,
    )
    entorno.FI_BUCLE = fiBucle
  } catch (error) {
    console.warn(`termd: sin fi-bucle (${(error as Error).message})`)
  }
  return entorno
}
