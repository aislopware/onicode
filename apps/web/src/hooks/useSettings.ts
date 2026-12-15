import { thrownErrorMessage } from "@onicode/client-runtime/errors";
import { useRef, useSyncExternalStore, use } from "react";
import { useSyncExternalStoreWithSelector } from "use-sync-external-store/with-selector";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  AuthSettingsWriteScope,
  requiredScopesForServerSettingsPatch,
  type EnvironmentId,
  type ProviderInstanceMutation,
  type ProviderInstanceId,
  ServerSettings,
  ServerSettingsPatch,
  sessionGrantsScope,
} from "@onicode/contracts";
import {
  type ClientSettingsPatch,
  type ClientSettings,
  DEFAULT_CLIENT_SETTINGS,
  type EnvironmentIdentificationMode,
  type LegacyClientSettings,
  splitStoredClientSettings,
  type StoredClientSettings,
  type UnifiedSettings,
} from "@onicode/contracts/settings";
import { safeErrorLogAttributes } from "@onicode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import {
  filterLegacySharedSettingsTargets,
  filterSharedServerPatch,
  splitSharedServerPatch,
} from "@onicode/client-runtime/state/shared-settings";
import { offersProfileSync, profileSyncEnvironment } from "~/state/profileSync";
import { ensureLocalApi } from "~/localApi";
import { subscribeBrowserClientSettingsWrites } from "~/clientPersistenceStorage";
import {
  modelPreferencesMigrationPatch,
  resolveModelPreferences,
} from "@onicode/shared/serverSettings";
import * as Equal from "effect/Equal";
import * as Struct from "effect/Struct";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { toastManager } from "~/components/ui/toast";
import { environmentCatalog } from "~/connection/catalog";
import { primaryServerSettingsAtom, serverEnvironment } from "~/state/server";
import { useEnvironments, usePrimaryEnvironment } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { msg, type M, useMessages } from "gt-react";
import {
  environmentSession,
  environmentSessionStatesAtom,
  readEnvironmentScope,
  useEnvironmentScope,
} from "~/state/session";
import { environmentIdsKey } from "@onicode/client-runtime/state/environment-atom-list";
import { appAtomRegistry } from "~/rpc/atomRegistry";

const CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE = "[CLIENT_SETTINGS]";

type UnifiedSettingsPatch = ServerSettingsPatch & ClientSettingsPatch;

const clientSettingsListeners = new Set<() => void>();
const clientSettingsHydrationListeners = new Set<() => void>();
const localClientSettingsPatchListeners = new Set<(patch: ClientSettingsPatch) => void>();
type ClientSettingsHydrationStatus = "pending" | "ready" | "failed" | "retrying";
const EMPTY_LEGACY_CLIENT_SETTINGS: LegacyClientSettings = {};
const EMPTY_UNKNOWN_CLIENT_SETTINGS: Readonly<Record<string, unknown>> = {};
let clientSettingsSnapshot = DEFAULT_CLIENT_SETTINGS;
let legacyClientSettingsSnapshot: LegacyClientSettings = EMPTY_LEGACY_CLIENT_SETTINGS;
let unknownClientSettingsSnapshot: Readonly<Record<string, unknown>> =
  EMPTY_UNKNOWN_CLIENT_SETTINGS;
let clientSettingsHydrationStatus: ClientSettingsHydrationStatus = "pending";
let clientSettingsHydrationPromise: Promise<void> | null = null;
let clientSettingsHydrationGeneration = 0;
let clientSettingsPersistenceQueue: Promise<void> = Promise.resolve();
let deferredClientSettingsPatchCount = 0;
let unsubscribeOtherTabClientSettings: (() => void) | null = null;

function emitClientSettingsChange() {
  for (const listener of clientSettingsListeners) {
    listener();
  }
}

function emitClientSettingsHydrationChange() {
  for (const listener of clientSettingsHydrationListeners) {
    listener();
  }
}

function getClientSettingsSnapshot(): ClientSettings {
  return clientSettingsSnapshot;
}

function getLegacyClientSettingsSnapshot(): LegacyClientSettings {
  return legacyClientSettingsSnapshot;
}

/** Preserves present legacy keys (including explicitly cleared collections) until migration confirms. */
function unmigratedLegacyClientSettings(legacy: LegacyClientSettings): LegacyClientSettings {
  const favorites = legacy.favorites;
  const providerModelPreferences = legacy.providerModelPreferences;
  const githubStarPromptDismissed = legacy.githubStarPromptDismissed;
  if (
    favorites === undefined &&
    providerModelPreferences === undefined &&
    githubStarPromptDismissed === undefined
  ) {
    return EMPTY_LEGACY_CLIENT_SETTINGS;
  }
  return {
    ...(githubStarPromptDismissed === undefined ? {} : { githubStarPromptDismissed }),
    ...(favorites === undefined ? {} : { favorites }),
    ...(providerModelPreferences === undefined ? {} : { providerModelPreferences }),
  };
}

