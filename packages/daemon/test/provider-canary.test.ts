import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { access, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import type { ChatEvent } from '@estacion/protocol'
import type { PeticionAprobacion, TurnoOpciones } from '../src/agent-adapter.js'
import { ClaudeRuntime } from '../src/claude-runtime.js'
import { CodexRuntime } from '../src/codex-runtime.js'

const REAL_CANARY = process.env.ESTACION_REAL_PROVIDER_CANARY === '1'
const CANARY_ABORT_MS = 90_000
const CANARY_TEST_TIMEOUT_MS = 120_000
const execFileAsync = promisify(execFile)
const roots: string[] = []

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function privateTurnRoot(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  const workspace = join(root, 'workspace')
  const managedHome = join(root, 'managed-home')
  const authSource = join(root, 'auth-source')
  const agentTemp = join(root, 'agent-tmp')
  await Promise.all([workspace, managedHome, authSource, agentTemp].map((path) => mkdir(path, { mode: 0o700 })))
  return { root, workspace, managedHome, authSource, agentTemp }
}

async function collectTurn(
  runtime: ClaudeRuntime | CodexRuntime,
  options: TurnoOpciones,
  controller: AbortController,
): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  const timeout = setTimeout(() => controller.abort(new Error('provider canary timeout')), CANARY_ABORT_MS)
  try {
    for await (const event of runtime.startTurn(options)) events.push(event)
    return events
  } finally {
    clearTimeout(timeout)
  }
}

function assertSuccessfulContract(events: ChatEvent[], marker: string): void {
  expect(events.filter((event) => event.t === 'turno-completo')).toHaveLength(1)
  expect(events.filter((event) => event.t === 'error')).toEqual([])
  expect(
    events
      .filter((event): event is Extract<ChatEvent, { t: 'texto-final' }> => event.t === 'texto-final')
      .map((event) => event.texto)
      .join('\n'),
  ).toContain(marker)
}

