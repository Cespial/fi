import { describe, expect, it } from 'vitest'
import {
  agentEventSchema,
  agentItemSchema,
  agentThreadSchema,
  agentTurnSchema,
  runtimeDescriptorSchema,
  runtimeProbeSchema,
  runtimeSelectionSchema,
} from '../src/runtime.js'

const descriptor = {
  runtimeId: 'runtime-test',
  displayName: 'Runtime Test',
  version: '1.0.0',
  providerIds: ['provider-test'],
  models: [{ providerId: 'provider-test', modelId: 'model-1', displayName: 'Model 1' }],
  capabilities: {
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
  },
}

describe('runtime schemas', () => {
  it('rechaza providers/modelos duplicados o no declarados', () => {
    expect(runtimeDescriptorSchema.parse(descriptor)).toMatchObject({ runtimeId: 'runtime-test' })
    expect(() =>
      runtimeDescriptorSchema.parse({ ...descriptor, providerIds: ['provider-test', 'provider-test'] }),
    ).toThrow()
    expect(() =>
      runtimeDescriptorSchema.parse({
        ...descriptor,
        models: [{ ...descriptor.models[0], providerId: 'otro-provider' }],
      }),
    ).toThrow()
    expect(() =>
      runtimeDescriptorSchema.parse({
        ...descriptor,
        models: [...descriptor.models, { ...descriptor.models[0] }],
      }),
    ).toThrow()
  })

  it('no permite probes disponibles sin versión ni fallos sin explicación', () => {
    expect(
      runtimeProbeSchema.parse({
        runtimeId: 'runtime-test',
        available: true,
        version: '1.0.0',
        error: null,
      }),
    ).toBeDefined()
    expect(() =>
      runtimeProbeSchema.parse({
        runtimeId: 'runtime-test',
        available: true,
        version: null,
        error: null,
      }),
    ).toThrow()
    expect(() =>
      runtimeProbeSchema.parse({
        runtimeId: 'runtime-test',
        available: false,
        version: null,
        error: null,
      }),
    ).toThrow()
  })

  it('mantiene runtime, provider, modelo e identidad nativa como campos independientes', () => {
    const selection = runtimeSelectionSchema.parse({
      runtimeId: 'codex-app-server',
      providerId: 'openai',
      modelId: 'gpt-5',
    })
    expect(selection).toEqual({ runtimeId: 'codex-app-server', providerId: 'openai', modelId: 'gpt-5' })
    expect(
      agentThreadSchema.parse({
        id: 'thread-estacion',
        selection,
        nativeThreadId: 'thread-provider',
        status: 'active',
        createdAt: 10,
        updatedAt: 11,
      }),
    ).toMatchObject({ id: 'thread-estacion', nativeThreadId: 'thread-provider' })
    expect(() =>
      agentThreadSchema.parse({
        id: 'thread-estacion',
        selection,
        nativeThreadId: null,
        status: 'active',
        createdAt: 11,
        updatedAt: 10,
      }),
    ).toThrow(/updatedAt/)
  })

  it('valida las transiciones terminales de turns e items', () => {
    expect(
      agentTurnSchema.parse({
        id: 'turn-1',
        threadId: 'thread-1',
        status: 'completed',
        createdAt: 10,
        completedAt: 20,
      }),
    ).toBeDefined()
    expect(() =>
      agentTurnSchema.parse({
        id: 'turn-1',
        threadId: 'thread-1',
        status: 'running',
        createdAt: 10,
        completedAt: 20,
      }),
    ).toThrow(/turno vivo/)
    expect(
      agentItemSchema.parse({
        id: 'item-1',
        threadId: 'thread-1',
        turnId: 'turn-1',
        kind: 'agent-message',
        status: 'streaming',
        createdAt: 10,
        completedAt: null,
        payload: { text: 'hola', parts: ['h', 'ola'] },
      }),
    ).toBeDefined()
    expect(() =>
      agentItemSchema.parse({
        id: 'item-1',
        threadId: 'thread-1',
        turnId: 'turn-1',
        kind: 'agent-message',
        status: 'failed',
        createdAt: 10,
        completedAt: null,
        payload: {},
      }),
    ).toThrow(/terminal/)
  })

  it('solo permite deltas efímeros y exige itemId en eventos de item/aprobación', () => {
    expect(
      agentEventSchema.parse({
        schemaVersion: 1,
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'item-1',
        seq: 1,
        timestamp: 10,
        type: 'item.delta',
        durability: 'ephemeral',
        payload: { delta: 'hola' },
      }),
    ).toBeDefined()
    expect(() =>
      agentEventSchema.parse({
        schemaVersion: 1,
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'item-1',
        seq: 1,
        timestamp: 10,
        type: 'item.delta',
        durability: 'durable',
        payload: {},
      }),
    ).toThrow(/efímero/)
    expect(() =>
      agentEventSchema.parse({
        schemaVersion: 1,
        threadId: 'thread-1',
        turnId: 'turn-1',
        seq: 1,
        timestamp: 10,
        type: 'approval.requested',
        durability: 'durable',
        payload: {},
      }),
    ).toThrow(/itemId/)
    expect(() =>
      agentEventSchema.parse({
        schemaVersion: 1,
        threadId: 'thread-1',
        turnId: 'turn-inventado',
        seq: 1,
        timestamp: 10,
        type: 'thread.created',
        durability: 'durable',
        payload: {},
      }),
    ).toThrow()
  })
})
