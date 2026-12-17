import * as NodeUtil from "node:util";
import {
  DEFAULT_SERVER_SETTINGS,
  McpServerConfig,
  McpServerName,
  McpServerProjectOverride,
  ModelSelection,
  ProjectId,
  ProjectScript,
  PROVIDER_DISPLAY_NAMES,
  keepUnknownOverrideKeys,
  ProjectSettingsOverrides,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  type ProviderPoolMutationInput,
  type ProviderPoolMutationResult,
  type ServerProvider,
  defaultInstanceIdForDriver,
  isProviderDriverKind,
  isUnconfiguredDefaultInstanceEnabled,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  ResponseStreamingMode,
  ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
  serverSettingsKeysForPatch,
  type ManagedPolicySummary,
} from "@onicode/contracts";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import * as Effect from "effect/Effect";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";
import { writeFileStringAtomically } from "@onicode/shared/atomicWrite";
import { redactConfiguredUrl } from "@onicode/shared/httpObservability";
import { resolveSymlinkTarget } from "@onicode/shared/symlink";
import * as ServerConfig from "./config.ts";
import { type DeepPartial, deepMerge } from "@onicode/shared/Struct";
import { fromJsonStringPretty, fromLenientJson } from "@onicode/shared/schemaJson";
import {
  applyServerSettingsPatch,
  fallbackTextGenerationModelSelection,
  isModelSelectionProviderEnabled,
} from "@onicode/shared/serverSettings";
import { applyProviderPoolMutation } from "@onicode/shared/providerPools";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as FeatureMetrics from "./observability/FeatureMetrics.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import {
  cleanupLegacyBitwardenCliDir,
  sanitizeLegacySettingsJson,
} from "./secrets/legacySecretMigration.ts";
import { pollUnreportedChanges, watchDirectoryReplacements } from "./watchDirectoryReplacements.ts";
import {
  readSecretFieldValues,
  sourceControlHostSecretName,
} from "./sourceControl/sourceControlHostSecrets.ts";
import {
  forgetMissingMcpServerSecrets,
  materializeMcpServerSecrets,
  mcpServerSecretNames,
  planMcpServerSecrets,
  redactMcpServerSecrets,
} from "./mcpServerSecrets.ts";

import {
  mapSettingsSecrets,
  withoutRedirectedSecrets,
  SECRET_REDACTED,
  type SettingsSecret,
} from "./settingsSecrets.ts";

export {
  resolveReviewGuideModelSelection,
  resolveSourceControlWriterModelSelection,
} from "@onicode/shared/serverSettings";

const encodeServerSettings = Schema.encodeEffect(ServerSettings);
const encodeServerSettingsJson = Schema.encodeUnknownEffect(fromJsonStringPretty(ServerSettings));
const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Conflicting flags resolve to false to preserve user disables.
const normalizeProviderInstances = (settings: ServerSettings): ServerSettings => {
  let changed = false;
  const providerInstances: Record<string, ProviderInstanceConfig> = {};
  for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
    const config = instance.config;
    // Leave malformed flags for driver schema validation rather than silently repairing them.
    if (
      config === null ||
      typeof config !== "object" ||
      Array.isArray(config) ||
      typeof (config as { readonly enabled?: unknown }).enabled !== "boolean"
    ) {
      providerInstances[instanceId] = instance;
      continue;
    }
    const { enabled: configEnabled, ...restConfig } = config as Record<string, unknown> & {
      readonly enabled: boolean;
    };
    const resolved =
      instance.enabled === false || configEnabled === false
        ? false
        : (instance.enabled ?? configEnabled);
    changed = true;
    providerInstances[instanceId] = {
      ...instance,
      enabled: resolved,
      config: restConfig,
    } satisfies ProviderInstanceConfig;
  }
  if (!changed) {
    return settings;
  }
  return {
    ...settings,
    providerInstances: providerInstances as ServerSettings["providerInstances"],
  };
};

// Older builds named these providers "Cursor" and "Grok". The flag is saved with the next write,
// so the rename happens once and users can pick those names again.
function migrateProviderDisplayNames(settings: ServerSettings): ServerSettings {
  if (settings.providerDisplayNamesMigrated) return settings;
  const providerInstances = Object.fromEntries(
    Object.entries(settings.providerInstances).map(([instanceId, instance]) => [
      instanceId,
      (instance.driver === "cursor" && instance.displayName === "Cursor") ||
      (instance.driver === "grok" && instance.displayName === "Grok")
        ? {
            ...instance,
            displayName: PROVIDER_DISPLAY_NAMES[instance.driver] ?? instance.displayName,
          }
        : instance,
    ]),
  );
  return { ...settings, providerInstances, providerDisplayNamesMigrated: true };
}

const normalizeServerSettings = (
  settings: ServerSettings,
): Effect.Effect<ServerSettings, ServerSettingsError> =>
  encodeServerSettings(settings).pipe(
    Effect.flatMap(decodeServerSettings),
    Effect.map(normalizeProviderInstances),
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath: "<memory>",
          operation: "normalize",
          cause,
        }),
    ),
  );

export function redactServerSettingsForClient(settings: ServerSettings): ServerSettings {
  const redacted = mapSettingsSecrets(settings, (secret) =>
    secret.sensitive
      ? { value: "", redacted: secret.redacted || secret.value.length > 0 }
      : { value: secret.value, redacted: false },
  );
  return redactMcpServerSecrets({
    ...redacted,
    observability: mapObservabilityUrls(redacted.observability, redactConfiguredUrl),
  });
}

type ObservabilityUrlKey = "otlpTracesUrl" | "otlpMetricsUrl" | "otlpLogsUrl";

const mapObservabilityUrls = (
  observability: ServerSettings["observability"],
  f: (url: string, key: ObservabilityUrlKey) => string,
): ServerSettings["observability"] => ({
  ...observability,
  otlpTracesUrl: f(observability.otlpTracesUrl, "otlpTracesUrl"),
  otlpMetricsUrl: f(observability.otlpMetricsUrl, "otlpMetricsUrl"),
  otlpLogsUrl: f(observability.otlpLogsUrl, "otlpLogsUrl"),
});

/** A client shown a saved OTLP URL redacted can send that form back; it keeps the saved URL. */
function withEchoedObservabilityUrls(
  current: ServerSettings,
  next: ServerSettings,
): ServerSettings {
  return {
    ...next,
    observability: mapObservabilityUrls(next.observability, (url, key) => {
      const saved = current.observability[key];
      return url !== saved && url === redactConfiguredUrl(saved) ? saved : url;
    }),
  };
}

export function applyProviderInstanceMutation(
  settings: ServerSettings,
  mutation: ProviderInstanceMutation,
): ServerSettings {
  const providerInstances = { ...settings.providerInstances };
  if (mutation.operation === "upsert" || mutation.operation === "create") {
    providerInstances[mutation.instanceId] = mutation.instance;
    return { ...settings, providerInstances };
  }
  const driver = providerInstances[mutation.instanceId]?.driver;
  delete providerInstances[mutation.instanceId];
  // Resetting a built-in default (codex, claudeAgent) keeps its per-project switches;
  // removing an opt-in default slot or custom instance clears them so it cannot stay zombie-enabled.
  if (
    driver === undefined ||
    (mutation.instanceId === defaultInstanceIdForDriver(driver) &&
      isUnconfiguredDefaultInstanceEnabled(mutation.instanceId))
  ) {
    return { ...settings, providerInstances };
  }
  // A new instance given the same id must not inherit the removed one's per-project switch
  // or stale pool membership.
  const projectSettingsOverrides = { ...settings.projectSettingsOverrides };
  for (const [projectId, entry] of Object.entries(settings.projectSettingsOverrides)) {
    if (entry?.providerInstances?.[mutation.instanceId] === undefined) continue;
    const { [mutation.instanceId]: _removed, ...others } = entry.providerInstances;
    projectSettingsOverrides[ProjectId.make(projectId)] = { ...entry, providerInstances: others };
  }
  // Do NOT strip removed local instances from shared `providerPools` (D14): on multi-machine
  // setups (e.g. MacBook Pro vs Mac mini), missing local instances stay dormant in resolution
  // without wiping members configured on peer machines. Explicit removal uses `provider.mutatePool`.
  return {
    ...settings,
    providerInstances,
    projectSettingsOverrides,
  };
}

/** A project's MCP servers with one set, or removed with `null`; `null` once none are left. */
function projectMcpServersWith(
  settings: ServerSettings,
  projectId: ProjectId,
  name: McpServerName,
  server: McpServerProjectOverride | null,
) {
  const { [name]: _replaced, ...others } =
    settings.projectSettingsOverrides[projectId]?.mcpServers ?? {};
  const next = server === null ? others : { ...others, [name]: server };
  return Object.keys(next).length === 0 ? null : next;
}
function ensureProviderInstanceMutationAllowed(
  settings: ServerSettings,
  mutation: ProviderInstanceMutation,
  settingsPath: string,
): Effect.Effect<void, ServerSettingsError> {
  if (
    mutation.operation === "create" &&
    Object.hasOwn(settings.providerInstances, mutation.instanceId)
  ) {
    return Effect.fail(
      new ServerSettingsError({
        settingsPath,
        operation: "create-provider-instance",
        providerInstanceId: mutation.instanceId,
      }),
    );
  }
  return Effect.void;
}

export type ProjectSettingsOverrideChanges = {
  readonly [K in keyof ProjectSettingsOverrides]?: ProjectSettingsOverrides[K] | null | undefined;
};

/** `apply` sets and unsets the changed keys of the stored entry, never replacing it whole: that
 * merge keeps keys an older client omits, so a removed one would come back. `vet` holds only the
 * set keys, so values a policy has since locked, which stay stored under the lock, do not count as
 * this write's changes. */
function projectOverridePatches(
  current: ServerSettings,
  projectId: ProjectId,
  changes: ProjectSettingsOverrideChanges,
): { readonly apply: ServerSettingsPatch; readonly vet: ServerSettingsPatch } | null {
  const stored = current.projectSettingsOverrides[projectId];
  const entry: Record<string, unknown> = { ...stored };
  const set: Record<string, unknown> = {};
  const unset: Array<string> = [];
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) continue;
    if (value === null) {
      delete entry[key];
      unset.push(key);
    } else entry[key] = set[key] = value;
  }
  if (NodeUtil.isDeepStrictEqual(entry, { ...stored })) return null;
  return {
    apply:
      Object.keys(entry).length === 0
        ? { projectSettingsOverrides: { [projectId]: null } }
        : {
            projectSettingsOverrideKeys: {
              [projectId]: { set: set as ProjectSettingsOverrides, unset },
            },
          },
    vet: { projectSettingsOverrides: { [projectId]: set as ProjectSettingsOverrides } },
  };
}

