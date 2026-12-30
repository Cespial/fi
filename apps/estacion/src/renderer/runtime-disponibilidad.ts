import type { ExecutionProfile, RuntimeDescriptor, RuntimeProbe } from '@estacion/protocol'

/** Decide disponibilidad para el perfil exacto que se va a crear. */
export function configuracionRuntimeDisponible(
  runtime: RuntimeDescriptor | undefined,
  probe: RuntimeProbe | undefined,
  profile: ExecutionProfile,
): boolean {
  if (probe?.available !== true) return false
  if (profile === 'native-compat') return true
  return runtime?.capabilities.nativeSandbox === true && runtime.capabilities.perToolApprovalGuaranteed === true
}