function applyStoredClientSettings(stored: StoredClientSettings): void {
  const { settings, legacy, unknown } = splitStoredClientSettings(stored);
  legacyClientSettingsSnapshot = unmigratedLegacyClientSettings(legacy);
  unknownClientSettingsSnapshot =
    Object.keys(unknown).length === 0 ? EMPTY_UNKNOWN_CLIENT_SETTINGS : unknown;
  replaceClientSettingsSnapshot({ ...DEFAULT_CLIENT_SETTINGS, ...settings });
}

function withLegacyClientSettings(settings: ClientSettings): StoredClientSettings {
  const hasLegacy = Object.keys(legacyClientSettingsSnapshot).length > 0;
  const hasUnknown = Object.keys(unknownClientSettingsSnapshot).length > 0;
  if (!hasLegacy && !hasUnknown) {
    return settings;
  }
  return {
    ...unknownClientSettingsSnapshot,
    ...settings,
    ...legacyClientSettingsSnapshot,
  };
}

function replaceClientSettingsSnapshot(settings: ClientSettings): void {
  clientSettingsSnapshot = settings;
  emitClientSettingsChange();
}

function setClientSettingsHydrationStatus(nextStatus: ClientSettingsHydrationStatus): void {
  if (clientSettingsHydrationStatus === nextStatus) {
    return;
  }
  clientSettingsHydrationStatus = nextStatus;
  emitClientSettingsHydrationChange();
}

export function subscribeClientSettings(listener: () => void): () => void {
  clientSettingsListeners.add(listener);
  void hydrateClientSettings().catch(() => undefined);
  return () => {
    clientSettingsListeners.delete(listener);
  };
}

export function getClientSettingsHydratedSnapshot(): boolean {
  return clientSettingsHydrationStatus === "ready";
}

function getClientSettingsHydrationStatusSnapshot(): ClientSettingsHydrationStatus {
  return clientSettingsHydrationStatus;
}

export function subscribeClientSettingsHydration(listener: () => void): () => void {
  clientSettingsHydrationListeners.add(listener);
  void hydrateClientSettings().catch(() => undefined);
  return () => {
    clientSettingsHydrationListeners.delete(listener);
  };
}

async function hydrateClientSettings(): Promise<void> {
  if (clientSettingsHydrationStatus === "ready") {
    return;
  }
  if (clientSettingsHydrationPromise) {
    return clientSettingsHydrationPromise;
  }

  const hydrationGeneration = clientSettingsHydrationGeneration;
  setClientSettingsHydrationStatus(
    clientSettingsHydrationStatus === "failed" || clientSettingsHydrationStatus === "retrying"
      ? "retrying"
      : "pending",
  );
  const nextHydration = (async () => {
    try {
      const persistedSettings = await ensureLocalApi().persistence.getClientSettings();
      if (hydrationGeneration !== clientSettingsHydrationGeneration) {
        return;
      }
      if (persistedSettings) {
        applyStoredClientSettings(persistedSettings);
      }
      unsubscribeOtherTabClientSettings ??= subscribeBrowserClientSettingsWrites(
        refreshClientSettingsFromOtherTab,
      );
      setClientSettingsHydrationStatus("ready");
    } catch (error) {
      if (hydrationGeneration === clientSettingsHydrationGeneration) {
        setClientSettingsHydrationStatus("failed");
      }
      console.error(`${CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE} hydrate failed`, {
        operation: "hydrate",
        ...safeErrorLogAttributes(error),
      });
      throw error;
    }
  })();

  const hydrationPromise = nextHydration.finally(() => {
    if (clientSettingsHydrationPromise === hydrationPromise) {
      clientSettingsHydrationPromise = null;
    }
  });
  clientSettingsHydrationPromise = hydrationPromise;

  return clientSettingsHydrationPromise;
}

function refreshClientSettingsFromOtherTab(): void {
  void enqueueClientSettingsPersistence(async () => {
    const persistedSettings = await ensureLocalApi().persistence.getClientSettings();
    if (persistedSettings) {
      applyStoredClientSettings(persistedSettings);
    }
  }).catch((error) => {
    console.error(`${CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE} refresh failed`, {
      operation: "refresh",
      ...safeErrorLogAttributes(error),
    });
  });
}

const defaultClientSettingsPersistence = (settings: StoredClientSettings): Promise<void> =>
  ensureLocalApi().persistence.setClientSettings(settings);

