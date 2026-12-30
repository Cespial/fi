import { execFile } from 'node:child_process'
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'

const execFileAsync = promisify(execFile)

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outfile = resolve(root, 'packages/daemon/dist/termd.mjs')
const claudeHelperOutfile = resolve(root, 'packages/daemon/dist/claude-helper.mjs')
const bucleOutfile = resolve(root, 'packages/daemon/dist/fi-bucle.mjs')
const claudeRuntimeProbeOutfile = resolve(root, 'packages/daemon/dist/.claude-runtime-probe-smoke.mjs')
const e2eOutfile = resolve(root, 'apps/estacion/e2e/dist/fake-termd.mjs')
const fakeMarker = 'ESTACION_E2E_FAKE_PROVIDER_V1'
const claudeSdkSpecifier = '@anthropic-ai/claude-agent-sdk'

await Promise.all([
  mkdir(dirname(outfile), { recursive: true }),
  mkdir(dirname(claudeHelperOutfile), { recursive: true }),
  mkdir(dirname(e2eOutfile), { recursive: true }),
])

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

const daemonBuild = await build({
  ...shared,
  entryPoints: [resolve(root, 'packages/daemon/src/main.ts')],
  outfile,
  external: ['node-pty'],
  // Reducimos solo espacios: conservar expresiones e identificadores mantiene
  // inspeccionable el contrato del protocolo y nombres útiles en los logs.
  minifySyntax: false,
  minifyWhitespace: true,
  minifyIdentifiers: false,
  metafile: true,
})

await build({
  ...shared,
  entryPoints: [resolve(root, 'packages/daemon/src/claude-helper.ts')],
  outfile: claudeHelperOutfile,
  external: [claudeSdkSpecifier],
})

// Corre en una terminal del usuario, sin el daemon: no arrastra nada suyo.
await build({
  ...shared,
  entryPoints: [resolve(root, 'packages/daemon/src/bucle/main.ts')],
  outfile: bucleOutfile,
})

// Este bundle vive bajo el árbol E2E, fuera de `files` y `extraResources` de
// electron-builder. Compartir el mismo build script impide que el gate dependa
// de tsx o de imports TypeScript en runtime.
await build({
  ...shared,
  entryPoints: [resolve(root, 'apps/estacion/e2e/fake-daemon-entry.ts')],
  outfile: e2eOutfile,
  external: ['node-pty'],
})
// El daemon falso busca `fi-bucle.mjs` a su lado, igual que el de producción.
await copyFile(bucleOutfile, resolve(dirname(e2eOutfile), 'fi-bucle.mjs'))

const productionSource = await readFile(outfile, 'utf8')
const helperSource = await readFile(claudeHelperOutfile, 'utf8')
if (productionSource.includes(fakeMarker)) {
  throw new Error('el provider falso E2E contaminó el daemon de producción')
}
if (productionSource.includes(claudeSdkSpecifier)) {
  throw new Error('termd no puede importar ni contener el SDK de Claude; debe vivir solo en claude-helper.mjs')
}
if (!productionSource.includes('claude-helper.mjs')) {
  throw new Error('termd no contiene la ruta explícita de claude-helper.mjs')
}
if (!productionSource.includes('fi-bucle.mjs')) {
  throw new Error('termd no contiene la ruta explícita de fi-bucle.mjs')
}
if (!helperSource.includes(claudeSdkSpecifier)) {
  throw new Error('claude-helper.mjs no conserva el import del SDK oficial empaquetado')
}
for (const input of Object.keys(daemonBuild.metafile.inputs)) {
  if (input.endsWith('/claude-adapter.ts') || input.endsWith('/claude-helper.ts')) {
    throw new Error(`termd incluyó código exclusivo del helper Claude: ${input}`)
  }
}

// Smoke sin CLI global ni secretos: usa el mismo ClaudeRuntime de termd contra
// el helper real. ClaudeHelperAdapter no resuelve probe() hasta confirmar que
// desapareció su PGID privado, incluidos posibles descendientes del SDK.
const helperEnvironment = {
  ELECTRON_RUN_AS_NODE: '1',
  HOME: process.env.HOME ?? '/var/empty',
  PATH: '/usr/bin:/bin',
  ANTHROPIC_API_KEY: 'estacion-build-probe-placeholder',
  ...(process.env.USER === undefined ? {} : { USER: process.env.USER }),
  ...(process.env.LOGNAME === undefined ? {} : { LOGNAME: process.env.LOGNAME }),
}
await build({
  ...shared,
  stdin: {
    contents: `
      import { ClaudeRuntime } from './src/claude-runtime.ts'
      const runtime = new ClaudeRuntime({ helperEntry: process.argv[2] })
      try {
        const result = await runtime.probe('native-compat')
        if (!result.available || result.version !== '0.3.227' || result.error !== null) {
          throw new Error('ClaudeRuntime no completó el probe aislado: ' + JSON.stringify(result))
        }
        process.stdout.write(JSON.stringify(result) + '\\n')
      } finally {
        await runtime.dispose()
      }
    `,
    resolveDir: resolve(root, 'packages/daemon'),
    sourcefile: 'claude-runtime-probe-smoke.ts',
    loader: 'ts',
  },
  outfile: claudeRuntimeProbeOutfile,
  logLevel: 'silent',
})
try {
  const { stdout: helperProbe } = await execFileAsync(
    process.execPath,
    [claudeRuntimeProbeOutfile, claudeHelperOutfile],
    {
      env: helperEnvironment,
      timeout: 10_000,
      maxBuffer: 64 * 1024,
    },
  )
  const result = JSON.parse(helperProbe.trim())
  if (result?.runtimeId !== 'claude-agent-sdk' || result?.available !== true || result?.version !== '0.3.227') {
    throw new Error('claude-helper.mjs no completó un probe limpio y acotado mediante ClaudeRuntime')
  }
} finally {
  await rm(claudeRuntimeProbeOutfile, { force: true })
}
