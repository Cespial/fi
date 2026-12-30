import { chmod, link, mkdtemp, mkdir, readFile, rm, symlink, truncate, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { AgentAdapter } from '../src/agent-adapter.js'
import {
  ClaudeRuntime,
  keychainAccount,
  keychainHasCredential,
  keychainService,
  privateCredentialIsUsable,
} from '../src/claude-runtime.js'

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.ANTHROPIC_AUTH_TOKEN
})

function completingAdapter(events: Array<{ t: 'turno-completo'; costoUsd: null }> = []): AgentAdapter {
  return {
    async *ejecutarTurno() {
      const event = { t: 'turno-completo' as const, costoUsd: null }
      events.push(event)
      yield event
    },
  }
}

it('declara capabilities por copia para que el consumidor no pueda mutar el descriptor global', () => {
  const runtime = new ClaudeRuntime({}, completingAdapter())
  const first = runtime.descriptor()
  first.capabilities.approvalScopes.push('session')

  expect(runtime.descriptor()).toMatchObject({
    runtimeId: 'claude-agent-sdk',
    providerIds: ['anthropic'],
    version: '0.3.227',
    capabilities: {
      approvalScopes: ['once'],
      perToolApprovalGuaranteed: true,
      nativeSandbox: false,
    },
  })
  expect('createThread' in runtime).toBe(false)
  expect('forkThread' in runtime).toBe(false)
  expect('interruptTurn' in runtime).toBe(false)
})

it('probe distingue binario presente, API key explícita y ausencia de autenticación', async () => {
  const root = await mkdtemp(join(tmpdir(), 'estacion-claude-probe-'))
  temporaryRoots.push(root)
  const runtime = new ClaudeRuntime(
    { managedConfigDir: join(root, 'missing'), secureStorageConfigDir: `test-${Date.now()}` },
    completingAdapter(),
  )

  await expect(runtime.probe()).resolves.toMatchObject({
    runtimeId: 'claude-agent-sdk',
    available: false,
    version: null,
    error: expect.stringContaining('no autenticado'),
  })

  process.env.ANTHROPIC_API_KEY = 'test-only'
  await expect(runtime.probe()).resolves.toEqual({
    runtimeId: 'claude-agent-sdk',
    available: true,
    version: '0.3.227',
    error: null,
  })

  delete process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_AUTH_TOKEN = 'test-only-token'
  await expect(runtime.probe()).resolves.toMatchObject({ available: true })
})

it('sanea la cuenta de Keychain y normaliza la identidad del config dir', () => {
  const previous = process.env.USER
  try {
    process.env.USER = 'valid.user-1'
    expect(keychainAccount()).toBe('valid.user-1')

    process.env.USER = '../../inyeccion'
    expect(keychainAccount()).toMatch(/^[A-Za-z0-9._-]+$/)
    expect(keychainAccount()).not.toContain('/')

    expect(keychainService('')).toBe('Claude Code-credentials')
    expect(keychainService('/tmp/cafe\u0301')).toBe(keychainService('/tmp/café'))
    expect(keychainService('/tmp/a')).not.toBe(keychainService('/tmp/b'))
  } finally {
    if (previous === undefined) delete process.env.USER
    else process.env.USER = previous
  }
})

it('Keychain falla cerrado fuera de macOS y una credencial sin directorio nunca autentica', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' })
  try {
    await expect(keychainHasCredential('')).resolves.toBe(false)
  } finally {
    if (platform !== undefined) Object.defineProperty(process, 'platform', platform)
  }
  await expect(privateCredentialIsUsable(undefined)).resolves.toBe(false)
})

it('probe falla cerrado si el helper no puede cargar el binario nativo', async () => {
  const runtime = new ClaudeRuntime(
    {
      helperProbe: async () => {
        throw new Error('falta el binario nativo')
      },
    },
    completingAdapter(),
  )
  await expect(runtime.probe()).resolves.toMatchObject({
    runtimeId: 'claude-agent-sdk',
    available: false,
    version: null,
    error: expect.stringContaining('helper aislado'),
  })
})