function enqueueClientSettingsPersistence<A>(work: () => Promise<A>): Promise<A> {
  const result = clientSettingsPersistenceQueue.then(work);
  clientSettingsPersistenceQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export function subscribeLocalClientSettingsPatches(
  listener: (patch: ClientSettingsPatch) => void,
): () => void {
  localClientSettingsPatchListeners.add(listener);
  return () => {
    localClientSettingsPatchListeners.delete(listener);
  };
}

function emitLocalClientSettingsPatch(patch: ClientSettingsPatch): void {
  for (const listener of localClientSettingsPatchListeners) {
    listener(patch);
  }
}

export function applySyncedClientSettingsPatch(
  patch: ClientSettingsPatch,
  persist: (settings: StoredClientSettings) => Promise<void> = defaultClientSettingsPersistence,
): Promise<void> {
  return persistClientSettingsPatchInternal(patch, persist, false);
}

export function persistClientSettingsPatch(
  patch: ClientSettingsPatch,
  persist: (settings: StoredClientSettings) => Promise<void> = defaultClientSettingsPersistence,
): Promise<void> {
  return persistClientSettingsPatchInternal(patch, persist, true);
}

function persistClientSettingsPatchInternal(
  patch: ClientSettingsPatch,
  persist: (settings: StoredClientSettings) => Promise<void>,
  notifyLocalSync: boolean,
): Promise<void> {
  // Patches queued before hydration must publish before newer optimistic patches.
  const deferPatch =
    clientSettingsHydrationStatus !== "ready" || deferredClientSettingsPatchCount > 0;
  if (deferPatch) {
    deferredClientSettingsPatchCount += 1;
  } else {
    replaceClientSettingsSnapshot({ ...getClientSettingsSnapshot(), ...patch });
  }
  return enqueueClientSettingsPersistence(async () => {
    if (deferPatch) {
      try {
        if (clientSettingsHydrationStatus !== "ready") {
          await hydrateClientSettings();
        }
      } finally {
        deferredClientSettingsPatchCount -= 1;
      }
    }
    // Also reapplies an optimistic patch that a refresh from another tab replaced.
    const current = getClientSettingsSnapshot();
    if (
      !Object.entries(patch).every(([key, value]) =>
        Equal.equals(current[key as keyof ClientSettings], value),
      )
    ) {
      replaceClientSettingsSnapshot({ ...current, ...patch });
    }
    await persist(withLegacyClientSettings(getClientSettingsSnapshot()));
    if (notifyLocalSync) {
      emitLocalClientSettingsPatch(patch);
    }
  }).catch((error) => {
    console.error(`${CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE} persist failed`, {
      operation: "persist",
      ...safeErrorLogAttributes(error),
    });
  });
}

/** Reapply to newer snapshots after pending writes to avoid losing concurrent changes. */
export async function persistClientSettingsUpdate(
  update: (current: ClientSettings) => ClientSettings,
  persist: (settings: StoredClientSettings) => Promise<void> = defaultClientSettingsPersistence,
): Promise<ClientSettings> {
  return enqueueClientSettingsPersistence(async () => {
    if (clientSettingsHydrationStatus !== "ready") {
      await hydrateClientSettings();
    }
    for (;;) {
      const current = getClientSettingsSnapshot();
      const next = update(current);
      await persist(withLegacyClientSettings(next));
      if (getClientSettingsSnapshot() === current) {
        replaceClientSettingsSnapshot(next);
        const changed: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(next)) {
          if (!Equal.equals(current[key as keyof ClientSettings], value)) {
            changed[key] = value;
          }
        }
        if (Object.keys(changed).length > 0) {
          emitLocalClientSettingsPatch(changed as ClientSettingsPatch);
        }
        return next;
      }
    }
  });
}

/** Drops migrated legacy keys once confirmed on the server and rewrites clean client settings. */
export function clearLegacyClientSettingsKeys(
  keys: ReadonlyArray<keyof LegacyClientSettings>,
  persist: (settings: StoredClientSettings) => Promise<void> = defaultClientSettingsPersistence,
): Promise<void> {
  if (keys.length === 0) {
    return Promise.resolve();
  }
  const applyClear = (): boolean => {
    if (!keys.some((key) => legacyClientSettingsSnapshot[key] !== undefined)) {
      return false;
    }
    const next: Record<string, unknown> = { ...legacyClientSettingsSnapshot };
    for (const key of keys) {
      delete next[key];
    }
    legacyClientSettingsSnapshot =
      Object.keys(next).length === 0
        ? EMPTY_LEGACY_CLIENT_SETTINGS
        : (next as LegacyClientSettings);
    emitClientSettingsChange();
    return true;
  };

  let cleared = false;
  if (clientSettingsHydrationStatus === "ready") {
    cleared = applyClear();
    if (!cleared) {
      return Promise.resolve();
    }
  }

  return enqueueClientSettingsPersistence(async () => {
    if (clientSettingsHydrationStatus !== "ready") {
      await hydrateClientSettings();
    }
    if (applyClear()) {
      cleared = true;
    }
    if (!cleared) {
      return;
    }
    await persist(withLegacyClientSettings(getClientSettingsSnapshot()));
  }).catch(() => undefined);
}