/** Vetting reads a write's paths as stored, so incremental patches project onto the stored paths they target. */
function patchAsStoredForVetting(
  patch: ServerSettingsPatch,
  current: ServerSettings,
  effectiveCurrent: ServerSettings,
): ServerSettingsPatch {
  let next = patch;
  if (next.projectSettingsOverrideKeys !== undefined) {
    const { projectSettingsOverrideKeys: keys, ...rest } = next;
    const entries: Record<string, ProjectSettingsOverrides | null> = {
      ...rest.projectSettingsOverrides,
    };
    for (const [projectId, { set }] of Object.entries(keys)) {
      entries[projectId] = { ...entries[projectId], ...set };
    }
    next = { ...rest, projectSettingsOverrides: entries };
  }
  if (next.textGenerators !== undefined) {
    const { textGenerators, ...rest } = next;
    const entries = Object.entries(textGenerators).flatMap(([id, entry]) =>
      entry === null || !("update" in entry)
        ? ([[id, entry]] as const)
        : Object.hasOwn(current.textGenerators, id) ||
            Object.hasOwn(effectiveCurrent.textGenerators, id)
          ? ([[id, entry.update]] as const)
          : [],
    );
    next =
      entries.length === 0
        ? rest
        : {
            ...rest,
            textGenerators: Object.fromEntries(entries) as NonNullable<
              ServerSettingsPatch["textGenerators"]
            >,
          };
  }
  if (next.setMcpSignInDismissals !== undefined) {
    const { setMcpSignInDismissals, ...rest } = next;
    const base = next.dismissedMcpSignIns ?? effectiveCurrent.dismissedMcpSignIns;
    const dismissedMcpSignIns = setMcpSignInDismissals.reduce(
      (dismissed, change) => {
        if (change.dismissed) {
          if (!dismissed.includes(change.server)) dismissed.push(change.server);
          return dismissed;
        }
        return dismissed.filter((server) => server !== change.server);
      },
      Array.from(new Set(base)),
    );
    next = { ...rest, dismissedMcpSignIns };
  }
  if (next.setDisabledAgentMcpServers !== undefined) {
    const { setDisabledAgentMcpServers, ...rest } = next;
    const base = next.disabledAgentMcpServers ?? effectiveCurrent.disabledAgentMcpServers;
    const disabledAgentMcpServers = setDisabledAgentMcpServers.reduce(
      (disabled, change) => {
        if (change.disabled) {
          if (!disabled.includes(change.server)) disabled.push(change.server);
          return disabled;
        }
        return disabled.filter((server) => server !== change.server);
      },
      Array.from(new Set(base)),
    );
    next = { ...rest, disabledAgentMcpServers };
  }
  if (next.setAgentMcpServerOff !== undefined) {
    const { setAgentMcpServerOff, ...rest } = next;
    const base = next.disabledAgentMcpServers ?? effectiveCurrent.disabledAgentMcpServers;
    const disabledAgentMcpServers = setAgentMcpServerOff.off
      ? Array.from(new Set([...base, setAgentMcpServerOff.name]))
      : base.filter((server) => server !== setAgentMcpServerOff.name);
    next = { ...rest, disabledAgentMcpServers };
  }
  if (next.removeProjectMcpServer !== undefined) {
    const { removeProjectMcpServer, ...rest } = next;
    const { projectId, name } = removeProjectMcpServer;
    const existingOverride =
      rest.projectSettingsOverrides?.[projectId] ??
      effectiveCurrent.projectSettingsOverrides[projectId];
    const { [name]: _removed, ...others } = existingOverride?.mcpServers ?? {};
    next = {
      ...rest,
      projectSettingsOverrides: {
        ...rest.projectSettingsOverrides,
        [projectId]: {
          ...existingOverride,
          mcpServers: others,
        },
      },
    };
  }
  return next;
}

export type ServerSettingsWriteOrigin = "user" | "sync" | "migration" | "internal";

export interface ServerSettingsWriteOptions {
  readonly origin?: ServerSettingsWriteOrigin;
}

export interface ServerSettingsMutationEvent {
  readonly before: ServerSettings;
  readonly after: ServerSettings;
  /** Pre-policy-overlay settings with secrets materialized, for credential sync publishing. */
  readonly materializedAfter?: ServerSettings;
  /** Effective settings matching `getSettings` (materialized + policy overlays), for replay staleness checks. */
  readonly effectiveAfter?: ServerSettings;
  readonly patch: ServerSettingsPatch;
  readonly origin: ServerSettingsWriteOrigin;
  readonly changedTopLevelKeys: ReadonlySet<string>;
}

const makeMutationHookDispatcher = Effect.gen(function* () {
  const mutationHooks = new Set<(event: ServerSettingsMutationEvent) => Effect.Effect<void>>();
  const hookQueue: Array<{
    readonly event: ServerSettingsMutationEvent;
    readonly done: Deferred.Deferred<void>;
  }> = [];
  const hookDrainSemaphore = yield* Semaphore.make(1);

  const registerMutationHook = (
    hook: (event: ServerSettingsMutationEvent) => Effect.Effect<void>,
  ) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        mutationHooks.add(hook);
      }),
      () =>
        Effect.sync(() => {
          mutationHooks.delete(hook);
        }),
    );

  // Must be called while holding `writeSemaphore` so queue order matches commit order.
  const enqueue = Effect.fnUntraced(function* (event: ServerSettingsMutationEvent) {
    if (
      mutationHooks.size === 0 ||
      event.origin === "sync" ||
      event.origin === "internal" ||
      event.changedTopLevelKeys.size === 0
    ) {
      return null;
    }
    const done = yield* Deferred.make<void>();
    hookQueue.push({ event, done });
    return done;
  });

  const drainAndAwait = Effect.fnUntraced(function* (done: Deferred.Deferred<void> | null) {
    if (done === null) return;
    yield* Effect.uninterruptible(
      hookDrainSemaphore.withPermits(1)(
        Effect.gen(function* () {
          while (hookQueue.length > 0) {
            const item = hookQueue.shift()!;
            yield* Effect.forEach(
              Array.from(mutationHooks),
              (hook) =>
                hook(item.event).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Server settings mutation hook failed", { cause }),
                  ),
                ),
              { discard: true },
            );
            yield* Deferred.succeed(item.done, undefined);
          }
        }),
      ),
    );
    yield* Deferred.await(done);
  });

  return { registerMutationHook, enqueue, drainAndAwait } as const;
});

const computeChangedTopLevelKeys = (
  before: ServerSettings,
  after: ServerSettings,
  patch: ServerSettingsPatch,
  origin: ServerSettingsWriteOrigin,
  mutation?: ProviderInstanceMutation,
): { readonly keys: ReadonlySet<string>; readonly effectiveOrigin: ServerSettingsWriteOrigin } => {
  const changed = new Set<string>();
  for (const key of Object.keys(ServerSettings.fields) as Array<keyof ServerSettings>) {
    if (
      !Equal.equals(before[key], after[key]) &&
      !NodeUtil.isDeepStrictEqual(before[key], after[key])
    ) {
      changed.add(key);
    }
  }
  const definedPatchKeys = (Object.keys(patch) as Array<keyof ServerSettingsPatch>).filter(
    (key) => patch[key] !== undefined,
  );
  const isMigrateOnlyPatch =
    mutation === undefined &&
    definedPatchKeys.length === 1 &&
    definedPatchKeys[0] === "migrateModelPreferences";
  const effectiveOrigin: ServerSettingsWriteOrigin =
    origin === "user" && isMigrateOnlyPatch ? "migration" : origin;
  if (effectiveOrigin !== "migration") {
    for (const targetKey of serverSettingsKeysForPatch(patch)) {
      changed.add(targetKey);
    }
    if (mutation !== undefined) {
      changed.add("providerInstances");
      if (mutation.operation === "remove") {
        changed.add("providerPools");
      }
    }
  }
  return { keys: changed, effectiveOrigin };
};

