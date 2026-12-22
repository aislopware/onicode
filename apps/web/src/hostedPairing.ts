import { DEFAULT_HOSTED_APP_URL } from "@onicode/shared/connectAuth";

import { getPairingTokenFromUrl, setPairingTokenOnUrl } from "@onicode/shared/remote";

export interface HostedPairingRequest {
  readonly host: string;
  readonly token: string;
  readonly label: string;
}

export type HostedAppChannel = "latest" | "nightly";

export function configuredHostedAppUrl(): string {
  return DEFAULT_HOSTED_APP_URL;
}

/** Onicode has no hosted web app: every client talks to a server it was given. */
export function isHostedStaticApp(_url?: URL): boolean {
  return false;
}

export function readHostedPairingRequest(url: URL = new URL(window.location.href)) {
  const host = url.searchParams.get("host")?.trim() ?? "";
  const token = getPairingTokenFromUrl(url)?.trim() ?? "";
  const label = url.searchParams.get("label")?.trim() ?? "";

  if (!host || !token) {
    return null;
  }

  return {
    host,
    token,
    label,
  } satisfies HostedPairingRequest;
}

export function hasHostedPairingRequest(url: URL = new URL(window.location.href)): boolean {
  return readHostedPairingRequest(url) !== null;
}

/** Without a hosted app, a pairing link opens the environment's own page. */
export function buildHostedPairingUrl(input: {
  readonly host: string;
  readonly token: string;
}): string {
  return setPairingTokenOnUrl(new URL("/pair", input.host), input.token).toString();
}

export function buildHostedChannelSelectionUrl(_input: {
  readonly channel: HostedAppChannel;
}): string {
  return configuredHostedAppUrl();
}