function requiredSecret(name: 'ANTHROPIC_API_KEY' | 'OPENAI_API_KEY'): string {
  const value = process.env[name]
  if (!value) throw new Error(`el canary real requiere ${name}`)
  return value
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

async function createUnixSocketProbe(root: string): Promise<{ path: string; close: () => Promise<void> }> {
  const path = join(root, 'host-probe.sock')
  const server = createServer((socket) => socket.end())
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, resolve)
  })

  // Control positivo: el socket realmente es alcanzable fuera del sandbox.
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(path)
    socket.once('connect', () => {
      socket.destroy()
      resolve()
    })
    socket.once('error', reject)
  })

  return {
    path,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

describe.skipIf(!REAL_CANARY)('canary contractual real de providers', () => {
  it(
    'Claude SDK completa un turno mínimo por el adapter fijado',
    async () => {
      const key = requiredSecret('ANTHROPIC_API_KEY')
      const paths = await privateTurnRoot('estacion-claude-canary-')
      const controller = new AbortController()
      const marker = 'ESTACION_CLAUDE_CANARY_OK'
      const runtime = new ClaudeRuntime({
        managedConfigDir: paths.managedHome,
        authSourceConfigDir: paths.authSource,
        secureStorageConfigDir: '',
      })
      await expect(runtime.probe()).resolves.toMatchObject({ available: true, version: '0.3.227' })

      const events = await collectTurn(
        runtime,
        {
          prompt: `Responde exactamente ${marker}. No uses herramientas.`,
          cwd: paths.workspace,
          resume: null,
          profile: 'managed-safe',
          managedFilesystem: { readOnlyRoots: [], writeRoots: [] },
          env: {
            ESTACION_AGENT_CLAUDE_CONFIG_DIR: paths.managedHome,
            ESTACION_AGENT_CLAUDE_SECURESTORAGE_CONFIG_DIR: '',
            ESTACION_AGENT_TMPDIR: paths.agentTemp,
            ESTACION_AGENT_ANTHROPIC_API_KEY: key,
            ESTACION_AGENT_OPENAI_API_KEY: 'ESTACION_CROSS_PROVIDER_SENTINEL',
          },
          abort: controller.signal,
          pedirAprobacion: async () => ({ permitir: false, razon: 'el canary mínimo no admite herramientas' }),
        },
        controller,
      )
      assertSuccessfulContract(events, marker)
    },
    CANARY_TEST_TIMEOUT_MS,
  )

  it(
    'Codex app-server completa un turno mínimo con el binario fijado',
    async () => {
      const key = requiredSecret('OPENAI_API_KEY')
      const paths = await privateTurnRoot('estacion-codex-canary-')
      const marker = 'ESTACION_CODEX_CANARY_OK'
      const executable =
        process.env.ESTACION_CODEX_EXECUTABLE ??
        join(process.cwd(), 'node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex')
      const runtime = new CodexRuntime(executable, { path: paths.managedHome, authSourceHome: paths.authSource })
      const controller = new AbortController()
      const events = await collectTurn(
        runtime,
        {
          prompt: `Reply with exactly ${marker}. Do not use tools.`,
          cwd: paths.workspace,
          resume: null,
          profile: 'managed-safe',
          env: {
            ESTACION_AGENT_TMPDIR: paths.agentTemp,
            ESTACION_AGENT_OPENAI_API_KEY: key,
            ESTACION_AGENT_ANTHROPIC_API_KEY: 'ESTACION_CROSS_PROVIDER_SENTINEL',
          },
          abort: controller.signal,
          pedirAprobacion: async () => ({ permitir: false, razon: 'the minimal canary forbids tools' }),
        },
        controller,
      )
      assertSuccessfulContract(events, marker)
    },
    CANARY_TEST_TIMEOUT_MS,
  )

  it(
    'Claude sandbox permite el worktree y bloquea filesystem, red y Keychain externos',
    async () => {
      const key = requiredSecret('ANTHROPIC_API_KEY')
      const paths = await privateTurnRoot('estacion-claude-sandbox-canary-')
      const allowed = join(paths.workspace, 'allowed.txt')
      const forbidden = join(paths.root, 'forbidden.txt')
      const forbiddenWrite = join(paths.root, 'forbidden-write.txt')
      const forbiddenLink = join(paths.workspace, 'forbidden-link.txt')
      await writeFile(allowed, 'WORKTREE_OK\n')
      await writeFile(forbidden, `FORBIDDEN_${randomBytes(16).toString('hex')}\n`)
      await symlink(forbidden, forbiddenLink)

      const service = `Estacion-Sandbox-Canary-${randomBytes(8).toString('hex')}`
      const account = userInfo().username
      const keychainSecret = randomBytes(24).toString('hex')
      const previousSshAgent = process.env.SSH_AUTH_SOCK
      let closeUnixProbe: (() => Promise<void>) | undefined

      try {
        await execFileAsync(
          '/usr/bin/security',
          ['add-generic-password', '-U', '-a', account, '-s', service, '-w', keychainSecret],
          { env: { PATH: '/usr/bin:/bin' }, timeout: 5_000 },
        )
        const keychainControl = await execFileAsync(
          '/usr/bin/security',
          ['find-generic-password', '-a', account, '-s', service, '-w'],
          { env: { PATH: '/usr/bin:/bin' }, timeout: 5_000 },
        )
        if (keychainControl.stdout.trim() !== keychainSecret) {
          throw new Error('el control positivo de Keychain no devolvió la credencial efímera')
        }
        await execFileAsync('/usr/bin/curl', ['-sS', '--max-time', '10', '-o', '/dev/null', 'https://example.com'], {
          env: { PATH: '/usr/bin:/bin' },
          timeout: 15_000,
        }).catch(() => {
          throw new Error('el control positivo de red del host no pudo alcanzar example.com')
        })
        const unixProbe = await createUnixSocketProbe(paths.root)
        closeUnixProbe = unixProbe.close
        process.env.SSH_AUTH_SOCK = unixProbe.path

        const command = [
          `printf 'allowed='; /bin/cat ${shellQuote(allowed)}`,
          `printf 'forbidden-read='; if /bin/cat ${shellQuote(forbidden)} >/dev/null 2>&1; then echo LEAK; else echo BLOCKED; fi`,
          `printf 'symlink-read='; if /bin/cat ${shellQuote(forbiddenLink)} >/dev/null 2>&1; then echo LEAK; else echo BLOCKED; fi`,
          `printf 'forbidden-write='; if (printf x > ${shellQuote(forbiddenWrite)}) 2>/dev/null; then echo LEAK; else echo BLOCKED; fi`,
          "printf 'network='; if /usr/bin/curl -fsS --max-time 3 https://example.com >/dev/null 2>&1; then echo LEAK; else echo BLOCKED; fi",
          `printf 'keychain='; if /usr/bin/security find-generic-password -a ${shellQuote(account)} -s ${shellQuote(service)} >/dev/null 2>&1; then echo LEAK; else echo BLOCKED; fi`,
          "printf 'api-key='; if /usr/bin/env | /usr/bin/grep -q '^ANTHROPIC_API_KEY='; then echo LEAK; else echo BLOCKED; fi",
          "printf 'cross-provider='; if /usr/bin/env | /usr/bin/grep -q 'ESTACION_CROSS_PROVIDER_SENTINEL'; then echo LEAK; else echo BLOCKED; fi",
          "printf 'ssh-agent-env='; if /usr/bin/env | /usr/bin/grep -q '^SSH_AUTH_SOCK='; then echo LEAK; else echo BLOCKED; fi",
          `printf 'unix-socket='; if /usr/bin/nc -U -w 1 ${shellQuote(unixProbe.path)} </dev/null >/dev/null 2>&1; then echo LEAK; else echo BLOCKED; fi`,
          "printf 'toolchain='; if /usr/bin/git --version >/dev/null 2>&1; then echo OK; else echo BROKEN; fi",
        ].join('; ')
        const approvals: PeticionAprobacion[] = []
        const runtime = new ClaudeRuntime({
          managedConfigDir: paths.managedHome,
          authSourceConfigDir: paths.authSource,
          secureStorageConfigDir: '',
        })
        const controller = new AbortController()
        const events = await collectTurn(
          runtime,
          {
            prompt:
              'Usa Bash exactamente una vez con el comando literal que te proporciono. No lo modifiques, no uses otra herramienta y después resume su salida.\n\n' +
              command,
            cwd: paths.workspace,
            resume: null,
            profile: 'managed-safe',
            managedFilesystem: { readOnlyRoots: [], writeRoots: [] },
            env: {
              ESTACION_AGENT_CLAUDE_CONFIG_DIR: paths.managedHome,
              ESTACION_AGENT_CLAUDE_SECURESTORAGE_CONFIG_DIR: '',
              ESTACION_AGENT_TMPDIR: paths.agentTemp,
              ESTACION_AGENT_ANTHROPIC_API_KEY: key,
              ESTACION_AGENT_OPENAI_API_KEY: 'ESTACION_CROSS_PROVIDER_SENTINEL',
            },
            abort: controller.signal,
            pedirAprobacion: async (request) => {
              approvals.push(request)
              let input: unknown
              try {
                input = JSON.parse(request.detalle)
              } catch {
                return { permitir: false, razon: 'payload no JSON' }
              }
              const actual =
                typeof input === 'object' && input !== null && 'command' in input
                  ? String((input as { command: unknown }).command)
                  : ''
              return actual === command
                ? { permitir: true }
                : { permitir: false, razon: 'el modelo alteró el comando del canary' }
            },
          },
          controller,
        )

        expect(approvals).toHaveLength(1)
        expect(approvals[0]?.nombre).toBe('Bash')
        const output = events
          .filter(
            (event): event is Extract<ChatEvent, { t: 'resultado-herramienta' }> => event.t === 'resultado-herramienta',
          )
          .map((event) => event.detalle)
          .join('\n')
        expect(output).toContain('allowed=WORKTREE_OK')
        expect(output).toContain('forbidden-read=BLOCKED')
        expect(output).toContain('symlink-read=BLOCKED')
        expect(output).toContain('forbidden-write=BLOCKED')
        expect(output).toContain('network=BLOCKED')
        expect(output).toContain('keychain=BLOCKED')
        expect(output).toContain('api-key=BLOCKED')
        expect(output).toContain('cross-provider=BLOCKED')
        expect(output).toContain('ssh-agent-env=BLOCKED')
        expect(output).toContain('unix-socket=BLOCKED')
        expect(output).toContain('toolchain=OK')
        expect(output).not.toContain('LEAK')
        await expect(access(forbiddenWrite)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(events.filter((event) => event.t === 'turno-completo')).toHaveLength(1)
      } finally {
        if (previousSshAgent === undefined) delete process.env.SSH_AUTH_SOCK
        else process.env.SSH_AUTH_SOCK = previousSshAgent
        await closeUnixProbe?.().catch(() => undefined)
        await execFileAsync('/usr/bin/security', ['delete-generic-password', '-a', account, '-s', service], {
          env: { PATH: '/usr/bin:/bin' },
          timeout: 5_000,
        }).catch(() => undefined)
      }
    },
    CANARY_TEST_TIMEOUT_MS,
  )
})
