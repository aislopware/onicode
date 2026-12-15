import { useSyncExternalStore } from "react";

import { useOwnerWindow } from "../lib/ownerWindow";

/** The window's CSS viewport, re-read on every resize. */
export function useViewportSize() {
  const view = useOwnerWindow();
  const subscribe = (onChange: () => void) => {
    view.addEventListener("resize", onChange);
    return () => view.removeEventListener("resize", onChange);
  };
  const width = useSyncExternalStore(subscribe, () => view.innerWidth);
  const height = useSyncExternalStore(subscribe, () => view.innerHeight);
  return { width, height };
}

/** A value derived from the viewport. Return a primitive: a resize re-renders only when it changes. */
export function useViewportValue<T>(select: (viewport: { width: number; height: number }) => T): T {
  const view = useOwnerWindow();
  const subscribe = (onChange: () => void) => {
    view.addEventListener("resize", onChange);
    return () => view.removeEventListener("resize", onChange);
  };
  return useSyncExternalStore(subscribe, () =>
    select({ width: view.innerWidth, height: view.innerHeight }),
  );
}