const SERVER_SETTINGS_KEYS = new Set<string>([
  ...Struct.keys(ServerSettings.fields),
  ...Struct.keys(ServerSettingsPatch.fields),
]);

export function splitPatch(patch: UnifiedSettingsPatch): {
  serverPatch: ServerSettingsPatch;
  clientPatch: ClientSettingsPatch;
} {
  const serverPatch: Record<string, unknown> = {};
  const clientPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (SERVER_SETTINGS_KEYS.has(key)) {
      serverPatch[key] = value;
    } else {
      clientPatch[key] = value;
    }
  }
  return {
    serverPatch: serverPatch as ServerSettingsPatch,
    clientPatch: clientPatch as ClientSettingsPatch,
  };
}

export function getClientSettings(): ClientSettings {
  return getClientSettingsSnapshot();
}

export function getLegacyClientSettings(): LegacyClientSettings {
  return getLegacyClientSettingsSnapshot();
}

export function isClientSettingsHydrated(): boolean {
  return getClientSettingsHydratedSnapshot();
}

/** Failed reads reject and remain retryable so defaults cannot overwrite saved preferences. */
export function ensureClientSettingsHydrated(): Promise<void> {
  return hydrateClientSettings();
}

export function useClientSettingsHydrated(): boolean {
  return useSyncExternalStore(
    subscribeClientSettingsHydration,
    getClientSettingsHydratedSnapshot,
    () => false,
  );
}

export function useClientSettingsHydrationStatus(): ClientSettingsHydrationStatus {
  return useSyncExternalStore(
    subscribeClientSettingsHydration,
    getClientSettingsHydrationStatusSnapshot,
    () => "pending",
  );
}

const getDefaultClientSettings = () => DEFAULT_CLIENT_SETTINGS;
const getEmptyLegacyClientSettings = () => EMPTY_LEGACY_CLIENT_SETTINGS;
const selectWholeClientSettings = (settings: ClientSettings) => settings;

export function useLegacyClientSettings(): LegacyClientSettings {
  return useSyncExternalStore(
    subscribeClientSettings,
    getLegacyClientSettingsSnapshot,
    getEmptyLegacyClientSettings,
  );
}

/** Structurally equal selections retain their reference and skip rendering. */
export function useClientSettings<T = ClientSettings>(
  selector?: (settings: ClientSettings) => T,
): T {
  return useSyncExternalStoreWithSelector(
    subscribeClientSettings,
    getClientSettingsSnapshot,
    getDefaultClientSettings,
    selector ?? (selectWholeClientSettings as (settings: ClientSettings) => T),
    Equal.equals,
  );
}

export function mergeEnvironmentSettings(
  serverSettings: ServerSettings,
  clientSettings: StoredClientSettings,
  legacy: LegacyClientSettings = EMPTY_LEGACY_CLIENT_SETTINGS,
): UnifiedSettings {
  // Older untyped adapters can return retired client keys; server values must win.
  const { settings, legacy: inlineLegacy } = splitStoredClientSettings(clientSettings);
  const effectiveLegacy: LegacyClientSettings = {
    ...inlineLegacy,
    ...legacy,
  };
  return {
    ...settings,
    ...serverSettings,
    ...resolveModelPreferences(serverSettings, effectiveLegacy),
  };
}

// Servers that predate `migrateModelPreferences` drop it and keep reporting null favorites.
const attemptedMigrationGenerations = new Map<EnvironmentId, number>();
// Records RPC-confirmed non-null keys per connection generation so concurrent migrations clear
// legacy keys cleanly even before pushed settings atoms catch up.
const confirmedMigrationGenerations = new Map<
  EnvironmentId,
  { favorites?: number; providerModelPreferences?: number }
>();

function recordConfirmedMigration(
  environmentId: EnvironmentId,
  generation: number,
  confirmed: Pick<ServerSettings, "favorites" | "providerModelPreferences">,
): void {
  const entry = confirmedMigrationGenerations.get(environmentId) ?? {};
  if (confirmed.favorites !== null) entry.favorites = generation;
  if (confirmed.providerModelPreferences !== null) entry.providerModelPreferences = generation;
  confirmedMigrationGenerations.set(environmentId, entry);
}

