import type { TelemetryTier } from "@onicode/contracts/settings";
import type { RelayTracingConsent } from "@onicode/shared/relayTracing";

/** Onicode ships without T3 Connect: no relay, no sign-in and no relay tracing. */
export function resolveCloudPublicConfig(): {
  readonly clerkPublishableKey: string | null;
  readonly clerkJwtTemplate: string | null;
  readonly relayUrl: string | null;
} {
  return { clerkPublishableKey: null, clerkJwtTemplate: null, relayUrl: null };
}

export function hasCloudPublicConfig(): boolean {
  return false;
}

export function setServerRelayTelemetry(_allowed: boolean | null): void {}

export function relayTelemetryEnabled(): boolean | null {
  return false;
}

export const relayTracingConsent: RelayTracingConsent = { current: () => null, update: () => {} };

export function resolveRelayTracingConfig(): null {
  return null;
}

/** Onicode collects no usage telemetry, so this device never sends any. */
export function getClientTelemetryTier(): TelemetryTier {
  return "off";
}

export function getClientLabs(): ReadonlyArray<string> {
  return [];
}
