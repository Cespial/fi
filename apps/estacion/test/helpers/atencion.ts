import type { SessionAttention } from '@estacion/protocol'

export function atencion(cambios: Partial<SessionAttention> = {}): SessionAttention {
  return {
    id: 'aaaaaaaaaaaaaaaa',
    state: 'needs-you',
    source: 'hook',
    reason: null,
    exitCode: null,
    since: 1_000,
    seq: 1,
    seen: false,
    agentSession: null,
    ...cambios,
  }
}
