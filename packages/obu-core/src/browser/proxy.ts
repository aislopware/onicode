import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { type ProxySpec, browserProxy, parseObuProxy, redactProxy } from "../core/ObuProxy.ts";

export { type ProxySpec, browserProxy, parseObuProxy, redactProxy };

export class ProxyConfigError extends Schema.TaggedError<ProxyConfigError>()("ProxyConfigError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/** Validates `OBU_PROXY` for Chrome launch; fails with a redacted error on malformed or credentialed URLs. */
export const resolveBrowserProxy = (
  raw: string | undefined,
): Effect.Effect<ProxySpec | undefined, ProxyConfigError> => {
  const parsed = browserProxy(raw);
  if (Result.isFailure(parsed)) {
    return Effect.fail(
      new ProxyConfigError({
        reason: `invalid OBU_PROXY value: ${parsed.failure} (value redacted)`,
      }),
    );
  }
  return Effect.succeed(parsed.success);
};

export interface ProxyFlagOptions {
  readonly bypassList?: string | undefined;
  readonly forceWebRtcProxy?: boolean | undefined;
}

/** Formats Chrome proxy CLI flags from a validated `ProxySpec`. */
export const formatProxyFlags = (
  spec: ProxySpec,
  options?: ProxyFlagOptions,
): ReadonlyArray<string> => {
  const flags: Array<string> = [`--proxy-server=${spec.server}`];
  const bypass = options?.bypassList?.trim();
  if (bypass !== undefined && bypass.length > 0) {
    flags.push(`--proxy-bypass-list=${bypass}`);
  }
  if (options?.forceWebRtcProxy === true) {
    flags.push("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
  }
  return flags;
};
