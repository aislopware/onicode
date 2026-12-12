import { useAtomValue } from "@effect/atom-react";
import type { DesktopEnvironmentBootstrap } from "@onicode/contracts";
import { Atom } from "effect/reactivity";

import { readDesktopSecondaryBootstraps } from "./desktopLocal";

const DESKTOP_LOCAL_BOOTSTRAP_POLL_MS = 2_000;

export interface DesktopLocalBootstrapsAtomOptions {
  readonly readBootstraps?: () => ReadonlyArray<DesktopEnvironmentBootstrap>;
  readonly subscribeChanged?: () => ((listener: () => void) => () => void) | undefined;
  readonly pollMs?: number;
}

/**
 * Subscribes to the desktop bridge's push invalidation signal when available, falling back to
 * interval polling when absent. Always refreshes on focus and visibility return to recover from
 * sleep/wake timer lag. Failed reads retain the latest successful snapshot, while a successful
 * empty read clears it; unchanged snapshots keep referential identity and notify no one.
 */
export function createDesktopLocalBootstrapsAtom(options?: DesktopLocalBootstrapsAtomOptions) {
  const readBootstraps = options?.readBootstraps ?? readDesktopSecondaryBootstraps;
  const resolveSubscribe =
    options?.subscribeChanged ??
    (() => {
      const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
      const subscribe = bridge?.onLocalEnvironmentBootstrapsChanged;
      return subscribe === undefined
        ? undefined
        : (listener: () => void) => subscribe.call(bridge, listener);
    });
  const pollMs = options?.pollMs ?? DESKTOP_LOCAL_BOOTSTRAP_POLL_MS;

  return Atom.make((get) => {
    const isHidden = () => typeof document !== "undefined" && document.hidden;
    const refresh = () => {
      get.setSelf(readBootstraps());
    };
    const refreshIfVisible = () => {
      if (isHidden()) return;
      refresh();
    };
    const subscribe = resolveSubscribe();
    const unsubscribePush = subscribe?.(refresh);
    let interval: ReturnType<typeof setInterval> | null = null;
    const startInterval = () => {
      if (subscribe !== undefined || interval !== null || isHidden()) return;
      interval = setInterval(refreshIfVisible, pollMs);
    };
    const stopInterval = () => {
      if (interval === null) return;
      clearInterval(interval);
      interval = null;
    };
    startInterval();
    const onVisibilityChange = () => {
      if (isHidden()) {
        stopInterval();
      } else {
        refresh();
        startInterval();
      }
    };
    const onFocus = () => refreshIfVisible();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("focus", onFocus);
    }
    get.addFinalizer(() => {
      unsubscribePush?.();
      stopInterval();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", onFocus);
      }
    });
    return readBootstraps();
  }).pipe(Atom.withLabel("desktop-local-bootstraps"));
}

const desktopLocalBootstrapsAtom = createDesktopLocalBootstrapsAtom();

export function useDesktopLocalBootstraps(): ReadonlyArray<DesktopEnvironmentBootstrap> {
  return useAtomValue(desktopLocalBootstrapsAtom);
}