export class ServerSettingsService extends Context.Service<
  ServerSettingsService,
  {
    readonly start: Effect.Effect<void, ServerSettingsError>;

    readonly ready: Effect.Effect<void, ServerSettingsError>;

    /** The administrator's policy as clients see it; absent when unmanaged. */
    readonly managedPolicy?: ManagedPolicySummary | undefined;

    readonly getSettings: Effect.Effect<ServerSettings, ServerSettingsError>;

    readonly updateSettings: (
      patch: ServerSettingsPatch,
      options?: ServerSettingsWriteOptions,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    readonly updateProviderInstance: (
      mutation: ProviderInstanceMutation,
      patch?: ServerSettingsPatch,
      options?: ServerSettingsWriteOptions,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    /** Atomically mutates one provider pool under the settings write lock. */
    readonly mutateProviderPool?: (
      mutation: ProviderPoolMutationInput,
      providers?: ReadonlyArray<ServerProvider>,
      options?: ServerSettingsWriteOptions,
    ) => Effect.Effect<ProviderPoolMutationResult, ServerSettingsError>;

    /** Sets keys of one project's stored overrides, atomically with other writes; null removes one. */
    readonly updateProjectSettingsOverride: (
      projectId: ProjectId,
      changes: ProjectSettingsOverrideChanges,
      options?: ServerSettingsWriteOptions,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    /** One MCP server in a project's overrides, set on the latest settings so no other change is lost. */
    readonly updateProjectMcpServer: (
      projectId: ProjectId,
      name: McpServerName,
      server: McpServerProjectOverride | null,
      options?: ServerSettingsWriteOptions,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    readonly withSettingsSnapshot: <A, E, R>(
      use: (settings: ServerSettings) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | ServerSettingsError, R>;

    /**
     * Registers a scoped post-write hook invoked synchronously after each committed settings
     * mutation (outside the write lock). Used by ProfileSync as the single publishing choke point.
     */
    readonly registerMutationHook?: (
      hook: (event: ServerSettingsMutationEvent) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;

    readonly streamChanges: Stream.Stream<ServerSettings>;

    /** Subscribe before reading a snapshot to retain changes before lazy stream startup. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
  }
>()("onicode/serverSettings/ServerSettingsService") {
  static readonly layerTest = (
    overrides: DeepPartial<ServerSettings> = {},
    managedPolicy?: ManagedPolicySummary,
  ) => layerTest(overrides, managedPolicy);
}

const makeTest = Effect.fn("serverSettings.makeTest")(function* (
  overrides: DeepPartial<ServerSettings> = {},
  managedPolicy?: ManagedPolicySummary,
) {
  const { automaticGitFetchInterval, providerHealthRefreshInterval, ...overridesForMerge } =
    overrides;
  const merged = deepMerge(DEFAULT_SERVER_SETTINGS, overridesForMerge);
  const initialSettings = yield* normalizeServerSettings({
    ...merged,
    ...(automaticGitFetchInterval !== undefined
      ? { automaticGitFetchInterval: automaticGitFetchInterval as Duration.Duration }
      : {}),
    ...(providerHealthRefreshInterval !== undefined
      ? { providerHealthRefreshInterval: providerHealthRefreshInterval as Duration.Duration }
      : {}),
  });
  const currentSettingsRef = yield* Ref.make<ServerSettings>(initialSettings);
  const changesPubSub = yield* PubSub.unbounded<ServerSettings>();
  const writeSemaphore = yield* Semaphore.make(1);
  const hookDispatcher = yield* makeMutationHookDispatcher;
  const registerMutationHook = hookDispatcher.registerMutationHook;
  const toTestEffective = (settings: ServerSettings): ServerSettings =>
    resolveTextGenerationProvider(settings);
  const getSettings = Ref.get(currentSettingsRef).pipe(Effect.map(toTestEffective));

  const updateTestSettings = Effect.fn("ServerSettings.updateTestSettings")(function* (
    patch: ServerSettingsPatch,
    update: (current: ServerSettings) => Effect.Effect<ServerSettings, ServerSettingsError>,
    options?: ServerSettingsWriteOptions,
    mutation?: ProviderInstanceMutation,
  ) {
    let committedHookDone: Deferred.Deferred<void> | null = null;
    const resolved = yield* writeSemaphore
      .withPermits(1)(
        Effect.gen(function* () {
          const before = yield* Ref.get(currentSettingsRef);
          const updated = yield* update(before);
          const after = yield* normalizeServerSettings(updated);
          const resolvedValue = toTestEffective(after);
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* Ref.set(currentSettingsRef, after);
              const { keys, effectiveOrigin } = computeChangedTopLevelKeys(
                before,
                after,
                patch,
                options?.origin ?? "user",
                mutation,
              );
              committedHookDone = yield* hookDispatcher.enqueue({
                before,
                after,
                materializedAfter: after,
                effectiveAfter: resolvedValue,
                patch,
                origin: effectiveOrigin,
                changedTopLevelKeys: keys,
              });
              yield* PubSub.publish(changesPubSub, resolvedValue);
              return resolvedValue;
            }),
          );
        }),
      )
      .pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            committedHookDone !== null
              ? hookDispatcher.drainAndAwait(committedHookDone)
              : Effect.void,
          ),
        ),
      );
    return resolved;
  });

  return {
    managedPolicy,
    start: Effect.void,
    ready: Effect.void,
    getSettings,
    updateSettings: (patch, options) =>
      updateTestSettings(
        patch,
        (currentSettings) => Effect.succeed(applyServerSettingsPatch(currentSettings, patch)),
        options,
      ),
    updateProviderInstance: (mutation, patch = {}, options) =>
      updateTestSettings(
        patch,
        (currentSettings) =>
          Effect.gen(function* () {
            yield* ensureProviderInstanceMutationAllowed(
              currentSettings,
              mutation,
              "test settings",
            );
            const patched = applyServerSettingsPatch(currentSettings, patch);
            return applyProviderInstanceMutation(patched, mutation);
          }),
        options,
        mutation,
      ),
    mutateProviderPool: Effect.fn("ServerSettingsService.mutateProviderPool")(
      function* (mutation, providers, options) {
        let result: ProviderPoolMutationResult | null = null;
        const after = yield* updateTestSettings(
          { providerPools: {} },
          (currentSettings) => {
            const mutated = applyProviderPoolMutation({
              providerPools: currentSettings.providerPools,
              mutation,
              providers,
            });
            result = mutated;
            return Effect.succeed({
              ...currentSettings,
              providerPools: mutated.providerPools,
            });
          },
          options,
        );
        const committed = result!;
        return {
          poolId: committed.poolId,
          pool: after.providerPools[committed.poolId] ?? null,
          providerPools: after.providerPools,
        };
      },
    ),
    updateProjectSettingsOverride: (projectId, changes, options) =>
      updateTestSettings(
        { projectSettingsOverrides: {} },
        (currentSettings) =>
          Effect.succeed(
            applyServerSettingsPatch(
              currentSettings,
              projectOverridePatches(currentSettings, projectId, changes)?.apply ?? {},
            ),
          ),
        options,
      ),
    updateProjectMcpServer: (projectId, name, server, options) =>
      updateTestSettings(
        { projectSettingsOverrides: {} },
        (currentSettings) =>
          Effect.succeed(
            applyServerSettingsPatch(
              currentSettings,
              projectOverridePatches(currentSettings, projectId, {
                mcpServers: projectMcpServersWith(currentSettings, projectId, name, server),
              })?.apply ?? {},
            ),
          ),
        options,
      ),
    withSettingsSnapshot: (use) =>
      writeSemaphore.withPermits(1)(getSettings.pipe(Effect.flatMap(use))),
    registerMutationHook,
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
    get subscribeChanges() {
      return PubSub.subscribe(changesPubSub).pipe(
        Effect.map((subscription) => Stream.fromSubscription(subscription)),
      );
    },
  } satisfies ServerSettingsService["Service"];
});

/** Test settings; `managedPolicy` only tells consumers a policy applies, it does not lock values. */
export const layerTest = (
  overrides: DeepPartial<ServerSettings> = {},
  managedPolicy?: ManagedPolicySummary,
) => Layer.effect(ServerSettingsService, makeTest(overrides, managedPolicy));

// Accept retired token delivery only on load so one old value cannot reset all settings.
const PersistedResponseStreamingMode = Schema.Union([
  ResponseStreamingMode,
  Schema.Literal("token"),
]).pipe(
  Schema.decodeTo(
    ResponseStreamingMode,
    SchemaTransformation.transform({
      decode: (mode) => (mode === "token" ? "paragraph" : mode),
      encode: (mode) => mode,
    }),
  ),
);
const PersistedServerSettings = Schema.Struct({
  ...ServerSettings.fields,
  responseStreamingMode: PersistedResponseStreamingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("paragraph" as const)),
  ),
  projectSettingsOverrides: Schema.Record(
    ProjectId,
    keepUnknownOverrideKeys(
      Schema.Struct({
        ...ProjectSettingsOverrides.fields,
        responseStreamingMode: Schema.optionalKey(PersistedResponseStreamingMode),
      }),
    ),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});
/** Migrates legacy `compactIdleThreads` from pre-update `settings.json` into `idleCompaction`. */
function migrateLegacyIdleCompactionJson(file: unknown): unknown {
  if (!Predicate.isObject(file) || file.idleCompaction !== undefined) return file;
  const legacy = file.compactIdleThreads;
  if (legacy === undefined) return file;
  const mode =
    typeof legacy === "string"
      ? legacy
      : typeof legacy === "boolean"
        ? legacy
          ? "beforeCacheExpires"
          : "onReturn"
        : undefined;
  if (mode === undefined) return file;
  const { compactIdleThreads: _removed, ...rest } = file;
  return { ...rest, idleCompaction: mode };
}

// Parse first and decode second, so a managed policy can fill its defaults in between.
const decodeSettingsFileJsonExit = Schema.decodeUnknownExit(fromLenientJson(Schema.Unknown));
const decodePersistedServerSettingsExit = Schema.decodeUnknownExit(PersistedServerSettings);
/** Why the server rejects the settings file on disk and runs on defaults, if it does. */
export const readServerSettingsFileFailure = Effect.gen(function* () {
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const { settings: managed } = yield* ManagedPolicy.ManagedPolicy;
  const raw = yield* fs.readFileString(settingsPath).pipe(Effect.option);
  if (Option.isNone(raw)) return Option.none<{ settingsPath: string; reason: string }>();
  const parsed = decodeSettingsFileJsonExit(raw.value);
  const decoded = Exit.isFailure(parsed)
    ? parsed
    : decodePersistedServerSettingsExit(
        managed.withDefaults(
          readInstanceBinaryPaths(
            readMcpServerSnippets(
              migrateLegacyIdleCompactionJson(sanitizeLegacySettingsJson(parsed.value).sanitized),
            ),
          ),
        ),
      );
  const legacy = decodeLegacyProviderSettingsJsonExit(raw.value);
  const legacyFailed =
    Exit.isFailure(legacy) && !(Exit.isSuccess(decoded) && decoded.value.projectSettingsFolded);
  const failure = Exit.isFailure(decoded) ? decoded.cause : legacyFailed ? legacy.cause : undefined;
  if (failure === undefined) return Option.none();
  const squashed = Cause.squash(failure);
  return Option.some({
    settingsPath,
    reason: squashed instanceof Error ? squashed.message : String(squashed),
  });
}).pipe(Effect.withSpan("ServerSettings.readServerSettingsFileFailure"));
const LegacyProviderSettingsJson = fromLenientJson(
  Schema.Struct({
    providers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    bitbucket: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    github: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    projectAgentBrowserAccessOverrides: Schema.optionalKey(
      Schema.Record(ProjectId, Schema.Boolean),
    ),
    projectAutoPullOverrides: Schema.optionalKey(Schema.Record(ProjectId, Schema.Boolean)),
    projectScriptOverrides: Schema.optionalKey(
      Schema.Record(ProjectId, Schema.NullOr(Schema.Array(ProjectScript))),
    ),
  }),
);
const decodeLegacyProviderSettingsJsonExit = Schema.decodeUnknownExit(LegacyProviderSettingsJson);

/**
 * An MCP server written the way other agents' configs and server docs write one, as
 * `{command, args, env}` or `{url, headers, oauth}`, read as Onicode's shape. Headers (often a login)
 * and the OAuth client secret read as sensitive: clients see them redacted, and saving the
 * redacted entry moves the value to the secret store.
 */
function readMcpServerSnippet(entry: unknown): unknown {
  if (!Predicate.isObject(entry) || "transport" in entry) return entry;
  const variables = (values: unknown, sensitive?: true) =>
    Predicate.isObject(values)
      ? Object.entries(values).map(([name, value]) => ({
          name,
          value,
          ...(sensitive && { sensitive }),
        }))
      : values;
  // Other agents' configs write `disabled`; an explicit `enabled` still wins.
  const enabled =
    "enabled" in entry
      ? { enabled: entry.enabled }
      : entry.disabled === true
        ? { enabled: false }
        : {};
  if (typeof entry.command === "string") {
    const { args, env } = entry;
    const transport = { type: "stdio", command: entry.command, args, env: variables(env) };
    return { ...enabled, transport: withoutUndefined(transport) };
  }
  // Google's docs and some editors write `serverUrl`.
  const url = typeof entry.url === "string" ? entry.url : entry.serverUrl;
  if (typeof url === "string") {
    const { oauth } = entry;
    const transport = {
      type: "http",
      url,
      headers: variables(entry.headers, true),
      oauth:
        Predicate.isObject(oauth) && typeof oauth.clientSecret === "string"
          ? { ...oauth, clientSecret: { value: oauth.clientSecret, sensitive: true } }
          : oauth,
    };
    return { ...enabled, transport: withoutUndefined(transport) };
  }
  return entry;
}

const withoutUndefined = (value: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));

function readMcpServerSnippets(file: unknown): unknown {
  if (!Predicate.isObject(file)) return file;
  const servers = (value: unknown) =>
    Predicate.isObject(value)
      ? Object.fromEntries(
          Object.entries(value).map(([name, entry]) => [name, readMcpServerSnippet(entry)]),
        )
      : value;
  const projects = file.projectSettingsOverrides;
  return withoutUndefined({
    ...file,
    mcpServers: servers(file.mcpServers),
    projectSettingsOverrides: Predicate.isObject(projects)
      ? Object.fromEntries(
          Object.entries(projects).map(([id, overrides]) => [
            id,
            Predicate.isObject(overrides) && overrides.mcpServers !== undefined
              ? { ...overrides, mcpServers: servers(overrides.mcpServers) }
              : overrides,
          ]),
        )
      : projects,
  });
}

const readsAsMcpServer = Schema.decodeUnknownOption(Schema.Record(McpServerName, McpServerConfig));
const readsAsMcpServerOverride = Schema.decodeUnknownOption(
  Schema.Record(McpServerName, McpServerProjectOverride),
);

interface UnreadableMcpServers {
  readonly servers: Readonly<Record<string, unknown>>;
  readonly projects: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

/** Entries in the file that settings leave out because they don't decode, as written. */
function unreadableMcpServers(file: unknown): UnreadableMcpServers {
  const unreadable = (
    raw: unknown,
    reads: (record: unknown) => Option.Option<unknown>,
  ): Record<string, unknown> =>
    Predicate.isObject(raw)
      ? Object.fromEntries(
          Object.entries(raw).filter(([name, entry]) =>
            Option.isNone(reads({ [name]: readMcpServerSnippet(entry) })),
          ),
        )
      : {};
  if (!Predicate.isObject(file)) return { servers: {}, projects: {} };
  const projects = file.projectSettingsOverrides;
  return {
    servers: unreadable(file.mcpServers, readsAsMcpServer),
    projects: Predicate.isObject(projects)
      ? Object.fromEntries(
          Object.entries(projects).flatMap(([projectId, overrides]) => {
            const entries = Predicate.isObject(overrides)
              ? unreadable(overrides.mcpServers, readsAsMcpServerOverride)
              : {};
            return Object.keys(entries).length > 0 ? [[projectId, entries] as const] : [];
          }),
        )
      : {},
  };
}

const unreadableMcpServerNames = (unreadable: UnreadableMcpServers) => [
  ...Object.keys(unreadable.servers),
  ...Object.entries(unreadable.projects).flatMap(([projectId, entries]) =>
    Object.keys(entries).map((name) => `${projectId}/${name}`),
  ),
];

// A save writes what settings read, so entries they left out would otherwise vanish from the file.
function keepUnreadableMcpServers(
  json: string,
  unreadable: UnreadableMcpServers,
  settings: ServerSettings,
): string {
  if (unreadableMcpServerNames(unreadable).length === 0) return json;
  const file = JSON.parse(json) as Record<string, unknown>;
  const merged = (kept: Readonly<Record<string, unknown>>, written: unknown) => ({
    ...kept,
    ...(Predicate.isObject(written) ? written : {}),
  });
  if (Object.keys(unreadable.servers).length > 0) {
    file.mcpServers = merged(unreadable.servers, file.mcpServers);
  }
  if (Object.keys(unreadable.projects).length > 0) {
    const projects: Record<string, unknown> = Predicate.isObject(file.projectSettingsOverrides)
      ? { ...file.projectSettingsOverrides }
      : {};
    for (const [projectId, entries] of Object.entries(unreadable.projects)) {
      // A project whose overrides were removed takes its unreadable servers with it.
      if (settings.projectSettingsOverrides[ProjectId.make(projectId)] === undefined) continue;
      const overrides = Predicate.isObject(projects[projectId]) ? projects[projectId] : {};
      projects[projectId] = { ...overrides, mcpServers: merged(entries, overrides.mcpServers) };
    }
    file.projectSettingsOverrides = projects;
  }
  return JSON.stringify(file, null, 2);
}

/** Drivers read `config.binaryPath` only, so one written beside `driver` moves into `config`. */
function readInstanceBinaryPaths(file: unknown): unknown {
  if (!Predicate.isObject(file) || !Predicate.isObject(file.providerInstances)) return file;
  const providerInstances = Object.fromEntries(
    Object.entries(file.providerInstances).map(([id, instance]) => {
      if (!Predicate.isObject(instance) || typeof instance.binaryPath !== "string") {
        return [id, instance];
      }
      const { binaryPath, ...rest } = instance;
      const config = rest.config ?? {};
      if (!Predicate.isObject(config) || Array.isArray(config) || config.binaryPath !== undefined) {
        return [id, instance];
      }
      return [id, { ...rest, config: { ...config, binaryPath } }];
    }),
  );
  return { ...file, providerInstances };
}

const LEGACY_BITBUCKET_SECRET_NAMES: Readonly<Record<string, string>> = {
  accessToken: "bitbucket-access-token",
  apiToken: "bitbucket-api-token",
};
const legacyGitHubTokenSecretName = (host: string) =>
  `github-token-${Buffer.from(host.trim().toLowerCase(), "utf8").toString("base64url")}`;

function migrateLegacySourceControlSettings(
  settings: ServerSettings,
  legacy: {
    readonly bitbucket?: Readonly<Record<string, unknown>> | undefined;
    readonly github?: Readonly<Record<string, unknown>> | undefined;
  },
): {
  readonly settings: ServerSettings;
  readonly secretMoves: ReadonlyArray<{ readonly from: string; readonly to: string }>;
} {
  const sourceControlHosts = { ...settings.sourceControlHosts };
  const secretMoves: Array<{ readonly from: string; readonly to: string }> = [];
  if (legacy.bitbucket !== undefined && sourceControlHosts.bitbucket === undefined) {
    sourceControlHosts.bitbucket = legacy.bitbucket;
    for (const [field, from] of Object.entries(LEGACY_BITBUCKET_SECRET_NAMES)) {
      if (legacy.bitbucket[field] !== SECRET_REDACTED) continue;
      secretMoves.push({
        from,
        to: sourceControlHostSecretName({ kind: "bitbucket", field, serverHost: null }),
      });
    }
  }
  if (legacy.github !== undefined && sourceControlHosts.github === undefined) {
    sourceControlHosts.github = legacy.github;
    for (const [serverHost, value] of readSecretFieldValues(legacy.github.tokens)) {
      if (serverHost === null || value !== SECRET_REDACTED) continue;
      secretMoves.push({
        from: legacyGitHubTokenSecretName(serverHost),
        to: sourceControlHostSecretName({ kind: "github", field: "tokens", serverHost }),
      });
    }
  }
  return { settings: { ...settings, sourceControlHosts }, secretMoves };
}

const HISTORY_RESTORED_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set(
  ["cursor", "opencode"].map((driver) => ProviderDriverKind.make(driver)),
);

function migrateLegacyProviderSettings(
  settings: ServerSettings,
  legacyProviders: Readonly<Record<string, unknown>>,
  providerHistory: ReadonlyArray<{
    readonly providerName: string;
    readonly providerInstanceId: string | null;
  }>,
): ServerSettings {
  const usedProviders = new Set<string>(providerHistory.map(({ providerName }) => providerName));
  const usedProviderInstances = new Set<string>(
    providerHistory.map(
      ({ providerName, providerInstanceId }) => providerInstanceId ?? providerName,
    ),
  );

  const providerInstances: Record<ProviderInstanceId, ProviderInstanceConfig> = {};
  for (const [instanceId, instance] of Object.entries(settings.providerInstances) as Array<
    [ProviderInstanceId, ProviderInstanceConfig]
  >) {
    providerInstances[instanceId] =
      instance.enabled === undefined &&
      HISTORY_RESTORED_DRIVERS.has(instance.driver) &&
      usedProviderInstances.has(instanceId)
        ? { ...instance, enabled: true }
        : instance;
  }

  const legacyEntries = new Map(Object.entries(legacyProviders));
  for (const driver of HISTORY_RESTORED_DRIVERS) {
    if (!legacyEntries.has(driver)) legacyEntries.set(driver, {});
  }
  for (const [kind, blob] of legacyEntries) {
    if (!isProviderDriverKind(kind) || blob === null || typeof blob !== "object") continue;
    if (Array.isArray(blob)) continue;
    const driver = kind;
    const instanceId = defaultInstanceIdForDriver(driver);
    const { enabled: rawEnabled, ...config } = blob as Record<string, unknown>;
    const existing = providerInstances[instanceId];
    if (existing !== undefined) {
      // Older builds saved enabled-only default instances and still read config from the legacy blob.
      if (
        existing.config === undefined &&
        existing.driver === driver &&
        Object.keys(config).length > 0
      ) {
        providerInstances[instanceId] = {
          ...existing,
          ...(rawEnabled === false ? { enabled: false } : {}),
          config,
        };
      }
      continue;
    }

    const explicitEnabled = typeof rawEnabled === "boolean" ? rawEnabled : undefined;
    const enabled =
      explicitEnabled ??
      (HISTORY_RESTORED_DRIVERS.has(driver) && usedProviders.has(driver) ? true : undefined);
    const driverDefault = resolveProviderInstanceEnabled({ driver, config: {} });
    if (Object.keys(config).length === 0 && (enabled === undefined || enabled === driverDefault)) {
      continue;
    }
    providerInstances[instanceId] = {
      driver,
      ...(enabled === undefined ? {} : { enabled }),
      config,
    } satisfies ProviderInstanceConfig;
  }

  return {
    ...settings,
    providerInstances,
  };
}

type DriverAllowed = (driver: ProviderDriverKind) => boolean;
const anyDriver: DriverAllowed = () => true;

function resolveTextGenerationProvider(
  settings: ServerSettings,
  isDriverAllowed: DriverAllowed = anyDriver,
): ServerSettings {
  const selection = settings.textGenerationModelSelection;
  return isModelSelectionProviderEnabled(settings, selection) &&
    isDriverAllowed(
      settings.providerInstances[selection.instanceId]?.driver ??
        ProviderDriverKind.make(selection.instanceId),
    )
    ? settings
    : fallbackTextGenerationProvider(settings, isDriverAllowed);
}

function fallbackTextGenerationProvider(
  settings: ServerSettings,
  isDriverAllowed: DriverAllowed,
): ServerSettings {
  const fallback = fallbackTextGenerationModelSelection(
    settings.providerInstances,
    (instanceId, driver) =>
      // A default instance id can be configured with another driver.
      isDriverAllowed(settings.providerInstances[instanceId]?.driver ?? driver) &&
      resolveProviderInstanceEnabled(
        settings.providerInstances[instanceId] ?? { driver, config: {} },
      ),
    { defaultModelSelection: settings.defaultModelSelection },
  );
  return fallback === null ? settings : { ...settings, textGenerationModelSelection: fallback };
}

const ATOMIC_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "backgroundActivity",
  "automaticGitFetchInterval",
  "providerHealthRefreshInterval",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "textGenerationModelSelection",
  "fallbackModelSelection",
  "pullRequestMergeMethod",
  // Empty by default, these hold one whole value, which a managed policy can default.
  ...Object.entries(DEFAULT_SERVER_SETTINGS).flatMap(([key, value]) =>
    value === null ? [key] : [],
  ),
]);

const STORAGE_RETENTION_KEYS: ReadonlySet<string> = new Set([
  "worktreeAfterDays",
  "worktreeSettledAfterDays",
  "browserArtifactsAfterDays",
  "logsAfterDays",
  "codeModeArtifactsAfterDays",
  "coldPayloadsAfterDays",
  "providerSessionsAfterDays",
]);

function collectExplicitStorageRetentionNulls(
  stored: unknown,
  patch?: ServerSettingsPatch,
  lockedSettings?: ReadonlyArray<string>,
): ReadonlySet<string> {
  const locked = new Set(lockedSettings ?? []);
  const explicit = new Set<string>();
  const storedStorage =
    stored !== null &&
    typeof stored === "object" &&
    "storageCleanup" in stored &&
    stored.storageCleanup !== null &&
    typeof stored.storageCleanup === "object"
      ? (stored.storageCleanup as Record<string, unknown>)
      : undefined;
  const patchStorage = patch?.storageCleanup as Record<string, unknown> | undefined;
  for (const key of STORAGE_RETENTION_KEYS) {
    const isLocked = locked.has("storageCleanup") || locked.has(`storageCleanup.${key}`);
    if (!isLocked && patchStorage && Object.hasOwn(patchStorage, key)) {
      if (patchStorage[key] === null) explicit.add(key);
    } else if (storedStorage && Object.hasOwn(storedStorage, key) && storedStorage[key] === null) {
      explicit.add(key);
    }
  }
  return explicit;
}

function stripDefaultServerSettings(
  current: unknown,
  defaults: unknown,
  options?: { readonly preserveStorageNulls?: ReadonlySet<string> },
  parentKey?: string,
): unknown | undefined {
  if (Array.isArray(current) || Array.isArray(defaults)) {
    return Equal.equals(current, defaults) ? undefined : current;
  }

  if (
    current !== null &&
    defaults !== null &&
    typeof current === "object" &&
    typeof defaults === "object"
  ) {
    const currentRecord = current as Record<string, unknown>;
    const defaultsRecord = defaults as Record<string, unknown>;
    const next: Record<string, unknown> = {};

    for (const key of Object.keys(currentRecord)) {
      if (
        parentKey === "storageCleanup" &&
        currentRecord[key] === null &&
        STORAGE_RETENTION_KEYS.has(key) &&
        (options?.preserveStorageNulls === undefined || options.preserveStorageNulls.has(key))
      ) {
        next[key] = null;
      } else if (ATOMIC_SETTINGS_KEYS.has(key)) {
        if (!Equal.equals(currentRecord[key], defaultsRecord[key])) {
          next[key] = currentRecord[key];
        }
      } else {
        const stripped = stripDefaultServerSettings(
          currentRecord[key],
          defaultsRecord[key],
          options,
          key,
        );
        if (stripped !== undefined) {
          next[key] = stripped;
        }
      }
    }

    return Object.keys(next).length > 0 ? next : undefined;
  }

  return Object.is(current, defaults) ? undefined : current;
}

const decodeProjectScriptsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ProjectScript)),
);
const decodeModelSelectionJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NullOr(ModelSelection)),
);

