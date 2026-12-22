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

export function resolveRelayTracingConfig(): null {
  return null;
}
