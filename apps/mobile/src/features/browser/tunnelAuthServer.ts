import { normalizeHostname } from "@onicode/shared/hostClassification";
import { parseUrl } from "@onicode/shared/url";

import type { TunnelAuthRequest } from "./TunnelWebView";

/**
 * The server a sign-in prompt names. Android gives only the host, so its scheme and port come
 * from the main frame's origin when the challenge can be its own; otherwise the host alone, since
 * a sub-resource's redirects and service worker fetches reach ports Android never reports.
 */
export function tunnelAuthServer(
  request: Pick<TunnelAuthRequest, "origin" | "mainFrameOrigin">,
): string {
  const url = request.mainFrameOrigin === undefined ? null : parseUrl(request.mainFrameOrigin);
  return url && normalizeHostname(url.hostname) === normalizeHostname(request.origin)
    ? url.origin
    : request.origin;
}
