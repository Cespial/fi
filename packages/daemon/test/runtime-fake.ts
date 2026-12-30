import type { RuntimeCapabilities } from '@estacion/protocol'
import type { AgentAdapter } from '../src/agent-adapter.js'
import { AgentHost, type AgentRuntime } from '../src/agent-runtime.js'

export const FAKE_RUNTIME_ID = 'test-runtime'

export const fakeCapabilities: RuntimeCapabilities = {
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

export function hostForAdapter(
  adapter: AgentAdapter,
  runtimeId = FAKE_RUNTIME_ID,
  capabilities: RuntimeCapabilities = fakeCapabilities,
): AgentHost {
  const runtime: AgentRuntime = {
    descriptor: () => ({
      runtimeId,
      displayName: 'Runtime de prueba',
      version: '1.0.0',
      providerIds: ['test'],
      models: [],
      capabilities,
    }),
    probe: async () => ({ runtimeId, available: true, version: '1.0.0', error: null }),
    startTurn: (options) => adapter.ejecutarTurno(options),
  }
  const host = new AgentHost()
  host.register(runtime)
  return host
}
