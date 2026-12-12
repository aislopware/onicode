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

export interface LocalEnvironmentBootstrapsBridgeSource {
  readonly readSync: () => unknown;
  readonly subscribeChanged: (listener: () => void) => void;
  readonly addFocusListener?: (listener: () => void) => void;
  readonly addVisibilityListener?: (listener: () => void) => void;
}

/**
 * Subscribes to push invalidation before any read can occur, caches the latest successful
 * bootstrap snapshot in the preload, and clears that cache on push or sleep/wake signals.
 */
export function createLocalEnvironmentBootstrapsBridge(
  source: LocalEnvironmentBootstrapsBridgeSource,
): {
  readonly getLocalEnvironmentBootstraps: DesktopBridge["getLocalEnvironmentBootstraps"];
  readonly onLocalEnvironmentBootstrapsChanged: NonNullable<
    DesktopBridge["onLocalEnvironmentBootstrapsChanged"]
  >;
} {
  let cached: ReturnType<DesktopBridge["getLocalEnvironmentBootstraps"]> | undefined;
  const listeners = new Set<() => void>();

  const invalidate = () => {
    cached = undefined;
  };

  source.subscribeChanged(() => {
    invalidate();
    for (const listener of Array.from(listeners)) {
      listener();
    }
  });
  source.addFocusListener?.(invalidate);
  source.addVisibilityListener?.(invalidate);

  return {
    getLocalEnvironmentBootstraps: () => {
      if (cached !== undefined) {
        return cached;
      }
      const bootstraps = unwrapLocalEnvironmentBootstrapsResult(source.readSync());
      cached = bootstraps;
      return bootstraps;
    },
    onLocalEnvironmentBootstrapsChanged: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