function allCatalogEnvironmentsConfirmed(key: "favorites" | "providerModelPreferences"): boolean {
  const entries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  if (entries.size === 0) return false;
  for (const environmentId of entries.keys()) {
    const settings = appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId));
    if (settings !== null && settings[key] !== null) continue;
    const generation = Option.match(
      AsyncResult.value(appAtomRegistry.get(environmentCatalog.stateAtom(environmentId))),
      {
        onNone: () => null,
        onSome: (connection) => (connection.phase === "connected" ? connection.generation : null),
      },
    );
    if (
      generation !== null &&
      confirmedMigrationGenerations.get(environmentId)?.[key] === generation
    ) {
      continue;
    }
    return false;
  }
  return true;
}

function clearConfirmedLegacyModelPreferences(): void {
  if (clientSettingsHydrationStatus !== "ready") return;
  const toClear: Array<keyof LegacyClientSettings> = [];
  if (
    legacyClientSettingsSnapshot.favorites !== undefined &&
    allCatalogEnvironmentsConfirmed("favorites")
  ) {
    toClear.push("favorites");
  }
  if (
    legacyClientSettingsSnapshot.providerModelPreferences !== undefined &&
    allCatalogEnvironmentsConfirmed("providerModelPreferences")
  ) {
    toClear.push("providerModelPreferences");
  }
  if (toClear.length > 0) {
    void clearLegacyClientSettingsKeys(toClear);
  }
}

const modelPreferencesMigrationTargetsAtom = Atom.make((get) =>
  [...get(environmentCatalog.catalogValueAtom).entries.keys()].flatMap((environmentId) => {
    const generation = Option.match(
      AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))),
      {
        onNone: () => null,
        onSome: (connection) => (connection.phase === "connected" ? connection.generation : null),
      },
    );
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    return generation === null || settings === null
      ? []
      : [{ environmentId, generation, settings }];
  }),
).pipe(Atom.withLabel("web-model-preferences-migration-targets"));

function migrateModelPreferences(): void {
  if (clientSettingsHydrationStatus !== "ready") return;
  for (const { environmentId, generation, settings } of appAtomRegistry.get(
    modelPreferencesMigrationTargetsAtom,
  )) {
    if (attemptedMigrationGenerations.get(environmentId) === generation) continue;
    const patch = modelPreferencesMigrationPatch(settings, legacyClientSettingsSnapshot);
    if (!patch) continue;
    attemptedMigrationGenerations.set(environmentId, generation);
    void runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch } },
      { reportFailure: false },
    ).then((result) => {
      if (result._tag !== "Success") return;
      recordConfirmedMigration(environmentId, generation, result.value);
      clearConfirmedLegacyModelPreferences();
    });
  }
  clearConfirmedLegacyModelPreferences();
}

/** Moves this client's legacy model preferences onto each server, once per connection. */
export function startModelPreferencesMigration(): () => void {
  const unsubscribes = [
    appAtomRegistry.subscribe(modelPreferencesMigrationTargetsAtom, migrateModelPreferences),
    subscribeClientSettings(migrateModelPreferences),
    subscribeClientSettingsHydration(migrateModelPreferences),
  ];
  migrateModelPreferences();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}

export function useMergedSettings<T = UnifiedSettings>(
  serverSettings: ServerSettings,
  selector?: (settings: UnifiedSettings) => T,
): T {
  const legacy = useLegacyClientSettings();
  return useClientSettings((clientSettings) => {
    const merged = mergeEnvironmentSettings(serverSettings, clientSettings, legacy);
    return selector ? selector(merged) : (merged as T);
  });
}

export function useEnvironmentIdentificationMode(): EnvironmentIdentificationMode {
  const settingsHydrated = useClientSettingsHydrated();
  const mode = useClientSettings((settings) => settings.environmentIdentificationMode);
  // Until the saved choice is known, showing nothing avoids a flash of the wrong header.
  return settingsHydrated ? mode : "none";
}

export async function prepareModelPreferencesPatch(
  settings: ServerSettings,
  patch: ServerSettingsPatch,
): Promise<ServerSettingsPatch> {
  if (settings.favorites === null || settings.providerModelPreferences === null) {
    await ensureClientSettingsHydrated();
  }
  return { ...modelPreferencesMigrationPatch(settings, getLegacyClientSettings()), ...patch };
}

