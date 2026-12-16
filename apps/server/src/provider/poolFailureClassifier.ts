import type { OrchestrationV2ProviderFailure } from "@onicode/contracts";
import type { PoolFailureSignalKind } from "./PoolHealthTracker.ts";

/** ACP emits `permission_error` with this code when the user denies a tool — NEVER an auth failure. */
export const TOOL_PERMISSION_DENIED_CODE = "PERMISSION_DENIED_TURN_ABORT";

const TOOL_PERMISSION_DENIAL_PATTERN =
  /\b(?:permission_denied_turn_abort|tool\s+permission\s+denied|user\s+denied|approval\s+denied|denied\s+by\s+user)\b/iu;
const AUTH_FAILURE_PATTERN =
  /\b(?:401|unauthenticated|unauthorized|authentication_error|invalid_api_key|oauth|token expired|sign in again|login required|session expired|credentials?\s+(?:expired|revoked|invalid))\b/iu;
const MODEL_404_PATTERN =
  /\b(?:404|model_not_found|model\s+(?:not\s+found|is\s+not\s+available|unavailable|unsupported))\b/iu;
const SERVER_5XX_PATTERN =
  /\b(?:500|502|503|504|529|overloaded|service\s+unavailable|bad\s+gateway|internal\s+server\s+error|capacity|temporarily\s+unavailable)\b/iu;
const SPAWN_CRASH_PATTERN =
  /\b(?:enoent|spawn|process\s+exited|exited\s+unexpectedly|segfault|sigkill|sigterm|crash)\b/iu;
const HARD_QUOTA_PATTERN =
  /\b(?:usagelimitexceeded|quota_exhausted|insufficient_quota|quota\s+(?:reached|exceeded|exhausted)|usage\s+limit|plan\s+limit|weekly\s+(?:usage\s+)?limit|session\s+limit|credit(?:s)?\s+(?:exhausted|depleted)|out\s+of\s+(?:quota|credits|tokens)|billing\s+limit)\b/iu;
const TRANSIENT_RATE_LIMIT_PATTERN = /\b(?:too\s+many\s+requests|rate[_\s-]?limit)\b/iu;

/**
 * Classifies an OrchestrationV2 root provider failure into a `PoolHealthTracker` signal.
 * Returns `null` for validation/user errors and denied tool approvals so they never bench an
 * account or replay a denied action on another account.
 */
export function classifyPoolFailureSignal(
  failure:
    | Pick<
        OrchestrationV2ProviderFailure,
        "class" | "code" | "message" | "limitKind" | "verificationUrl"
      >
    | null
    | undefined,
): PoolFailureSignalKind | null {
  if (failure == null) return null;
  if (failure.class === "validation_error") return null;

  const combined = `${failure.code ?? ""} ${failure.message ?? ""}`;

  if (failure.class === "usage_limit") {
    if (failure.limitKind === "quota") return "quota_hard";
    if (failure.limitKind === "throttle") return "throttle";
    if (HARD_QUOTA_PATTERN.test(combined) && !TRANSIENT_RATE_LIMIT_PATTERN.test(combined)) {
      return "quota_hard";
    }
    return "unknown_limit";
  }

  // User-denied tool permission aborts MUST NEVER be treated as broken login credentials.
  if (
    failure.code === TOOL_PERMISSION_DENIED_CODE ||
    TOOL_PERMISSION_DENIAL_PATTERN.test(combined)
  ) {
    return null;
  }

  if (
    failure.class === "permission_error" ||
    failure.verificationUrl !== undefined ||
    AUTH_FAILURE_PATTERN.test(combined)
  ) {
    return "auth_broken";
  }

  if (failure.class === "provider_error" || failure.class === "transport_error") {
    if (MODEL_404_PATTERN.test(combined)) return "model_unavailable";
    if (SERVER_5XX_PATTERN.test(combined)) return "provider_5xx";
    if (SPAWN_CRASH_PATTERN.test(combined)) return "spawn_crash";
    if (failure.class === "transport_error") return "spawn_crash";
  }

  return null;
}
