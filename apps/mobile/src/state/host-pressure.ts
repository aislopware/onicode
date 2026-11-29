import { minuteTick } from "@onicode/client-runtime/clock";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { minuteTickToEpochMs } from "../lib/clock";
import {
  type HostPressureAlert,
  hasTimedHostPressureDismissal,
  nextHostPressureAlert,
} from "./host-pressure-alert";
import { mobilePreferencesAtom } from "./preferences";
import { environmentPresentations, hostPressuresAtom } from "./presentation";

/** The minute, as epoch ms, while something reads it. */
const nowMinuteAtom = Atom.make((get) => {
  get.addFinalizer(
    minuteTick.subscribe(() => get.setSelf(minuteTickToEpochMs(minuteTick.getSnapshot()))),
  );
  return minuteTickToEpochMs(minuteTick.getSnapshot());
}).pipe(Atom.withLabel("mobile-now-minute"));

/** Connected machines under severe pressure; a machine that is merely busy is fine. */
export const hostPressureAlertAtom = Atom.make((get): HostPressureAlert | null => {
  const preferences = get(mobilePreferencesAtom);
  // Until preferences load it is unknown what was hidden, so nothing shows rather than flashing.
  if (!AsyncResult.isSuccess(preferences)) return null;
  const dismissals = preferences.value.hostPressureDismissals ?? [];
  return nextHostPressureAlert(Option.getOrNull(get.self<HostPressureAlert | null>()), {
    configs: get(environmentPresentations.serverConfigsAtom),
    pressures: get(hostPressuresAtom),
    dismissals,
    // Only a timed hide needs the clock, so an untouched warning never ticks.
    now: hasTimedHostPressureDismissal(dismissals, Date.now()) ? get(nowMinuteAtom) : Date.now(),
  });
}).pipe(Atom.withLabel("mobile-host-pressure-alert"));
