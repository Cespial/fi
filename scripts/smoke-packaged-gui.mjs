import { execFile, spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { findPackagedApp, packagedPaths } from './packaging-paths.mjs'

const STARTUP_TIMEOUT_MS = 20_000
const STABILITY_MS = 1_500
const CLEANUP_TIMEOUT_MS = 3_000
const execFileAsync = promisify(execFile)

function processExists(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

async function freeLoopbackPort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no se pudo reservar un puerto loopback')
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  return address.port
}

async function waitForBrowserWindow(port, child, socketPath, spawnFailure) {
  const endpoint = `http://127.0.0.1:${port}/json/list`
  const deadline = Date.now() + STARTUP_TIMEOUT_MS
  let target
  while (Date.now() < deadline) {
    if (spawnFailure.current !== undefined) throw spawnFailure.current
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`fi salió durante el arranque (${child.exitCode ?? child.signalCode})`)
    }
    try {
      const response = await globalThis.fetch(endpoint, { signal: globalThis.AbortSignal.timeout(500) })
      if (response.ok) {
        const targets = await response.json()
        target = targets.find(
          (candidate) =>
            candidate.type === 'page' &&
            candidate.title === 'fi' &&
            typeof candidate.url === 'string' &&
            candidate.url.startsWith('estacion:'),
        )
        if (target !== undefined) {
          await access(socketPath)
          break
        }
      }
    } catch {
      // El endpoint y el socket aparecen en momentos distintos durante el arranque.
    }
    await delay(100)
  }
  if (target === undefined) throw new Error(`no apareció una BrowserWindow empaquetada en ${STARTUP_TIMEOUT_MS} ms`)

  await delay(STABILITY_MS)
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(`fi no sobrevivió la ventana de estabilidad (${child.exitCode ?? child.signalCode})`)
  }
  const response = await globalThis.fetch(endpoint, { signal: globalThis.AbortSignal.timeout(1_000) })
  const targets = response.ok ? await response.json() : []
  if (!targets.some((candidate) => candidate.id === target.id && candidate.type === 'page')) {
    throw new Error('la BrowserWindow desapareció durante la ventana de estabilidad')
  }
  return target
}

async function pidsUsingSocket(socketPath) {
  try {
    const { stdout } = await execFileAsync('/usr/sbin/lsof', ['-t', '--', socketPath])
    return stdout
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(Number)
      .filter((pid) => Number.isSafeInteger(pid) && pid > 1)
  } catch (error) {
    if (error.code === 1) return []
    throw error
  }
}

async function stopProcess(pid) {
  try {
    process.kill(pid, 'SIGTERM')
  } catch (error) {
    if (error.code === 'ESRCH') return
    throw error
  }
  const deadline = Date.now() + CLEANUP_TIMEOUT_MS
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
      await delay(50)
    } catch (error) {
      if (error.code === 'ESRCH') return
      throw error
    }
  }
  process.kill(pid, 'SIGKILL')
  const forcedDeadline = Date.now() + 1_000
  while (Date.now() < forcedDeadline) {
    try {
      process.kill(pid, 0)
      await delay(50)
    } catch (error) {
      if (error.code === 'ESRCH') return
      throw error
    }
  }
  throw new Error(`el proceso ${pid} sobrevivió al cleanup del smoke GUI`)
}

async function processTable() {
  const { stdout } = await execFileAsync('/bin/ps', ['-axo', 'pid=,ppid=,command='])
  return stdout
    .split('\n')
    .map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map((match) => ({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }))
}

function descendantsOf(table, roots) {
  const descendants = new Set()
  let frontier = [...roots]
  while (frontier.length > 0) {
    const parents = new Set(frontier)
    frontier = table.filter((entry) => parents.has(entry.ppid) && !descendants.has(entry.pid)).map((entry) => entry.pid)
    for (const pid of frontier) descendants.add(pid)
  }
  return [...descendants]
}

