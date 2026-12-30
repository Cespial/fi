import { spawn } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { findPackagedApp, root } from './packaging-paths.mjs'

if (process.platform !== 'darwin') throw new Error('ditto solo está disponible en macOS')

const appPath = await findPackagedApp()
const output = resolve(root, 'dist/fi-macos-arm64-unsigned.zip')
await rm(output, { force: true })

await new Promise((resolveArchive, reject) => {
  const child = spawn('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', appPath, output], {
    stdio: 'inherit',
  })
  child.once('error', reject)
  child.once('exit', (code, signal) => {
    if (code === 0) resolveArchive()
    else reject(new Error(`ditto terminó con ${signal ?? `código ${code}`}`))
  })
})

console.log(`archivo unsigned: ${output}`)
