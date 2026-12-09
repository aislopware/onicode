import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SecretReference } from "./secretReference.ts";

/**
 * Plugins the user installs into an environment: a folder in one of the plugin formats agents use,
 * copied in whole after the user approves what it runs. Onicode serves its MCP servers, delivers
 * the rest to each provider that loads plugins, and stores records outside settings.
 */

const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const PluginId = TrimmedNonEmptyString.check(Schema.isPattern(PLUGIN_ID_PATTERN)).pipe(
  Schema.brand("PluginId"),
);
export type PluginId = typeof PluginId.Type;

/** A plugin id from a manifest name: lowercase letters, digits and `-`. Empty when nothing fits. */
export function pluginIdFromName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

export const PluginStagingId = TrimmedNonEmptyString.pipe(Schema.brand("PluginStagingId"));
export type PluginStagingId = typeof PluginStagingId.Type;

/** A provider whose own plugin installs Onicode imports. */
export const PluginNativeProvider = Schema.Literals(["claude", "antigravity", "codex", "cursor"]);
export type PluginNativeProvider = typeof PluginNativeProvider.Type;

export const PluginSource = Schema.Union([
  Schema.Struct({ type: Schema.Literal("local"), path: TrimmedNonEmptyString }),
  /** Copied from a provider's own install; Onicode turns that copy off in its sessions. */
  Schema.Struct({
    type: Schema.Literal("native"),
    provider: PluginNativeProvider,
    /** The provider's id for it, such as `name@marketplace`. */
    nativeId: TrimmedNonEmptyString,
    path: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("git"),
    url: TrimmedNonEmptyString,
    /** A branch, tag or full commit; the remote's default branch when absent. */
    ref: Schema.optionalKey(TrimmedNonEmptyString),
    /** The plugin's folder inside the repository. */
    subdir: Schema.optionalKey(TrimmedNonEmptyString),
  }),
]);
export type PluginSource = typeof PluginSource.Type;

export const PluginFormat = Schema.Literals([
  "claude",
  "agentPlugins",
  "antigravity",
  "codex",
  "cursor",
]);
export type PluginFormat = typeof PluginFormat.Type;

export const PluginHooks = Schema.Struct({
  /** Claude's `hooks/hooks.json` (also Codex's), or Antigravity's root `hooks.json`. */
  format: Schema.Literals(["claude", "antigravity"]),
  events: Schema.Array(Schema.String),
});
export type PluginHooks = typeof PluginHooks.Type;

/** What a plugin contributes, by name. */
export const PluginSurfaces = Schema.Struct({
  skills: Schema.Array(Schema.String),
  commands: Schema.Array(Schema.String),
  agents: Schema.Array(Schema.String),
  hooks: Schema.NullOr(PluginHooks),
  /** Server names as the plugin declares them. */
  mcpServers: Schema.Array(Schema.String),
  rules: Schema.Array(Schema.String),
  lspServers: Schema.Array(Schema.String),
  outputStyles: Schema.Array(Schema.String),
  monitors: Schema.Array(Schema.String),
  /** Commands the plugin adds to the agent's PATH. */
  bin: Schema.Array(Schema.String),
});
export type PluginSurfaces = typeof PluginSurfaces.Type;

export const PluginSurfaceName = Schema.Literals([
  "skills",
  "commands",
  "agents",
  "hooks",
  "mcpServers",
  "rules",
  "lspServers",
  "outputStyles",
  "monitors",
  "bin",
]);
export type PluginSurfaceName = typeof PluginSurfaceName.Type;

/**
 * How one provider gets a surface: from the plugin copy itself, converted by Onicode, served by
 * Onicode (MCP servers, and skills or rules through Onicode's own stores), or not at all.
 */
export const PluginDelivery = Schema.Literals(["native", "converted", "onicode", "none"]);
export type PluginDelivery = typeof PluginDelivery.Type;

export const PluginProviderGroup = Schema.Literals(["claude", "antigravity", "codex", "other"]);
export type PluginProviderGroup = typeof PluginProviderGroup.Type;

const SURFACE_DELIVERY: Readonly<
  Record<PluginSurfaceName, Readonly<Record<PluginProviderGroup, PluginDelivery>>>
