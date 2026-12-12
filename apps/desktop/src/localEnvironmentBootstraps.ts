import type { DesktopBridge } from "@onicode/contracts";

/**
 * Must match `DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS` in `@onicode/shared/desktopBootstrapToken`.
 * Kept inline so the sandboxed Electron preload bundle stays self-contained with zero external
 * runtime imports (verified equal in `localEnvironmentBootstraps.test.ts`).
 */
export const DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS = 12 * 60 * 60 * 1000;

function bootstrapTokenWindow(nowMs: number): number {
  return Math.floor(nowMs / DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS);
}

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
  readonly now?: () => number;
}

/**
 * Subscribes to push invalidation before any read can occur, caches the latest successful
 * bootstrap snapshot in the preload, and clears that cache on push, sleep/wake signals, or
 * wall-clock bootstrap token window rollover.
 */
export function createLocalEnvironmentBootstrapsBridge(
  source: LocalEnvironmentBootstrapsBridgeSource,
): {
  readonly getLocalEnvironmentBootstraps: DesktopBridge["getLocalEnvironmentBootstraps"];
  readonly onLocalEnvironmentBootstrapsChanged: NonNullable<
    DesktopBridge["onLocalEnvironmentBootstrapsChanged"]
  >;
} {
  // oxlint-disable-next-line effecttsgo/global-date -- Sandboxed Electron preload helper runs outside any Effect runtime; callers may inject `now`.
  const now = source.now ?? (() => Date.now());
  let cached: ReturnType<DesktopBridge["getLocalEnvironmentBootstraps"]> | undefined;
  let cachedTokenWindow: number | undefined;
  const listeners = new Set<() => void>();

  const invalidate = () => {
    cached = undefined;
    cachedTokenWindow = undefined;
  };

  source.subscribeChanged(() => {
    invalidate();
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors so one failing listener cannot prevent others from running.
      }
    }
  });
  source.addFocusListener?.(invalidate);
  source.addVisibilityListener?.(invalidate);

  return {
    getLocalEnvironmentBootstraps: () => {
      const currentWindow = bootstrapTokenWindow(now());
      if (cached !== undefined && cachedTokenWindow === currentWindow) {
        return cached;
      }
      invalidate();
      const bootstraps = unwrapLocalEnvironmentBootstrapsResult(source.readSync());
      cached = bootstraps;
      cachedTokenWindow = currentWindow;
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