async function stopChild(child) {
  if (child.pid === undefined || !processExists(child.pid)) return
  child.kill('SIGTERM')
  const exited = new Promise((resolve) => child.once('exit', resolve))
  await Promise.race([exited, delay(CLEANUP_TIMEOUT_MS)])
  if (!processExists(child.pid)) return
  child.kill('SIGKILL')
  await Promise.race([exited, delay(1_000)])
  if (processExists(child.pid)) throw new Error(`Electron ${child.pid} sobrevivió al cleanup del smoke GUI`)
}

const temporaryHome = await realpath(await mkdtemp('/tmp/estacion-package-gui-smoke-'))

/**
 * `--de-fondo`: prueba un clon que macOS no puede activar, para no quitarle el
 * foco a quien trabaja en este Mac. Cambia el Info.plist, así que rompe la
 * firma: solo sirve con builds locales sin firmar.
 */
async function clonDeFondo(app) {
  const clon = join(temporaryHome, 'fi.app')
  await execFileAsync('/bin/cp', ['-cR', app, clon])
  const plist = join(clon, 'Contents/Info.plist')
  await execFileAsync('/usr/bin/plutil', ['-replace', 'LSBackgroundOnly', '-bool', 'true', plist])
  await execFileAsync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', clon])
  return clon
}

const empaquetada = await findPackagedApp()
const paths = packagedPaths(process.argv.includes('--de-fondo') ? await clonDeFondo(empaquetada) : empaquetada)
const userData = join(temporaryHome, 'user-data')
const temporaryFiles = join(temporaryHome, 'tmp')
const socketPath = join(userData, 'daemon-v3.sock')
await Promise.all([mkdir(userData, { recursive: true }), mkdir(temporaryFiles, { recursive: true })])
const remoteDebuggingPort = await freeLoopbackPort()
let standardOutput = ''
let standardError = ''

const environment = {
  HOME: temporaryHome,
  PATH: '/usr/bin:/bin',
  TMPDIR: temporaryFiles,
}
for (const key of ['USER', 'LOGNAME', 'SHELL', 'LANG']) {
  if (process.env[key] !== undefined) environment[key] = process.env[key]
}
for (const [key, value] of Object.entries(process.env)) {
  if (key.startsWith('LC_') && value !== undefined) environment[key] = value
}
if ('ELECTRON_RUN_AS_NODE' in environment) throw new Error('el smoke GUI no puede ejecutar Electron como Node')

const child = spawn(
  paths.executable,
  [
    `--user-data-dir=${userData}`,
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${remoteDebuggingPort}`,
    '--no-first-run',
  ],
  { detached: true, env: environment, stdio: ['ignore', 'pipe', 'pipe'] },
)
const spawnFailure = { current: undefined }
child.once('error', (error) => {
  spawnFailure.current = error
})
child.stdout.setEncoding('utf8').on('data', (chunk) => {
  standardOutput += chunk
})
child.stderr.setEncoding('utf8').on('data', (chunk) => {
  standardError += chunk
})

try {
  const target = await waitForBrowserWindow(remoteDebuggingPort, child, socketPath, spawnFailure)
  console.log(`smoke GUI válido: BrowserWindow empaquetada estable (${target.title || target.url})`)
} catch (error) {
  const diagnostics = [standardOutput && `stdout:\n${standardOutput}`, standardError && `stderr:\n${standardError}`]
    .filter(Boolean)
    .join('\n')
  throw new Error(`${error.message}${diagnostics ? `\n${diagnostics}` : ''}`, { cause: error })
} finally {
  const daemonPids = await pidsUsingSocket(socketPath)
  const beforeCleanup = await processTable()
  const ownedPids = new Set([
    ...daemonPids,
    ...descendantsOf(beforeCleanup, daemonPids),
    ...beforeCleanup.filter((entry) => entry.command.includes(`--user-data-dir=${userData}`)).map((entry) => entry.pid),
  ])
  await stopChild(child)
  for (const pid of daemonPids) await stopProcess(pid)
  for (const pid of ownedPids) {
    if (!daemonPids.includes(pid)) await stopProcess(pid)
  }
  await rm(temporaryHome, { recursive: true, force: true })
}
