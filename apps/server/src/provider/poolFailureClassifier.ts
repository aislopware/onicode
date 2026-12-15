import type { OrchestrationV2ProviderFailure } from "@onicode/contracts";
import type { PoolFailureSignalKind } from "./PoolHealthTracker.ts";

const AUTH_FAILURE_PATTERN =
  /\b(?:401|unauthenticated|unauthorized|authentication_error|invalid_api_key|oauth|token expired|sign in again|login required|credentials?\s+(?:expired|revoked|invalid))\b/iu;
const MODEL_404_PATTERN =
  /\b(?:404|model_not_found|model\s+(?:not\s+found|is\s+not\s+available|unavailable|unsupported))\b/iu;
const SERVER_5XX_PATTERN =
  /\b(?:500|502|503|504|529|overloaded|service\s+unavailable|bad\s+gateway|internal\s+server\s+error|capacity|temporarily\s+unavailable)\b/iu;
const SPAWN_CRASH_PATTERN =
  /\b(?:enoent|spawn|process\s+exited|exited\s+unexpectedly|segfault|sigkill|sigterm|crash)\b/iu;

/**
 * Classifies an OrchestrationV2 root provider failure into a `PoolHealthTracker` signal.
 * Returns `null` for validation/user errors that should never trigger account failover.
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

  if (failure.class === "usage_limit") {
    if (failure.limitKind === "quota") return "quota_hard";
    if (failure.limitKind === "throttle") return "throttle";
    return "unknown_limit";
  }

  const combined = `${failure.code ?? ""} ${failure.message ?? ""}`;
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
