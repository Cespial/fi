import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { root } from './packaging-paths.mjs'

if (process.platform !== 'darwin') {
  throw new Error('el paquete macOS arm64 solo se construye desde macOS')
}

function run(command, args, options = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolveRun()
      else reject(new Error(`${command} terminó con ${signal ?? `código ${code}`}`))
    })
  })
}

const directoryOnly = process.argv.slice(2).includes('--dir')
const environment = {
  ...process.env,
  CSC_IDENTITY_AUTO_DISCOVERY: 'false',
}

await run('npm', ['run', 'build'], { cwd: root, env: environment })

const builder = resolve(root, 'node_modules/electron-builder/out/cli/cli.js')
const arguments_ = ['--config', 'electron-builder.yml', '--mac', '--arm64', '--publish', 'never']
if (directoryOnly) arguments_.push('--dir')
await run(process.execPath, [builder, ...arguments_], {
  cwd: resolve(root, 'apps/estacion'),
  env: environment,
})