it('probe acepta solo una credencial privada regular, propia y 0600; logout la invalida', async () => {
  const root = await mkdtemp(join(tmpdir(), 'estacion-claude-private-auth-'))
  temporaryRoots.push(root)
  const managed = join(root, 'managed')
  await mkdir(managed)
  const credential = join(managed, '.credentials.json')
  await writeFile(credential, '{"oauth":"test"}', { mode: 0o644 })
  const runtime = new ClaudeRuntime(
    { managedConfigDir: managed, secureStorageConfigDir: `test-${Date.now()}` },
    completingAdapter(),
  )

  await expect(runtime.probe()).resolves.toMatchObject({ available: false })
  await chmod(credential, 0o600)
  await expect(runtime.probe()).resolves.toMatchObject({ available: true, version: '0.3.227', error: null })
  await writeFile(credential, '')
  await expect(runtime.probe()).resolves.toMatchObject({
    available: false,
    error: expect.stringContaining('no autenticado'),
  })
})

it('probe native-compat rechaza symlinks, hardlinks y credenciales sobredimensionadas', async () => {
  const root = await mkdtemp(join(tmpdir(), 'estacion-claude-invalid-private-auth-'))
  temporaryRoots.push(root)
  const source = join(root, 'source')
  const credential = join(source, '.credentials.json')
  const outside = join(root, 'outside.json')
  await mkdir(source)
  await writeFile(outside, '{}', { mode: 0o600 })
  const runtime = new ClaudeRuntime(
    { authSourceConfigDir: source, secureStorageConfigDir: `test-${Date.now()}` },
    completingAdapter(),
  )

  await symlink(outside, credential)
  await expect(runtime.probe('native-compat')).resolves.toMatchObject({ available: false })

  await unlink(credential)
  await link(outside, credential)
  await expect(runtime.probe('native-compat')).resolves.toMatchObject({ available: false })

  await unlink(credential)
  await writeFile(credential, '', { mode: 0o600 })
  await truncate(credential, 2 * 1024 * 1024 + 1)
  await expect(runtime.probe('native-compat')).resolves.toMatchObject({ available: false })
})

it('native-compat no sincroniza ni requiere directorios gestionados', async () => {
  const seen: Array<{ t: 'turno-completo'; costoUsd: null }> = []
  const runtime = new ClaudeRuntime(
    { managedConfigDir: '/ruta/que/no/existe', authSourceConfigDir: '/otra/que/no/existe' },
    completingAdapter(seen),
  )

  for await (const _event of runtime.startTurn({
    prompt: 'compat',
    cwd: '/tmp',
    resume: null,
    env: {},
    abort: new AbortController().signal,
    profile: 'native-compat',
    pedirAprobacion: async () => ({ permitir: false, razon: 'test' }),
  })) {
    // consumir
  }
  expect(seen).toHaveLength(1)
})

it('managed-safe por defecto funciona sin sincronización cuando no se configuraron homes', async () => {
  const seen: Array<{ t: 'turno-completo'; costoUsd: null }> = []
  const runtime = new ClaudeRuntime({}, completingAdapter(seen))

  for await (const _event of runtime.startTurn({
    prompt: 'default managed-safe',
    cwd: '/tmp',
    resume: null,
    env: {},
    abort: new AbortController().signal,
    pedirAprobacion: async () => ({ permitir: false, razon: 'test' }),
  })) {
    // consumir
  }
  expect(seen).toHaveLength(1)
})

