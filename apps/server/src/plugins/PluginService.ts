import {
  type McpServerConfig,
  PluginError,
  type PluginFile,
  PluginId,
  type PluginInspection,
  type PluginList,
  type PluginNativeEntry,
  type PluginNativeProvider,
  type PluginSource,
  PluginStagingId,
  type PluginSummary,
  type PluginSurfaceName,
  type PluginSurfaces,
  type PluginSyncedFrom,
  type PluginUpdateChanges,
  type PluginUserConfigInput,
  type PluginUserConfigValue,
  PROFILE_SYNC_MAX_PLUGIN_BUNDLE_BYTES,
  type ResolvedMcpServer,
  type SecretReference,
  pluginIdFromName,
} from "@onicode/contracts";
import type { SessionPlugin } from "@onicode/provider-core/server/mcpSession";
import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@onicode/shared/HostProcess";
import { graphemeFloor } from "@onicode/shared/String";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import {
  resolveEnvironmentReferencesKeepUnset,
  withLoginShellMemo,
} from "../mcp/mcpEnvironmentReferences.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as Plugins from "../persistence/Plugins.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  InstructionRuleSource,
  PluginMcpOAuthTarget,
  PluginSkillTarget,
} from "./PluginContributions.ts";
import {
  claudeMarketplaceManifest,
  discoverNativePlugins,
  type NativePlugin,
} from "./NativePlugins.ts";
import { fetchPluginRepository } from "./PluginFetch.ts";
import { analyzePlugin, pluginRelativePath, type PluginAnalysis } from "./PluginManifest.ts";
import {
  EMPTY_PLUGIN_TOOLS,
  mapPluginMcpServers,
  type PluginToolsSnapshot,
  type PluginVariables,
} from "./PluginMcpServers.ts";
import {
  canonicalPluginManifestHash,
  copyPluginTree,
  diffPluginTrees,
  validatePluginTreePaths,
  type PluginTreeFile,
} from "./PluginTree.ts";
import { ANTIGRAVITY_PLUGIN_MARKER, inspectPluginBinCompatibility } from "./PluginViews.ts";
import { sha256HexBytes } from "../skills/skillTree.ts";

/** A fetched copy waits this long for the user's approval. */
export const PLUGIN_STAGING_TTL_MS = 60 * 60 * 1000;
/** Files listed in an inspection; the count and size cover them all. */
const MAX_LISTED_FILES = 500;
const MAX_RULES_CHARS = 64 * 1024;
const GIT_COMMIT_SHA40 = /^[0-9a-f]{40}$/i;

const isLocalOnlyPluginConfigField = (type: string): boolean =>
  type === "directory" || type === "file";

/** Redacts `secret` references from plugin `userConfig` for clients without `pluginSecretReferences`. */
export function redactPluginSummaryForClient(
  summary: PluginSummary,
  supportsSecretReferences: boolean,
): PluginSummary {
  if (supportsSecretReferences) return summary;
  let changed = false;
  const userConfig: Record<string, PluginUserConfigValue> = {};
  for (const [key, value] of Object.entries(summary.userConfig)) {
    if (typeof value === "object" && value.secret !== undefined) {
      userConfig[key] = { stored: value.stored };
      changed = true;
    } else {
      userConfig[key] = value;
    }
  }
  return changed ? { ...summary, userConfig } : summary;
}

export function redactPluginListForClient(
  list: PluginList,
  supportsSecretReferences: boolean,
): PluginList {
  if (supportsSecretReferences) return list;
  return {
    ...list,
    plugins: list.plugins.map((summary) => redactPluginSummaryForClient(summary, false)),
  };
}

/** Strips secret references pointing to removed secret providers from a persisted plugin record. */
function withoutRemovedPluginSecretProviderReferences(
  record: Plugins.PluginRecord,
  activeProviderIds: ReadonlySet<string>,
): Plugins.PluginRecord {
  if (record.secretReferences === undefined) return record;
  let changed = false;
  const kept: Record<string, SecretReference> = {};
  for (const [key, ref] of Object.entries(record.secretReferences)) {
    if (activeProviderIds.has(ref.provider)) {
      kept[key] = ref;
    } else {
      changed = true;
    }
  }
  if (!changed) return record;
  const { secretReferences: _dropped, ...rest } = record;
  return Object.keys(kept).length === 0 ? rest : { ...rest, secretReferences: kept };
}

export interface ExportedSyncedPluginFile {
  readonly path: string;
  readonly executable: boolean;
  readonly sha256: string;
  readonly size: number;
  readonly bytes: Uint8Array;
}

export type ExportSyncablePluginResult =
  | { readonly status: "local_only"; readonly id: PluginId }
  | { readonly status: "invalid_git_commit"; readonly id: PluginId; readonly detail: string }
  | {
      readonly status: "too_large";
      readonly id: PluginId;
      readonly bytes: number;
      readonly cap: number;
    }
  | {
      readonly status: "ok";
      readonly kind: "git" | "bundle";
      readonly id: PluginId;
      readonly name: string;
      readonly contentHash: string;
      readonly totalBytes: number;
      readonly git?: {
        readonly url: string;
        readonly commit: string;
        readonly subdir?: string;
      };
      readonly files: ReadonlyArray<ExportedSyncedPluginFile>;
      /** Non-sensitive portable config (excludes `directory` and `file` Class C local-only fields). */
      readonly shareableConfig: Readonly<Record<string, string | number | boolean>>;
      readonly secretReferences: Readonly<Record<string, SecretReference>>;
      readonly localOnlyConfigKeys: ReadonlyArray<string>;
    };

export interface ApplyApprovedSyncedPluginInput {
  readonly id: PluginId;
  readonly kind: "git" | "bundle";
  readonly expectedContentHash: string;
  readonly syncedFrom: PluginSyncedFrom;
  readonly git?: {
    readonly url: string;
    readonly commit: string;
    readonly subdir?: string;
  };
  readonly manifest: ReadonlyArray<{
    readonly path: string;
    readonly executable: boolean;
    readonly sha256: string;
    readonly size: number;
  }>;
  readonly readBlob: (sha256: string) => Effect.Effect<Uint8Array, PluginError>;
  readonly shareableConfig?: Readonly<Record<string, string | number | boolean>>;
  readonly secretReferences?: Readonly<Record<string, SecretReference>>;
  readonly maxBundleBytes?: number;
  readonly resolveShadowedNative?: "use_shared" | "keep_local";
}

export type ApplyApprovedSyncedPluginResult =
  | { readonly status: "installed"; readonly summary: PluginSummary }
  | { readonly status: "deduped"; readonly summary: PluginSummary }
  | {
      readonly status: "too_large";
      readonly id: PluginId;
      readonly bytes: number;
      readonly cap: number;
    }
  | {
      readonly status: "shadowed_native";
      readonly id: PluginId;
      readonly nativeKey: string;
      readonly existingHash: string | null;
    };

export interface RemoveSyncedPluginResult {
  readonly removed: boolean;
  readonly reason?: "not_found" | "not_sync_owned";
}

interface PluginDirectories {
  readonly root: string;
  readonly installed: string;
  readonly views: string;
  readonly data: string;
  readonly staging: string;
  /** Synced plugin staging outside `installed/` and `views/` until approval completes. */
  readonly profileStaging: string;
  /** Onicode's Antigravity profiles, which hold copies of plugins. */
  readonly antigravityProfiles: string;
}

const pluginDirectories = (stateDir: string, path: Path.Path): PluginDirectories => {
  const root = path.join(stateDir, "plugins");
  return {
    root,
    installed: path.join(root, "installed"),
    views: path.join(root, "views"),
    data: path.join(root, "data"),
    staging: path.join(root, "staging"),
    profileStaging: path.join(stateDir, "profile-staging", "plugins"),
    antigravityProfiles: path.join(stateDir, "providers", "antigravity"),
  };
};

type ConfigLiteral = string | number | boolean;

interface Staged {
  readonly stagingId: PluginStagingId;
  readonly dir: string;
  readonly tree: string;
  readonly files: ReadonlyArray<PluginTreeFile>;
  readonly contentHash: string;
  readonly totalBytes: number;
  readonly analysis: PluginAnalysis;
  readonly id: PluginId;
  readonly source: PluginSource;
  readonly commit: string | undefined;
  readonly createdAt: number;
}

export class PluginService extends Context.Service<
  PluginService,
  {
    readonly list: Effect.Effect<PluginList>;
    readonly get: (id: PluginId) => Effect.Effect<PluginSummary, PluginError>;
    readonly changes: Stream.Stream<PluginList>;
    /** Bumped on every change `changes` reports. */
    readonly revision: Effect.Effect<number>;
    /** Fetches a plugin into staging and says what it would install, without installing it. */
    readonly inspect: (source: PluginSource) => Effect.Effect<PluginInspection, PluginError>;
    readonly install: (input: {
      readonly stagingId: PluginStagingId;
      readonly userConfig: Readonly<Record<string, PluginUserConfigInput>>;
    }) => Effect.Effect<PluginSummary, PluginError>;
    /** Fetches the plugin's source again; the inspection's `update` says what would change. */
    readonly checkUpdate: (id: PluginId) => Effect.Effect<PluginInspection, PluginError>;
    readonly applyUpdate: (input: {
      readonly id: PluginId;
      readonly stagingId: PluginStagingId;
    }) => Effect.Effect<PluginSummary, PluginError>;
    readonly setEnabled: (input: {
      readonly id: PluginId;
      readonly enabled: boolean;
    }) => Effect.Effect<PluginSummary, PluginError>;
    readonly setConfig: (input: {
      readonly id: PluginId;
      readonly userConfig: Readonly<Record<string, PluginUserConfigInput>>;
    }) => Effect.Effect<PluginSummary, PluginError>;
    /** Removes the plugin, its copies, its data and its stored settings. */
    readonly uninstall: (id: PluginId) => Effect.Effect<void, PluginError>;
    /**
     * Drops a review: `declined` (the default) or `expired` counts it closed without installing;
     * `abandoned` is a review nobody answered because the call failed first, and counts nothing.
     */
    readonly discardStaging: (
      stagingId: PluginStagingId,
      outcome?: "declined" | "expired" | "abandoned",
    ) => Effect.Effect<void>;
    /** Looks for provider installs again and imports the new ones. */
    readonly rescanNative: Effect.Effect<PluginList, PluginError>;
    /** Imports one provider install, including one the user removed here before. */
    readonly importNative: (
      nativeId: string,
      provider?: PluginNativeProvider,
    ) => Effect.Effect<PluginSummary, PluginError>;
    /** Toggles whether a native-imported plugin is shared with synced machines. */
    readonly setShareWithMachines: (input: {
      readonly id: PluginId;
      readonly share: boolean;
    }) => Effect.Effect<PluginSummary, PluginError>;
    /** Removes `userConfig` secret references targeting deleted secret providers. */
    readonly clearRemovedSecretProviderReferences: (
      activeProviderIds: ReadonlySet<string>,
    ) => Effect.Effect<number, PluginError>;
    /** Exports one installed plugin for Profile Sync (`git` 40-hex commit or `<= 25 MiB` bundle). */
    readonly exportSyncablePlugin: (
      id: PluginId,
      options?: { readonly maxBundleBytes?: number },
    ) => Effect.Effect<ExportSyncablePluginResult, PluginError>;
    /** Materializes an approved synced plugin (never writes to `installed/`/`views/` before approval). */
    readonly applyApprovedSyncedPlugin: (
      input: ApplyApprovedSyncedPluginInput,
    ) => Effect.Effect<ApplyApprovedSyncedPluginResult, PluginError>;
    /** Removes a plugin on synced tombstone only when `syncOwned === true`. */
    readonly removeSyncedPlugin: (
      id: PluginId,
    ) => Effect.Effect<RemoveSyncedPluginResult, PluginError>;
    readonly sessionTools: Effect.Effect<PluginToolsSnapshot>;
    /** Rule text of enabled plugins, for the instructions block. */
    readonly rules: Effect.Effect<
      ReadonlyArray<{ readonly origin: string; readonly text: string }>
    >;
  }