> = {
  mcpServers: { claude: "onicode", antigravity: "onicode", codex: "onicode", other: "onicode" },
  skills: { claude: "native", antigravity: "native", codex: "native", other: "onicode" },
  commands: { claude: "native", antigravity: "converted", codex: "converted", other: "none" },
  agents: { claude: "native", antigravity: "native", codex: "none", other: "none" },
  rules: { claude: "onicode", antigravity: "onicode", codex: "onicode", other: "onicode" },
  hooks: { claude: "none", antigravity: "none", codex: "none", other: "none" },
  lspServers: { claude: "native", antigravity: "none", codex: "none", other: "none" },
  outputStyles: { claude: "native", antigravity: "none", codex: "none", other: "none" },
  monitors: { claude: "native", antigravity: "none", codex: "none", other: "none" },
  bin: { claude: "native", antigravity: "none", codex: "none", other: "none" },
};

/** Each provider only runs hooks written in its own format. */
const HOOK_DELIVERY: Readonly<
  Record<PluginHooks["format"], Readonly<Record<PluginProviderGroup, PluginDelivery>>>
> = {
  claude: { claude: "native", antigravity: "none", codex: "converted", other: "none" },
  antigravity: { claude: "none", antigravity: "native", codex: "none", other: "none" },
};

/** How a provider group gets each surface the plugin has. Surfaces it lacks are left out. */
export function pluginDelivery(
  surfaces: PluginSurfaces,
  group: PluginProviderGroup,
): Partial<Record<PluginSurfaceName, PluginDelivery>> {
  const result: Partial<Record<PluginSurfaceName, PluginDelivery>> = {};
  for (const name of PluginSurfaceName.literals) {
    if (name === "hooks") {
      if (surfaces.hooks !== null) result.hooks = HOOK_DELIVERY[surfaces.hooks.format][group];
      continue;
    }
    if (surfaces[name].length > 0) result[name] = SURFACE_DELIVERY[name][group];
  }
  return result;
}

/** A setting the plugin asks for, from Claude's `userConfig`. */
export const PluginUserConfigField = Schema.Struct({
  key: TrimmedNonEmptyString,
  title: Schema.String,
  description: Schema.optionalKey(Schema.String),
  type: Schema.Literals(["string", "number", "boolean", "directory", "file"]),
  sensitive: Schema.Boolean,
  required: Schema.Boolean,
  default: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
});
export type PluginUserConfigField = typeof PluginUserConfigField.Type;

/** A value as the client sends it: a literal, a secret reference, or "keep the stored one". */
export const PluginUserConfigInput = Schema.Union([
  Schema.String,
  Schema.Number,
  Schema.Boolean,
  Schema.Struct({
    stored: Schema.Literal(true),
    secret: Schema.optionalKey(SecretReference),
  }),
]);
export type PluginUserConfigInput = typeof PluginUserConfigInput.Type;

/** A value as clients see it: a sensitive one carries `{ stored: true }` and an optional reference. */
export const PluginUserConfigValue = Schema.Union([
  Schema.String,
  Schema.Number,
  Schema.Boolean,
  Schema.Struct({
    stored: Schema.Boolean,
    secret: Schema.optionalKey(SecretReference),
  }),
]);
export type PluginUserConfigValue = typeof PluginUserConfigValue.Type;

export const PluginSyncedFrom = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
});
export type PluginSyncedFrom = typeof PluginSyncedFrom.Type;

export const PluginSummary = Schema.Struct({
  id: PluginId,
  name: Schema.String,
  version: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  format: PluginFormat,
  source: PluginSource,
  /** The commit a git source was installed from. */
  commit: Schema.optionalKey(Schema.String),
  enabled: Schema.Boolean,
  surfaces: PluginSurfaces,
  /** The MCP servers Onicode serves for it, by the name agents see. */
  mcpServerNames: Schema.Array(Schema.String),
  executables: Schema.Array(Schema.String),
  userConfigFields: Schema.Array(PluginUserConfigField),
  userConfig: Schema.Record(Schema.String, PluginUserConfigValue),
  /** Required settings without a value; the plugin's MCP servers wait for them. */
  missingConfig: Schema.Array(Schema.String),
  warnings: Schema.Array(Schema.String),
  installedAt: Schema.String,
  updatedAt: Schema.String,
  /**
   * Since a provider install was copied: `updated` when the provider moved it to another version
   * (checking for an update reviews it), `removed` when the provider no longer has it.
   */
  nativeChange: Schema.optionalKey(Schema.Literals(["updated", "removed"])),
  /** Present when installed through a Sync Profile without widening `PluginSource`. */
  syncedFrom: Schema.optionalKey(PluginSyncedFrom),
  /** Whether a native-imported plugin is explicitly shared with synced machines. */
  shareWithMachines: Schema.optionalKey(Schema.Boolean),
});
export type PluginSummary = typeof PluginSummary.Type;

