import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentPresentation } from "@onicode/client-runtime/connection";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
  createHostPressuresAtom,
} from "@onicode/client-runtime/state/presentation";
import type { EnvironmentId, ServerConfig } from "@onicode/contracts";
import { isAgentMcpServerOff, isOniMcpServer } from "@onicode/shared/agentTools";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { shallow } from "zustand/shallow";

import { environmentCatalog } from "../connection/catalog";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { expectsPrimaryEnvironment } from "./shell";

const presentationConfigAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config === null) return null;
    const { hostPressure: _hostPressure, ...presentation } = config;
    const previous = Option.getOrNull(get.self<Omit<ServerConfig, "hostPressure"> | null>());
    return previous !== null && shallow(previous, presentation) ? previous : presentation;
  }).pipe(Atom.withLabel(`web-environment-presentation-config:${environmentId}`)),
);

export const environmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: presentationConfigAtom,
});

export const mcpFailuresByEnvironmentAtom = Atom.make((get) => {
  const presentations = get(environmentPresentations.presentationsAtom);
  return [...get(environmentPresentations.providersByEnvironmentAtom)].flatMap(
    ([environmentId, providers]) => {
      const environment = presentations.get(environmentId);
      if (environment?.connection.phase !== "connected") return [];
      const settings = environment.serverConfig?.settings;
      if (!settings) return [];
      const failures = providers.flatMap((provider) =>
        !provider.enabled
          ? []
          : (provider.mcpStartupFailures ?? [])
              .filter(
                ({ name, definedBy, projectId }) =>
                  definedBy !== "agent" ||
                  (!isAgentMcpServerOff(settings, name) &&
                    !isOniMcpServer(settings, name, projectId)),
              )
              .map((failure) => ({
                ...failure,
                instanceId: provider.instanceId,
                provider: provider.displayName ?? provider.driver,
              })),
      );
      if (!failures.length) return [];
      return [{ environmentId, label: environment.entry.target.label, failures }];
    },
  );
}).pipe(Atom.withLabel("web-mcp-startup-failures"));

export const hasMcpFailuresAtom = Atom.make((get) => get(mcpFailuresByEnvironmentAtom).length > 0);
export const environmentSummaries = createEnvironmentSummaryAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  presentationAtom: environmentPresentations.presentationAtom,
});

// Host pressure sampling replaces the raw config on every tick; presentationConfigAtom strips it
// while hostPressuresAtom reads environmentServerConfigsAtom directly for pressure widgets.
export const hostPressuresAtom = createHostPressuresAtom({
  serverConfigsAtom: environmentServerConfigsAtom,
  presentationAtom: environmentPresentations.presentationAtom,
  hostHardwareAtom: serverEnvironment.hostHardwareWatch,
});

const EMPTY_ENVIRONMENT_PRESENTATION_ATOM = Atom.make<EnvironmentPresentation | null>(null).pipe(
  Atom.withLabel("web-environment-presentation:empty"),
);

/** The catalog has loaded without a usable connection to the environment (as `enabledEnvironmentIds` counts them). */
export const environmentUnreachableAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    if (environmentId === null) return false;
    const catalog = get(environmentCatalog.catalogValueAtom);
    if (!catalog.isReady) return false;
    // The catalog is ready before primary discovery lands; until then it cannot prove absence.
    if (
      expectsPrimaryEnvironment() &&
      !Array.from(catalog.entries.values()).some(
        (entry) => entry.target._tag === "PrimaryConnectionTarget",
      )
    ) {
      return false;
    }
    const entry = catalog.entries.get(environmentId);
    return !entry?.enabled || entry.unsupportedReason !== undefined;
  }),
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
