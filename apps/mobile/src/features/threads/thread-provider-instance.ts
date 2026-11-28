import { useMemo } from "react";

import type { EnvironmentThreadShell } from "@onicode/client-runtime/state/shell";
import {
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
  shouldShowInstanceBadge,
} from "@onicode/client-runtime/state/provider-instance-display";
import type { EnvironmentId, ProviderDriverKind } from "@onicode/contracts";

import type { ThreadListProvider } from "../../state/thread-list-environments";
export interface ThreadRowProviderInstance {
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly iconUrl?: string | undefined;
  readonly showBadge: boolean;
}

/** Scope by environment; default instance ids name different accounts on different servers. */
export function resolveThreadProviderInstance(
  providers: ReadonlyArray<ThreadListProvider> | undefined,
  thread: EnvironmentThreadShell,
): ThreadRowProviderInstance | null {
  if (providers === undefined) return null;
  const instanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const snapshot = providers.find((provider) => provider.instanceId === instanceId);
  if (!snapshot) return null;
  const entry = {
    driverKind: snapshot.driver,
    displayName: resolveProviderInstanceDisplayName(snapshot),
    accentColor: normalizeProviderAccentColor(snapshot.accentColor),
  };
  return {
    ...entry,
    iconUrl: snapshot.iconUrl,
    showBadge: shouldShowInstanceBadge(
      { ...entry, enabled: snapshot.enabled },
      providers.map((provider) => ({ driverKind: provider.driver, enabled: provider.enabled })),
    ),
  };
}

// Keyed by each environment's provider list, which keeps its identity until those providers change,
// so a change elsewhere in the map hands memoized rows the same instance object.
const instancesByProviderList = new WeakMap<
  ReadonlyArray<ThreadListProvider>,
  Map<string, ThreadRowProviderInstance | null>
>();

export function createThreadRowProviderInstanceResolver(
  providersByEnvironmentId: ReadonlyMap<EnvironmentId, ReadonlyArray<ThreadListProvider>>,
): (thread: EnvironmentThreadShell) => ThreadRowProviderInstance | null {
  return (thread) => {
    const providers = providersByEnvironmentId.get(thread.environmentId);
    if (providers === undefined) return null;
    let cache = instancesByProviderList.get(providers);
    if (cache === undefined) {
      cache = new Map();
      instancesByProviderList.set(providers, cache);
    }
    const instanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
    const cached = cache.get(instanceId);
    if (cached !== undefined) return cached;
    const resolved = resolveThreadProviderInstance(providers, thread);
    cache.set(instanceId, resolved);
    return resolved;
  };
}

export function useThreadRowProviderInstanceResolver(
  providersByEnvironmentId: ReadonlyMap<EnvironmentId, ReadonlyArray<ThreadListProvider>>,
): (thread: EnvironmentThreadShell) => ThreadRowProviderInstance | null {
  return useMemo(
    () => createThreadRowProviderInstanceResolver(providersByEnvironmentId),
    [providersByEnvironmentId],
  );
}
