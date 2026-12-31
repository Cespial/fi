import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dist = resolve(root, 'packages/daemon/dist')
const outfile = resolve(dist, 'termd.mjs')

// Lo que dejó una compilación anterior no puede acabar en el paquete.
await rm(dist, { recursive: true, force: true })
await mkdir(dist, { recursive: true })

const shared = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  legalComments: 'none',
  sourcemap: false,
  minify: false,
  logLevel: 'info',
}

await build({
  ...shared,
  entryPoints: [resolve(root, 'packages/daemon/src/main.ts')],
  outfile,
  external: ['node-pty'],
  // Reducimos solo espacios: conservar expresiones e identificadores mantiene
  // inspeccionable el contrato del protocolo y nombres útiles en los logs.
  minifySyntax: false,
  minifyWhitespace: true,
  minifyIdentifiers: false,
})

// Corre en una terminal del usuario, sin el daemon: no arrastra nada suyo.
await build({
  ...shared,
  entryPoints: [resolve(root, 'packages/daemon/src/bucle/main.ts')],
  outfile: resolve(dist, 'fi-bucle.mjs'),
})

if (!(await readFile(outfile, 'utf8')).includes('fi-bucle.mjs')) {
  throw new Error('termd no contiene la ruta explícita de fi-bucle.mjs')
}
