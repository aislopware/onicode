import { selectProfileGatewayEnvironmentId } from "@onicode/client-runtime/state/profileSyncHealth";
import { createServerEnvironmentAtoms } from "@onicode/client-runtime/state/server";
import type { EnvironmentId, EnvironmentTheme } from "@onicode/contracts";
import {
  createOutdatedServerDescriptionCommand,
  createOutdatedServerUpdateCommand,
} from "@onicode/client-runtime/state/outdatedServerUpdate";
import { createEnvironmentServerConfigsAtom } from "@onicode/client-runtime/state/shell";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSession } from "./session";

export const serverEnvironment = createServerEnvironmentAtoms(connectionAtomRuntime, {
  initialConfigValueAtom: environmentSession.initialConfigValueAtom,
  omitKeybindings: true,
  sparseSettings: true,
  usageLimitSources: true,
  hostPressure: true,
  usageLimitsCommand: true,
  providerCatalogsOnDemand: true,
  providerCatalogDigests: true,
  providerStatusDeltas: true,
  editorUpdates: true,
  modelCapabilityProfiles: true,
  environmentThemes: true,
  omitRefreshedProviders: true,
});
export const describeOutdatedServer = createOutdatedServerDescriptionCommand(connectionAtomRuntime);
export const updateOutdatedServer = createOutdatedServerUpdateCommand(connectionAtomRuntime);
export const environmentServerConfigsAtom = createEnvironmentServerConfigsAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});
/** Whether any server has workflows on in Labs, which lists the Workflows tab. */
export const workflowsEnabledAtom = Atom.make((get) =>
  [...get(environmentServerConfigsAtom).values()].some(
    (config) => config.settings.workflowsEnabled,
  ),
).pipe(Atom.withLabel("workflows-enabled"));

/** Published environment themes from the connected Sync Profile gateway (or any connected host). */
export const publishedEnvironmentThemesAtom = Atom.make((get): ReadonlyArray<EnvironmentTheme> => {
  const configs = get(environmentServerConfigsAtom);
  const connectedIds: Array<EnvironmentId> = [];
  const profileMemberIds = new Set<EnvironmentId>();
  for (const [envId, config] of configs.entries()) {
    connectedIds.push(envId);
    if (config.profileId !== null && config.profileId !== undefined) {
      profileMemberIds.add(envId);
    }
  }
  const gatewayId = selectProfileGatewayEnvironmentId({
    localEnvironmentId: null,
    connectedEnvironmentIds: connectedIds,
    profileMemberEnvironmentIds: profileMemberIds,
    allowUnjoinedFallback: true,
  });
  const preferredThemes =
    gatewayId !== null ? (configs.get(gatewayId)?.environmentThemes ?? []) : [];
  if (preferredThemes.length > 0) return preferredThemes;
  const merged: Array<EnvironmentTheme> = [];
  const seen = new Set<string>();
  for (const config of configs.values()) {
    for (const theme of config.environmentThemes ?? []) {
      if (seen.has(theme.id)) continue;
      seen.add(theme.id);
      merged.push(theme);
    }
  }
  return merged;
}).pipe(Atom.withLabel("mobile:published-environment-themes"));
