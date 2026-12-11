import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentPresentation } from "@onicode/client-runtime/connection";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
  createHostPressuresAtom,
} from "@onicode/client-runtime/state/presentation";
import type { EnvironmentId } from "@onicode/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { createThreadListEnvironmentsAtom } from "./thread-list-environments";

export const environmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export const { connectedEnvironmentIdsAtom, identitiesAtom: environmentIdentitiesAtom } =
  createEnvironmentSummaryAtoms({
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    presentationAtom: environmentPresentations.presentationAtom,
  });

export const hostPressuresAtom = createHostPressuresAtom({
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  presentationAtom: environmentPresentations.presentationAtom,
  hostHardwareAtom: serverEnvironment.hostHardwareWatch,
});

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
