import { access } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export async function findPackagedApp() {
  if (process.env.ESTACION_APP_PATH) return resolve(process.env.ESTACION_APP_PATH)

  const output = resolve(root, 'dist')
  // Solo fi.app: `dist/` puede conservar un Estacion.app de antes del renombre.
  for (const directory of ['mac-arm64', 'mac']) {
    const candidate = join(output, directory, 'fi.app')
    if (await exists(candidate)) return candidate
  }
  throw new Error(`no se encontró fi.app bajo ${output}`)
}

/** Falta si se compiló sin el SDK de macOS 26. */
export const dictadoCompilado = resolve(root, 'apps/estacion/dictado/dist/fi-dictado')

export function packagedPaths(appPath) {
  const contents = join(appPath, 'Contents')
  const resources = join(contents, 'Resources')
  const daemon = join(resources, 'daemon')
  return {
    appPath,
    contents,
    infoPlist: join(contents, 'Info.plist'),
    resources,
    asar: join(resources, 'app.asar'),
    executable: join(contents, 'MacOS', 'fi'),
    dictado: join(resources, 'dictado', 'fi-dictado'),
    daemon,
    daemonEntry: join(daemon, 'termd.mjs'),
    claudeHelperEntry: join(daemon, 'claude-helper.mjs'),
    bucleEntry: join(daemon, 'fi-bucle.mjs'),
    codexExecutable: join(
      daemon,
      'node_modules',
      '@openai',
      'codex-darwin-arm64',
      'vendor',
      'aarch64-apple-darwin',
      'bin',
      'codex',
    ),
  }
}