interface LegacyProjectSettingsRow {
  readonly projectId: string;
  readonly defaultModelSelection: string | null;
  readonly defaultThreadEnvMode: string | null;
  readonly autoPull: number;
  readonly scripts: string;
}

interface LegacyProjectOverridesFromDisk {
  readonly projectAgentBrowserAccessOverrides: Readonly<Record<string, boolean>>;
  readonly projectAutoPullOverrides: Readonly<Record<string, boolean>>;
  readonly projectScriptOverrides: Readonly<Record<string, ReadonlyArray<ProjectScript> | null>>;
}

const EMPTY_LEGACY_PROJECT_OVERRIDES: LegacyProjectOverridesFromDisk = {
  projectAgentBrowserAccessOverrides: {},
  projectAutoPullOverrides: {},
  projectScriptOverrides: {},
};

// projectSettingsFolded prevents restarts from undoing later UI resets.
function foldLegacyProjectSettings(
  settings: ServerSettings,
  rows: ReadonlyArray<LegacyProjectSettingsRow>,
  legacyOverrides: LegacyProjectOverridesFromDisk,
): ServerSettings {
  if (settings.projectSettingsFolded) return settings;
  if (
    rows.length === 0 &&
    Object.keys(legacyOverrides.projectAgentBrowserAccessOverrides).length === 0 &&
    Object.keys(legacyOverrides.projectAutoPullOverrides).length === 0 &&
    Object.keys(legacyOverrides.projectScriptOverrides).length === 0
  ) {
    return settings;
  }
  const entries: Record<string, ProjectSettingsOverrides> = {
    ...settings.projectSettingsOverrides,
  };
  const set = <K extends keyof ProjectSettingsOverrides>(
    projectId: string,
    key: K,
    value: ProjectSettingsOverrides[K] | undefined,
  ) => {
    if (value === undefined) return;
    const entry = entries[projectId] ?? {};
    if (Object.hasOwn(entry, key)) return;
    entries[projectId] = { ...entry, [key]: value };
  };
  for (const [projectId, value] of Object.entries(
    legacyOverrides.projectAgentBrowserAccessOverrides,
  )) {
    set(projectId, "enableAgentBrowserAccess", value);
  }
  for (const [projectId, value] of Object.entries(legacyOverrides.projectAutoPullOverrides)) {
    set(projectId, "defaultAutoPull", value);
  }
  // A stored null resets to machine defaults, so the project's aggregate scripts must not resurface.
  const resetScripts = new Set<string>();
  for (const [projectId, value] of Object.entries(legacyOverrides.projectScriptOverrides)) {
    if (value === null) resetScripts.add(projectId);
    else set(projectId, "defaultProjectScripts", value);
  }
  for (const row of rows) {
    const model = decodeModelSelectionJson(row.defaultModelSelection ?? "null");
    if (Option.isSome(model) && model.value !== null) {
      set(row.projectId, "defaultModelSelection", model.value);
    }
    if (row.defaultThreadEnvMode === "local" || row.defaultThreadEnvMode === "worktree") {
      set(row.projectId, "defaultThreadEnvMode", row.defaultThreadEnvMode);
    }
    if (row.autoPull === 1) set(row.projectId, "defaultAutoPull", true);
    const scripts = decodeProjectScriptsJson(row.scripts);
    if (Option.isSome(scripts) && scripts.value.length > 0 && !resetScripts.has(row.projectId)) {
      set(row.projectId, "defaultProjectScripts", scripts.value);
    }
  }
  const projectSettingsOverrides = Object.fromEntries(
    Object.entries(entries).filter(([, entry]) => Object.keys(entry).length > 0),
  );
  return {
    ...settings,
    projectSettingsOverrides,
    projectSettingsFolded: true,
  };
}

