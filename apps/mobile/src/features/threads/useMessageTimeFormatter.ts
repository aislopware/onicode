import { requireNativeModule } from "expo";
import { useMemo, useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { useFormattingLocale } from "../../i18n/formattingLocale";
import { createMessageTimeFormatter } from "./messageTimestamp";

function systemUses24HourClock() {
  // iOS builds from before the function existed leave it to the device locale's hour cycle.
  return requireNativeModule<{ is24HourFormat?(): boolean }>(
    "OniNativeControls",
  ).is24HourFormat?.();
}

// Work log rows read the clock too, so every reader shares one native read and one listener.
let is24Hour: boolean | undefined;
let stale = true;
let appStateSubscription: { remove(): void } | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (appStateSubscription === null) {
    appStateSubscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      const next = systemUses24HourClock();
      if (next === is24Hour) return;
      is24Hour = next;
      for (const notify of listeners) notify();
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    appStateSubscription?.remove();
    appStateSubscription = null;
    stale = true;
  };
}

function snapshot() {
  // Unwatched, the setting may have changed since the last read.
  if (stale) {
    is24Hour = systemUses24HourClock();
    stale = false;
  }
  return is24Hour;
}

/** The system's 24-hour clock setting, which Intl never sees; undefined on builds that can't read it. */
export function useSystem24HourClock(): boolean | undefined {
  return useSyncExternalStore(subscribe, snapshot);
}

export function useMessageTimeFormatter() {
  const is24Hour = useSystem24HourClock();
  const locale = useFormattingLocale();
  return useMemo(() => createMessageTimeFormatter(is24Hour, locale), [is24Hour, locale]);
}
