import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentPresentation } from "@onicode/client-runtime/connection";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
  createHostPressuresAtom,
} from "@onicode/client-runtime/state/presentation";
import { minuteTick } from "@onicode/client-runtime/clock";
import type { EnvironmentId } from "@onicode/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { minuteTickToEpochMs } from "../lib/clock";
import {
  type HostPressureAlert,
  hasTimedHostPressureDismissal,
  nextHostPressureAlert,
} from "./host-pressure-alert";
import { mobilePreferencesAtom } from "./preferences";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { createThreadListEnvironmentsAtom } from "./thread-list-environments";

export const environmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export const { connectedEnvironmentIdsAtom } = createEnvironmentSummaryAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  presentationAtom: environmentPresentations.presentationAtom,
});

export const hostPressuresAtom = createHostPressuresAtom({
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  presentationAtom: environmentPresentations.presentationAtom,
  hostHardwareAtom: serverEnvironment.hostHardwareWatch,
});

export type { HostPressureAlert, StrainedHost } from "./host-pressure-alert";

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

export const threadListEnvironmentsAtom = createThreadListEnvironmentsAtom(
  environmentServerConfigsAtom,
  connectedEnvironmentIdsAtom,
);

const EMPTY_ENVIRONMENT_PRESENTATION_ATOM = Atom.make<EnvironmentPresentation | null>(null).pipe(
  Atom.withLabel("mobile-environment-presentation:empty"),
);

export function useEnvironmentPresentation(environmentId: EnvironmentId | null) {
  // Select the flag: rows call this, and the catalog changes whenever any environment does.
  const isReady = useAtomValue(environmentCatalog.catalogValueAtom, (catalog) => catalog.isReady);
  const presentation = useAtomValue(
    environmentId === null
      ? EMPTY_ENVIRONMENT_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId),
  );
  return { isReady, presentation };
}
