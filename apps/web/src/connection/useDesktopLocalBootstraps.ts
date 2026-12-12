import { useAtomValue } from "@effect/atom-react";
import type { DesktopEnvironmentBootstrap } from "@onicode/contracts";
import { Atom } from "effect/reactivity";

import { readDesktopSecondaryBootstraps } from "./desktopLocal";

const DESKTOP_LOCAL_BOOTSTRAP_POLL_MS = 2_000;

/**
 * The bridge exposes no change event, so this re-reads on an interval while
 * anything reads it; failed reads retain the latest successful snapshot, while
 * a successful empty read clears it. The reader returns the same array while
 * nothing changed, so an unchanged poll notifies no one.
 */
const desktopLocalBootstrapsAtom = Atom.make((get) => {
  const isHidden = () => typeof document !== "undefined" && document.hidden;
  const refresh = () => {
    if (isHidden()) return;
    get.setSelf(readDesktopSecondaryBootstraps());
  };
  let interval: ReturnType<typeof setInterval> | null = null;
  const startInterval = () => {
    if (interval !== null || isHidden()) return;
    interval = setInterval(refresh, DESKTOP_LOCAL_BOOTSTRAP_POLL_MS);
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
  const onFocus = () => refresh();
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("focus", onFocus);
  }
  get.addFinalizer(() => {
    stopInterval();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", onFocus);
    }
  });
  return readDesktopSecondaryBootstraps();
}).pipe(Atom.withLabel("desktop-local-bootstraps"));

export function useDesktopLocalBootstraps(): ReadonlyArray<DesktopEnvironmentBootstrap> {
  return useAtomValue(desktopLocalBootstrapsAtom);
}
