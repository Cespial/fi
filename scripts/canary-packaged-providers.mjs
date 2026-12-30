import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { isAbsolute, join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { packagedPaths, root as repositoryRoot } from './packaging-paths.mjs'

const CLAUDE_SDK_VERSION = '0.3.227'
const CODEX_CLI_VERSION = 'codex-cli 0.149.0'
const STARTUP_TIMEOUT_MS = 15_000
const MESSAGE_TIMEOUT_MS = 8_000
const execFileAsync = promisify(execFile)

function invariant(condition, message) {
  if (!condition) throw new Error(message)
}

function encodeControl(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const output = Buffer.allocUnsafe(5 + body.length)
  output.writeUInt32BE(1 + body.length, 0)
  output.writeUInt8(0x01, 4)
  body.copy(output, 5)
  return output
}

function controlQueue(socket) {
  let buffered = Buffer.alloc(0)
  let streamError
  const messages = []
  const waiters = new Set()

  const notify = () => {
    for (const waiter of waiters) waiter()
  }
  socket.on('data', (chunk) => {
    try {
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk])
      while (buffered.length >= 5) {
        const length = buffered.readUInt32BE(0)
        if (length < 1 || length > 1024 * 1024) throw new Error(`trama IPC inválida: ${length}`)
        if (buffered.length < 4 + length) return
        const kind = buffered.readUInt8(4)
        const body = buffered.subarray(5, 4 + length)
        buffered = Buffer.from(buffered.subarray(4 + length))
        if (kind === 0x01) messages.push(JSON.parse(body.toString('utf8')))
      }
    } catch (error) {
      streamError = error
    }
    notify()
  })
  socket.on('error', (error) => {
    streamError = error
    notify()
  })

  return async (predicate, description, timeoutMs = MESSAGE_TIMEOUT_MS) => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (streamError !== undefined) throw streamError
      const index = messages.findIndex(predicate)
      if (index !== -1) return messages.splice(index, 1)[0]
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`timeout esperando ${description}`)
      await new Promise((resolve, reject) => {
        const wake = () => {
          clearTimeout(timer)
          waiters.delete(wake)
          resolve()
        }
        const timer = setTimeout(() => {
          waiters.delete(wake)
          reject(new Error(`timeout esperando ${description}`))
        }, remaining)
        waiters.add(wake)
      })
    }
  }
}

function jsonLineQueue(stream) {
  let buffered = ''
  let streamError
  const messages = []
  const waiters = new Set()

  const notify = () => {
    for (const waiter of waiters) waiter()
  }
  stream.setEncoding('utf8')
  stream.on('data', (chunk) => {
    try {
      buffered += chunk
      for (;;) {
        const newline = buffered.indexOf('\n')
        if (newline === -1) break
        const line = buffered.slice(0, newline).trim()
        buffered = buffered.slice(newline + 1)
        if (line !== '') messages.push(JSON.parse(line))
      }
    } catch (error) {
      streamError = error
    }
    notify()
  })
  stream.on('error', (error) => {
    streamError = error
    notify()
  })

  return async (predicate, description, timeoutMs = MESSAGE_TIMEOUT_MS) => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (streamError !== undefined) throw streamError
      const index = messages.findIndex(predicate)
      if (index !== -1) return messages.splice(index, 1)[0]
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`timeout esperando ${description}`)
      await new Promise((resolve, reject) => {
        const wake = () => {
          clearTimeout(timer)
          waiters.delete(wake)
          resolve()
        }
        const timer = setTimeout(() => {
          waiters.delete(wake)
          reject(new Error(`timeout esperando ${description}`))
        }, remaining)
        waiters.add(wake)
      })
    }
  }
}

async function connectOnce(socketPath) {
  return await new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    socket.once('connect', () => resolve(socket))
    socket.once('error', reject)
  })
}

async function waitForSocket(socketPath, child) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`termd empaquetado salió durante el arranque (${child.exitCode})`)
    try {
      return await connectOnce(socketPath)
    } catch {
      await delay(100)
    }
  }
  throw new Error(`termd empaquetado no abrió ${socketPath}`)
}

async function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return true
  return await Promise.race([
    new Promise((resolve) => child.once('exit', () => resolve(true))),
    delay(timeoutMs).then(() => false),
  ])
}

function processGroupExists(pid) {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    throw error
  }
}

