import { expect, test } from 'vitest'
import type { RuntimeDescriptor, RuntimeProbe } from '@estacion/protocol'
import { configuracionRuntimeDisponible } from '../src/renderer/runtime-disponibilidad.js'

const runtime: RuntimeDescriptor = {
  runtimeId: 'codex-app-server',
  displayName: 'Codex',
  version: '1.0.0',
  providerIds: ['openai'],
  models: [],
  capabilities: {
    streaming: true,
    structuredTools: true,
    approvals: true,
    approvalScopes: ['once'],
    perToolApprovalGuaranteed: false,
    resume: true,
    fork: false,
    checkpoints: false,
    usage: true,
    cost: false,
    modelSwitch: true,
    subagents: false,
    nativeSandbox: true,
  },
}

test('un probe native disponible no queda bloqueado por garantías exclusivas de managed-safe', () => {
  const nativeProbe: RuntimeProbe = {
    runtimeId: runtime.runtimeId,
    available: true,
    version: '1.0.0',
    error: null,
  }
  expect(configuracionRuntimeDisponible(runtime, nativeProbe, 'native-compat')).toBe(true)
  expect(configuracionRuntimeDisponible(runtime, nativeProbe, 'managed-safe')).toBe(false)
  expect(configuracionRuntimeDisponible(runtime, { ...nativeProbe, available: false }, 'native-compat')).toBe(false)
})
