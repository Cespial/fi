import { spawn, execFile } from 'node:child_process'
import { connect } from 'node:net'
import { cpus, platform, arch, release } from 'node:os'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const execFileAsync = promisify(execFile)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const daemonEntry = join(root, 'packages/daemon/dist/termd.mjs')
const outputPath = resolve(root, process.argv[2] ?? 'dist/benchmarks/current.json')
const sampleCount = Number.parseInt(process.env.ESTACION_BENCH_SAMPLES ?? '7', 10)
const startupTimeoutMs = 20_000
const messageTimeoutMs = 20_000
const ptyBytes = 10 * 1024 * 1024
const resizeCycles = 20

if (platform() !== 'darwin' || arch() !== 'arm64') {
  throw new Error(`los benchmarks de release requieren macOS arm64; recibido ${platform()} ${arch()}`)
}
if (!Number.isSafeInteger(sampleCount) || sampleCount < 3 || sampleCount > 50) {
  throw new Error('ESTACION_BENCH_SAMPLES debe estar entre 3 y 50')
}

function percentile(values, fraction) {
  const ordered = [...values].sort((a, b) => a - b)
  const index = Math.min(ordered.length - 1, Math.ceil(ordered.length * fraction) - 1)
  return ordered[index]
}

function metric(unit, samples) {
  return {
    unit,
    direction: 'lower',
    samples: samples.map((value) => Number(value.toFixed(3))),
    median: Number(percentile(samples, 0.5).toFixed(3)),
    p95: Number(percentile(samples, 0.95).toFixed(3)),
  }
}

function encodeControl(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const frame = Buffer.allocUnsafe(5 + body.length)
  frame.writeUInt32BE(1 + body.length, 0)
  frame.writeUInt8(0x01, 4)
  body.copy(frame, 5)
  return frame
}

function encodeData(id, data) {
  const payload = Buffer.from(data, 'utf8')
  const frame = Buffer.allocUnsafe(5 + 16 + payload.length)
  frame.writeUInt32BE(1 + 16 + payload.length, 0)
  frame.writeUInt8(0x02, 4)
  frame.write(id, 5, 16, 'ascii')
  payload.copy(frame, 21)
  return frame
}

class ProtocolClient {
  #buffer = Buffer.alloc(0)
  #messages = []
  #waiters = new Set()
  #sequence = 0
  outputBytes = 0

  constructor(socket) {
    this.socket = socket
    socket.on('data', (chunk) => this.#decode(chunk))
  }

  #decode(chunk) {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk])
    while (this.#buffer.length >= 5) {
      const length = this.#buffer.readUInt32BE(0)
      if (length < 1 || length > 16 * 1024 * 1024) throw new Error(`frame inválido: ${length}`)
      if (this.#buffer.length < 4 + length) return
      const kind = this.#buffer.readUInt8(4)
      const body = this.#buffer.subarray(5, 4 + length)
      this.#buffer = Buffer.from(this.#buffer.subarray(4 + length))
      if (kind === 0x01) {
        this.#messages.push(JSON.parse(body.toString('utf8')))
        for (const wake of this.#waiters) wake()
      } else if (kind === 0x02) {
        this.outputBytes += Math.max(0, body.length - 16)
        for (const wake of this.#waiters) wake()
      }
    }
  }

  async waitFor(predicate, description, timeoutMs = messageTimeoutMs) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const index = this.#messages.findIndex(predicate)
      if (index !== -1) return this.#messages.splice(index, 1)[0]
      await new Promise((resolveWait, rejectWait) => {
        const timeout = setTimeout(() => {
          this.#waiters.delete(wake)
          rejectWait(new Error(`timeout esperando ${description}`))
        }, deadline - Date.now())
        const wake = () => {
          clearTimeout(timeout)
          this.#waiters.delete(wake)
          resolveWait()
        }
        this.#waiters.add(wake)
      })
    }
    throw new Error(`timeout esperando ${description}`)
  }

  async waitForOutput(targetBytes, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs
    while (this.outputBytes < targetBytes) {
      if (Date.now() >= deadline) throw new Error(`timeout esperando ${targetBytes} bytes PTY`)
      await delay(2)
    }
  }

  async request(command) {
    const id = `bench-${++this.#sequence}`
    this.socket.write(encodeControl({ t: 'request', id, command }))
    const response = await this.waitFor((message) => message.t === 'response' && message.id === id, `response ${id}`)
    if (!response.ok) throw new Error(`${response.error.code}: ${response.error.message}`)
    return response.result
  }

  discard(predicate) {
    this.#messages = this.#messages.filter((message) => !predicate(message))
  }
}

async function protocolVersion() {
  const source = await readFile(join(root, 'packages/protocol/src/version.ts'), 'utf8')
  const major = Number(/PROTOCOL_MAJOR = (\d+)/.exec(source)?.[1])
  const minor = Number(/PROTOCOL_MINOR = (\d+)/.exec(source)?.[1])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor))
    throw new Error('no se pudo leer versión de protocolo')
  return { major, minor }
}

