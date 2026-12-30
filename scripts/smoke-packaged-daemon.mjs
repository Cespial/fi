import { execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { findPackagedApp, packagedPaths } from './packaging-paths.mjs'

const STARTUP_TIMEOUT_MS = 15_000
const MESSAGE_TIMEOUT_MS = 5_000
const execFileAsync = promisify(execFile)

function encodeControl(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const output = Buffer.allocUnsafe(5 + body.length)
  output.writeUInt32BE(1 + body.length, 0)
  output.writeUInt8(0x01, 4)
  body.copy(output, 5)
  return output
}

function controlDecoder(onMessage) {
  let buffered = Buffer.alloc(0)
  return (chunk) => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk])
    while (buffered.length >= 5) {
      const length = buffered.readUInt32BE(0)
      if (length < 1 || length > 1024 * 1024) throw new Error(`trama inválida: ${length}`)
      if (buffered.length < 4 + length) return
      const kind = buffered.readUInt8(4)
      const body = buffered.subarray(5, 4 + length)
      buffered = Buffer.from(buffered.subarray(4 + length))
      if (kind === 0x01) onMessage(JSON.parse(body.toString('utf8')))
    }
  }
}

function connectOnce(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    socket.once('connect', () => resolve(socket))
    socket.once('error', reject)
  })
}

async function waitForSocket(socketPath, child) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`termd salió durante el arranque (${child.exitCode})`)
    try {
      return await connectOnce(socketPath)
    } catch {
      await delay(100)
    }
  }
  throw new Error(`termd no abrió ${socketPath} en ${STARTUP_TIMEOUT_MS} ms`)
}

function messageQueue(socket) {
  const messages = []
  const waiters = new Set()
  const notify = (message) => {
    messages.push(message)
    for (const waiter of waiters) waiter()
  }
  socket.on('data', controlDecoder(notify))

  return async (predicate, description) => {
    const deadline = Date.now() + MESSAGE_TIMEOUT_MS
    while (Date.now() < deadline) {
      const index = messages.findIndex(predicate)
      if (index !== -1) return messages.splice(index, 1)[0]
      await new Promise((resolve, reject) => {
        const remaining = deadline - Date.now()
        const timer = setTimeout(() => {
          waiters.delete(wake)
          reject(new Error(`timeout esperando ${description}`))
        }, remaining)
        const wake = () => {
          clearTimeout(timer)
          waiters.delete(wake)
          resolve()
        }
        waiters.add(wake)
      })
    }
    throw new Error(`timeout esperando ${description}`)
  }
}

const paths = packagedPaths(await findPackagedApp())
// macOS expone /var como alias de /private/var. El daemon rechaza rutas no
// canónicas para que una raíz gestionada no cambie de identidad tras realpath;
// el harness debe obedecer el mismo contrato que Electron.
const temporaryHome = await realpath(await mkdtemp('/tmp/estacion-package-smoke-'))
const userData = join(temporaryHome, 'user-data')
const socketPath = join(userData, 'daemon-v3.sock')
let standardOutput = ''
let standardError = ''
let socket

const smokeEnvironment = {}
for (const key of ['USER', 'LOGNAME', 'SHELL', 'PATH', 'TMPDIR', 'LANG']) {
  if (process.env[key] !== undefined) smokeEnvironment[key] = process.env[key]
}
Object.assign(smokeEnvironment, {
  HOME: temporaryHome,
  PATH: '/usr/bin:/bin',
  ELECTRON_RUN_AS_NODE: '1',
  ESTACION_USER_DATA_DIR: userData,
  ESTACION_CODEX_EXECUTABLE: paths.codexExecutable,
})

try {
  const { stdout: claudeHelperProbe } = await execFileAsync(paths.executable, [paths.claudeHelperEntry, '--probe'], {
    env: smokeEnvironment,
    timeout: 20_000,
    maxBuffer: 64 * 1024,
  })
  const helperFrame = JSON.parse(claudeHelperProbe.trim())
  if (helperFrame.v !== 1 || helperFrame.t !== 'ready' || helperFrame.sdkVersion !== '0.3.227') {
    throw new Error('el helper empaquetado de Claude no completó su handshake aislado')
  }

  const { stdout: codexVersion } = await execFileAsync(paths.codexExecutable, ['--version'], {
    env: smokeEnvironment,
    timeout: 20_000,
  })
  if (codexVersion.trim() !== 'codex-cli 0.149.0') {
    throw new Error(`versión Codex empaquetada inesperada: ${codexVersion.trim()}`)
  }
} catch (error) {
  await rm(temporaryHome, { recursive: true, force: true })
  throw error
}

const child = spawn(paths.executable, [paths.daemonEntry], {
  env: smokeEnvironment,
  stdio: ['ignore', 'pipe', 'pipe'],
})
child.stdout.setEncoding('utf8').on('data', (chunk) => {
  standardOutput += chunk
})
child.stderr.setEncoding('utf8').on('data', (chunk) => {
  standardError += chunk
})

try {
  socket = await waitForSocket(socketPath, child)
  const nextMessage = messageQueue(socket)
  const installationToken = (await readFile(join(userData, 'installation-token-v1'), 'utf8')).trim()

  socket.write(
    encodeControl({
      t: 'initialize',
      id: 'smoke-initialize',
      token: installationToken,
      protocol: { major: 3, minor: 0 },
      client: { name: 'package-smoke', version: '0.1.0' },
      capabilities: ['request-response', 'sequenced-chat-replay', 'binary-pty'],
    }),
  )
  await nextMessage(
    (message) => message.t === 'initialized' && message.id === 'smoke-initialize',
    'negociación del protocolo',
  )

  socket.write(encodeControl({ t: 'request', id: 'smoke-list', command: { t: 'list' } }))
  await nextMessage((message) => message.t === 'sessions', 'lista inicial de sesiones')

  socket.write(
    encodeControl({
      t: 'request',
      id: 'smoke-create',
      command: { t: 'create', cwd: temporaryHome, command: null, cols: 80, rows: 24 },
    }),
  )
  const created = await nextMessage(
    (message) => message.t === 'sessions' && message.sessions?.length === 1,
    'creación de PTY nativa',
  )
  const sessionId = created.sessions[0].id

  socket.write(encodeControl({ t: 'request', id: 'smoke-kill', command: { t: 'kill', id: sessionId } }))
  await nextMessage((message) => message.t === 'sessions' && message.sessions?.length === 0, 'cierre de la PTY')

  console.log(
    `smoke válido: helper Claude 0.3.227 cerró limpio; termd abrió y cerró una PTY (${sessionId}); Codex 0.149.0 incluido`,
  )
} catch (error) {
  const diagnostics = [standardOutput && `stdout:\n${standardOutput}`, standardError && `stderr:\n${standardError}`]
    .filter(Boolean)
    .join('\n')
  throw new Error(`${error.message}${diagnostics ? `\n${diagnostics}` : ''}`, { cause: error })
} finally {
  socket?.destroy()
  if (child.exitCode === null) child.kill('SIGTERM')
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    delay(3_000).then(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
    }),
  ])
  await rm(temporaryHome, { recursive: true, force: true })
}
