import { describe, expect, it, vi } from 'vitest'
import type { ChatEvent } from '@estacion/protocol'
import {
  AgentHost,
  AgentHostError,
  projectAgentSignalToLegacy,
  type AgentProviderSignal,
  type AgentRuntime,
  type RuntimeDescriptor,
} from '../src/agent-runtime.js'
import { ClaudeRuntime } from '../src/claude-runtime.js'
import { CodexRuntime } from '../src/codex-runtime.js'

const capabilities: RuntimeDescriptor['capabilities'] = {
  streaming: true,
  structuredTools: true,
  approvals: true,
  approvalScopes: ['once'],
  perToolApprovalGuaranteed: true,
  resume: true,
  fork: false,
  checkpoints: false,
  usage: true,
  cost: false,
  modelSwitch: false,
  subagents: false,
  nativeSandbox: true,
}

function fake(id: string, events: ChatEvent[] = []): AgentRuntime {
  return {
    descriptor: () => ({
      runtimeId: id,
      displayName: id,
      version: '1.0.0',
      providerIds: ['fake'],
      models: [],
      capabilities,
    }),
    probe: async () => ({ runtimeId: id, available: true, version: '1.0.0', error: null }),
    async *startTurn() {
      yield* events
    },
  }
}

describe('AgentHost', () => {
  it('expone honestamente la garantía de aprobación de Claude y Codex', () => {
    expect(new ClaudeRuntime().descriptor().capabilities.perToolApprovalGuaranteed).toBe(true)
    expect(new ClaudeRuntime().descriptor().capabilities.nativeSandbox).toBe(false)
    expect(new CodexRuntime('/no/existe').descriptor().capabilities.perToolApprovalGuaranteed).toBe(false)
  })
  it('registra descriptores y adapta turnos sin perder eventos', async () => {
    const host = new AgentHost()
    host.register(fake('fake', [{ t: 'texto-final', texto: 'hola' }]))
    expect(host.descriptors()[0]).toMatchObject({ runtimeId: 'fake', capabilities: { resume: true } })

    const events: ChatEvent[] = []
    const options = {
      prompt: 'x',
      cwd: '/tmp',
      resume: null,
      env: {},
      abort: new AbortController().signal,
      pedirAprobacion: async () => ({ permitir: true as const }),
    }
    for await (const event of host.adapter('fake').ejecutarTurno(options)) events.push(event)
    expect(events).toEqual([{ t: 'texto-final', texto: 'hola' }])
  })

  it('rechaza ids duplicados y capabilities ausentes con errores tipados', () => {
    const host = new AgentHost()
    host.register(fake('fake'))
    expect(() => host.register(fake('fake'))).toThrowError(
      expect.objectContaining<Partial<AgentHostError>>({ code: 'DUPLICATE_RUNTIME' }),
    )
    expect(() => host.requireCapability('fake', 'fork')).toThrowError(
      expect.objectContaining<Partial<AgentHostError>>({ code: 'UNSUPPORTED_CAPABILITY' }),
    )
    expect(() => host.require('missing')).toThrowError(
      expect.objectContaining<Partial<AgentHostError>>({ code: 'UNKNOWN_RUNTIME' }),
    )
  })

  it('falla cerrado para operaciones de dominio ausentes sin simular efectos', async () => {
    const host = new AgentHost()
    host.register(fake('legacy-only'))
    const base = {
      threadId: 'thread-estacion',
      providerId: 'fake',
      modelId: null,
      cwd: '/tmp',
      profile: 'managed-safe' as const,
    }

    await expect(host.createThread('legacy-only', base)).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' })
    await expect(
      host.resumeThread('legacy-only', { ...base, nativeThreadId: 'thread-provider' }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' })
    await expect(host.interruptTurn('legacy-only', 'thread-estacion', 'turn-1')).rejects.toMatchObject({
      code: 'UNSUPPORTED_OPERATION',
    })
    await expect(
      host.decideApproval('legacy-only', {
        threadId: 'thread-estacion',
        turnId: 'turn-1',
        approvalId: 'approval-1',
        allow: false,
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' })
    await expect(
      Promise.resolve().then(() =>
        host.forkThread('legacy-only', {
          ...base,
          nativeThreadId: 'thread-provider',
          forkThreadId: 'thread-fork',
        }),
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' })
  })

  it('despacha solo operaciones implementadas y preserva las identidades separadas', async () => {
    const host = new AgentHost()
    const runtime = fake('domain')
    runtime.createThread = vi.fn(async (options) => ({
      threadId: options.threadId,
      providerId: options.providerId,
      modelId: options.modelId,
      nativeThreadId: 'native-domain',
    }))
    host.register(runtime)

    await expect(
      host.createThread('domain', {
        threadId: 'estacion-domain',
        providerId: 'fake',
        modelId: 'model-domain',
        cwd: '/tmp',
        profile: 'native-compat',
      }),
    ).resolves.toEqual({
      threadId: 'estacion-domain',
      providerId: 'fake',
      modelId: 'model-domain',
      nativeThreadId: 'native-domain',
    })
    expect(runtime.createThread).toHaveBeenCalledOnce()
  })

  it('consulta y despacha el stream provider→host sin exigir seq ni timestamp', async () => {
    const host = new AgentHost()
    const legacy = fake('legacy')
    const domain = fake('domain-signals')
    const signals: AgentProviderSignal[] = [
      { type: 'thread.ready', nativeThreadId: 'native-thread', modelId: null },
      {
        type: 'turn.started',
        nativeThreadId: 'native-thread',
        nativeTurnId: 'native-turn',
        payload: { modelId: null },
      },
    ]
    domain.startAgentTurn = async function* () {
      yield* signals
    }
    host.register(legacy)
    host.register(domain)

    expect(host.supportsAgentTurns('legacy')).toBe(false)
    expect(host.supportsAgentTurns('domain-signals')).toBe(true)
    const received: AgentProviderSignal[] = []
    for await (const signal of host.startAgentTurn('domain-signals', {
      prompt: 'x',
      cwd: '/tmp',
      resume: null,
      env: {},
      abort: new AbortController().signal,
      pedirAprobacion: async () => ({ permitir: false, razon: 'no' }),
      thread: {
        threadId: 'portable-thread',
        providerId: 'fake',
        modelId: null,
        nativeThreadId: null,
      },
      turnId: 'portable-turn',
    }))
      received.push(signal)
    expect(received).toEqual(signals)
    expect(received.every((signal) => !('seq' in signal) && !('timestamp' in signal))).toBe(true)
  })

  it('proyecta terminales y errores retry sin confundirlos con cierre', () => {
    expect(
      projectAgentSignalToLegacy({
        type: 'runtime.error',
        nativeThreadId: 'thread',
        nativeTurnId: 'turn',
        message: 'temporal · Codex reintentará',
        willRetry: true,
        payload: { message: 'temporal', willRetry: true },
      }),
    ).toEqual([{ t: 'error', mensaje: 'temporal · Codex reintentará' }])
    expect(
      projectAgentSignalToLegacy({
        type: 'turn.failed',
        nativeThreadId: 'thread',
        nativeTurnId: 'turn',
        message: 'terminal',
        payload: { providerStatus: 'failed' },
      }),
    ).toEqual([
      { t: 'error', mensaje: 'terminal' },
      { t: 'turno-completo', costoUsd: null },
    ])
  })

  it('aísla un probe roto sin ocultar runtimes sanos', async () => {
    const host = new AgentHost()
    host.register(fake('ok'))
    const broken = fake('broken')
    broken.probe = vi.fn(async () => {
      throw new Error('binario roto')
    })
    host.register(broken)
    await expect(host.probeAll()).resolves.toEqual([
      { runtimeId: 'ok', available: true, version: '1.0.0', error: null },
      { runtimeId: 'broken', available: false, version: null, error: 'binario roto' },
    ])
  })

  it('falla cerrado si un probe cambia de identidad o devuelve un error sin mensaje', async () => {
    const host = new AgentHost()
    const changed = fake('stable')
    changed.probe = vi.fn(async () => ({ runtimeId: 'other', available: true, version: '1.0.0', error: null }))
    const empty = fake('empty-error')
    empty.probe = vi.fn(async () => {
      throw '   '
    })
    host.register(changed)
    host.register(empty)

    await expect(host.probeAll('native-compat')).resolves.toEqual([
      {
        runtimeId: 'stable',
        available: false,
        version: null,
        error: 'probe devolvió un runtimeId distinto: other',
      },
      {
        runtimeId: 'empty-error',
        available: false,
        version: null,
        error: 'error de runtime desconocido',
      },
    ])
    expect(changed.probe).toHaveBeenCalledWith('native-compat')
  })

  it('normaliza fallos del probe individual y no los propaga fuera del host', async () => {
    const host = new AgentHost()
    const changed = fake('stable')
    changed.probe = vi.fn(async () => ({ runtimeId: 'other', available: true, version: '1.0.0', error: null }))
    host.register(changed)

    await expect(host.probe('stable')).resolves.toEqual([
      {
        runtimeId: 'stable',
        available: false,
        version: null,
        error: 'probe devolvió un runtimeId distinto: other',
      },
    ])
  })

  it('propaga el perfil al probe para no mezclar readiness managed y nativa', async () => {
    const host = new AgentHost()
    const runtime = fake('profile-aware')
    runtime.probe = vi.fn(async (profile) => ({
      runtimeId: 'profile-aware',
      available: profile === 'native-compat',
      version: '1.0.0',
      error: profile === 'native-compat' ? null : 'managed no disponible',
    }))
    host.register(runtime)

    await expect(host.probe('profile-aware', 'native-compat')).resolves.toEqual([
      { runtimeId: 'profile-aware', available: true, version: '1.0.0', error: null },
    ])
    expect(runtime.probe).toHaveBeenCalledWith('native-compat')
  })

  it('intenta cerrar todos los runtimes y limpia el registro aunque uno falle', async () => {
    const host = new AgentHost()
    const broken = fake('broken')
    const healthy = fake('healthy')
    broken.dispose = vi.fn(async () => {
      throw new Error('fallo al cerrar')
    })
    healthy.dispose = vi.fn(async () => undefined)
    host.register(broken)
    host.register(healthy)

    await expect(host.dispose()).rejects.toThrow(/1 runtime/)
    expect(broken.dispose).toHaveBeenCalledOnce()
    expect(healthy.dispose).toHaveBeenCalledOnce()
    expect(host.descriptors()).toEqual([])
  })

  it('acepta capabilities con opciones y cierra runtimes sin dispose', async () => {
    const host = new AgentHost()
    host.register(fake('healthy'))

    expect(() => host.requireCapability('healthy', 'approvalScopes')).not.toThrow()
    expect(host.descriptor('healthy')).toMatchObject({ runtimeId: 'healthy' })
    expect(() => host.descriptor('missing')).toThrowError(
      expect.objectContaining<Partial<AgentHostError>>({ code: 'UNKNOWN_RUNTIME' }),
    )
    await expect(host.dispose()).resolves.toBeUndefined()
    expect(host.descriptors()).toEqual([])
  })
})