export const PluginFile = Schema.Struct({
  path: Schema.String,
  size: Schema.Number,
  executable: Schema.Boolean,
});
export type PluginFile = typeof PluginFile.Type;

export const PluginUpdateChanges = Schema.Struct({
  fromVersion: Schema.optionalKey(Schema.String),
  added: Schema.Array(Schema.String),
  removed: Schema.Array(Schema.String),
  modified: Schema.Array(Schema.String),
  executablesAdded: Schema.Array(Schema.String),
  surfacesChanged: Schema.Array(PluginSurfaceName),
  /** False when the fetched copy is the installed one. */
  changed: Schema.Boolean,
});
export type PluginUpdateChanges = typeof PluginUpdateChanges.Type;

/** A fetched plugin awaiting the user's approval. */
export const PluginInspection = Schema.Struct({
  stagingId: PluginStagingId,
  id: PluginId,
  name: Schema.String,
  version: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  format: PluginFormat,
  source: PluginSource,
  commit: Schema.optionalKey(Schema.String),
  surfaces: PluginSurfaces,
  executables: Schema.Array(Schema.String),
  files: Schema.Array(PluginFile),
  fileCount: Schema.Number,
  totalBytes: Schema.Number,
  warnings: Schema.Array(Schema.String),
  userConfigFields: Schema.Array(PluginUserConfigField),
  /** Set when this would replace an installed plugin. */
  update: Schema.optionalKey(PluginUpdateChanges),
});
export type PluginInspection = typeof PluginInspection.Type;

/** A plugin a provider has installed itself, and what Onicode did with it. */
export const PluginNativeEntry = Schema.Struct({
  provider: PluginNativeProvider,
  nativeId: Schema.String,
  name: Schema.String,
  path: Schema.String,
  /**
   * `imported`: in the store as `pluginId`. `duplicate`: another plugin of that name is.
   * `dismissed`: the user uninstalled it here. `failed`: it could not be read (`detail`).
   */
  state: Schema.Literals(["imported", "duplicate", "dismissed", "failed"]),
  pluginId: Schema.optionalKey(PluginId),
  detail: Schema.optionalKey(Schema.String),
});
export type PluginNativeEntry = typeof PluginNativeEntry.Type;

export const PluginList = Schema.Struct({
  plugins: Schema.Array(PluginSummary),
  /** Provider installs found on this machine; absent from servers that predate imports. */
  native: Schema.optionalKey(Schema.Array(PluginNativeEntry)),
});
export type PluginList = typeof PluginList.Type;

export const PluginInspectInput = Schema.Struct({ source: PluginSource });
export const PluginInstallInput = Schema.Struct({
  stagingId: PluginStagingId,
  userConfig: Schema.Record(Schema.String, PluginUserConfigInput).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
});
export const PluginIdInput = Schema.Struct({ id: PluginId });
export const PluginApplyUpdateInput = Schema.Struct({ id: PluginId, stagingId: PluginStagingId });
export const PluginSetEnabledInput = Schema.Struct({ id: PluginId, enabled: Schema.Boolean });
export const PluginSetConfigInput = Schema.Struct({
  id: PluginId,
  userConfig: Schema.Record(Schema.String, PluginUserConfigInput),
});
export const PluginStagingInput = Schema.Struct({ stagingId: PluginStagingId });
export const PluginImportNativeInput = Schema.Struct({
  nativeId: TrimmedNonEmptyString,
  /** Which provider's install, when two providers list the same id. */
  provider: Schema.optionalKey(PluginNativeProvider),
});

export const PluginErrorReason = Schema.Literals([
  "not_found",
  "exists",
  "invalid_source",
  "fetch_failed",
  "no_manifest",
  "invalid_manifest",
  "too_large",
  "unsafe_symlink",
  "staging_expired",
  "invalid_config",
  "storage",
]);
export type PluginErrorReason = typeof PluginErrorReason.Type;

export class PluginError extends Schema.TaggedError<PluginError>()("PluginError", {
  reason: PluginErrorReason,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
