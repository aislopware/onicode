import { isLocalLoopbackHost, isTailnetHost } from "@onicode/shared/hostClassification";

/**
 * Bitwarden vault sync over Desktop WebSocket allows HTTPS/WSS, loopback, SSH tunnels, and
 * verified Tailscale routes (.ts.net, fd7a:115c:a1e0::/48, or tailnet route); plaintext LAN,
 * arbitrary *.localhost, and unverified CGNAT endpoints are blocked.
 */
export function isInsecureBitwardenTransportUrl(
  httpBaseUrl: string | null | undefined,
  options?: {
    readonly isTailscaleRoute?: boolean;
    readonly isSshTunnel?: boolean;
  },
): boolean {
  if (options?.isSshTunnel === true) return false;
  if (!httpBaseUrl || !URL.canParse(httpBaseUrl)) return true;
  const parsed = new URL(httpBaseUrl);
  if (parsed.protocol === "https:" || parsed.protocol === "wss:") return false;
  if (parsed.protocol !== "http:" && parsed.protocol !== "ws:") return true;
  if (isLocalLoopbackHost(parsed.hostname)) return false;
  if (options?.isTailscaleRoute === true || isTailnetHost(parsed.hostname)) return false;
  return true;
}
