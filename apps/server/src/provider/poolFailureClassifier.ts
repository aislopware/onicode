import type { OrchestrationV2ProviderFailure } from "@onicode/contracts/orchestrationV2";

/** ACP emits `permission_error` with this code when the user denies a tool: never a login failure. */
export const TOOL_PERMISSION_DENIED_CODE = "PERMISSION_DENIED_TURN_ABORT";

/**
 * What a failed root turn says about the account that ran it.
 *
 * `quota`, `auth` and `model_unavailable` are facts about the account, so they mark it. `limit` is a
 * 429 that names no spent plan: it marks the account only when it repeats. The transient kinds say
 * nothing about the account and are retried in place.
 */
export type PoolFailureSignalKind =
  | "quota"
  | "limit"
  | "auth"
  | "model_unavailable"
  | "crash"
  | "network"
  | "hang"
  | "provider_error";

export type TransientPoolFailureKind = Extract<
  PoolFailureSignalKind,
  "crash" | "network" | "hang" | "provider_error"
>;

export function isTransientPoolFailure(
  kind: PoolFailureSignalKind,
): kind is TransientPoolFailureKind {
  return kind === "crash" || kind === "network" || kind === "hang" || kind === "provider_error";
}

/** A 429 whose reset is further away than this is a spent window, not a short rate limit. */
const QUOTA_RESET_MIN_MS = 5 * 60_000;

const CODE_SIGNALS: ReadonlyMap<string, PoolFailureSignalKind> = new Map([
  ["process_exited_nonzero", "crash"],
  ["process_killed_by_signal", "crash"],
  ["process_stream_ended", "crash"],
  ["event_stream_closed", "crash"],
  ["NETWORK_ERROR", "network"],
  ["STREAM_IDLE_TIMEOUT", "network"],
  ["responseStreamDisconnected", "network"],
  ["provider_unresponsive", "hang"],
  ["QUOTA_EXHAUSTED", "quota"],
  ["usageLimitExceeded", "quota"],
  ["insufficient_quota", "quota"],
  ["VALIDATION_REQUIRED", "auth"],
  ["UNAUTHENTICATED", "auth"],
  ["authentication_failed", "auth"],
  ["oauth_org_not_allowed", "auth"],
  ["model_not_found", "model_unavailable"],
  ["model_unavailable", "model_unavailable"],
  ["overloaded", "provider_error"],
  ["server_error", "provider_error"],
  ["INTERNAL", "provider_error"],
  ["UNAVAILABLE", "provider_error"],
  ["DEADLINE_EXCEEDED", "provider_error"],
]);

const HARD_QUOTA_TEXT =
  /\b(?:usagelimitexceeded|quota_exhausted|insufficient_quota|quota\s+(?:reached|exceeded|exhausted)|usage\s+limit|plan\s+limit|weekly\s+(?:usage\s+)?limit|session\s+limit|credits?\s+(?:exhausted|depleted)|out\s+of\s+(?:quota|credits|tokens)|billing\s+limit)\b/iu;
const RATE_LIMIT_TEXT = /\b(?:too\s+many\s+requests|rate[_\s-]?limit)/iu;
const MODEL_UNAVAILABLE_TEXT =
  /\bmodel_not_found\b|\bmodel\b[^.\n]{0,80}\b(?:not\s+found|does\s+not\s+exist|not\s+available|unavailable)\b/iu;

function httpStatusSignal(status: number): PoolFailureSignalKind | null {
  if (status === 401) return "auth";
  if (status === 429) return "limit";
  if (status === 408 || (status >= 500 && status <= 599)) return "provider_error";
  return null;
}

export type ClassifiablePoolFailure = Pick<
  OrchestrationV2ProviderFailure,
  "class" | "code" | "message" | "limitKind" | "verificationUrl" | "resetAt"
> &
  Partial<Pick<OrchestrationV2ProviderFailure, "retryable">>;

/**
 * Structured codes decide; message text is read only for a 429 or a missing model that carries no
 * code of its own. Returns `null` when another attempt, here or on another account, fails the same
 * way or would repeat something the user refused.
 */
export function classifyPoolFailureSignal(
  failure: ClassifiablePoolFailure | null | undefined,
  failedAtMs?: number,
): PoolFailureSignalKind | null {
  if (failure == null) return null;
  if (failure.class === "validation_error") return null;
  const { code } = failure;
  if (code === TOOL_PERMISSION_DENIED_CODE) return null;

  if (failure.class === "usage_limit") {
    if (failure.limitKind === "throttle") return "limit";
    if (failure.limitKind === "quota") return "quota";
    const resetMs = failure.resetAt ? Date.parse(failure.resetAt) : Number.NaN;
    if (failedAtMs !== undefined && resetMs - failedAtMs >= QUOTA_RESET_MIN_MS) return "quota";
    if (code != null && CODE_SIGNALS.get(code) === "quota") return "quota";
    const text = failure.message ?? "";
    return HARD_QUOTA_TEXT.test(text) && !RATE_LIMIT_TEXT.test(text) ? "quota" : "limit";
  }

  // Google answers 404 for a model the account may not use; once the model has replied it is an
  // edge error, which the adapter reports as retryable.
  if (code === "NOT_FOUND") {
    return failure.retryable === true ? "provider_error" : "model_unavailable";
  }
  // Antigravity reports a proxy's status line, such as "502 Bad Gateway".
  const status = /^(?:api_error_(?=\d{3}$))?(\d{3})(?: |$)/u.exec(code ?? "")?.[1];
  const signal =
    (code == null ? undefined : CODE_SIGNALS.get(code)) ??
    (status === undefined ? undefined : httpStatusSignal(Number(status)));
  if (signal != null) return signal;
  if (failure.verificationUrl !== undefined || failure.class === "permission_error") return "auth";
  if (
    (failure.class === "provider_error" || failure.class === "transport_error") &&
    MODEL_UNAVAILABLE_TEXT.test(failure.message ?? "")
  ) {
    return "model_unavailable";
  }
  // The connection to the provider broke in a way its adapter did not name.
  return failure.class === "transport_error" ? "network" : null;
}
