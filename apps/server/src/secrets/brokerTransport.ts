export interface BrokerSyncTransportContext {
  readonly isLoopback: boolean;
  readonly isTls: boolean;
  readonly isTailscale: boolean;
}

/**
 * Refuses plaintext non-loopback LAN connections for Bitwarden vault sync credential handoff.
 * Requires loopback, real TLS (`https:`/`wss:`), or verified Tailscale transport.
 */
export function isSecureBrokerSyncTransport(transport: BrokerSyncTransportContext): boolean {
  return transport.isLoopback || transport.isTls || transport.isTailscale;
}