const make = Effect.gen(function* () {
  const { settingsPath, secretsDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const sql = yield* SqlClient.SqlClient;
  const {
    settings: managed,
    providers: managedProviders,
    summary: managedPolicy,
  } = yield* ManagedPolicy.ManagedPolicy;
  // Locks are laid over every settings value that leaves this service, never persisted.
  const toEffective = (settings: ServerSettings): ServerSettings =>
    resolveTextGenerationProvider(
      managedProviders.applyLimits(managed.applyLocks(settings)),
      managedProviders.isDriverAllowed,
    );
  const writeSemaphore = yield* Semaphore.make(1);
  const hookDispatcher = yield* makeMutationHookDispatcher;
  const registerMutationHook = hookDispatcher.registerMutationHook;
  const cacheKey = "settings" as const;
  const changesPubSub = yield* PubSub.unbounded<ServerSettings>();
  const startedRef = yield* Ref.make(false);
  const startedDeferred = yield* Deferred.make<void, ServerSettingsError>();
  const watcherScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(watcherScope, Exit.void));

  const emitChange = (settings: ServerSettings) =>
    PubSub.publish(changesPubSub, settings).pipe(Effect.asVoid);

  const readConfigExists = fs.exists(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "check-exists",
          cause,
        }),
    ),
  );

  const readRawConfig = fs.readFileString(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "read-file",
          cause,
        }),
    ),
  );

  // The file before this write, parsed.
  const readStoredSettings = Effect.gen(function* () {
    if (!(yield* readConfigExists)) return undefined;
    const parsed = decodeSettingsFileJsonExit(yield* readRawConfig);
    return Exit.isSuccess(parsed) ? migrateLegacyIdleCompactionJson(parsed.value) : undefined;
  });

  const writeSettingsAtomically = Effect.fnUntraced(
    function* (settings: ServerSettings, patch?: ServerSettingsPatch) {
      const stored = yield* readStoredSettings;
      const preserveStorageNulls = collectExplicitStorageRetentionNulls(
        stored,
        patch,
        managedPolicy?.lockedSettings,
      );
      const stripped =
        stripDefaultServerSettings(settings, managed.defaults, { preserveStorageNulls }) ?? {};
      const sparseSettingsJson = keepUnreadableMcpServers(
        yield* encodeServerSettingsJson(
          managed.keepStored === undefined
            ? stripped
            : managed.keepStored(stripped, settings, stored, (key) =>
                ATOMIC_SETTINGS_KEYS.has(key),
              ),
        ),
        unreadableMcpServers(stored),
        settings,
      );

      return yield* writeFileStringAtomically({
        filePath: settingsPath,
        contents: `${sparseSettingsJson}\n`,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      );
    },
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "write-file",
          cause,
        }),
    ),
  );

  const moveInlineSettingsSecrets = Effect.fn("serverSettings.moveInlineSettingsSecrets")(
    function* (settings: ServerSettings) {
      const pending: SettingsSecret[] = [];
      mapSettingsSecrets(settings, (secret) => {
        if (secret.kind === "field" && !secret.redacted && secret.value.length > 0) {
          pending.push(secret);
        }
        return secret;
      });
      const moved = new Set<string>();
      for (const secret of pending) {
        const stored = yield* secretStore
          .set(secret.secretName, textEncoder.encode(secret.value))
          .pipe(
            Effect.as(true),
            Effect.catch(() =>
              Effect.logWarning("failed to move a settings secret into the secret store").pipe(
                Effect.as(false),
              ),
            ),
          );
        if (stored) moved.add(secret.secretName);
      }
      const withMoved =
        moved.size === 0
          ? settings
          : mapSettingsSecrets(settings, (secret) =>
              moved.has(secret.secretName) ? { value: "", redacted: true } : secret,
            );
      // MCP values written into the file stay as written: Onicode never rewrites a value it was given.
      // A redacted value with nothing stored (a server renamed by hand) shows as empty, so the
      // file stops claiming a secret the server can't send. A failed read counts as stored.
      const stored = new Set<string>();
      for (const secretName of mcpServerSecretNames(withMoved)) {
        const value = yield* secretStore.get(secretName).pipe(Effect.option);
        if (Option.isNone(value) || Option.isSome(value.value)) stored.add(secretName);
      }
      const checked = forgetMissingMcpServerSecrets(withMoved, stored);
      if (checked.missing.length > 0) {
        yield* Effect.logWarning("MCP server secrets missing from the secret store", {
          variables: checked.missing,
        });
      }
      return checked.settings;
    },
  );

  const loadSettingsFromDisk = Effect.gen(function* () {
    let settings = managed.defaults;
    let legacyProviders: Readonly<Record<string, unknown>> | undefined;
    let legacySourceControl: Parameters<typeof migrateLegacySourceControlSettings>[1] = {};
    let legacyProjectOverrides: LegacyProjectOverridesFromDisk = EMPTY_LEGACY_PROJECT_OVERRIDES;
    let parseFailure = Option.none<unknown>();

    let legacySanitized: ReturnType<typeof sanitizeLegacySettingsJson> | undefined;

    const configExists = yield* readConfigExists;
    if (configExists) {
      const raw = yield* readRawConfig;
      const parsed = decodeSettingsFileJsonExit(raw);
      legacySanitized = Exit.isSuccess(parsed)
        ? sanitizeLegacySettingsJson(parsed.value)
        : undefined;
      const sanitizedValue = legacySanitized?.sanitized;
      const decoded = Exit.isFailure(parsed)
        ? parsed
        : decodePersistedServerSettingsExit(
            managed.withDefaults(
              readInstanceBinaryPaths(
                readMcpServerSnippets(migrateLegacyIdleCompactionJson(sanitizedValue)),
              ),
            ),
          );
      const legacySettings = decodeLegacyProviderSettingsJsonExit(raw);
      if (legacySettings._tag === "Success") {
        const sanitizedRecord =
          sanitizedValue !== null &&
          typeof sanitizedValue === "object" &&
          !Array.isArray(sanitizedValue)
            ? (sanitizedValue as Readonly<Record<string, unknown>>)
            : undefined;
        legacyProviders =
          sanitizedRecord !== undefined &&
          sanitizedRecord.providers !== null &&
          typeof sanitizedRecord.providers === "object" &&
          !Array.isArray(sanitizedRecord.providers)
            ? (sanitizedRecord.providers as Readonly<Record<string, unknown>>)
            : legacySettings.value.providers;
        legacySourceControl = {
          bitbucket:
            sanitizedRecord !== undefined &&
            sanitizedRecord.bitbucket !== null &&
            typeof sanitizedRecord.bitbucket === "object" &&
            !Array.isArray(sanitizedRecord.bitbucket)
              ? (sanitizedRecord.bitbucket as Readonly<Record<string, unknown>>)
              : legacySettings.value.bitbucket,
          github:
            sanitizedRecord !== undefined &&
            sanitizedRecord.github !== null &&
            typeof sanitizedRecord.github === "object" &&
            !Array.isArray(sanitizedRecord.github)
              ? (sanitizedRecord.github as Readonly<Record<string, unknown>>)
              : legacySettings.value.github,
        };
        legacyProjectOverrides = {
          projectAgentBrowserAccessOverrides:
            legacySettings.value.projectAgentBrowserAccessOverrides ?? {},
          projectAutoPullOverrides: legacySettings.value.projectAutoPullOverrides ?? {},
          projectScriptOverrides: legacySettings.value.projectScriptOverrides ?? {},
        };
      }
      const legacyFailed =
        legacySettings._tag === "Failure" &&
        !(decoded._tag === "Success" && decoded.value.projectSettingsFolded);
      if (decoded._tag === "Failure" || legacyFailed) {
        const failure = decoded._tag === "Failure" ? decoded : legacySettings;
        // The file may hold choices we can no longer read, so opt-in behaviour stays off.
        settings = {
          ...managed.defaults,
          continueThreadsAfterServerUpdate: false,
          usageHistoryRetentionDays: "unlimited",
          enablePreviewTunnel: false,
          enableAgentBrowserAccess: false,
          enableAgentBrowserUse: false,
          defaultRuntimeMode: "approval-required",
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
          promptSuggestionsEnabled: false,
          observability: { ...managed.defaults.observability, errorReporting: false },
          worktreeCleanup: null,
          storageCleanup: {
            ...managed.defaults.storageCleanup,
            worktreeAfterDays: null,
            worktreeSettledAfterDays: null,
            worktreeOnMerge: false,
            worktreeOnDelete: false,
            worktreeUnchanged: false,
            browserArtifactsAfterDays: null,
            logsAfterDays: null,
            codeModeArtifactsAfterDays: null,
            coldPayloadsAfterDays: null,
            providerSessionsAfterDays: null,
          },
        };
        if (failure._tag === "Failure") {
          parseFailure = Option.some(Cause.squash(failure.cause));
          yield* Effect.logWarning("failed to parse settings.json, using defaults", {
            path: settingsPath,
            issues: Cause.pretty(failure.cause),
            cause: failure.cause,
          });
        }
      } else {
        settings = decoded.value;
        const unreadable =
          legacySanitized !== undefined
            ? unreadableMcpServerNames(unreadableMcpServers(legacySanitized.sanitized))
            : [];
        if (unreadable.length > 0) {
          yield* Effect.logWarning("Left out MCP servers in settings.json that couldn't be read.", {
            path: settingsPath,
            servers: unreadable,
          });
        }
      }
    }

    // A file that failed to decode must stay on disk for the user to repair.
    const settingsFileTrusted = Option.isNone(parseFailure);
    const readProviderHistory = sql<{
      readonly providerName: string;
      readonly providerInstanceId: string | null;
    }>`
      SELECT DISTINCT
        provider_name AS "providerName",
        provider_instance_id AS "providerInstanceId"
      FROM projection_thread_sessions
      WHERE provider_name IN ('cursor', 'opencode')
      UNION
      SELECT DISTINCT
        provider_name AS "providerName",
        provider_instance_id AS "providerInstanceId"
      FROM provider_session_runtime
      WHERE provider_name IN ('cursor', 'opencode')
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            operation: "read-provider-history",
            cause,
          }),
      ),
    );

    const legacyProjectRows =
      settings.projectSettingsFolded || !settingsFileTrusted
        ? []
        : yield* sql<LegacyProjectSettingsRow>`
          SELECT
            project_id AS "projectId",
            default_model_selection_json AS "defaultModelSelection",
            default_thread_env_mode AS "defaultThreadEnvMode",
            auto_pull AS "autoPull",
            scripts_json AS "scripts"
          FROM projection_projects
          WHERE deleted_at IS NULL
        `.pipe(
            NodeSqliteClient.readOnly,
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath,
                  operation: "read-project-settings",
                  cause,
                }),
            ),
          );

    const loaded = migrateProviderDisplayNames(
      normalizeProviderInstances(
        legacyProviders === undefined
          ? settings
          : migrateLegacyProviderSettings(settings, legacyProviders, yield* readProviderHistory),
      ),
    );
    const folded = settingsFileTrusted
      ? foldLegacyProjectSettings(loaded, legacyProjectRows, legacyProjectOverrides)
      : loaded;
    // Remove retired keys only after copying secrets and writing the new file; failures retry on next load.
    const legacySecretsCopied = yield* Effect.forEach(
      settingsFileTrusted
        ? migrateLegacySourceControlSettings(folded, legacySourceControl).secretMoves
        : [],
      (move) =>
        secretStore.get(move.from).pipe(
          Effect.flatMap((secret) =>
            Option.isNone(secret) ? Effect.void : secretStore.set(move.to, secret.value),
          ),
          Effect.as(true),
          Effect.catch(() =>
            Effect.logWarning("failed to copy a source control secret to its new name", {
              secretName: move.to,
            }).pipe(Effect.as(false)),
          ),
        ),
    ).pipe(Effect.map((copied) => copied.every(Boolean)));
    const hasLegacySourceControl =
      settingsFileTrusted &&
      legacySecretsCopied &&
      (legacySourceControl.bitbucket !== undefined || legacySourceControl.github !== undefined);
    const sourceControlMigration = hasLegacySourceControl
      ? migrateLegacySourceControlSettings(folded, legacySourceControl)
      : { settings: folded, secretMoves: [] };
    const migrated = settingsFileTrusted
      ? yield* moveInlineSettingsSecrets(sourceControlMigration.settings)
      : folded;
    // A link whose target is missing is mid-replacement, as in a dotfiles restore; writing
    // would recreate the target's directory and block the restore's rename onto it.
    const danglingLink =
      !configExists &&
      (yield* fs.readLink(settingsPath).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      ));
    const hasLegacySecretMigration = settingsFileTrusted && legacySanitized?.modified === true;
    if (hasLegacySecretMigration && legacySanitized !== undefined) {
      yield* Effect.logWarning(
        "Removed retired legacy secret provider settings and disabled affected integrations.",
        {
          path: settingsPath,
          clearedPaths: legacySanitized.clearedPaths,
          disabledProviders: legacySanitized.disabledProviders,
          disabledMcpServers: legacySanitized.disabledMcpServers,
          disabledTextGenerators: legacySanitized.disabledTextGenerators,
          disabledUsageLimitSources: legacySanitized.disabledUsageLimitSources,
          droppedDeviceHosts: legacySanitized.droppedDeviceHosts,
          retiredSourceControlHosts: legacySanitized.retiredSourceControlHosts,
        },
      );
      yield* FeatureMetrics.count(FeatureMetrics.vaultLegacyReferencesCleared, {
        surface: "settings",
      });
    }
    if (
      !danglingLink &&
      (migrated !== loaded ||
        (settingsFileTrusted && legacyProviders !== undefined) ||
        hasLegacySourceControl ||
        hasLegacySecretMigration)
    ) {
      yield* writeSettingsAtomically(migrated);
      for (const move of sourceControlMigration.secretMoves) {
        yield* secretStore.remove(move.from).pipe(Effect.ignore);
      }
    }
    return { settings: migrated, parseFailure };
  });

  const settingsCache = yield* Cache.makeWith((_key: typeof cacheKey) => loadSettingsFromDisk, {
    capacity: 1,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  });

  const getSettingsFromCache = Cache.get(settingsCache, cacheKey).pipe(
    Effect.map((loaded) => loaded.settings),
  );
  const reloadSettings = Cache.invalidate(settingsCache, cacheKey).pipe(
    Effect.andThen(Cache.get(settingsCache, cacheKey)),
  );

  const materializeSettingsSecrets = Effect.fn("serverSettings.materializeSettingsSecrets")(
    function* (settings: ServerSettings): Effect.fn.Return<ServerSettings, ServerSettingsError> {
      const storedSecrets = new Map<string, string>();
      const pending = new Map<string, SettingsSecret>();
      mapSettingsSecrets(settings, (secret) => {
        if (secret.sensitive && secret.redacted) pending.set(secret.secretName, secret);
        return secret;
      });
      for (const secret of pending.values()) {
        const value = yield* secretStore.get(secret.secretName).pipe(
          Effect.mapError(
            (cause) =>
              new ServerSettingsError({
                settingsPath,
                operation: "read-secret",
                providerInstanceId: secret.providerInstanceId,
                environmentVariable: secret.environmentVariable,
                cause,
              }),
          ),
        );
        storedSecrets.set(
          secret.secretName,
          Option.isSome(value) ? textDecoder.decode(value.value) : "",
        );
      }
      const mcpSecrets = new Map<string, string>();
      for (const secretName of mcpServerSecretNames(settings)) {
        const value = yield* secretStore
          .get(secretName)
          .pipe(
            Effect.mapError(
              (cause) => new ServerSettingsError({ settingsPath, operation: "read-secret", cause }),
            ),
          );
        if (Option.isSome(value)) mcpSecrets.set(secretName, textDecoder.decode(value.value));
      }
      return materializeMcpServerSecrets(
        mapSettingsSecrets(settings, (secret) => ({
          value:
            secret.sensitive && secret.redacted
              ? (storedSecrets.get(secret.secretName) ?? "")
              : secret.value,
          redacted: secret.sensitive && secret.kind === "environment" && secret.redacted,
        })),
        mcpSecrets,
      );
    },
  );

  // Background sweeps read settings every few seconds; reading secret files each time is wasted.
  // Every secret write rewrites the settings file, so a new cached object implies fresh secrets.
  let materialized: { readonly source: ServerSettings; readonly value: ServerSettings } | null =
    null;
  // Odd while a save changes secrets. A read overlapping one may pair the old settings with the
  // new secrets, so it returns the last whole snapshot instead, or waits when there is none.
  let secretWriteGeneration = 0;
  const bumpSecretWriteGeneration = Effect.sync(() => {
    secretWriteGeneration++;
  });
  const getMaterializedSettings: Effect.Effect<ServerSettings, ServerSettingsError> =
    Effect.suspend(() => {
      const generation = secretWriteGeneration;
      return getSettingsFromCache.pipe(
        Effect.flatMap((source) => {
          if (materialized?.source === source) return Effect.succeed(materialized.value);
          return materializeSettingsSecrets(source).pipe(
            Effect.flatMap((settings) => {
              if (generation % 2 === 0 && generation === secretWriteGeneration) {
                materialized = { source, value: toEffective(settings) };
                return Effect.succeed(materialized.value);
              }
              return materialized === null
                ? writeSemaphore.withPermits(1)(getMaterializedSettings)
                : Effect.succeed(materialized.value);
            }),
          );
        }),
      );
    });

  type SecretChange = {
    readonly secretName: string;
    readonly providerInstanceId?: string;
    readonly environmentVariable?: string;
  } & (
    | { readonly kind: "write"; readonly value: Uint8Array }
    // A renamed MCP server or variable: the value moves to the new name.
    | { readonly kind: "copy"; readonly from: string }
    | { readonly kind: "remove"; readonly operation: "remove-secret" | "remove-stale-secret" }
  );

  const persistSettingsSecrets = (current: ServerSettings, next: ServerSettings) =>
    Effect.sync(() => {
      // Only sensitive rows own a stored secret; a plain duplicate must not hide one from cleanup.
      const previous = new Map<string, SettingsSecret>();
      const inlineValues = new Map<string, string>();
      mapSettingsSecrets(current, (secret) => {
        if (!secret.sensitive) return secret;
        previous.set(secret.secretName, secret);
        if (!secret.redacted && secret.value.length > 0) {
          inlineValues.set(secret.secretName, secret.value);
        }
        return secret;
      });
      const changes: SecretChange[] = [];
      const nextSecretNames = new Set<string>();
      const keptSecretNames = new Set<string>();
      const writtenSecretNames = new Set<string>();
      const inlineWrites = new Map<string, SecretChange>();
      const settings = mapSettingsSecrets(next, (secret) => {
        const metadata = {
          secretName: secret.secretName,
          ...(secret.providerInstanceId !== undefined
            ? { providerInstanceId: secret.providerInstanceId }
            : {}),
          ...(secret.environmentVariable !== undefined
            ? { environmentVariable: secret.environmentVariable }
            : {}),
        };
        if (!secret.sensitive) {
          changes.push({ ...metadata, kind: "remove", operation: "remove-secret" });
          return { value: secret.value, redacted: false };
        }
        if (secret.redacted) {
          keptSecretNames.add(secret.secretName);
          nextSecretNames.add(secret.secretName);
          const inlineValue = inlineValues.get(secret.secretName);
          if (inlineValue !== undefined) {
            inlineWrites.set(secret.secretName, {
              ...metadata,
              kind: "write",
              value: textEncoder.encode(inlineValue),
            });
          }
          return { value: "", redacted: true };
        }
        if (secret.value.length === 0) {
          changes.push({ ...metadata, kind: "remove", operation: "remove-secret" });
          return { value: "", redacted: false };
        }
        nextSecretNames.add(secret.secretName);
        writtenSecretNames.add(secret.secretName);
        changes.push({ ...metadata, kind: "write", value: textEncoder.encode(secret.value) });
        return { value: "", redacted: true };
      });
      // A legacy inline value only moves to the store when no row in this save replaces it.
      for (const [secretName, change] of inlineWrites) {
        if (!writtenSecretNames.has(secretName)) changes.push(change);
      }
      for (const secret of previous.values()) {
        if (nextSecretNames.has(secret.secretName)) continue;
        if (changes.some((change) => change.secretName === secret.secretName)) continue;
        changes.push({
          kind: "remove",
          secretName: secret.secretName,
          operation: "remove-stale-secret",
          ...(secret.providerInstanceId !== undefined
            ? { providerInstanceId: secret.providerInstanceId }
            : {}),
          ...(secret.environmentVariable !== undefined
            ? { environmentVariable: secret.environmentVariable }
            : {}),
        });
      }
      // A redacted row still claims its stored secret, so a duplicate row must not remove it.
      const kept = changes.filter(
        (change) => change.kind === "write" || !keptSecretNames.has(change.secretName),
      );
      // MCP server variables keep their own secret names, which follow a rename.
      const mcp = planMcpServerSecrets(current, settings);
      for (const change of mcp.changes) {
        kept.push(
          change.kind === "write"
            ? {
                kind: "write",
                secretName: change.secretName,
                value: textEncoder.encode(change.value),
              }
            : change.kind === "copy"
              ? { kind: "copy", secretName: change.secretName, from: change.from }
              : { kind: "remove", secretName: change.secretName, operation: "remove-secret" },
        );
      }
      return { settings: mcp.settings, changes: kept };
    });

  const rollbackSettingsSecretWrites = (
    writes: ReadonlyArray<{
      readonly secretName: string;
      readonly previousValue: Option.Option<Uint8Array>;
      readonly providerInstanceId?: string;
      readonly environmentVariable?: string;
    }>,
  ) =>
    Effect.forEach(
      writes.toReversed(),
      (write) =>
        (Option.isSome(write.previousValue)
          ? secretStore.set(write.secretName, write.previousValue.value)
          : secretStore.remove(write.secretName)
        ).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("failed to roll back settings secret", {
              providerInstanceId: write.providerInstanceId,
              environmentVariable: write.environmentVariable,
              cause,
            }),
          ),
        ),
      { discard: true },
    );

  const applySettingsSecretChanges = (changes: ReadonlyArray<SecretChange>) => {
    const applied: Array<{
      readonly secretName: string;
      readonly previousValue: Option.Option<Uint8Array>;
      readonly providerInstanceId?: string;
      readonly environmentVariable?: string;
    }> = [];
    const rollback = Effect.suspend(() => rollbackSettingsSecretWrites(applied));
    const readSecret = (change: SecretChange, secretName: string) =>
      secretStore.get(secretName).pipe(
        Effect.mapError(
          (cause) =>
            new ServerSettingsError({
              settingsPath,
              operation: "read-secret",
              providerInstanceId: change.providerInstanceId,
              environmentVariable: change.environmentVariable,
              cause,
            }),
        ),
      );
    const apply = (copied: ReadonlyMap<string, Option.Option<Uint8Array>>) =>
      Effect.forEach(
        changes,
        (change) =>
          Effect.gen(function* () {
            let value: Uint8Array | undefined;
            if (change.kind === "write") value = change.value;
            if (change.kind === "copy") {
              const source = copied.get(change.secretName) ?? Option.none();
              // With nothing to copy, the target is removed: its value belongs to the replaced config.
              if (Option.isSome(source)) value = source.value;
            }
            const previousValue = yield* readSecret(change, change.secretName);
            // A store operation may mutate before reporting an error (for example chmod after rename).
            applied.push({ ...change, previousValue });
            yield* (
              value !== undefined
                ? secretStore.set(change.secretName, value)
                : secretStore.remove(change.secretName)
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new ServerSettingsError({
                    settingsPath,
                    operation:
                      change.kind === "remove"
                        ? change.operation
                        : value === undefined
                          ? "remove-secret"
                          : "write-secret",
                    providerInstanceId: change.providerInstanceId,
                    environmentVariable: change.environmentVariable,
                    cause,
                  }),
              ),
            );
          }),
        { discard: true },
      );
    // Every copy reads its source before anything is written or removed, so a
    // rename that swaps two names, or drops the old one, still moves both values.
    return Effect.forEach(
      changes.filter((change) => change.kind === "copy"),
      (change) =>
        readSecret(change, change.from).pipe(
          Effect.map((source) => [change.secretName, source] as const),
        ),
    ).pipe(
      Effect.flatMap((sources) => apply(new Map(sources))),
      Effect.tapError(() => rollback),
      Effect.as(rollback),
    );
  };

  const updateAndPersistSettings = Effect.fn("ServerSettings.updateAndPersistSettings")(function* (
    patchFor:
      | ServerSettingsPatch
      | ((current: ServerSettings) => {
          readonly apply: ServerSettingsPatch;
          readonly vet: ServerSettingsPatch;
        } | null),
    update: (
      current: ServerSettings,
      patch: ServerSettingsPatch,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>,
    options?: ServerSettingsWriteOptions,
    mutation?: ProviderInstanceMutation,
  ) {
    let committedHookDone: Deferred.Deferred<void> | null = null;
    const resolved = yield* writeSemaphore
      .withPermits(1)(
        Effect.gen(function* () {
          const { settings: current, parseFailure } = yield* reloadSettings;
          if (Option.isSome(parseFailure)) {
            return yield* new ServerSettingsError({
              settingsPath,
              operation: "read-file",
              cause: parseFailure.value,
            });
          }
          const patches =
            typeof patchFor === "function"
              ? patchFor(current)
              : {
                  apply: patchFor,
                  vet: patchAsStoredForVetting(patchFor, current, managed.applyLocks(current)),
                };
          // Nothing to change: skip the file write and the change broadcast.
          if (patches === null) {
            return yield* getMaterializedSettings;
          }
          const { apply: patch, vet: vetPatch } = patches;
          const updated = withoutRedirectedSecrets(
            current,
            withEchoedObservabilityUrls(current, yield* update(current, patch)),
          );
          // Vet before secrets: a variable the policy hides from clients is not one they removed.
          const vetted = managed.vetWrite(
            current,
            yield* normalizeServerSettings(updated),
            vetPatch,
          );
          if (vetted._tag === "Locked") {
            return yield* new ServerSettingsError({
              settingsPath,
              operation: "write-managed-setting",
              managedSetting: vetted.path,
              managedBy: managedPolicy?.organization,
            });
          }
          const vettedProviders = managedProviders.vetWrite(current, vetted.settings);
          if (vettedProviders._tag === "Locked") {
            return yield* new ServerSettingsError({
              settingsPath,
              operation: "write-managed-setting",
              managedSetting: vettedProviders.path,
              managedBy: managedPolicy?.organization,
            });
          }
          if (vettedProviders._tag === "Disallowed") {
            return yield* new ServerSettingsError({
              settingsPath,
              operation: "use-disallowed-provider",
              providerInstanceId: vettedProviders.instanceId,
              providerLabel: vettedProviders.label,
              managedBy: managedPolicy?.organization,
            });
          }
          // After vetting, which can keep stored variables a policy hides from clients.
          const persisted = yield* persistSettingsSecrets(current, vettedProviders.settings);
          const next = yield* normalizeServerSettings(persisted.settings);
          return yield* Effect.uninterruptibleMask(() =>
            Effect.gen(function* () {
              yield* bumpSecretWriteGeneration;
              const rollbackSecretChanges = yield* applySettingsSecretChanges(persisted.changes);
              const materializedExit = yield* Effect.exit(materializeSettingsSecrets(next));
              if (Exit.isFailure(materializedExit)) {
                yield* rollbackSecretChanges;
                return yield* Effect.failCause(materializedExit.cause);
              }
              const writeExit = yield* Effect.exit(writeSettingsAtomically(next, vetPatch));
              if (Exit.isFailure(writeExit)) {
                yield* rollbackSecretChanges;
                return yield* Effect.failCause(writeExit.cause);
              }
              yield* Cache.set(settingsCache, cacheKey, {
                settings: next,
                parseFailure: Option.none(),
              });
              materialized = { source: next, value: toEffective(materializedExit.value) };
              yield* emitChange(materialized.value);
              const { keys, effectiveOrigin } = computeChangedTopLevelKeys(
                current,
                next,
                patch,
                options?.origin ?? "user",
                mutation,
              );
              committedHookDone = yield* hookDispatcher.enqueue({
                before: current,
                after: next,
                materializedAfter: materializedExit.value,
                effectiveAfter: materialized.value,
                patch,
                origin: effectiveOrigin,
                changedTopLevelKeys: keys,
              });
              return materialized.value;
            }).pipe(Effect.ensuring(bumpSecretWriteGeneration)),
          );
        }),
      )
      .pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            committedHookDone !== null
              ? hookDispatcher.drainAndAwait(committedHookDone)
              : Effect.void,
          ),
        ),
      );
    return resolved;
  });

  const withSettingsSnapshot: ServerSettingsService["Service"]["withSettingsSnapshot"] = (use) =>
    writeSemaphore.withPermits(1)(getMaterializedSettings.pipe(Effect.flatMap(use)));

  // What the settings path resolves to, as of the last reload a change triggered.
  const settingsFileIdentity = fs.stat(settingsPath).pipe(
    Effect.map(
      (info) =>
        `${info.dev}:${Option.getOrUndefined(info.ino)}:${Option.getOrUndefined(info.mtime)?.getTime()}:${info.size}`,
    ),
    Effect.orElseSucceed(() => "missing"),
  );
  const revalidatedIdentity = yield* SubscriptionRef.make("");
  // Changes carry secrets read under the lock, so a late consumer can't pair them with a later save.
  const revalidateAndEmit = writeSemaphore.withPermits(1)(
    Effect.gen(function* () {
      yield* SubscriptionRef.set(revalidatedIdentity, yield* settingsFileIdentity);
      const { settings } = yield* reloadSettings;
      const value = yield* getMaterializedSettings.pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to materialize settings secrets", {
            operation: error.operation,
            providerInstanceId: error.providerInstanceId,
            environmentVariable: error.environmentVariable,
            cause: error.cause,
          }).pipe(Effect.as(toEffective(settings))),
        ),
      );
      yield* emitChange(value);
    }),
  );

  // `ready` completes once the watch is registered, or once it fails to be.
  const watchFileChanges = (filePath: string, ready: Deferred.Deferred<void>) => {
    const directory = pathService.dirname(filePath);
    const fileName = pathService.basename(filePath);
    const resolvedFilePath = pathService.resolve(filePath);
    const markReady = () => Deferred.doneUnsafe(ready, Exit.void);
    return fs.watch(directory, { onReady: markReady }).pipe(
      Stream.filter(
        (event) =>
          event.path === fileName ||
          event.path === filePath ||
          pathService.resolve(directory, event.path) === resolvedFilePath,
      ),
      Stream.as(undefined),
      Stream.ensuring(Effect.sync(markReady)),
    );
  };

  // A directory watch follows the directory's inode, so when the target's
  // directory is renamed away and another takes its path, watch the new one.
  const watchLinkTargetChanges = (linkTargetPath: string, ready: Deferred.Deferred<void>) =>
    watchDirectoryReplacements(
      (parentReady) => watchFileChanges(pathService.dirname(linkTargetPath), parentReady),
      Stream.unwrap(
        Effect.gen(function* () {
          const registered = yield* Deferred.make<void>();
          return Stream.merge(
            watchFileChanges(linkTargetPath, registered).pipe(Stream.ignoreCause({ log: true })),
            // Startup reloads once ready. Later watches trigger their own reload.
            Stream.fromEffect(
              Deferred.await(registered).pipe(Effect.andThen(Deferred.succeed(ready, undefined))),
            ).pipe(
              Stream.filter((completedStartup) => !completedStartup),
              Stream.as(undefined),
            ),
          );
        }),
      ),
    );

  const startWatcher = Effect.gen(function* () {
    const settingsDir = pathService.dirname(settingsPath);

    yield* fs.makeDirectory(settingsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            operation: "prepare-directory",
            cause,
          }),
      ),
    );

    const revalidateAndEmitSafely = revalidateAndEmit.pipe(Effect.ignoreCause({ log: true }));

    // Watch symlink targets' directories for rewrites; re-resolve link changes to follow repointing.
    const watchLinkTarget = Effect.gen(function* () {
      const linkTargetPath = yield* resolveSymlinkTarget(settingsPath).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      );
      if (linkTargetPath === pathService.resolve(settingsPath)) {
        return Option.none<string>();
      }
      yield* fs
        .makeDirectory(pathService.dirname(linkTargetPath), { recursive: true })
        .pipe(Effect.ignore({ log: true }));
      return Option.some(linkTargetPath);
    }).pipe(Effect.orElseSucceed(() => Option.none<string>()));

    yield* SubscriptionRef.set(revalidatedIdentity, yield* settingsFileIdentity);
    const linkTargetReady = yield* Deferred.make<void>();
    const watches = Stream.unwrap(
      Effect.gen(function* () {
        const settingsReady = yield* Deferred.make<void>();
        const [settingsEvents, resolveEvents] = yield* watchFileChanges(
          settingsPath,
          settingsReady,
        ).pipe(
          Stream.ignoreCause({ log: true }),
          Stream.broadcastN({ n: 2, capacity: 1, strategy: "sliding" }),
        );
        // Buffer settings path changes while resolving the first target.
        const linkTargetEvents = Stream.fromEffect(
          Deferred.await(settingsReady).pipe(Effect.andThen(watchLinkTarget)),
        ).pipe(
          Stream.concat(resolveEvents.pipe(Stream.mapEffect(() => watchLinkTarget))),
          Stream.changes,
          Stream.switchMap(
            Option.match({
              onNone: () =>
                Stream.fromEffect(Deferred.succeed(linkTargetReady, undefined)).pipe(Stream.drain),
              onSome: (linkTargetPath) => watchLinkTargetChanges(linkTargetPath, linkTargetReady),
            }),
          ),
        );
        return Stream.merge(settingsEvents, linkTargetEvents);
      }),
    );
    yield* Stream.make(false).pipe(
      Stream.concat(
        pollUnreportedChanges(settingsFileIdentity, revalidatedIdentity).pipe(Stream.as(true)),
      ),
      // A change no watch reported means one missed its start or sits on a replaced
      // directory: reload, and register them all again.
      Stream.switchMap((unreported) =>
        unreported ? Stream.make(undefined).pipe(Stream.concat(watches)) : watches,
      ),
      // Saves emit multiple events; fs.watch may fire before content is flushed.
      Stream.debounce(Duration.millis(100)),
      Stream.runForEach(() => revalidateAndEmitSafely),
      Effect.ignoreCause({ log: true }),
      Effect.ensuring(Deferred.succeed(linkTargetReady, undefined)),
      Effect.forkIn(watcherScope),
    );
    // Edits made once `start` returns must reach a registered watch.
    yield* Deferred.await(linkTargetReady);
  });

  const start = Effect.gen(function* () {
    const shouldStart = yield* Ref.modify(startedRef, (started) => [!started, true]);
    if (!shouldStart) {
      return yield* Deferred.await(startedDeferred);
    }

    const startup = Effect.gen(function* () {
      yield* startWatcher;
      yield* reloadSettings;
      yield* cleanupLegacyBitwardenCliDir(secretsDir).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
        Effect.ignore,
      );
    });

    const startupExit = yield* Effect.exit(startup);
    if (startupExit._tag === "Failure") {
      yield* Deferred.failCause(startedDeferred, startupExit.cause).pipe(Effect.orDie);
      return yield* Effect.failCause(startupExit.cause);
    }

    yield* Deferred.succeed(startedDeferred, undefined).pipe(Effect.orDie);
  });

  return {
    managedPolicy,
    start,
    ready: Deferred.await(startedDeferred),
    getSettings: getMaterializedSettings,
    updateSettings: (patch, options) =>
      updateAndPersistSettings(
        patch,
        (current) => Effect.succeed(applyServerSettingsPatch(current, patch)),
        options,
      ),
    updateProjectSettingsOverride: (projectId, changes, options) =>
      updateAndPersistSettings(
        (current) => projectOverridePatches(current, projectId, changes),
        (current, patch) => Effect.succeed(applyServerSettingsPatch(current, patch)),
        options,
      ),
    updateProviderInstance: (mutation, patch = {}, options) =>
      updateAndPersistSettings(
        patch,
        (current) =>
          Effect.gen(function* () {
            yield* ensureProviderInstanceMutationAllowed(current, mutation, settingsPath);
            const patched = applyServerSettingsPatch(current, patch);
            return applyProviderInstanceMutation(patched, mutation);
          }),
        options,
        mutation,
      ),
    mutateProviderPool: Effect.fn("ServerSettingsService.mutateProviderPool")(
      function* (mutation, providers, options) {
        let computedPoolId: ProviderPoolMutationResult["poolId"] | null = null;
        const after = yield* updateAndPersistSettings(
          (current) => {
            const mutated = applyProviderPoolMutation({
              providerPools: current.providerPools,
              mutation,
              providers,
            });
            computedPoolId = mutated.poolId;
            const poolPatch: Record<string, ProviderPoolMutationResult["pool"]> = {
              [mutated.poolId]: mutated.pool,
            };
            return {
              apply: { providerPools: poolPatch },
              vet: { providerPools: poolPatch },
              persist: { providerPools: poolPatch },
            };
          },
          (current) => {
            const mutated = applyProviderPoolMutation({
              providerPools: current.providerPools,
              mutation,
              providers,
            });
            computedPoolId = mutated.poolId;
            return Effect.succeed({
              ...current,
              providerPools: mutated.providerPools,
            });
          },
          options,
        );
        const poolId = computedPoolId!;
        return {
          poolId,
          pool: after.providerPools[poolId] ?? null,
          providerPools: after.providerPools,
        };
      },
    ),
    updateProjectMcpServer: (projectId, name, server, options) =>
      updateAndPersistSettings(
        (current) =>
          projectOverridePatches(current, projectId, {
            mcpServers: projectMcpServersWith(current, projectId, name, server),
          }),
        (current, patch) => Effect.succeed(applyServerSettingsPatch(current, patch)),
        options,
      ),
    withSettingsSnapshot,
    registerMutationHook,
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
    get subscribeChanges() {
      return PubSub.subscribe(changesPubSub).pipe(
        Effect.map((subscription) => Stream.fromSubscription(subscription)),
      );
    },
  } satisfies ServerSettingsService["Service"];
});

export const layer = Layer.effect(ServerSettingsService, make);