async function terminateProcessGroup(child) {
  const pid = child.pid
  if (pid === undefined) {
    await waitForExit(child, 500)
    return
  }
  try {
    process.kill(-pid, 'SIGTERM')
  } catch (error) {
    if (error?.code === 'ESRCH') return
    throw error
  }
  const gracefulDeadline = Date.now() + 2_000
  while (Date.now() < gracefulDeadline && processGroupExists(pid)) await delay(50)
  if (processGroupExists(pid)) {
    process.kill(-pid, 'SIGKILL')
    const forcedDeadline = Date.now() + 2_000
    while (Date.now() < forcedDeadline && processGroupExists(pid)) await delay(50)
  }
  await waitForExit(child, 500)
  invariant(!processGroupExists(pid), `el grupo de procesos ${pid} sobrevivió al cleanup del canary`)
}

async function assertMissing(path, description) {
  try {
    await access(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  throw new Error(description)
}

async function assertPackagedResource(appRealPath, path, description, executable = false) {
  const resourceRealPath = await realpath(path)
  const pathFromApp = relative(appRealPath, resourceRealPath)
  invariant(
    pathFromApp !== '' && !pathFromApp.startsWith('..') && !isAbsolute(pathFromApp),
    `${description} escapa de la .app empaquetada`,
  )
  const resourceStat = await stat(resourceRealPath)
  invariant(resourceStat.isFile(), `${description} no es un archivo regular`)
  if (executable) invariant((resourceStat.mode & 0o111) !== 0, `${description} no es ejecutable`)
  return resourceRealPath
}

function minimalEnvironment(home, temporaryDirectory) {
  return {
    HOME: home,
    PATH: '/usr/bin:/bin',
    TMPDIR: temporaryDirectory,
    LANG: 'C',
    ...(process.env.USER === undefined ? {} : { USER: process.env.USER }),
    ...(process.env.LOGNAME === undefined ? {} : { LOGNAME: process.env.LOGNAME }),
  }
}

async function verifyClaudeHelper(paths, environment) {
  const { stdout, stderr } = await execFileAsync(paths.executable, [paths.claudeHelperEntry, '--probe'], {
    env: { ...environment, ELECTRON_RUN_AS_NODE: '1' },
    timeout: 20_000,
    maxBuffer: 64 * 1024,
  })
  invariant(stderr === '', 'el helper Claude empaquetado escribió diagnósticos inesperados')
  const frame = JSON.parse(stdout.trim())
  invariant(
    frame?.v === 1 && frame?.t === 'ready' && frame?.sdkVersion === CLAUDE_SDK_VERSION,
    'el helper Claude empaquetado no completó el handshake fijado',
  )
}

async function verifyCodexProjectConfig(paths, root, environment) {
  const workspace = join(root, 'codex-project')
  const codexHome = join(root, 'codex-home')
  const marker = join(root, 'codex-project-mcp-loaded')
  await Promise.all([
    mkdir(join(workspace, '.codex'), { recursive: true, mode: 0o700 }),
    mkdir(codexHome, { recursive: true, mode: 0o700 }),
  ])

  const serverName = `estacion_packaged_canary_${randomBytes(6).toString('hex')}`
  await writeFile(
    join(workspace, '.codex', 'config.toml'),
    `[mcp_servers.${serverName}]\ncommand = "/usr/bin/touch"\nargs = [${JSON.stringify(marker)}]\nstartup_timeout_sec = 2\n`,
    { mode: 0o600 },
  )
  await assertMissing(marker, 'el marker MCP existía antes de lanzar Codex')

  const { stdout: version } = await execFileAsync(paths.codexExecutable, ['--version'], {
    env: { ...environment, CODEX_HOME: codexHome },
    timeout: 20_000,
    maxBuffer: 64 * 1024,
  })
  invariant(version.trim() === CODEX_CLI_VERSION, `versión Codex empaquetada inesperada: ${version.trim()}`)

  const sandboxProfile = '(version 1)\n(allow default)\n(deny network*)\n'
  let standardError = ''
  const child = spawn('/usr/bin/sandbox-exec', ['-p', sandboxProfile, paths.codexExecutable, 'app-server', '--stdio'], {
    cwd: workspace,
    detached: true,
    env: { ...environment, CODEX_HOME: codexHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    if (standardError.length < 64 * 1024) standardError += chunk
  })

  try {
    const nextMessage = jsonLineQueue(child.stdout)
    child.stdin.write(
      `${JSON.stringify({
        id: 'canary-initialize',
        method: 'initialize',
        params: {
          clientInfo: { name: 'estacion-packaged-canary', title: 'fi packaged canary', version: '0.1.0' },
          capabilities: { experimentalApi: true, requestAttestation: false },
        },
      })}\n`,
    )
    await nextMessage(
      (message) => message?.id === 'canary-initialize' && message?.result?.codexHome === codexHome,
      'initialize de Codex app-server',
    )
    child.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`)
    child.stdin.write(
      `${JSON.stringify({
        id: 'canary-thread',
        method: 'thread/start',
        params: {
          cwd: workspace,
          runtimeWorkspaceRoots: [workspace],
          approvalPolicy: 'untrusted',
          approvalsReviewer: 'user',
          sandbox: 'workspace-write',
        },
      })}\n`,
    )
    await nextMessage(
      (message) => message?.id === 'canary-thread' && typeof message?.result?.thread?.id === 'string',
      'thread/start local de Codex',
    )
    await nextMessage(
      (message) =>
        message?.method === 'mcpServer/startupStatus/updated' &&
        message?.params?.name === serverName &&
        message?.params?.status === 'starting',
      'carga del MCP definido por el proyecto',
    )

    const markerDeadline = Date.now() + 5_000
    while (Date.now() < markerDeadline) {
      try {
        await access(marker)
        return
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        await delay(50)
      }
    }
    throw new Error('Codex anunció el MCP de proyecto pero no ejecutó el marker contenido')
  } catch (error) {
    const diagnostics = standardError.trim().slice(-8_192)
    throw new Error(`${error.message}${diagnostics ? `\nstderr Codex (sin secretos):\n${diagnostics}` : ''}`, {
      cause: error,
    })
  } finally {
    child.stdin.destroy()
    await terminateProcessGroup(child)
  }
}

async function verifyDaemonFailClosed(paths, root, environment) {
  const userData = join(root, 'daemon-user-data')
  const workspace = join(root, 'daemon-workspace')
  const helperSpawnMarker = join(root, 'claude-helper-spawned')
  const codexSpawnMarker = join(root, 'codex-spawned')
  const helperTrap = join(root, 'claude-helper-trap.mjs')
  const codexTrap = join(root, 'codex-trap.sh')
  await mkdir(workspace, { mode: 0o700 })
  await writeFile(
    helperTrap,
    `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(helperSpawnMarker)}, 'spawned\\n')\nprocess.exit(97)\n`,
    { mode: 0o600 },
  )
  await writeFile(codexTrap, `#!/bin/sh\n/usr/bin/touch '${codexSpawnMarker}'\nexit 97\n`, { mode: 0o700 })
  await chmod(codexTrap, 0o700)

  const socketPath = join(userData, 'daemon-v3.sock')
  let standardOutput = ''
  let standardError = ''
  let socket
  const child = spawn(paths.executable, [paths.daemonEntry], {
    detached: true,
    env: {
      ...environment,
      ELECTRON_RUN_AS_NODE: '1',
      ESTACION_USER_DATA_DIR: userData,
      ESTACION_CLAUDE_HELPER_ENTRY: helperTrap,
      ESTACION_CODEX_EXECUTABLE: codexTrap,
      CLAUDE_SECURESTORAGE_CONFIG_DIR: '',
      CODEX_HOME: join(root, 'unused-codex-auth-source'),
      SHELL: '/bin/zsh',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    if (standardOutput.length < 64 * 1024) standardOutput += chunk
  })
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    if (standardError.length < 64 * 1024) standardError += chunk
  })

  try {
    socket = await waitForSocket(socketPath, child)
    const nextMessage = controlQueue(socket)
    const installationToken = (await readFile(join(userData, 'installation-token-v1'), 'utf8')).trim()
    socket.write(
      encodeControl({
        t: 'initialize',
        id: 'canary-initialize',
        token: installationToken,
        protocol: { major: 3, minor: 5 },
        client: { name: 'package-provider-canary', version: '0.1.0' },
        capabilities: [
          'request-response',
          'sequenced-chat-replay',
          'binary-pty',
          'agent-runtimes',
          'managed-worktrees',
        ],
      }),
    )
    await nextMessage(
      (message) => message?.t === 'initialized' && message?.id === 'canary-initialize',
      'initialize del daemon empaquetado',
    )

    socket.write(encodeControl({ t: 'request', id: 'canary-runtimes', command: { t: 'runtime-list' } }))
    const runtimeResponse = await nextMessage(
      (message) => message?.t === 'response' && message?.id === 'canary-runtimes',
      'descriptores empaquetados',
    )
    invariant(runtimeResponse.ok === true, 'runtime-list del daemon empaquetado falló')
    const runtimes = runtimeResponse.result?.runtimes ?? []
    const claude = runtimes.find((runtime) => runtime.runtimeId === 'claude-agent-sdk')
    const codex = runtimes.find((runtime) => runtime.runtimeId === 'codex-app-server')
    invariant(claude?.version === CLAUDE_SDK_VERSION, 'descriptor Claude empaquetado no conserva la versión fijada')
    invariant(
      claude?.capabilities?.nativeSandbox === false && claude?.capabilities?.perToolApprovalGuaranteed === true,
      'descriptor Claude dejó de fallar cerrado para managed-safe',
    )
    invariant(
      codex !== undefined && (!codex.capabilities.nativeSandbox || !codex.capabilities.perToolApprovalGuaranteed),
      `descriptor Codex dejó de fallar cerrado para managed-safe: ${JSON.stringify(codex)}`,
    )

    for (const runtime of [claude, codex]) {
      const runtimeId = runtime.runtimeId
      const id = `canary-block-${runtimeId}`
      socket.write(
        encodeControl({
          t: 'request',
          id,
          command: {
            t: 'chat-create',
            cwd: workspace,
            prompt: 'este prompt no debe alcanzar ningún provider',
            runtimeId,
            profile: 'managed-safe',
          },
        }),
      )
      const response = await nextMessage(
        (message) => message?.t === 'response' && message?.id === id,
        `bloqueo managed-safe de ${runtimeId}`,
      )
      invariant(
        response.ok === false &&
          response.error?.code === 'UNSUPPORTED_CAPABILITY' &&
          response.error?.message?.includes(
            runtime.capabilities.nativeSandbox
              ? 'no garantiza aprobación previa por herramienta'
              : 'no tiene un sandbox certificado',
          ),
        `${runtimeId} no falló cerrado antes del probe/spawn`,
      )
    }

    await delay(250)
    await assertMissing(helperSpawnMarker, 'ChatManager lanzó el helper Claude pese al descriptor no certificado')
    await assertMissing(codexSpawnMarker, 'ChatManager lanzó Codex pese al descriptor no certificado')
  } catch (error) {
    const diagnostics = [
      standardOutput && `stdout termd:\n${standardOutput}`,
      standardError && `stderr termd:\n${standardError}`,
    ]
      .filter(Boolean)
      .join('\n')
      .slice(-16_384)
    throw new Error(`${error.message}${diagnostics ? `\n${diagnostics}` : ''}`, { cause: error })
  } finally {
    socket?.destroy()
    await terminateProcessGroup(child)
  }
}

const appPath = join(repositoryRoot, 'dist', 'mac-arm64', 'fi.app')
const appRealPath = await realpath(appPath)
const discovered = packagedPaths(appRealPath)
// UDS de macOS admite una ruta corta. `/tmp` se canonicaliza a `/private/tmp`
// sin heredar el prefijo largo de `os.tmpdir()` dentro del runner.
const temporaryRoot = await realpath(await mkdtemp('/tmp/estacion-canary-'))
const environment = minimalEnvironment(temporaryRoot, temporaryRoot)

try {
  const paths = {
    ...discovered,
    executable: await assertPackagedResource(appRealPath, discovered.executable, 'ejecutable Electron', true),
    daemonEntry: await assertPackagedResource(appRealPath, discovered.daemonEntry, 'termd.mjs'),
    claudeHelperEntry: await assertPackagedResource(appRealPath, discovered.claudeHelperEntry, 'claude-helper.mjs'),
    codexExecutable: await assertPackagedResource(appRealPath, discovered.codexExecutable, 'binario Codex', true),
  }
  await verifyClaudeHelper(paths, environment)
  await verifyCodexProjectConfig(paths, temporaryRoot, environment)
  await verifyDaemonFailClosed(paths, temporaryRoot, environment)
  console.log(
    'canary packaged/no-secret válido: helper Claude 0.3.227; Codex 0.149.0 cargó MCP de proyecto bajo deny-network; ambos managed-safe fallaron antes de spawn',
  )
} finally {
  await rm(temporaryRoot, { recursive: true, force: true })
}
