import type { DesktopBridge } from "@onicode/contracts";

/**
 * Throws on non-array sync IPC replies (e.g. `undefined` when rejected mid-navigation) so topology
 * readers retain cached platform registrations instead of treating local environments as removed.
 */
export function unwrapLocalEnvironmentBootstrapsResult(
  result: unknown,
): ReturnType<DesktopBridge["getLocalEnvironmentBootstraps"]> {
  if (!Array.isArray(result)) {
    throw new Error("Could not read local environment bootstraps from desktop IPC.");
  }
  return result as ReturnType<DesktopBridge["getLocalEnvironmentBootstraps"]>;
}