it('encapsula un home gestionado inseguro sin impedir turnos native-compat', async () => {
  const root = await mkdtemp(join(tmpdir(), 'estacion-claude-corrupt-home-'))
  temporaryRoots.push(root)
  const source = join(root, 'source')
  const managed = join(root, 'managed')
  await mkdir(source)
  await symlink(source, managed)
  const seen: Array<{ t: 'turno-completo'; costoUsd: null }> = []
  const runtime = new ClaudeRuntime({ managedConfigDir: managed, authSourceConfigDir: source }, completingAdapter(seen))

  await expect(runtime.probe()).resolves.toMatchObject({
    runtimeId: 'claude-agent-sdk',
    available: false,
    version: '0.3.227',
    error: expect.stringContaining('estado gestionado de Claude no disponible'),
  })

  process.env.ANTHROPIC_API_KEY = 'native-profile-test'
  await expect(runtime.probe('native-compat')).resolves.toMatchObject({
    runtimeId: 'claude-agent-sdk',
    available: true,
    version: '0.3.227',
    error: null,
  })

  for await (const _event of runtime.startTurn({
    prompt: 'compat',
    cwd: root,
    resume: null,
    env: {},
    abort: new AbortController().signal,
    profile: 'native-compat',
    pedirAprobacion: async () => ({ permitir: false, razon: 'test' }),
  })) {
    // El fallo se mantiene aislado al perfil managed-safe.
  }
  expect(seen).toHaveLength(1)
})

it('reconcilia la credencial privada justo antes de cada turno managed-safe', async () => {
  const root = await mkdtemp(join(tmpdir(), 'estacion-claude-runtime-'))
  temporaryRoots.push(root)
  const source = join(root, 'source')
  const managed = join(root, 'managed')
  await mkdir(source)
  await writeFile(join(source, '.credentials.json'), '{"oauth":"vigente"}', { mode: 0o600 })
  await chmod(join(source, '.credentials.json'), 0o600)

  const adapter: AgentAdapter = {
    async *ejecutarTurno() {
      yield { t: 'turno-completo', costoUsd: null }
    },
  }
  const runtime = new ClaudeRuntime(
    { managedConfigDir: managed, authSourceConfigDir: source, secureStorageConfigDir: '' },
    adapter,
  )
  const options = {
    prompt: 'hola',
    cwd: root,
    resume: null,
    env: {},
    abort: new AbortController().signal,
    profile: 'managed-safe' as const,
    pedirAprobacion: async () => ({ permitir: false as const, razon: 'test' }),
  }

  for await (const _event of runtime.startTurn(options)) {
    // Consumir el turno obliga a completar la sincronización previa.
  }
  await expect(readFile(join(managed, '.credentials.json'), 'utf8')).resolves.toBe('{"oauth":"vigente"}')

  await rm(join(source, '.credentials.json'))
  for await (const _event of runtime.startTurn(options)) {
    // Un logout entre turnos debe retirar inmediatamente la copia residual.
  }
  await expect(readFile(join(managed, '.credentials.json'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('un fallo de sincronización no envenena los turnos managed-safe posteriores', async () => {
  const root = await mkdtemp(join(tmpdir(), 'estacion-claude-sync-recovery-'))
  temporaryRoots.push(root)
  const source = join(root, 'source')
  const managed = join(root, 'managed')
  const unsafeTarget = join(root, 'unsafe-target')
  await mkdir(source)
  await mkdir(unsafeTarget)
  await writeFile(join(source, '.credentials.json'), '{"oauth":"vigente"}', { mode: 0o600 })
  await symlink(unsafeTarget, managed)

  const seen: Array<{ t: 'turno-completo'; costoUsd: null }> = []
  const runtime = new ClaudeRuntime({ managedConfigDir: managed, authSourceConfigDir: source }, completingAdapter(seen))
  const options = {
    prompt: 'recupera',
    cwd: root,
    resume: null,
    env: {},
    abort: new AbortController().signal,
    profile: 'managed-safe' as const,
    pedirAprobacion: async () => ({ permitir: false as const, razon: 'test' }),
  }

  const consume = async (): Promise<void> => {
    for await (const _event of runtime.startTurn(options)) {
      // consumir
    }
  }
  await expect(consume()).rejects.toThrow(/gestionado inseguro/)
  await unlink(managed)
  await consume()

  expect(seen).toHaveLength(1)
  await expect(readFile(join(managed, '.credentials.json'), 'utf8')).resolves.toBe('{"oauth":"vigente"}')
})