>()("onicode/plugins/PluginService") {}

const storage = (detail: string) => (cause: unknown) =>
  new PluginError({ reason: "storage", detail: `${detail}: ${String(cause)}`.slice(0, 2_000) });

type PluginAttributes = FeatureMetrics.FeatureAttributes<
  typeof FeatureMetrics.pluginActions.attributes
>;

const failureStage = (reason: PluginError["reason"]): PluginAttributes["stage"] => {
  switch (reason) {
    case "invalid_source":
    case "fetch_failed":
    case "too_large":
    case "unsafe_symlink":
      return "fetch";
    case "no_manifest":
    case "invalid_manifest":
      return "manifest";
    case "invalid_config":
      return "config";
    case "staging_expired":
      return "staging";
    case "storage":
      return "write";
    default:
      return undefined;
  }
};

const sourceAttributes = (source: PluginSource): PluginAttributes =>
  source.type === "native" ? { source: "native", agent: source.provider } : { source: source.type };

/**
 * Counts the operation by outcome and the stage it failed at. Storage failures are bugs, not
 * refusals, so they also go to Sentry, grouped by the action.
 */
const measured =
  <Args extends ReadonlyArray<unknown>, Result = unknown>(
    action: NonNullable<PluginAttributes["action"]>,
    options: {
      readonly args?: (...args: Args) => PluginAttributes;
      readonly result?: (result: Result) => PluginAttributes;
    } = {},
  ) =>
  <A extends Result, R>(effect: Effect.Effect<A, PluginError, R>, ...args: Args) => {
    const attributes = { action, ...options.args?.(...args) };
    return effect.pipe(
      Effect.tap((result) =>
        FeatureMetrics.count(FeatureMetrics.pluginActions, {
          ...attributes,
          ...options.result?.(result),
          outcome: "ok",
        }),
      ),
      Effect.tapError((error) =>
        Effect.andThen(
          error.reason === "storage"
            ? Effect.logError(`PluginError: plugin ${attributes.action} failed`, { error })
            : Effect.void,
          FeatureMetrics.count(FeatureMetrics.pluginActions, {
            ...attributes,
            outcome: "failed",
            stage: failureStage(error.reason),
            errorCode: error.reason,
          }),
        ),
      ),
    );
  };

const summarySource = (summary: { readonly source: PluginSource }) =>
  sourceAttributes(summary.source);

/** A setting's saved value; own keys only, so a setting named `toString` reads as unset. */
const configValue = (config: Plugins.PluginRecord["config"], key: string) =>
  Object.hasOwn(config, key) ? config[key] : undefined;

const secretName = (id: string, key: string) =>
  `plugin-${id}-config-${Buffer.from(key, "utf8").toString("hex")}`;

const surfaceChanges = (before: PluginSurfaces, after: PluginSurfaces) =>
  (Object.keys(after) as Array<PluginSurfaceName>).filter(
    (name) => JSON.stringify(before[name]) !== JSON.stringify(after[name]),
  );

const manifestText = (manifest: Readonly<Record<string, unknown>>) =>
  `${JSON.stringify(manifest, null, 2)}\n`;

const providerLabel = (provider: NativePlugin["provider"]) =>
  ({ claude: "Claude Code", antigravity: "Antigravity", codex: "Codex", cursor: "Cursor" })[
    provider
  ];