export function useUpdateEnvironmentModelPreferences(environmentId: EnvironmentId | null) {
  const m = useMessages();
  const settings = useAtomValue(
    environmentId ? serverEnvironment.settingsValueAtom(environmentId) : noEnvironmentSettingsAtom,
  );
  const save = useAtomCommand(serverEnvironment.updateSettings, "model preferences update");
  return async (patch: ServerSettingsPatch) => {
    if (!environmentId || !settings) return;
    let prepared: ServerSettingsPatch;
    try {
      prepared = await prepareModelPreferencesPatch(settings, patch);
    } catch {
      toastManager.add({
        type: "error",
        title: m(msg("Model preferences not saved")),
        description: m(msg("Could not load saved model preferences. Try again.")),
      });
      return;
    }
    return save({ environmentId, input: { patch: prepared } });
  };
}

/** Send the desired state so two clients adding a favorite do not cancel each other. */
export function useToggleEnvironmentModelFavorite(environmentId: EnvironmentId | null) {
  const m = useMessages();
  const registry = use(RegistryContext);
  const pendingFavorites = useRef(
    new Map<string, { favorite: boolean; settings: ServerSettings; pending: boolean }>(),
  );
  const save = useUpdateEnvironmentModelPreferences(environmentId);
  return async (provider: ProviderInstanceId, model: string) => {
    if (!environmentId) return;
    const settingsAtom = serverEnvironment.settingsValueAtom(environmentId);
    const settings = registry.get(settingsAtom);
    if (!settings) return;
    if (settings.favorites === null) {
      try {
        await ensureClientSettingsHydrated();
      } catch {
        toastManager.add({
          type: "error",
          title: m(msg("Favorites not saved")),
          description: m(msg("Could not load saved model preferences. Try again.")),
        });
        return;
      }
    }
    const currentSettings = registry.get(settingsAtom) ?? settings;
    const favorites = resolveModelPreferences(currentSettings, getLegacyClientSettings()).favorites;
    const key = JSON.stringify([environmentId, provider, model]);
    const previous = pendingFavorites.current.get(key);
    // Keep the acknowledged choice until the config stream catches up with the RPC reply.
    const previousFavorite =
      previous && (previous.pending || previous.settings.favorites === currentSettings.favorites)
        ? previous.favorite
        : favorites.some((favorite) => favorite.provider === provider && favorite.model === model);
    const pending = {
      favorite: !previousFavorite,
      settings: currentSettings,
      pending: true,
    };
    pendingFavorites.current.set(key, pending);
    const result = await save({
      setModelFavorites: [{ provider, model, favorite: pending.favorite }],
    });
    if (
      result &&
      AsyncResult.isSuccess(result) &&
      registry.get(settingsAtom)?.favorites === currentSettings.favorites
    ) {
      pending.pending = false;
    }
    if (pending.pending && pendingFavorites.current.get(key) === pending) {
      if (
        previous &&
        !previous.pending &&
        registry.get(settingsAtom)?.favorites === previous.settings.favorites
      ) {
        pendingFavorites.current.set(key, previous);
      } else {
        pendingFavorites.current.delete(key);
      }
    }
  };
}

const noEnvironmentSettingsAtom = Atom.make<ServerSettings | null>(null);

export function useEnvironmentModelPreferences(environmentId: EnvironmentId | null) {
  const settings = useAtomValue(
    environmentId ? serverEnvironment.settingsValueAtom(environmentId) : noEnvironmentSettingsAtom,
  );
  const legacy = useLegacyClientSettings();
  return resolveModelPreferences(settings ?? DEFAULT_SERVER_SETTINGS, legacy);
}

export function useEnvironmentSettings<T = UnifiedSettings>(
  environmentId: EnvironmentId,
  selector?: (settings: UnifiedSettings) => T,
): T {
  const serverSettings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  return useMergedSettings(serverSettings ?? DEFAULT_SERVER_SETTINGS, selector);
}

export function usePersistEnvironmentProviderInstanceMutation(environmentId: EnvironmentId) {
  const mutateProviderInstance = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
  });
  return (providerInstanceMutation: ProviderInstanceMutation, patch: ServerSettingsPatch = {}) =>
    mutateProviderInstance({
      environmentId,
      input: { patch, providerInstanceMutation },
    });
}

export function usePrimarySettings<T = UnifiedSettings>(
  selector?: (settings: UnifiedSettings) => T,
): T {
  const settings = useAtomValue(primaryServerSettingsAtom);
  return useMergedSettings(settings, selector);
}

export const PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE = msg(
  "This setting is saved on a server, and no server is connected to save it. Connect an environment first.",
);

