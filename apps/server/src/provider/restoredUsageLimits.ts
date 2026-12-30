import type { ServerProviderUsageLimits } from "@onicode/contracts/providerUsageLimits";
import type { ServerProvider } from "@onicode/contracts/server";
import { applyUsageLimitsUpdate } from "@onicode/provider-core/server/usageLimits";

// Limits read from the status cache at startup. They stand in only until the provider reports its
// own, so later clears, such as after an account switch, still take effect.
const restored = new WeakSet<ServerProviderUsageLimits["windows"]>();

const differs = (left: string | undefined, right: string | undefined) =>
  left !== undefined && right !== undefined && left.toLowerCase() !== right.toLowerCase();

function isSameAccount(cached: ServerProvider, current: ServerProvider): boolean {
  if (cached.managedPool || current.managedPool) {
    return (
      cached.managedPool?.pool.toLowerCase() === current.managedPool?.pool.toLowerCase() &&
      !differs(cached.managedPool?.serverUrl, current.managedPool?.serverUrl)
    );
  }
  if (current.auth.status === "unauthenticated") return false;
  if (differs(cached.auth.workspaceId, current.auth.workspaceId)) return false;
  // Before its first check a provider cannot name its account.
  return current.auth.status === "unknown"
    ? !differs(cached.auth.email, current.auth.email)
    : cached.auth.email?.toLowerCase() === current.auth.email?.toLowerCase();
}

/** The cached limits to show at startup, with their original time. */
export function restoreUsageLimits(
  cached: ServerProvider,
  current: ServerProvider,
): ServerProviderUsageLimits | undefined {
  if (!cached.usageLimits?.windows.length || !isSameAccount(cached, current)) return undefined;
  // A reset credit may have been spent since, and only a live account can redeem it.
  const { resetCredits: _resetCredits, ...limits } = cached.usageLimits;
  restored.add(limits.windows);
  return limits;
}

/** Keeps restored limits while the provider has no full reading yet, adding what it streamed. */
export function keepRestoredUsageLimits(
  previous: ServerProvider,
  next: ServerProvider,
): ServerProviderUsageLimits | undefined {
  const kept = previous.usageLimits;
  const reported = next.usageLimits;
  if (
    !kept ||
    !restored.has(kept.windows) ||
    !next.enabled ||
    (!next.installed && next.status === "error") ||
    reported?.needsUsageAccess ||
    (reported && reported.unavailable?.reason !== "probeFailed") ||
    !isSameAccount(previous, next)
  ) {
    return reported;
  }
  if (!reported?.windows.length) return kept;
  const merged = applyUsageLimitsUpdate({
    previous: kept,
    update: { windows: reported.windows },
    checkedAt: reported.checkedAt,
  });
  if (merged) restored.add(merged.windows);
  return merged;
}
