// node-pty 1.1.0 publica prebuilds/*/spawn-helper sin el bit de ejecución, y
// ni su `install` ni su `postinstall` lo reparan: prebuild.js sale con 0 al
// encontrar los prebuilds y post-install.js solo limpia build/Release. Sin el
// bit, cada intento de abrir una PTY muere con `posix_spawnp failed`.
// Arreglado upstream en 1.2.0-beta.15; borrar este script cuando 1.2.0 sea
// estable. Nunca debe hacer fallar la instalación: sale con 0 pase lo que pase.
import { chmodSync, globSync } from 'node:fs'
import { createRequire } from 'node:module'

try {
  const require = createRequire(import.meta.url)
  const dir = require.resolve('node-pty/package.json').replace(/\/package\.json$/, '')
  const helpers = globSync(`${dir}/prebuilds/*/spawn-helper`)
  for (const helper of helpers) chmodSync(helper, 0o755)
  console.log(`node-pty: bit de ejecución restaurado en ${helpers.length} spawn-helper`)
} catch (error) {
  console.warn(`node-pty: no se pudo restaurar spawn-helper (${error.message})`)
}
