import { normalizeHostname } from "@onicode/shared/hostClassification";
import { parseUrl } from "@onicode/shared/url";

import type { TunnelAuthRequest } from "./TunnelWebView";

/**
 * The server a sign-in prompt names. Android gives only the host, so its scheme and port come
 * from the one origin the page requested on that host; with none or several, the host alone.
 */
export function tunnelAuthServer(request: Pick<TunnelAuthRequest, "origin" | "origins">): string {
  if (!request.origins) return request.origin;
  const host = normalizeHostname(request.origin);
  const matches = new Set<string>();
  for (const origin of request.origins) {
    const url = parseUrl(origin);
    if (url && normalizeHostname(url.hostname) === host) matches.add(url.origin);
  }
  const [only] = matches;
  return matches.size === 1 && only ? only : request.origin;
}