async function connectOnce(path) {
  return await new Promise((resolveConnect, rejectConnect) => {
    const socket = connect(path)
    socket.once('connect', () => resolveConnect(socket))
    socket.once('error', rejectConnect)
  })
}

async function waitForSocket(path, child, ready) {
  const deadline = Date.now() + startupTimeoutMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`daemon salió durante startup (${child.exitCode})`)
    if (!ready()) {
      await delay(5)
      continue
    }
    try {
      return await connectOnce(path)
    } catch {
      await delay(10)
    }
  }
  throw new Error('timeout esperando socket del daemon')
}

async function startDaemon(version) {
  const temporaryRoot = await realpath(process.env.ESTACION_BENCH_TMPDIR ?? '/tmp')
  const temporaryHome = await realpath(await mkdtemp(join(temporaryRoot, 'estacion-bench-')))
  const userData = join(temporaryHome, 'user-data')
  const claudeSource = join(temporaryHome, 'claude-source')
  const codexSource = join(temporaryHome, 'codex-source')
  await Promise.all([mkdir(claudeSource, { recursive: true }), mkdir(codexSource, { recursive: true })])
  const socketPath = join(userData, `daemon-v${version.major}.sock`)
  if (Buffer.byteLength(socketPath) > 100) {
    await rm(temporaryHome, { recursive: true, force: true })
    throw new Error(`ruta de socket demasiado larga para macOS: ${socketPath}`)
  }
  const environment = {
    HOME: temporaryHome,
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    SHELL: '/bin/zsh',
    PATH: '/usr/bin:/bin',
    TMPDIR: process.env.TMPDIR,
    LANG: 'C',
    ESTACION_USER_DATA_DIR: userData,
    CLAUDE_CONFIG_DIR: claudeSource,
    CODEX_HOME: codexSource,
    ESTACION_CODEX_EXECUTABLE: '/usr/bin/false',
  }
  const startedAt = process.hrtime.bigint()
  const child = spawn(process.execPath, [daemonEntry], { env: environment, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout = `${stdout}${chunk}`.slice(-16_384)
  })
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-16_384)
  })
  const socket = await waitForSocket(socketPath, child, () => stdout.includes('termd escuchando en')).catch(
    async (error) => {
      child.kill('SIGKILL')
      await rm(temporaryHome, { recursive: true, force: true })
      throw new Error(`${error.message}${stderr ? `\n${stderr}` : ''}`, { cause: error })
    },
  )
  const readyMs = Number(process.hrtime.bigint() - startedAt) / 1e6
  return { child, socket, temporaryHome, userData, readyMs }
}

async function stopDaemon(instance) {
  instance.socket?.destroy()
  if (instance.child.exitCode === null) {
    instance.child.kill('SIGTERM')
    await Promise.race([
      new Promise((resolveExit) => instance.child.once('exit', resolveExit)),
      delay(3_000).then(() => {
        if (instance.child.exitCode === null) instance.child.kill('SIGKILL')
      }),
    ])
  }
  await rm(instance.temporaryHome, { recursive: true, force: true })
}

async function authenticate(instance, version) {
  const token = (await readFile(join(instance.userData, 'installation-token-v1'), 'utf8')).trim()
  const client = new ProtocolClient(instance.socket)
  instance.socket.write(
    encodeControl({
      t: 'initialize',
      id: 'benchmark-initialize',
      token,
      protocol: version,
      client: { name: 'estacion-benchmark', version: '1' },
      capabilities: ['request-response', 'binary-pty', 'chunked-pty-snapshot', 'paged-session-list'],
    }),
  )
  await client.waitFor((message) => message.t === 'initialized', 'initialize')
  return client
}

async function listSessions(client) {
  client.discard((message) => message.t === 'sessions')
  await client.request({ t: 'list' })
  return await client.waitFor((message) => message.t === 'sessions', 'lista de sesiones')
}

async function createSessions(client, cwd, target) {
  let sessions = (await listSessions(client)).sessions
  while (sessions.length < target) {
    await client.request({ t: 'create', cwd, command: null, cols: 80, rows: 24 })
    sessions = (await listSessions(client)).sessions
  }
  return sessions
}

async function rssBytes(pid) {
  const { stdout } = await execFileAsync('/bin/ps', ['-o', 'rss=', '-p', String(pid)])
  const kib = Number.parseInt(stdout.trim(), 10)
  if (!Number.isSafeInteger(kib)) throw new Error(`RSS ilegible: ${stdout}`)
  return kib * 1024
}