function useSharedSettingsSyncTargetIds(
  sourceEnvironmentId: EnvironmentId | null,
  includePending = false,
): ReadonlyArray<EnvironmentId> {
  const { environments } = useEnvironments();
  const syncConnectedIds = environments
    .filter(
      (environment) =>
        environment.connection.phase === "connected" && offersProfileSync(environment.serverConfig),
    )
    .map(({ environmentId }) => environmentId);
  const profileIdMap = useAtomValue(
    profileSyncEnvironment.environmentProfileIdMapAtom(syncConnectedIds),
  );
  const source =
    sourceEnvironmentId === null
      ? null
      : (environments.find((candidate) => candidate.environmentId === sourceEnvironmentId) ?? null);
  const targetIds = filterLegacySharedSettingsTargets(environments, source, profileIdMap).map(
    ({ environmentId }) => environmentId,
  );
  const results = useAtomValue(environmentSessionStatesAtom(environmentIdsKey(targetIds)));
  return targetIds.flatMap((environmentId, index) => {
    const result = results[index]!;
    // Let the server authorize shared edits with cold grants; suggestions still need confirmed grants.
    if (includePending && result._tag === "Initial") {
      return [environmentId];
    }
    const session = result._tag === "Failure" ? null : AsyncResult.getOrElse(result, () => null);
    return session !== null && sessionGrantsScope(session, AuthSettingsWriteScope)
      ? [environmentId]
      : [];
  });
}

function deniedSettingsDescription(environmentLabel: string | null | undefined, m: M): string {
  return environmentLabel == null
    ? m(msg("This connection lacks permission to change settings on the selected environment."))
    : m(
        msg`This connection lacks permission to change settings on ${{ environments: environmentLabel }}.`,
      );
}

function useUpdateSettingsTarget(environmentId: EnvironmentId | null) {
  const m = useMessages();
  useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const persist = useAtomCommand(serverEnvironment.updateSettings, {
    label: "server settings update",
    reportFailure: false,
  });
  const { environments } = useEnvironments();
  const persistServerSettings = async (
    request: Parameters<typeof persist>[0],
    onFailed?: () => void,
  ) => {
    const result = await persist(request);
    if (result._tag === "Failure") onFailed?.();
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const label =
        environments.find((environment) => environment.environmentId === request.environmentId)
          ?.label ?? request.environmentId;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: m(msg("Setting not saved")),
        description: m(
          msg`Could not save on ${{ label }}: ${{
            error:
              (error instanceof Error ? thrownErrorMessage(error, m) : null) ??
              m(msg("The save failed. Try reconnecting and saving again.")),
          }}`,
        ),
      });
    }
    return result;
  };
  const sharedSettingsSyncTargetIds = useSharedSettingsSyncTargetIds(environmentId, true);
  const updateSettings = (
    patch: UnifiedSettingsPatch,
    options?: { readonly onFailed?: () => void; readonly onSaved?: () => void },
  ) => {
    const { serverPatch, clientPatch } = splitPatch(patch);

    const canWriteServerPatch =
      environmentId === null ||
      requiredScopesForServerSettingsPatch(serverPatch).every((scope) =>
        readEnvironmentScope(environmentId, scope),
      );
    if (Object.keys(serverPatch).length > 0 && !canWriteServerPatch) {
      options?.onFailed?.();
      toastManager.add({
        type: "warning",
        title: m(msg("Setting not saved")),
        description: deniedSettingsDescription(
          environments.find((target) => target.environmentId === environmentId)?.label,
          m,
        ),
      });
    }
    if (Object.keys(serverPatch).length > 0 && canWriteServerPatch) {
      const { sharedPatch, localPatch } = splitSharedServerPatch(serverPatch);
      // Dropping the write silently leaves the control looking saved.
      const warnUnsaved = (description = m(PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE)) => {
        options?.onFailed?.();
        return toastManager.add({
          type: "warning",
          title: m(msg("Setting not saved")),
          description,
        });
      };
      if (Object.keys(localPatch).length > 0) {
        if (environmentId) {
          void persistServerSettings(
            { environmentId, input: { patch: localPatch } },
            options?.onFailed,
          ).then((result) => {
            if (result._tag === "Success") options?.onSaved?.();
          });
        } else {
          warnUnsaved();
        }
      }
      if (Object.keys(sharedPatch).length > 0) {
        const sourceSettings = environments.find((target) => target.environmentId === environmentId)
          ?.serverConfig?.settings;
        const targets = new Set(sharedSettingsSyncTargetIds);
        if (environmentId) {
          targets.add(environmentId);
        }
        const writes: Array<Parameters<typeof persist>[0]> = [];
        const deniedLabels: string[] = [];
        for (const targetId of targets) {
          const target = environments.find((candidate) => candidate.environmentId === targetId);
          const targetPatch = filterSharedServerPatch(
            sharedPatch,
            target?.serverConfig?.settings,
            sourceSettings,
            targetId === environmentId,
          );
          if (Object.keys(targetPatch).length === 0) continue;
          const session = appAtomRegistry.get(environmentSession.sessionStateAtom(targetId));
          if (
            session._tag !== "Initial" &&
            !requiredScopesForServerSettingsPatch(sharedPatch).every((scope) =>
              readEnvironmentScope(targetId, scope),
            )
          ) {
            deniedLabels.push(target?.label ?? targetId);
            continue;
          }
          writes.push({
            environmentId: targetId,
            input: { patch: targetPatch },
          });
        }
        if (writes.length === 0) {
          warnUnsaved(
            deniedLabels.length > 0
              ? m(
                  msg`This connection lacks permission to change settings on ${{ environments: deniedLabels.join(", ") }}.`,
                )
              : targets.size > 0
                ? m(msg("Update older servers to save this setting."))
                : undefined,
          );
        } else {
          void Promise.all(
            writes.map(async (request) => ({
              label:
                environments.find((target) => target.environmentId === request.environmentId)
                  ?.label ?? request.environmentId,
              result: await persist(request),
            })),
          ).then((outcomes) => {
            if (
              deniedLabels.length > 0 ||
              outcomes.some(({ result }) => result._tag === "Failure")
            ) {
              options?.onFailed?.();
            }
            const failures = outcomes.flatMap(({ label, result }) => {
              if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return [];
              const error = squashAtomCommandFailure(result);
              return [
                m(
                  msg`Could not save on ${{ label }}: ${{
                    error:
                      (error instanceof Error ? thrownErrorMessage(error, m) : null) ??
                      m(msg("The save failed. Try reconnecting and saving again.")),
                  }}`,
                ),
              ];
            });
            if (
              deniedLabels.length === 0 &&
              outcomes.every(({ result }) => result._tag === "Success")
            ) {
              options?.onSaved?.();
            }
            if (failures.length === 0) return;
            const saved = outcomes
              .filter(({ result }) => result._tag === "Success")
              .map(({ label }) => label);
            toastManager.add({
              type: "error",
              title:
                saved.length > 0
                  ? m(msg("Setting saved on some environments"))
                  : m(msg("Setting not saved")),
              description: [
                ...failures,
                ...(saved.length > 0
                  ? [m(msg`Saved on ${{ environments: saved.join(", ") }}.`)]
                  : []),
              ].join("\n"),
            });
          });
        }
      }
    }
    if (Object.keys(clientPatch).length > 0) {
      void persistClientSettingsPatch(clientPatch);
    }
  };

  return updateSettings;
}