const toIso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const FileList = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      path: Schema.String,
      size: Schema.Number,
      executable: Schema.Boolean,
      sha256: Schema.String,
    }),
  ),
);
const decodeFileList = Schema.decodeEffect(FileList);
const encodeFileList = Schema.encodeEffect(FileList);

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const repository = yield* Plugins.PluginRepository;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const skillTarget = yield* Effect.serviceOption(PluginSkillTarget);
  const oauthTarget = yield* Effect.serviceOption(PluginMcpOAuthTarget);
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const git = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
  const initialSecretResolver = yield* Effect.serviceOption(SecretResolver.SecretResolver);
  const dirs = pluginDirectories(config.stateDir, path);
  const writes = yield* Semaphore.make(1);
  const withPlatform = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  const staged = yield* Ref.make(new Map<string, Staged>());

  const installedDir = (record: Pick<Plugins.PluginRecord, "id" | "contentHash">) =>
    path.join(dirs.installed, record.id, record.contentHash);
  const fileManifestPath = (record: Pick<Plugins.PluginRecord, "id" | "contentHash">) =>
    path.join(dirs.installed, record.id, `${record.contentHash}.json`);
  const dataDir = (id: string) => path.join(dirs.data, id);

  for (const dir of [dirs.installed, dirs.views, dirs.data, dirs.staging]) {
    yield* fs.makeDirectory(dir, { recursive: true });
  }
  // A staging folder never outlives the server that fetched it.
  for (const name of yield* fs.readDirectory(dirs.staging)) {
    yield* fs.remove(path.join(dirs.staging, name), { recursive: true, force: true });
  }

  const loaded = yield* repository.list().pipe(Effect.mapError(storage("read plugins")));
  const records = yield* SubscriptionRef.make<ReadonlyArray<Plugins.PluginRecord>>(loaded);
  /** Provider installs from the last scan, and what became of each; undefined before one. */
  const discovered = yield* Ref.make<ReadonlyArray<NativePlugin> | undefined>(undefined);
  const nativeEntries = yield* Ref.make<ReadonlyArray<PluginNativeEntry>>([]);
  /** Bumped on every change clients see. */
  const revision = yield* SubscriptionRef.make(0);
  const bump = SubscriptionRef.update(revision, (value) => value + 1);
  const nativeKey = (plugin: Pick<NativePlugin, "provider" | "nativeId">) =>
    `${plugin.provider}:${plugin.nativeId}`;
  const recordOfNative = (
    all: ReadonlyArray<Plugins.PluginRecord>,
    plugin: Pick<NativePlugin, "provider" | "nativeId">,
  ) =>
    all.find(
      (record) =>
        record.source.type === "native" &&
        record.source.provider === plugin.provider &&
        record.source.nativeId === plugin.nativeId,
    );

  /** The installed plugin a provider install would land on: ids follow names. */
  const sameNamed = (
    all: ReadonlyArray<Plugins.PluginRecord>,
    plugin: Pick<NativePlugin, "name">,
  ) => {
    const id = pluginIdFromName(plugin.name);
    return all.find((record) => record.id === id);
  };

  /** An older version's copy and the provider copies built from it; sessions reopen on the new one. */
  const removeCopy = Effect.fn("PluginService.removeCopy")(
    function* (record: Pick<Plugins.PluginRecord, "id" | "contentHash">) {
      yield* fs.remove(installedDir(record), { recursive: true, force: true });
      yield* fs.remove(fileManifestPath(record), { force: true });
      const prefix = `${record.contentHash.slice(0, 16)}-`;
      for (const driver of yield* fs.readDirectory(dirs.views)) {
        const views = path.join(dirs.views, driver, record.id);
        if (!(yield* fs.exists(views))) continue;
        for (const key of yield* fs.readDirectory(views)) {
          if (key.startsWith(prefix)) {
            yield* fs.remove(path.join(views, key), { recursive: true, force: true });
          }
        }
      }
    },
    (effect, record) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not remove a plugin's older copy.", { id: record.id, cause }),
        ),
      ),
  );

  // Copies of older versions and of removed plugins, left by an update or a crash.
  const collectGarbage = Effect.gen(function* () {
    const current = new Map(loaded.map((record) => [record.id as string, record]));
    for (const id of yield* fs.readDirectory(dirs.installed)) {
      const record = current.get(id);
      if (record === undefined) {
        yield* fs.remove(path.join(dirs.installed, id), { recursive: true, force: true });
        continue;
      }
      for (const entry of yield* fs.readDirectory(path.join(dirs.installed, id))) {
        if (entry !== record.contentHash && entry !== `${record.contentHash}.json`) {
          yield* fs.remove(path.join(dirs.installed, id, entry), { recursive: true, force: true });
        }
      }
    }
    for (const driver of yield* fs.readDirectory(dirs.views)) {
      for (const id of yield* fs.readDirectory(path.join(dirs.views, driver))) {
        const record = current.get(id);
        const prefix = record?.contentHash.slice(0, 16);
        if (prefix === undefined) {
          yield* fs.remove(path.join(dirs.views, driver, id), { recursive: true, force: true });
          continue;
        }
        for (const key of yield* fs.readDirectory(path.join(dirs.views, driver, id))) {
          if (!key.startsWith(`${prefix}-`)) {
            yield* fs.remove(path.join(dirs.views, driver, id, key), {
              recursive: true,
              force: true,
            });
          }
        }
      }
    }
    for (const id of yield* fs.readDirectory(dirs.data)) {
      if (!current.has(id)) {
        yield* fs.remove(path.join(dirs.data, id), { recursive: true, force: true });
      }
    }
  });
  yield* collectGarbage.pipe(
    Effect.catch((cause) => Effect.logWarning("Could not clean up old plugin copies.", { cause })),
  );

  const readSecret = (id: string, key: string) =>
    secrets.get(secretName(id, key)).pipe(
      Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes))),
      Effect.orElseSucceed(() => Option.none<string>()),
    );

  const secretReferenceOf = (
    refs: Plugins.PluginRecord["secretReferences"],
    key: string,
  ): SecretReference | undefined =>
    refs !== undefined && Object.hasOwn(refs, key) ? refs[key] : undefined;

  const resolveSecretRef = Effect.fnUntraced(function* (reference: SecretReference) {
    const resolver = Option.isSome(initialSecretResolver)
      ? initialSecretResolver
      : yield* Effect.serviceOption(SecretResolver.SecretResolver);
    if (Option.isNone(resolver)) return Option.none<string>();
    const [resolved] = yield* resolver.value
      .read([reference])
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string | undefined> => []));
    return resolved !== undefined && resolved.length > 0
      ? Option.some(resolved)
      : Option.none<string>();
  });

  const materializedConfig = Effect.fnUntraced(function* (record: Plugins.PluginRecord) {
    const values: Record<string, string> = {};
    for (const field of record.userConfigFields) {
      const plain = configValue(record.config, field.key);
      if (plain !== undefined) values[field.key] = String(plain);
      else {
        const ref = secretReferenceOf(record.secretReferences, field.key);
        if (ref !== undefined) {
          const resolved = yield* resolveSecretRef(ref);
          if (Option.isSome(resolved)) values[field.key] = resolved.value;
        } else if (record.storedSecrets.includes(field.key)) {
          const secret = yield* readSecret(record.id, field.key);
          if (Option.isSome(secret)) values[field.key] = secret.value;
        } else if (field.default !== undefined) values[field.key] = String(field.default);
      }
    }
    return values;
  });

  const variables = (
    record: Plugins.PluginRecord,
    values: Readonly<Record<string, string>>,
  ): PluginVariables => ({
    root: installedDir(record),
    data: dataDir(record.id),
    config: values,
    sensitiveKeys: new Set(
      record.userConfigFields.filter((field) => field.sensitive).map((field) => field.key),
    ),
  });

  /** How the provider install a copy came from moved since, by the last scan. */
  const nativeChangeOf = (
    record: Plugins.PluginRecord,
    found: ReadonlyArray<NativePlugin> | undefined,
  ): PluginSummary["nativeChange"] => {
    const source = record.source;
    if (source.type !== "native" || found === undefined) return undefined;
    // Claude, Codex and Cursor install each version in its own folder; Antigravity updates in place.
    const plugin = found.find(
      (entry) => entry.provider === source.provider && entry.nativeId === source.nativeId,
    );
    if (plugin === undefined) return "removed";
    if (plugin.path !== source.path) return "updated";
    return plugin.version !== undefined && plugin.version !== record.version
      ? "updated"
      : undefined;
  };

  const summarize = (
    record: Plugins.PluginRecord,
    found?: ReadonlyArray<NativePlugin>,
  ): PluginSummary => {
    // Secrets are never read for a summary: a stored one counts as present.
    const present: Record<string, string> = {};
    for (const field of record.userConfigFields) {
      const plain = configValue(record.config, field.key);
      if (plain !== undefined) present[field.key] = String(plain);
      else if (
        secretReferenceOf(record.secretReferences, field.key) !== undefined ||
        record.storedSecrets.includes(field.key)
      ) {
        present[field.key] = "stored";
      } else if (field.default !== undefined) present[field.key] = String(field.default);
    }
    const mapping = mapPluginMcpServers(
      record.id,
      record.session.mcpServers,
      variables(record, present),
    );
    const missing = new Set(mapping.missingConfig);
    for (const field of record.userConfigFields) {
      if (field.required && present[field.key] === undefined) missing.add(field.key);
    }
    const nativeChange = nativeChangeOf(record, found);
    const userConfig: Record<string, PluginUserConfigValue> = {};
    for (const field of record.userConfigFields) {
      if (field.sensitive) {
        const ref = secretReferenceOf(record.secretReferences, field.key);
        const storedFlag = ref !== undefined || record.storedSecrets.includes(field.key);
        userConfig[field.key] =
          ref !== undefined ? { stored: true, secret: ref } : { stored: storedFlag };
      } else {
        const plain = configValue(record.config, field.key);
        if (plain !== undefined) userConfig[field.key] = plain;
      }
    }
    return {
      id: record.id,
      name: record.name,
      ...(record.version === undefined ? {} : { version: record.version }),
      ...(record.description === undefined ? {} : { description: record.description }),
      format: record.format,
      source: record.source,
      ...(record.commit === undefined ? {} : { commit: record.commit }),
      enabled: record.enabled,
      surfaces: record.surfaces,
      mcpServerNames: mapping.servers.map((server) => server.name),
      executables: record.executables,
      userConfigFields: record.userConfigFields,
      userConfig,
      missingConfig: [...missing].toSorted(),
      warnings: [
        ...record.warnings,
        ...mapping.warnings.filter((w) => !record.warnings.includes(w)),
      ],
      installedAt: record.installedAt,
      updatedAt: record.updatedAt,
      ...(nativeChange === undefined ? {} : { nativeChange }),
      ...(record.syncedFrom === undefined ? {} : { syncedFrom: record.syncedFrom }),
      ...(record.shareWithMachines === undefined
        ? {}
        : { shareWithMachines: record.shareWithMachines }),
    };
  };

  const list = Effect.gen(function* () {
    const found = yield* Ref.get(discovered);
    return {
      plugins: (yield* SubscriptionRef.get(records)).map((record) => summarize(record, found)),
      native: yield* Ref.get(nativeEntries),
    } satisfies PluginList;
  });

  const findRecord = Effect.fnUntraced(function* (id: PluginId) {
    const record = (yield* SubscriptionRef.get(records)).find((entry) => entry.id === id);
    if (record === undefined) {
      return yield* new PluginError({
        reason: "not_found",
        detail: `No plugin ${id} is installed.`,
      });
    }
    return record;
  });

  const syncSkills = Effect.fnUntraced(function* (
    record: Plugins.PluginRecord | undefined,
    id: string,
  ) {
    if (Option.isNone(skillTarget)) return;
    if (record === undefined || !record.enabled || record.session.skills.length === 0) {
      yield* skillTarget.value.unregisterPluginSkills(id);
      return;
    }
    yield* skillTarget.value
      .registerPluginSkills(
        { id: record.id, name: record.name },
        record.session.skills.map((skill) => ({
          name: skill.name,
          directory: path.join(installedDir(record), ...skill.dir.split("/")),
          isRootSkill: skill.dir === "",
          pluginContentHash: record.contentHash,
        })),
      )
      .pipe(
        // The plugin stays installed; its skills reach providers without native plugins later.
        Effect.catch((error) =>
          error.reason === undefined || error.reason === "io"
            ? Effect.logError("PluginSkillTarget: plugin skills not registered", {
                plugin: record.id,
                error,
              })
            : Effect.logWarning("PluginSkillTarget: plugin skills skipped", {
                plugin: record.id,
                reason: error.reason,
                message: error.message,
              }),
        ),
      );
  });

  const httpMcpServersOf = Effect.fnUntraced(function* (record: Plugins.PluginRecord) {
    if (Option.isNone(oauthTarget) || record.session.mcpServers.length === 0) return [];
    const values = yield* materializedConfig(record);
    const mapping = mapPluginMcpServers(
      record.id,
      record.session.mcpServers,
      variables(record, values),
    );
    const httpServers: ReadonlyArray<ResolvedMcpServer> = mapping.servers.flatMap((server) =>
      server.config.transport.type === "http"
        ? [{ name: server.name, transport: server.config.transport }]
        : [],
    );
    return (yield* resolveEnvironmentReferencesKeepUnset(httpServers, spawner)).servers;
  });

  const signOutRetiredMcpServers = Effect.fnUntraced(function* (
    previous: ReadonlyArray<ResolvedMcpServer>,
    next: ReadonlyArray<ResolvedMcpServer>,
  ) {
    if (Option.isNone(oauthTarget) || previous.length === 0) return;
    const stays = (candidate: ResolvedMcpServer) => {
      const transport = candidate.transport;
      if (transport.type !== "http") return false;
      return next.some(
        (other) =>
          other.name === candidate.name &&
          other.transport.type === "http" &&
          other.transport.url === transport.url &&
          other.transport.oauth?.clientId === transport.oauth?.clientId &&
          other.transport.oauth?.issuer === transport.oauth?.issuer &&
          other.transport.oauth?.tokenEndpoint === transport.oauth?.tokenEndpoint,
      );
    };
    for (const server of previous) {
      if (stays(server)) continue;
      yield* oauthTarget.value.signOut(server).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not sign out a plugin's removed MCP server.", {
            server: server.name,
            detail: error.detail,
          }),
        ),
      );
    }
  });

  const commit = Effect.fnUntraced(function* (
    record: Plugins.PluginRecord,
    beforeBump?: Effect.Effect<void>,
  ) {
    yield* repository.put(record).pipe(Effect.mapError(storage("save plugin")));
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* SubscriptionRef.update(records, (all) =>
          [...all.filter((entry) => entry.id !== record.id), record].toSorted((left, right) =>
            left.name.localeCompare(right.name),
          ),
        );
        yield* syncSkills(record, record.id);
        if (beforeBump !== undefined) yield* beforeBump;
        yield* bump;
      }),
    );
  });

  // ── Staging ───────────────────────────────────────────────────────

  const dropStaging = Effect.fn("PluginService.discardStaging")(function* (stagingId: string) {
    const entry = (yield* Ref.get(staged)).get(stagingId);
    yield* Ref.update(staged, (map) => {
      const next = new Map(map);
      next.delete(stagingId);
      return next;
    });
    if (entry !== undefined) {
      yield* fs.remove(entry.dir, { recursive: true, force: true }).pipe(Effect.ignore);
    }
  });

  /** A review closed without installing: an install, or an update that would change files. */
  const countUnreviewed = Effect.fnUntraced(function* (
    entry: Staged,
    outcome: "declined" | "expired",
  ) {
    const installed = (yield* SubscriptionRef.get(records)).find(
      (record) => record.id === entry.id,
    );
    if (installed?.contentHash === entry.contentHash) return;
    yield* FeatureMetrics.count(FeatureMetrics.pluginActions, {
      ...sourceAttributes(entry.source),
      action: installed === undefined ? "install" : "update",
      outcome,
    });
  });

  const dropExpired = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const entry of (yield* Ref.get(staged)).values()) {
      if (now - entry.createdAt > PLUGIN_STAGING_TTL_MS) {
        yield* countUnreviewed(entry, "expired");
        yield* dropStaging(entry.stagingId);
      }
    }
  });

  const takeStaged = Effect.fnUntraced(function* (stagingId: PluginStagingId) {
    yield* dropExpired;
    const entry = (yield* Ref.get(staged)).get(stagingId);
    if (entry === undefined) {
      return yield* new PluginError({
        reason: "staging_expired",
        detail: "That review expired. Fetch the plugin again.",
      });
    }
    return entry;
  });

  const readFileManifest = (record: Plugins.PluginRecord) =>
    fs.readFileString(fileManifestPath(record)).pipe(
      Effect.flatMap(decodeFileList),
      Effect.orElseSucceed((): ReadonlyArray<PluginTreeFile> => []),
    );

  const updateChanges = Effect.fnUntraced(function* (
    record: Plugins.PluginRecord,
    entry: Pick<Staged, "files" | "contentHash" | "analysis">,
  ) {
    const diff = diffPluginTrees(yield* readFileManifest(record), entry.files);
    const before = new Set(record.executables);
    return {
      ...(record.version === undefined ? {} : { fromVersion: record.version }),
      ...diff,
      executablesAdded: entry.analysis.executables.filter((line) => !before.has(line)),
      surfacesChanged: surfaceChanges(record.surfaces, entry.analysis.surfaces),
      changed: record.contentHash !== entry.contentHash,
    } satisfies PluginUpdateChanges;
  });

  const inspection = Effect.fnUntraced(function* (entry: Staged) {
    const installed = (yield* SubscriptionRef.get(records)).find(
      (record) => record.id === entry.id,
    );
    const files: Array<PluginFile> = entry.files
      .slice(0, MAX_LISTED_FILES)
      .map((file) => ({ path: file.path, size: file.size, executable: file.executable }));
    return {
      stagingId: entry.stagingId,
      id: entry.id,
      name: entry.analysis.name,
      ...(entry.analysis.version === undefined ? {} : { version: entry.analysis.version }),
      ...(entry.analysis.description === undefined
        ? {}
        : { description: entry.analysis.description }),
      format: entry.analysis.format,
      source: entry.source,
      ...(entry.commit === undefined ? {} : { commit: entry.commit }),
      surfaces: entry.analysis.surfaces,
      executables: entry.analysis.executables,
      files,
      fileCount: entry.files.length,
      totalBytes: entry.totalBytes,
      warnings: entry.analysis.warnings,
      userConfigFields: entry.analysis.userConfigFields,
      ...(installed === undefined ? {} : { update: yield* updateChanges(installed, entry) }),
    } satisfies PluginInspection;
  });

  const stage = Effect.fn("PluginService.stage")(function* (source: PluginSource) {
    yield* dropExpired;
    const stagingId = PluginStagingId.make(yield* random.uuidV4());
    const dir = path.join(dirs.staging, stagingId);
    const tree = path.join(dir, "tree");
    const fetched = yield* Effect.gen(function* () {
      yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.mapError(storage("staging")));
      let from: string;
      let commitSha: string | undefined;
      if (source.type === "local" || source.type === "native") {
        if (!path.isAbsolute(source.path)) {
          return yield* new PluginError({
            reason: "invalid_source",
            detail: "Give the plugin folder's full path.",
          });
        }
        from = source.path;
      } else {
        if (Option.isNone(git)) {
          return yield* new PluginError({
            reason: "fetch_failed",
            detail: "Git is not available on this server.",
          });
        }
        const repo = path.join(dir, "repo");
        yield* fs.makeDirectory(repo).pipe(Effect.mapError(storage("staging")));
        commitSha = yield* fetchPluginRepository({
          url: source.url,
          ref: source.ref,
          destination: repo,
        }).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git.value), withPlatform);
        if (source.subdir === undefined) from = repo;
        else {
          const relative = pluginRelativePath(source.subdir);
          if (relative === undefined) {
            return yield* new PluginError({
              reason: "invalid_source",
              detail: "The plugin folder must be inside the repository.",
            });
          }
          from = path.join(repo, ...relative.split("/"));
        }
      }
      const marketplaceManifest =
        source.type === "native" && source.provider === "claude"
          ? yield* claudeMarketplaceManifest(source).pipe(withPlatform)
          : undefined;
      const copied = yield* copyPluginTree({
        source: from,
        destination: tree,
        ...(marketplaceManifest === undefined
          ? {}
          : {
              extraFiles: [
                { path: ".claude-plugin/plugin.json", text: manifestText(marketplaceManifest) },
              ],
            }),
      }).pipe(withPlatform);
      if (source.type === "git") {
        yield* fs
          .remove(path.join(dir, "repo"), { recursive: true, force: true })
          .pipe(Effect.ignore);
      }
      const fallbackName =
        source.type === "local"
          ? path.basename(source.path)
          : source.type === "native"
            ? source.nativeId.replace(/@[^@]*$/, "")
            : path.basename(source.subdir ?? source.url).replace(/\.git$/, "");
      const analysis = yield* analyzePlugin({
        root: tree,
        files: copied.files,
        fallbackName,
      }).pipe(withPlatform);
      const id = pluginIdFromName(analysis.name);
      if (id === "") {
        return yield* new PluginError({
          reason: "invalid_manifest",
          detail: `The plugin name "${analysis.name}" has no letters or digits.`,
        });
      }
      return {
        stagingId,
        dir,
        tree,
        files: copied.files,
        contentHash: copied.contentHash,
        totalBytes: copied.totalBytes,
        analysis,
        id: PluginId.make(id),
        source,
        commit: commitSha,
        createdAt: yield* Clock.currentTimeMillis,
      } satisfies Staged;
    }).pipe(
      Effect.mapError((error) =>
        error._tag === "PluginError" ? error : storage("staging")(error),
      ),
      // A cancelled inspect too: a clone can hold up to 100 MiB.
      Effect.onError(() => fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore)),
    );
    yield* Effect.annotateCurrentSpan({
      "plugin.files": fetched.files.length,
      "plugin.bytes": fetched.totalBytes,
      "plugin.git": source.type === "git",
    });
    yield* Ref.update(staged, (map) => new Map(map).set(stagingId, fetched));
    return fetched;
  });

  // ── Settings values ───────────────────────────────────────────────

  /** Splits values into plain ones, raw secrets, and SecretReferences, checking each field. */
  const prepareConfig = Effect.fnUntraced(function* (
    fields: Plugins.PluginRecord["userConfigFields"],
    previous:
      | Pick<Plugins.PluginRecord, "config" | "storedSecrets" | "secretReferences">
      | undefined,
    input: Readonly<Record<string, PluginUserConfigInput>>,
  ) {
    const plain: Record<string, ConfigLiteral> = {};
    const secretsToSet: Record<string, string> = {};
    const stored = new Set<string>();
    const secretRefs: Record<string, SecretReference> = {};
    for (const key of Object.keys(input)) {
      if (!fields.some((field) => field.key === key)) {
        return yield* new PluginError({
          reason: "invalid_config",
          detail: `The plugin has no setting ${key}.`,
        });
      }
    }
    for (const field of fields) {
      const value = Object.hasOwn(input, field.key) ? input[field.key] : { stored: true as const };
      if (typeof value === "object") {
        if (field.sensitive) {
          if (value.secret !== undefined) {
            secretRefs[field.key] = value.secret;
          } else {
            const prevRef = secretReferenceOf(previous?.secretReferences, field.key);
            if (prevRef !== undefined) secretRefs[field.key] = prevRef;
            else if (previous?.storedSecrets.includes(field.key)) stored.add(field.key);
          }
        } else if (previous !== undefined) {
          const kept = configValue(previous.config, field.key);
          if (kept !== undefined) plain[field.key] = kept;
        }
        continue;
      }
      if (value === "") continue;
      // `Infinity` would be saved as JSON null and fail to load at the next start.
      if (
        field.type === "number" &&
        ((typeof value === "string" && value.trim() === "") || !Number.isFinite(Number(value)))
      ) {
        return yield* new PluginError({
          reason: "invalid_config",
          detail: `${field.title} must be a number.`,
        });
      }
      const typed: ConfigLiteral =
        field.type === "number"
          ? Number(value)
          : field.type === "boolean"
            ? value === true || value === "true"
            : String(value);
      if (field.sensitive) {
        secretsToSet[field.key] = String(typed);
        stored.add(field.key);
      } else plain[field.key] = typed;
    }
    return { plain, secretsToSet, stored: [...stored].toSorted(), secretRefs };
  });

  const writeSecrets = Effect.fnUntraced(function* (
    id: string,
    values: Readonly<Record<string, string>>,
  ) {
    for (const [key, value] of Object.entries(values)) {
      yield* secrets
        .set(secretName(id, key), new TextEncoder().encode(value))
        .pipe(Effect.mapError(storage(`store setting ${key}`)));
    }
  });

  const removeSecrets = (id: string, keys: Iterable<string>) =>
    Effect.forEach([...keys], (key) => secrets.remove(secretName(id, key)).pipe(Effect.ignore), {
      discard: true,
    });

  // ── Installing ────────────────────────────────────────────────────

  const recordFrom = Effect.fnUntraced(function* (
    entry: Staged,
    base:
      | Pick<
          Plugins.PluginRecord,
          | "enabled"
          | "config"
          | "storedSecrets"
          | "secretReferences"
          | "syncedFrom"
          | "shareWithMachines"
          | "syncOwned"
          | "installedAt"
        >
      | undefined,
    configured: {
      readonly plain: Plugins.PluginRecord["config"];
      readonly stored: ReadonlyArray<string>;
      readonly secretRefs?: Readonly<Record<string, SecretReference>>;
    },
  ) {
    const now = toIso(yield* Clock.currentTimeMillis);
    const { analysis } = entry;
    const refs = configured.secretRefs;
    const hasRefs = refs !== undefined && Object.keys(refs).length > 0;
    return {
      id: entry.id,
      name: analysis.name,
      ...(analysis.version === undefined ? {} : { version: analysis.version }),
      ...(analysis.description === undefined ? {} : { description: analysis.description }),
      format: analysis.format,
      source: entry.source,
      ...(entry.commit === undefined ? {} : { commit: entry.commit }),
      enabled: base?.enabled ?? true,
      contentHash: entry.contentHash,
      surfaces: analysis.surfaces,
      executables: analysis.executables,
      warnings: analysis.warnings,
      userConfigFields: analysis.userConfigFields,
      config: configured.plain,
      storedSecrets: configured.stored,
      ...(hasRefs ? { secretReferences: refs } : {}),
      ...(base?.syncedFrom === undefined ? {} : { syncedFrom: base.syncedFrom }),
      ...(base?.shareWithMachines === undefined
        ? {}
        : { shareWithMachines: base.shareWithMachines }),
      ...(base?.syncOwned === undefined ? {} : { syncOwned: base.syncOwned }),
      session: {
        ...(analysis.manifestPath === undefined ? {} : { manifestPath: analysis.manifestPath }),
        manifestHasMcp:
          analysis.manifest.mcpServers !== undefined && analysis.manifest.mcpServers !== null,
        skills: analysis.skillDirs,
        commands: analysis.commandFiles,
        mcpFiles: analysis.mcpFiles,
        mcpServers: analysis.mcpServers,
        claudeHooks: analysis.claudeHooks,
        ruleFiles: analysis.ruleFiles,
      },
      installedAt: base?.installedAt ?? now,
      updatedAt: now,
    } satisfies Plugins.PluginRecord;
  });

  /**
   * Moves a staged copy to `installed/<id>/<hash>` with its file list beside it. On failure
   * nothing it wrote stays.
   */
  const placeCopy = Effect.fnUntraced(function* (entry: Staged) {
    const target = installedDir({ id: entry.id, contentHash: entry.contentHash });
    const manifest = fileManifestPath({ id: entry.id, contentHash: entry.contentHash });
    if (yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false))) {
      yield* fs.remove(target, { recursive: true, force: true }).pipe(Effect.ignore);
    }
    yield* fs
      .makeDirectory(path.dirname(target), { recursive: true })
      .pipe(Effect.mapError(storage("install")));
    yield* fs.rename(entry.tree, target).pipe(Effect.mapError(storage("install")));
    yield* encodeFileList(entry.files).pipe(
      Effect.flatMap((json) => fs.writeFileString(manifest, json)),
      Effect.mapError(storage("install")),
      Effect.tapError(() =>
        fs.remove(target, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
    return { target, manifest };
  });

  const install = Effect.fn("PluginService.install")(
    function* (input: {
      readonly stagingId: PluginStagingId;
      readonly userConfig: Readonly<Record<string, PluginUserConfigInput>>;
    }) {
      return yield* installStaged(yield* takeStaged(input.stagingId), input.userConfig, true);
    },
    measured("install", { result: summarySource }),
  );

  const installStaged = Effect.fnUntraced(function* (
    entry: Staged,
    userConfig: Readonly<Record<string, PluginUserConfigInput>>,
    enabled: boolean,
  ) {
    if ((yield* SubscriptionRef.get(records)).some((record) => record.id === entry.id)) {
      return yield* new PluginError({
        reason: "exists",
        detail: `${entry.analysis.name} is already installed. Review its update instead.`,
      });
    }
    const configured = yield* prepareConfig(entry.analysis.userConfigFields, undefined, userConfig);
    const record = { ...(yield* recordFrom(entry, undefined, configured)), enabled };
    // Its tree moves into the copy, so a failure from here on cannot install the review again.
    const placed = yield* placeCopy(entry).pipe(
      Effect.tapError(() => dropStaging(entry.stagingId)),
    );
    yield* Effect.gen(function* () {
      yield* fs
        .makeDirectory(dataDir(record.id), { recursive: true })
        .pipe(Effect.mapError(storage("data folder")));
      yield* writeSecrets(record.id, configured.secretsToSet);
      if (record.source.type === "native") {
        // Installing it again is the way back from removing it here.
        yield* repository
          .setDismissed(nativeKey(record.source), null)
          .pipe(Effect.mapError(storage("forget removal")));
      }
      yield* commit(record);
      if (record.source.type === "native") yield* refreshNativeEntries;
    }).pipe(
      Effect.tapError(() =>
        Effect.all([
          fs.remove(placed.target, { recursive: true, force: true }).pipe(Effect.ignore),
          fs.remove(placed.manifest, { force: true }).pipe(Effect.ignore),
          fs.remove(dataDir(record.id), { recursive: true, force: true }).pipe(Effect.ignore),
          removeSecrets(record.id, Object.keys(configured.secretsToSet)),
          dropStaging(entry.stagingId),
        ]),
      ),
    );
    yield* dropStaging(entry.stagingId);
    return summarize(record, yield* Ref.get(discovered));
  });

  const checkUpdate = Effect.fn("PluginService.checkUpdate")(function* (id: PluginId) {
    const record = yield* findRecord(id);
    let source = record.source;
    if (source.type === "native") {
      // The provider may have moved it to a new version's folder; once applied, that is no change.
      const scanned = yield* discoverNative;
      yield* adoptScan(scanned, yield* Ref.get(nativeEntries));
      const found = recordSource(scanned, source);
      if (found === undefined) {
        return yield* new PluginError({
          reason: "invalid_source",
          detail: `${record.name} is no longer installed in ${providerLabel(source.provider)}.`,
        });
      }
      source = found;
    }
    const entry = yield* stage(source);
    if (entry.id !== record.id) {
      yield* dropStaging(entry.stagingId);
      return yield* new PluginError({
        reason: "invalid_manifest",
        detail: `The source now holds ${entry.analysis.name}, not ${record.name}.`,
      });
    }
    return yield* inspection(entry);
  }, measured("check_update"));

  const applyUpdate = Effect.fn("PluginService.applyUpdate")(
    function* (input: { readonly id: PluginId; readonly stagingId: PluginStagingId }) {
      const record = yield* findRecord(input.id);
      const entry = yield* takeStaged(input.stagingId);
      if (entry.id !== record.id) {
        return yield* new PluginError({
          reason: "invalid_source",
          detail: `That review is for ${entry.analysis.name}, not ${record.name}.`,
        });
      }
      const fields = entry.analysis.userConfigFields;
      const kept = {
        plain: Object.fromEntries(
          Object.entries(record.config).filter(([key]) =>
            fields.some((field) => field.key === key && !field.sensitive),
          ),
        ),
        stored: record.storedSecrets.filter((key) =>
          fields.some((field) => field.key === key && field.sensitive),
        ),
        secretRefs: Object.fromEntries(
          Object.entries(record.secretReferences ?? {}).filter(([key]) =>
            fields.some((field) => field.key === key && field.sensitive),
          ),
        ),
      };
      const previousHttpServers = yield* httpMcpServersOf(record);
      const next = yield* recordFrom(entry, record, kept);
      const placed = entry.contentHash === record.contentHash ? undefined : yield* placeCopy(entry);
      yield* commit(
        next,
        Effect.gen(function* () {
          if (placed !== undefined) yield* removeCopy(record);
          yield* signOutRetiredMcpServers(previousHttpServers, yield* httpMcpServersOf(next));
          yield* removeSecrets(
            record.id,
            record.storedSecrets.filter((key) => !kept.stored.includes(key)),
          );
          yield* dropStaging(input.stagingId);
        }),
      ).pipe(
        Effect.tapError(() =>
          Effect.all([
            placed === undefined
              ? Effect.void
              : Effect.all([
                  fs.remove(placed.target, { recursive: true, force: true }).pipe(Effect.ignore),
                  fs.remove(placed.manifest, { force: true }).pipe(Effect.ignore),
                ]),
            // Its tree moved into the copy above, so the review cannot be applied again.
            dropStaging(input.stagingId),
          ]),
        ),
      );
      return summarize(next, yield* Ref.get(discovered));
    },
    (effect) => withLoginShellMemo(effect),
    measured("update", { result: summarySource }),
  );

  const setEnabled = Effect.fn("PluginService.setEnabled")(
    function* (input: { readonly id: PluginId; readonly enabled: boolean }) {
      const record = yield* findRecord(input.id);
      if (record.enabled === input.enabled) return summarize(record, yield* Ref.get(discovered));
      const next = {
        ...record,
        enabled: input.enabled,
        updatedAt: toIso(yield* Clock.currentTimeMillis),
      };
      yield* commit(next);
      return summarize(next, yield* Ref.get(discovered));
    },
    measured("enable", {
      args: (input: { readonly enabled: boolean }) => ({
        action: input.enabled ? "enable" : "disable",
      }),
    }),
  );

  const setConfig = Effect.fn("PluginService.setConfig")(
    function* (input: {
      readonly id: PluginId;
      readonly userConfig: Readonly<Record<string, PluginUserConfigInput>>;
    }) {
      const record = yield* findRecord(input.id);
      const previousHttpServers = yield* httpMcpServersOf(record);
      const configured = yield* prepareConfig(record.userConfigFields, record, input.userConfig);
      yield* writeSecrets(record.id, configured.secretsToSet);
      const { secretReferences: _oldRefs, ...recordWithoutRefs } = record;
      const next: Plugins.PluginRecord = {
        ...recordWithoutRefs,
        config: configured.plain,
        storedSecrets: configured.stored,
        ...(Object.keys(configured.secretRefs).length > 0
          ? { secretReferences: configured.secretRefs }
          : {}),
        updatedAt: toIso(yield* Clock.currentTimeMillis),
      };
      yield* commit(
        next,
        Effect.gen(function* () {
          yield* signOutRetiredMcpServers(previousHttpServers, yield* httpMcpServersOf(next));
          yield* removeSecrets(
            record.id,
            record.storedSecrets.filter((key) => !configured.stored.includes(key)),
          );
        }),
      );
      return summarize(next, yield* Ref.get(discovered));
    },
    (effect) => withLoginShellMemo(effect),
    measured("configure"),
  );

  /** Onicode's own copies in its Antigravity profiles, and the data agy keeps for them. */
  const removeAntigravityCopies = Effect.fnUntraced(function* (id: string) {
    const profiles = yield* fs
      .readDirectory(dirs.antigravityProfiles)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const profile of profiles) {
      const root = path.join(dirs.antigravityProfiles, profile);
      const copy = path.join(root, "config", "plugins", id);
      if (yield* fs.exists(path.join(copy, ANTIGRAVITY_PLUGIN_MARKER))) {
        yield* fs.remove(copy, { recursive: true, force: true });
        yield* fs.remove(path.join(root, "antigravity-acp", "plugin_data", id), {
          recursive: true,
          force: true,
        });
      }
    }
  });

  const uninstall = Effect.fn("PluginService.uninstall")(function* (id: PluginId) {
    const record = yield* findRecord(id);
    const previousHttpServers = yield* httpMcpServersOf(record);
    if (record.source.type === "native") {
      yield* repository
        .setDismissed(nativeKey(record.source), toIso(yield* Clock.currentTimeMillis))
        .pipe(Effect.mapError(storage("remember removal")));
    }
    yield* repository.remove(id).pipe(Effect.mapError(storage("remove plugin")));
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* SubscriptionRef.update(records, (all) => all.filter((entry) => entry.id !== id));
        yield* refreshNativeEntries;
        yield* syncSkills(undefined, id);
        yield* signOutRetiredMcpServers(previousHttpServers, []);
        yield* removeSecrets(id, record.storedSecrets);
        yield* bump;
      }),
    );
    yield* Effect.all(
      [
        fs.remove(path.join(dirs.installed, id), { recursive: true, force: true }),
        fs.remove(dataDir(id), { recursive: true, force: true }),
        ...["claude", "antigravity", "codex"].map((driver) =>
          fs.remove(path.join(dirs.views, driver, id), { recursive: true, force: true }),
        ),
        removeAntigravityCopies(id),
      ],
      { discard: true },
    ).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Removed the plugin, but some of its files remain until restart.", {
          id,
          cause,
        }),
      ),
    );
  }, measured("uninstall"));

  const setShareWithMachines = Effect.fn("PluginService.setShareWithMachines")(function* (input: {
    readonly id: PluginId;
    readonly share: boolean;
  }) {
    const record = yield* findRecord(input.id);
    if (record.shareWithMachines === input.share) {
      return summarize(record, yield* Ref.get(discovered));
    }
    const next: Plugins.PluginRecord = {
      ...record,
      shareWithMachines: input.share,
      updatedAt: toIso(yield* Clock.currentTimeMillis),
    };
    yield* commit(next);
    return summarize(next, yield* Ref.get(discovered));
  });

  const clearRemovedSecretProviderReferences = Effect.fn(
    "PluginService.clearRemovedSecretProviderReferences",
  )(function* (activeProviderIds: ReadonlySet<string>) {
    const current = yield* SubscriptionRef.get(records);
    let updatedCount = 0;
    for (const record of current) {
      const cleaned = withoutRemovedPluginSecretProviderReferences(record, activeProviderIds);
      if (cleaned === record) continue;
      yield* commit({
        ...cleaned,
        updatedAt: toIso(yield* Clock.currentTimeMillis),
      });
      updatedCount += 1;
    }
    return updatedCount;
  });

  const exportSyncablePlugin = Effect.fn("PluginService.exportSyncablePlugin")(function* (
    id: PluginId,
    options?: { readonly maxBundleBytes?: number },
  ) {
    const record = yield* findRecord(id);
    const cap = options?.maxBundleBytes ?? PROFILE_SYNC_MAX_PLUGIN_BUNDLE_BYTES;
    if (record.source.type === "native" && record.shareWithMachines !== true) {
      return { status: "local_only", id: record.id } satisfies ExportSyncablePluginResult;
    }
    if (record.source.type === "git") {
      if (record.commit === undefined || !GIT_COMMIT_SHA40.test(record.commit)) {
        return {
          status: "invalid_git_commit",
          id: record.id,
          detail: "Git plugins require a pinned 40-hex commit SHA to sync.",
        } satisfies ExportSyncablePluginResult;
      }
    }

    const root = installedDir(record);
    const manifestFiles = yield* readFileManifest(record);
    const pathError = validatePluginTreePaths(manifestFiles.map((file) => file.path));
    if (pathError !== null) {
      return yield* new PluginError({ reason: "invalid_source", detail: pathError });
    }
    const files: Array<ExportedSyncedPluginFile> = [];
    let totalBytes = 0;
    for (const entry of manifestFiles) {
      totalBytes += entry.size;
      if (totalBytes > cap && record.source.type !== "git") {
        return {
          status: "too_large",
          id: record.id,
          bytes: totalBytes,
          cap,
        } satisfies ExportSyncablePluginResult;
      }
    }
    if (totalBytes <= cap) {
      for (const entry of manifestFiles) {
        const filePath = path.join(root, ...entry.path.split("/"));
        const bytes = yield* fs
          .readFile(filePath)
          .pipe(Effect.mapError(storage(`read plugin file ${entry.path}`)));
        files.push({
          path: entry.path,
          executable: entry.executable,
          sha256: entry.sha256,
          size: bytes.byteLength,
          bytes,
        });
      }
    }

    const shareableConfig: Record<string, string | number | boolean> = {};
    const localOnlyConfigKeys: Array<string> = [];
    for (const field of record.userConfigFields) {
      if (isLocalOnlyPluginConfigField(field.type)) {
        localOnlyConfigKeys.push(field.key);
        continue;
      }
      if (field.sensitive) continue;
      const val = configValue(record.config, field.key);
      if (val !== undefined) shareableConfig[field.key] = val;
    }
    const secretReferences: Record<string, SecretReference> = {
      ...record.secretReferences,
    };

    return {
      status: "ok",
      kind: record.source.type === "git" ? "git" : "bundle",
      id: record.id,
      name: record.name,
      contentHash: canonicalPluginManifestHash(manifestFiles),
      totalBytes,
      ...(record.source.type === "git"
        ? {
            git: {
              url: record.source.url,
              commit: record.commit!,
              ...(record.source.subdir === undefined ? {} : { subdir: record.source.subdir }),
            },
          }
        : {}),
      files,
      shareableConfig,
      secretReferences,
      localOnlyConfigKeys,
    } satisfies ExportSyncablePluginResult;
  });

  const isValidSyncedPluginId = Schema.is(PluginId);

  const applyApprovedSyncedPlugin = Effect.fn("PluginService.applyApprovedSyncedPlugin")(function* (
    input: ApplyApprovedSyncedPluginInput,
  ) {
    if (!isValidSyncedPluginId(input.id)) {
      return yield* new PluginError({
        reason: "invalid_source",
        detail: `Invalid synced plugin id: ${String(input.id)}`,
      });
    }
    const cap = input.maxBundleBytes ?? PROFILE_SYNC_MAX_PLUGIN_BUNDLE_BYTES;
    if (input.kind === "git") {
      if (input.git === undefined || !GIT_COMMIT_SHA40.test(input.git.commit)) {
        return yield* new PluginError({
          reason: "invalid_source",
          detail: "Synced git plugin requires a 40-hex commit SHA.",
        });
      }
    }
    const pathError = validatePluginTreePaths(input.manifest.map((item) => item.path));
    if (pathError !== null) {
      return yield* new PluginError({ reason: "invalid_source", detail: pathError });
    }
    const declaredBytes = input.manifest.reduce((sum, item) => sum + item.size, 0);
    if (declaredBytes > cap) {
      return {
        status: "too_large",
        id: input.id,
        bytes: declaredBytes,
        cap,
      } satisfies ApplyApprovedSyncedPluginResult;
    }

    const allRecords = yield* SubscriptionRef.get(records);
    const existing = allRecords.find((entry) => entry.id === input.id);
    if (existing?.source.type === "native") {
      const existingNativeKey = nativeKey(existing.source);
      if (existing.contentHash === input.expectedContentHash) {
        const deduped: Plugins.PluginRecord = {
          ...existing,
          syncedFrom: input.syncedFrom,
          updatedAt: toIso(yield* Clock.currentTimeMillis),
        };
        yield* commit(deduped);
        return {
          status: "deduped",
          summary: summarize(deduped, yield* Ref.get(discovered)),
        } satisfies ApplyApprovedSyncedPluginResult;
      }
      if (input.resolveShadowedNative !== "use_shared") {
        return {
          status: "shadowed_native",
          id: input.id,
          nativeKey: existingNativeKey,
          existingHash: existing.contentHash,
        } satisfies ApplyApprovedSyncedPluginResult;
      }
      yield* repository
        .setDismissed(existingNativeKey, toIso(yield* Clock.currentTimeMillis))
        .pipe(Effect.mapError(storage("dismiss shadowed native plugin")));
    } else if (existing === undefined) {
      const found = (yield* Ref.get(discovered)) ?? [];
      const dismissed = new Set(
        yield* repository
          .listDismissed()
          .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])),
      );
      const nativeMatch = found.find(
        (plugin) => pluginIdFromName(plugin.name) === input.id && !dismissed.has(nativeKey(plugin)),
      );
      if (nativeMatch !== undefined) {
        if (input.resolveShadowedNative !== "use_shared") {
          return {
            status: "shadowed_native",
            id: input.id,
            nativeKey: nativeKey(nativeMatch),
            existingHash: null,
          } satisfies ApplyApprovedSyncedPluginResult;
        }
        yield* repository
          .setDismissed(nativeKey(nativeMatch), toIso(yield* Clock.currentTimeMillis))
          .pipe(Effect.mapError(storage("dismiss shadowed native plugin")));
      }
    }

    // Stage strictly outside `installed/` and `views/` while verifying every blob digest.
    const stageId = yield* random.uuidV4();
    const stageDir = path.join(dirs.profileStaging, `${input.id}.${stageId}`);
    const stageTree = path.join(stageDir, "tree");
    const built = yield* Effect.gen(function* () {
      yield* fs
        .makeDirectory(stageTree, { recursive: true })
        .pipe(Effect.mapError(storage("synced plugin staging")));
      let totalBytes = 0;
      const verifiedFiles: Array<PluginTreeFile> = [];
      for (const item of input.manifest) {
        const bytes = yield* input.readBlob(item.sha256);
        totalBytes += bytes.byteLength;
        if (totalBytes > cap) {
          return {
            tooLarge: { bytes: totalBytes, cap },
          } as const;
        }
        if (sha256HexBytes(bytes) !== item.sha256) {
          return yield* new PluginError({
            reason: "invalid_source",
            detail: `Digest mismatch for ${item.path} in synced plugin ${input.id}.`,
          });
        }
        const target = path.join(stageTree, ...item.path.split("/"));
        yield* fs
          .makeDirectory(path.dirname(target), { recursive: true })
          .pipe(Effect.mapError(storage("synced plugin staging")));
        yield* fs.writeFile(target, bytes).pipe(Effect.mapError(storage("synced plugin staging")));
        if ((yield* HostProcess.Platform) !== "win32") {
          yield* fs
            .chmod(target, item.executable ? 0o755 : 0o644)
            .pipe(Effect.mapError(storage("synced plugin chmod")));
        }
        verifiedFiles.push({
          path: item.path,
          size: bytes.byteLength,
          executable: item.executable,
          sha256: item.sha256,
        });
      }
      const computedHash = canonicalPluginManifestHash(verifiedFiles);
      if (computedHash !== input.expectedContentHash) {
        return yield* new PluginError({
          reason: "invalid_source",
          detail: `Tree manifest hash mismatch for synced plugin ${input.id}.`,
        });
      }
      const analysis = yield* analyzePlugin({
        root: stageTree,
        files: verifiedFiles,
        fallbackName: input.id,
      }).pipe(withPlatform);
      const binReport = yield* inspectPluginBinCompatibility(
        stageTree,
        verifiedFiles.map((file) => file.path),
      ).pipe(withPlatform);
      return {
        tooLarge: undefined,
        files: verifiedFiles,
        totalBytes,
        contentHash: computedHash,
        analysis: {
          ...analysis,
          warnings: [
            ...analysis.warnings,
            ...binReport.warnings.filter((w) => !analysis.warnings.includes(w)),
          ],
        },
      } as const;
    }).pipe(
      Effect.onError(() =>
        fs.remove(stageDir, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );

    if (built.tooLarge !== undefined) {
      yield* fs.remove(stageDir, { recursive: true, force: true }).pipe(Effect.ignore);
      return {
        status: "too_large",
        id: input.id,
        bytes: built.tooLarge.bytes,
        cap: built.tooLarge.cap,
      } satisfies ApplyApprovedSyncedPluginResult;
    }

    const managedPath = installedDir({ id: input.id, contentHash: built.contentHash });
    // Keep `PluginSource` closed: bundled synced plugins use `{ type: "local", path: <managedCopy> }` + `syncedFrom`.
    const source: PluginSource =
      input.kind === "git" && input.git !== undefined
        ? {
            type: "git",
            url: input.git.url,
            ref: input.git.commit,
            ...(input.git.subdir === undefined ? {} : { subdir: input.git.subdir }),
          }
        : { type: "local", path: managedPath };

    const plainConfig: Record<string, ConfigLiteral> = {};
    const secretRefs: Record<string, SecretReference> = {};
    const storedSecrets: Array<string> = [];
    for (const field of built.analysis.userConfigFields) {
      if (isLocalOnlyPluginConfigField(field.type)) {
        // Class C local-only: preserve this machine's local directory/file path if already set.
        const existingLocal = existing ? configValue(existing.config, field.key) : undefined;
        if (existingLocal !== undefined) plainConfig[field.key] = existingLocal;
        continue;
      }
      if (field.sensitive) {
        const syncedRef =
          input.secretReferences !== undefined && Object.hasOwn(input.secretReferences, field.key)
            ? input.secretReferences[field.key]
            : undefined;
        if (syncedRef !== undefined) {
          secretRefs[field.key] = syncedRef;
        } else if (existing?.storedSecrets.includes(field.key)) {
          storedSecrets.push(field.key);
        }
        continue;
      }
      const syncedPlain =
        input.shareableConfig !== undefined && Object.hasOwn(input.shareableConfig, field.key)
          ? input.shareableConfig[field.key]
          : undefined;
      if (syncedPlain !== undefined) plainConfig[field.key] = syncedPlain;
      else if (existing !== undefined) {
        const existingPlain = configValue(existing.config, field.key);
        if (existingPlain !== undefined) plainConfig[field.key] = existingPlain;
      }
    }

    const stagedEntry: Staged = {
      stagingId: PluginStagingId.make(stageId),
      dir: stageDir,
      tree: stageTree,
      files: built.files,
      contentHash: built.contentHash,
      totalBytes: built.totalBytes,
      analysis: built.analysis,
      id: input.id,
      source,
      commit: input.git?.commit,
      createdAt: yield* Clock.currentTimeMillis,
    };

    const next = yield* recordFrom(
      stagedEntry,
      {
        enabled: existing?.enabled ?? true,
        config: plainConfig,
        storedSecrets,
        ...(Object.keys(secretRefs).length > 0 ? { secretReferences: secretRefs } : {}),
        syncedFrom: input.syncedFrom,
        syncOwned: true,
        installedAt: existing?.installedAt ?? toIso(yield* Clock.currentTimeMillis),
      },
      { plain: plainConfig, stored: storedSecrets, secretRefs },
    );

    const placed =
      existing !== undefined && existing.contentHash === next.contentHash
        ? undefined
        : yield* placeCopy(stagedEntry);
    yield* fs
      .makeDirectory(dataDir(next.id), { recursive: true })
      .pipe(Effect.mapError(storage("data folder")));
    yield* commit(
      next,
      Effect.gen(function* () {
        if (existing !== undefined && placed !== undefined) yield* removeCopy(existing);
        yield* refreshNativeEntries;
      }),
    ).pipe(
      Effect.tapError(() =>
        Effect.all([
          placed === undefined
            ? Effect.void
            : Effect.all([
                fs.remove(placed.target, { recursive: true, force: true }).pipe(Effect.ignore),
                fs.remove(placed.manifest, { force: true }).pipe(Effect.ignore),
              ]),
          fs.remove(stageDir, { recursive: true, force: true }).pipe(Effect.ignore),
        ]),
      ),
    );
    yield* fs.remove(stageDir, { recursive: true, force: true }).pipe(Effect.ignore);
    return {
      status: "installed",
      summary: summarize(next, yield* Ref.get(discovered)),
    } satisfies ApplyApprovedSyncedPluginResult;
  });

  const removeSyncedPlugin = Effect.fn("PluginService.removeSyncedPlugin")(function* (
    id: PluginId,
  ) {
    if (!isValidSyncedPluginId(id)) {
      return yield* new PluginError({
        reason: "invalid_source",
        detail: `Invalid synced plugin id: ${String(id)}`,
      });
    }
    const existing = (yield* SubscriptionRef.get(records)).find((entry) => entry.id === id);
    if (existing === undefined) {
      return { removed: false, reason: "not_found" } satisfies RemoveSyncedPluginResult;
    }
    if (existing.syncOwned !== true) {
      return { removed: false, reason: "not_sync_owned" } satisfies RemoveSyncedPluginResult;
    }
    yield* uninstall(id);
    return { removed: true } satisfies RemoveSyncedPluginResult;
  });

  // ── Provider installs ─────────────────────────────────────────────

  const discoverNative = discoverNativePlugins().pipe(
    withPlatform,
    Effect.mapError(storage("scan provider plugins")),
  );

  const recordSource = (
    found: ReadonlyArray<NativePlugin>,
    source: { readonly provider: NativePlugin["provider"]; readonly nativeId: string },
  ): PluginSource | undefined => {
    const plugin = found.find(
      (entry) => entry.provider === source.provider && entry.nativeId === source.nativeId,
    );
    return plugin === undefined
      ? undefined
      : { type: "native", provider: plugin.provider, nativeId: plugin.nativeId, path: plugin.path };
  };

  /** Each install's state in a scan, without importing anything; `previous` keeps failures. */
  const nativeEntriesOf = Effect.fnUntraced(function* (
    found: ReadonlyArray<NativePlugin>,
    previous: ReadonlyArray<PluginNativeEntry>,
  ) {
    const all = yield* SubscriptionRef.get(records);
    const dismissed = new Set(
      yield* repository.listDismissed().pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])),
    );
    return found.map((plugin): PluginNativeEntry => {
      const base = {
        provider: plugin.provider,
        nativeId: plugin.nativeId,
        name: plugin.name,
        path: plugin.path,
      };
      const imported = recordOfNative(all, plugin);
      if (imported !== undefined) return { ...base, state: "imported", pluginId: imported.id };
      if (dismissed.has(nativeKey(plugin))) return { ...base, state: "dismissed" };
      const before = previous.find(
        (entry) => entry.provider === plugin.provider && entry.nativeId === plugin.nativeId,
      );
      if (before?.state === "failed") return before;
      const same = sameNamed(all, plugin);
      return same === undefined
        ? { ...base, state: "failed", detail: "Not imported yet." }
        : { ...base, state: "duplicate", pluginId: same.id };
    });
  });

  /** Recomputes each install's state from the last scan without importing anything. */
  const refreshNativeEntries = Effect.gen(function* () {
    const found = (yield* Ref.get(discovered)) ?? [];
    yield* Ref.set(nativeEntries, yield* nativeEntriesOf(found, yield* Ref.get(nativeEntries)));
  });

  /**
   * Takes a new scan's installs, states first: sessions switch off natively every scanned
   * install with no failed state, so one not yet looked at must never be seen without one.
   */
  const adoptScan = Effect.fnUntraced(function* (
    found: ReadonlyArray<NativePlugin>,
    previous: ReadonlyArray<PluginNativeEntry>,
  ) {
    yield* Ref.set(nativeEntries, yield* nativeEntriesOf(found, previous));
    yield* Ref.set(discovered, found);
  });

  /** Copies one provider install into the store, switched on only if the provider had it on. */
  const importOne = Effect.fn("PluginService.importOne")(
    function* (plugin: NativePlugin) {
      const entry = yield* stage({
        type: "native",
        provider: plugin.provider,
        nativeId: plugin.nativeId,
        path: plugin.path,
      });
      return yield* installStaged(entry, {}, plugin.enabled).pipe(
        Effect.tapError(() => dropStaging(entry.stagingId)),
      );
    },
    measured("import", {
      args: (plugin: NativePlugin) => ({ source: "native", agent: plugin.provider }),
    }),
  );

  const FAILED_NATIVE_FINGERPRINT_TTL_MS = 10 * 60_000;
  const failedNativeFingerprints = new Map<
    string,
    { readonly fingerprint: string; readonly detail: string; readonly at: number }
  >();

  const nativeFailureFingerprint = Effect.fnUntraced(function* (plugin: NativePlugin) {
    const stat = yield* fs.stat(plugin.path).pipe(Effect.option);
    const mtimeMs = Option.match(stat, {
      onNone: () => "missing",
      onSome: (info) =>
        Option.match(info.mtime, {
          onNone: () => "none",
          onSome: (date) => String(date.getTime()),
        }),
    });
    return `${plugin.path}\0${plugin.version ?? ""}\0${mtimeMs}`;
  });

  const markFailed = (plugin: NativePlugin, detail: string) =>
    Ref.update(nativeEntries, (entries) => [
      ...entries.filter(
        (entry) => !(entry.provider === plugin.provider && entry.nativeId === plugin.nativeId),
      ),
      {
        provider: plugin.provider,
        nativeId: plugin.nativeId,
        name: plugin.name,
        path: plugin.path,
        state: "failed" as const,
        detail,
      },
    ]);

  const rescanNative = Effect.fn("PluginService.rescanNative")(function* () {
    const found = yield* discoverNative;
    const now = yield* Clock.currentTimeMillis;
    const dismissed = new Set(
      yield* repository.listDismissed().pipe(Effect.mapError(storage("read removals"))),
    );
    const seenKeys = new Set(found.map(nativeKey));
    for (const key of failedNativeFingerprints.keys()) {
      if (!seenKeys.has(key)) failedNativeFingerprints.delete(key);
    }
    const failures: Array<readonly [NativePlugin, string]> = [];
    for (const plugin of found) {
      const all = yield* SubscriptionRef.get(records);
      const key = nativeKey(plugin);
      if (recordOfNative(all, plugin) !== undefined || dismissed.has(key)) {
        failedNativeFingerprints.delete(key);
        continue;
      }
      if (sameNamed(all, plugin) !== undefined) continue;
      const fingerprint = yield* nativeFailureFingerprint(plugin);
      const previousFailure = failedNativeFingerprints.get(key);
      if (
        previousFailure !== undefined &&
        previousFailure.fingerprint === fingerprint &&
        now >= previousFailure.at &&
        now - previousFailure.at < FAILED_NATIVE_FINGERPRINT_TTL_MS
      ) {
        failures.push([plugin, previousFailure.detail]);
        continue;
      }
      yield* importOne(plugin).pipe(
        Effect.tap(() => Effect.sync(() => failedNativeFingerprints.delete(key))),
        Effect.catch((error) =>
          error.reason === "exists"
            ? Effect.sync(() => {
                failedNativeFingerprints.delete(key);
              })
            : Effect.sync(() => {
                failedNativeFingerprints.set(key, { fingerprint, detail: error.detail, at: now });
                failures.push([plugin, error.detail]);
              }),
        ),
      );
    }
    // Swapped in whole once the scan is done: a session opening mid-scan sees the last one.
    yield* adoptScan(found, []);
    for (const [plugin, detail] of failures) yield* markFailed(plugin, detail);
    yield* bump;
    return yield* list;
  });

  const importNative = Effect.fn("PluginService.importNative")(function* (
    nativeId: string,
    provider?: PluginNativeProvider,
  ) {
    const found = yield* discoverNative;
    yield* adoptScan(found, yield* Ref.get(nativeEntries));
    const all = yield* SubscriptionRef.get(records);
    const plugin = found.find(
      (entry) =>
        entry.nativeId === nativeId &&
        (provider === undefined || entry.provider === provider) &&
        recordOfNative(all, entry) === undefined,
    );
    if (plugin === undefined) {
      return yield* new PluginError({
        reason: "not_found",
        detail: `No provider install ${nativeId} is waiting to be imported.`,
      });
    }
    failedNativeFingerprints.delete(nativeKey(plugin));
    const summary = yield* importOne(plugin);
    yield* bump;
    return summary;
  });

  // ── Sessions ──────────────────────────────────────────────────────

  const sessionTools = Effect.gen(function* () {
    const servers: Record<string, McpServerConfig> = {};
    const plugins: Array<SessionPlugin> = [];
    for (const record of yield* SubscriptionRef.get(records)) {
      if (!record.enabled) continue;
      const values = yield* materializedConfig(record);
      const mapping = mapPluginMcpServers(
        record.id,
        record.session.mcpServers,
        variables(record, values),
      );
      for (const server of mapping.servers) servers[server.name] = server.config;
      const manifestFiles = yield* readFileManifest(record);
      plugins.push({
        id: record.id,
        name: record.name,
        ...(record.version === undefined ? {} : { version: record.version }),
        ...(record.description === undefined ? {} : { description: record.description }),
        format: record.format,
        root: installedDir(record),
        viewsRoot: dirs.views,
        dataDir: dataDir(record.id),
        contentHash: record.contentHash,
        files: manifestFiles.map((file) => file.path),
        mcpFiles: record.session.mcpFiles,
        ruleFiles: record.session.ruleFiles,
        mcpServerNames: mapping.servers.map((server) => server.name),
        ...(record.session.manifestPath === undefined
          ? {}
          : { manifestPath: record.session.manifestPath }),
        manifestHasMcp: record.session.manifestHasMcp,
        skills: record.session.skills,
        commands: record.session.commands,
        hookFormat: record.surfaces.hooks?.format ?? null,
        claudeHooks: record.session.claudeHooks,
      });
    }
    // Off natively: installs imported, removed here, or duplicates. One Onicode could not take
    // over stays the provider's.
    const found = (yield* Ref.get(discovered)) ?? [];
    const failed = new Set(
      (yield* Ref.get(nativeEntries))
        .filter((entry) => entry.state === "failed")
        .map((entry) => nativeKey(entry)),
    );
    const nativeIds = (provider: NativePlugin["provider"]) =>
      found
        .filter((plugin) => plugin.provider === provider && !failed.has(nativeKey(plugin)))
        .map((plugin) => plugin.nativeId);
    return {
      servers,
      plugins,
      nativePluginsOff: { claude: nativeIds("claude"), codex: nativeIds("codex") },
    } satisfies PluginToolsSnapshot;
  }).pipe(Effect.withSpan("PluginService.sessionTools"));

  // Installed plugin directories never change in place, so the rules change only with `records`.
  let rulesCache:
    | {
        readonly records: ReadonlyArray<Plugins.PluginRecord>;
        readonly rules: ReadonlyArray<{ readonly origin: string; readonly text: string }>;
      }
    | undefined;
  const rules = Effect.gen(function* () {
    const current = yield* SubscriptionRef.get(records);
    if (rulesCache?.records === current) return rulesCache.rules;
    const result: Array<{ origin: string; text: string }> = [];
    for (const record of current) {
      if (!record.enabled || record.session.ruleFiles.length === 0) continue;
      const parts: Array<string> = [];
      for (const file of record.session.ruleFiles) {
        const text = yield* fs
          .readFileString(path.join(installedDir(record), ...file.split("/")))
          .pipe(Effect.orElseSucceed(() => ""));
        if (text.trim() !== "") parts.push(text.trim());
      }
      if (parts.length === 0) continue;
      const text = parts.join("\n\n");
      result.push({
        origin: record.name,
        text: text.slice(0, graphemeFloor(text, MAX_RULES_CHARS)),
      });
    }
    rulesCache = { records: current, rules: result };
    return result as ReadonlyArray<{ readonly origin: string; readonly text: string }>;
  }).pipe(Effect.withSpan("PluginService.rules"));

  // Skills of plugins installed before this run, for the store.
  for (const record of loaded) yield* syncSkills(record, record.id);
  // Provider installs come in on their own; a failed scan leaves the store as it was.
  yield* writes
    .withPermits(1)(rescanNative())
    .pipe(
      Effect.catch((error) =>
        Effect.logError("PluginError: provider plugin scan failed", { error }),
      ),
      Effect.forkScoped,
    );

  const serialized = writes.withPermits(1);

  return PluginService.of({
    list,
    get: Effect.fn("PluginService.get")(function* (id) {
      return summarize(yield* findRecord(id), yield* Ref.get(discovered));
    }),
    changes: SubscriptionRef.changes(revision).pipe(Stream.mapEffect(() => list)),
    revision: SubscriptionRef.get(revision),
    inspect: Effect.fn("PluginService.inspect")(
      function* (source) {
        return yield* inspection(yield* stage(source));
      },
      measured("inspect", { args: sourceAttributes }),
    ),
    install: Effect.fn("PluginService.install.serialized")(function* (input) {
      return yield* serialized(install(input));
    }),
    checkUpdate,
    applyUpdate: Effect.fn("PluginService.applyUpdate.serialized")(function* (input) {
      return yield* serialized(applyUpdate(input));
    }),
    setEnabled: Effect.fn("PluginService.setEnabled.serialized")(function* (input) {
      return yield* serialized(setEnabled(input));
    }),
    setConfig: Effect.fn("PluginService.setConfig.serialized")(function* (input) {
      return yield* serialized(setConfig(input));
    }),
    uninstall: Effect.fn("PluginService.uninstall.serialized")(function* (id) {
      return yield* serialized(uninstall(id));
    }),
    discardStaging: Effect.fn("PluginService.discardStaging.byUser")(function* (
      stagingId,
      outcome = "declined",
    ) {
      const entry = (yield* Ref.get(staged)).get(stagingId);
      if (entry !== undefined && outcome !== "abandoned") yield* countUnreviewed(entry, outcome);
      yield* dropStaging(stagingId);
    }),
    rescanNative: serialized(rescanNative()),
    importNative: Effect.fn("PluginService.importNative.serialized")(
      function* (nativeId, provider) {
        return yield* serialized(importNative(nativeId, provider));
      },
    ),
    setShareWithMachines: Effect.fn("PluginService.setShareWithMachines.serialized")(
      function* (input) {
        return yield* serialized(setShareWithMachines(input));
      },
    ),
    clearRemovedSecretProviderReferences: Effect.fn(
      "PluginService.clearRemovedSecretProviderReferences.serialized",
    )(function* (activeProviderIds) {
      return yield* serialized(clearRemovedSecretProviderReferences(activeProviderIds));
    }),
    exportSyncablePlugin: Effect.fn("PluginService.exportSyncablePlugin.serialized")(
      function* (id, options) {
        return yield* serialized(exportSyncablePlugin(id, options));
      },
    ),
    applyApprovedSyncedPlugin: Effect.fn("PluginService.applyApprovedSyncedPlugin.serialized")(
      function* (input) {
        return yield* serialized(applyApprovedSyncedPlugin(input));
      },
    ),
    removeSyncedPlugin: Effect.fn("PluginService.removeSyncedPlugin.serialized")(function* (id) {
      return yield* serialized(removeSyncedPlugin(id));
    }),
    sessionTools,
    rules,
  });
});

export const layer = Layer.effect(PluginService, make);

/** Plugin rules for the instructions block. */
export const layerInstructionRuleSource = Layer.effect(
  InstructionRuleSource,
  Effect.gen(function* () {
    const plugins = yield* PluginService;
    return InstructionRuleSource.of({
      rules: Effect.fn("InstructionRuleSource.rules")(function* () {
        return yield* plugins.rules;
      }),
    });
  }),
);

/** What enabled plugins give sessions; empty where plugins are not provided. */
export const pluginSessionTools = Effect.serviceOption(PluginService).pipe(
  Effect.flatMap((service) =>
    Option.isNone(service) ? Effect.succeed(EMPTY_PLUGIN_TOOLS) : service.value.sessionTools,
  ),
);