async function benchmark() {
  await stat(daemonEntry).catch(() => {
    throw new Error('falta packages/daemon/dist/termd.mjs; ejecute npm run build:daemon')
  })
  const version = await protocolVersion()
  const ready = []
  for (let index = 0; index < sampleCount; index++) {
    const daemon = await startDaemon(version)
    ready.push(daemon.readyMs)
    await stopDaemon(daemon)
  }

  const pty = []
  for (let index = 0; index < sampleCount; index++) {
    const ptyDaemon = await startDaemon(version)
    try {
      const ptyClient = await authenticate(ptyDaemon, version)
      const sessions = await createSessions(ptyClient, ptyDaemon.temporaryHome, 1)
      const id = sessions[0].id
      await ptyClient.request({ t: 'attach', id, cols: 240, rows: 50 })
      await ptyClient.waitFor((message) => message.t === 'attached' && message.id === id, 'attach PTY')
      const before = ptyClient.outputBytes
      const started = process.hrtime.bigint()
      ptyDaemon.socket.write(encodeData(id, '/usr/bin/yes x | /usr/bin/head -c 10485760\r'))
      await ptyClient.waitForOutput(before + ptyBytes)
      pty.push(Number(process.hrtime.bigint() - started) / 1e6)
    } finally {
      await stopDaemon(ptyDaemon)
    }
  }

  const daemon = await startDaemon(version)
  try {
    const client = await authenticate(daemon, version)
    const resizeMetrics = {}
    const rssMetrics = {}
    for (const count of [1, 10, 32]) {
      const sessions = await createSessions(client, daemon.temporaryHome, count)
      const selected = sessions.slice(0, count)
      const samples = []
      for (let sample = 0; sample < sampleCount; sample++) {
        const started = process.hrtime.bigint()
        for (let cycle = 0; cycle < resizeCycles; cycle++) {
          const cols = cycle % 2 === 0 ? 120 : 80
          const rows = cycle % 2 === 0 ? 40 : 24
          for (const session of selected) await client.request({ t: 'resize', id: session.id, cols, rows })
        }
        samples.push(Number(process.hrtime.bigint() - started) / 1e6)
      }
      resizeMetrics[`resize_${count}_sessions_ms`] = metric('ms', samples)
      const rss = []
      for (let sample = 0; sample < sampleCount; sample++) {
        rss.push(await rssBytes(daemon.child.pid))
        await delay(25)
      }
      rssMetrics[`rss_${count}_sessions_bytes`] = metric('bytes', rss)
    }

    const daemonBundleBytes = (await stat(daemonEntry)).size
    const cpu = cpus()[0]?.model ?? 'unknown'
    const gitCommit = (await execFileAsync('/usr/bin/git', ['-C', root, 'rev-parse', 'HEAD'])).stdout.trim()
    const workingTreeDirty = (await execFileAsync('/usr/bin/git', ['-C', root, 'status', '--porcelain'])).stdout !== ''
    return {
      schemaVersion: 1,
      benchmarkVersion: 1,
      generatedAt: new Date().toISOString(),
      gitCommit,
      workingTreeDirty,
      environment: {
        platform: platform(),
        arch: arch(),
        osRelease: release(),
        cpu,
        logicalCpus: cpus().length,
        node: process.version,
      },
      methodology: {
        samples: sampleCount,
        daemonReady: 'spawn de termd compilado hasta conexión al socket privado; nuevo HOME por muestra',
        pty10MiB: 'nuevo daemon, attach a zsh real y tiempo hasta recibir 10 MiB de frames binarios por muestra',
        resize: `${resizeCycles} ciclos request/response por cada una de 1, 10 y 32 sesiones`,
        rss: 'RSS de termd mediante /bin/ps, cinco o más muestras según ESTACION_BENCH_SAMPLES',
        bundle: 'tamaño de packages/daemon/dist/termd.mjs; no representa el tamaño total de la aplicación',
      },
      thresholds: { medianRegressionPercent: 10, p95RegressionPercent: 15 },
      metrics: {
        daemon_ready_ms: metric('ms', ready),
        pty_10mib_ms: metric('ms', pty),
        ...resizeMetrics,
        ...rssMetrics,
        daemon_bundle_bytes: metric('bytes', Array(sampleCount).fill(daemonBundleBytes)),
      },
    }
  } finally {
    await stopDaemon(daemon)
  }
}

const result = await benchmark()
await mkdir(dirname(outputPath), { recursive: true })
await writeFile(outputPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
console.log(`benchmark escrito en ${outputPath}`)
for (const [name, value] of Object.entries(result.metrics)) {
  console.log(`${name}: median=${value.median} ${value.unit}, p95=${value.p95} ${value.unit}`)
}