export function useUpdateEnvironmentSettings(environmentId: EnvironmentId | null) {
  return useUpdateSettingsTarget(environmentId);
}

export function useUpdatePrimarySettings() {
  return useUpdateSettingsTarget(usePrimaryEnvironment()?.environmentId ?? null);
}

export function updateClientSettings(patch: ClientSettingsPatch): Promise<void> {
  return persistClientSettingsPatch(patch);
}

export function __resetClientSettingsPersistenceForTests(): void {
  clientSettingsHydrationGeneration += 1;
  clientSettingsSnapshot = DEFAULT_CLIENT_SETTINGS;
  legacyClientSettingsSnapshot = EMPTY_LEGACY_CLIENT_SETTINGS;
  unknownClientSettingsSnapshot = EMPTY_UNKNOWN_CLIENT_SETTINGS;
  clientSettingsHydrationStatus = "pending";
  clientSettingsHydrationPromise = null;
  clientSettingsPersistenceQueue = Promise.resolve();
  deferredClientSettingsPatchCount = 0;
  attemptedMigrationGenerations.clear();
  confirmedMigrationGenerations.clear();
  unsubscribeOtherTabClientSettings?.();
  unsubscribeOtherTabClientSettings = null;
  clientSettingsListeners.clear();
  clientSettingsHydrationListeners.clear();
  localClientSettingsPatchListeners.clear();
}

export function __setClientSettingsForTests(settings: ClientSettings): void {
  clientSettingsHydrationGeneration += 1;
  clientSettingsSnapshot = settings;
  legacyClientSettingsSnapshot = EMPTY_LEGACY_CLIENT_SETTINGS;
  unknownClientSettingsSnapshot = EMPTY_UNKNOWN_CLIENT_SETTINGS;
  clientSettingsHydrationStatus = "ready";
  clientSettingsHydrationPromise = null;
  emitClientSettingsChange();
}

export function __setLegacyClientSettingsForTests(legacy: LegacyClientSettings): void {
  legacyClientSettingsSnapshot = unmigratedLegacyClientSettings(legacy);
  emitClientSettingsChange();
}
