import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/**
 * Onicode's skill store is the one managed list of skills. It holds skills installed into
 * `<userdata>/skills/<slug>/` (the Agent Skills layout) and links the skills already in each
 * provider's own folders read-only, never moving or editing them. Every provider session gets
 * every skill once: a provider loads its own folders, Onicode delivers the rest.
 */

/** A folder name every provider accepts and the composer grammar can invoke as `$slug`. */
export const SKILL_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const SkillSlug = TrimmedNonEmptyString.check(Schema.isPattern(SKILL_SLUG_PATTERN));
export type SkillSlug = typeof SkillSlug.Type;

/** Where an Onicode skill came from, so it can be updated and shown with a badge. */
export const SkillSource = Schema.Union([
  Schema.TaggedStruct("git", {
    url: TrimmedNonEmptyString,
    ref: Schema.optionalKey(TrimmedNonEmptyString),
    subpath: Schema.optionalKey(TrimmedNonEmptyString),
    /** The commit installed, when the fetch reported one. */
    commit: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  /** A skills.sh registry entry, `owner/repo@skill`. */
  Schema.TaggedStruct("registry", {
    id: TrimmedNonEmptyString,
    url: TrimmedNonEmptyString,
    commit: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.TaggedStruct("local", { path: TrimmedNonEmptyString }),
  /** Copied from a provider's own skill folder. */
  Schema.TaggedStruct("imported", {
    driver: ProviderDriverKind,
    path: TrimmedNonEmptyString,
  }),
  /** In a provider's own folder, linked read-only: Onicode never moves or edits it. */
  Schema.TaggedStruct("native", {
    driver: ProviderDriverKind,
    path: TrimmedNonEmptyString,
  }),
  /** Part of an installed plugin, which owns the files. */
  Schema.TaggedStruct("plugin", {
    pluginId: TrimmedNonEmptyString,
    pluginName: TrimmedNonEmptyString,
  }),
]);
export type SkillSource = typeof SkillSource.Type;

/** How one provider sees a skill. */
export const SkillProviderView = Schema.Struct({
  instanceId: ProviderInstanceId,
  /** The provider's own scope for a native skill: "user", "project", "plugin"… */
  scope: Schema.optionalKey(Schema.String),
  /** The provider's own skill of the same name wins, so this Onicode skill is left out there. */
  shadowed: Schema.optionalKey(Schema.Boolean),
  /** Onicode hands a linked skill to this provider, which doesn't load that folder itself. */
  delivered: Schema.optionalKey(Schema.Boolean),
  /** Switching it off does not reach this provider, such as a skill inside an Antigravity plugin. */
  switchUnsupported: Schema.optionalKey(Schema.Boolean),
});
export type SkillProviderView = typeof SkillProviderView.Type;

/** `onicode`: installed into the store; `native`: linked from a provider's folder; `mcp`: an upstream MCP server's. */
export const SkillOrigin = Schema.Literals(["onicode", "native", "mcp"]);
export type SkillOrigin = typeof SkillOrigin.Type;

export const SkillRow = Schema.Struct({
  /** The name agents invoke it with. */
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  origin: SkillOrigin,
  /** Richer origin display label (e.g. plugin or driver name) without extending strict `SkillOrigin`. */
  originLabel: Schema.optionalKey(Schema.String),
  /** Extra origin detail (e.g. plugin id, source path/URL, or MCP skill URI). */
  originDetail: Schema.optionalKey(Schema.String),
  /** Onicode skills: the store folder. */
  slug: Schema.optionalKey(SkillSlug),
  source: Schema.optionalKey(SkillSource),
  installedAt: Schema.optionalKey(IsoDateTime),
  updatedAt: Schema.optionalKey(IsoDateTime),
  /** Upstream MCP skills: the hub server that offers it. */
  mcpServer: Schema.optionalKey(Schema.String),
  /** Linked skills: the SKILL.md in the provider's folder, which `skills.import` copies. */
  path: Schema.optionalKey(Schema.String),
  /** Linked skills: the provider whose folder holds it. */
  driver: Schema.optionalKey(ProviderDriverKind),
  /** Every enabled provider, and how each gets it. */
  providers: Schema.Array(SkillProviderView),
  /** On in settings (environment, then project). */
  settingsEnabled: Schema.Boolean,
  /** On for the thread asked about, its own switches included. */
  enabled: Schema.Boolean,
});
export type SkillRow = typeof SkillRow.Type;

export const SkillsList = Schema.Struct({
  /** Increases on every store change. */
  revision: Schema.Number,
  skills: Schema.Array(SkillRow),
});
export type SkillsList = typeof SkillsList.Type;

export const SkillsListInput = Schema.Struct({
  threadId: Schema.optional(ThreadId),
  projectId: Schema.optional(ProjectId),
});
export type SkillsListInput = typeof SkillsListInput.Type;

// ── Install and update ───────────────────────────────────────────────

/** A source as typed: a git or HTTPS URL, `owner/repo[@skill]`, a registry id, or an absolute folder. */
export const SkillSourceInput = Schema.Struct({
  source: TrimmedNonEmptyString,
  /** A branch, tag or commit to pin a git source to. */
  ref: Schema.optional(TrimmedNonEmptyString),
});
export type SkillSourceInput = typeof SkillSourceInput.Type;

export const SkillPreviewEntry = Schema.Struct({
  /** The name the source declares. */
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  /** Where it lives inside the source. */
  path: Schema.optionalKey(Schema.String),
  /** The store folder it would get. */
  slug: Schema.String,
  /** An installed Onicode skill already uses that folder. */
  slugTaken: Schema.Boolean,
  /** Its description is longer than providers list (1,024 characters). */
  longDescription: Schema.optionalKey(Schema.Boolean),
});
export type SkillPreviewEntry = typeof SkillPreviewEntry.Type;

export const SkillPreview = Schema.Struct({
  /** Passed back to install exactly what was previewed. */
  token: TrimmedNonEmptyString,
  source: SkillSource,
  skills: Schema.Array(SkillPreviewEntry),
});
export type SkillPreview = typeof SkillPreview.Type;

export const SkillInstallInput = Schema.Struct({
  token: TrimmedNonEmptyString,
  /** Names from the preview; all when absent. */
  skills: Schema.optional(Schema.Array(Schema.String)),
  /** New store folders, keyed by the name the source declares. */
  rename: Schema.optional(Schema.Record(Schema.String, SkillSlug)),
});
export type SkillInstallInput = typeof SkillInstallInput.Type;

export const SkillInstallResult = Schema.Struct({
  installed: Schema.Array(SkillSlug),
});
export type SkillInstallResult = typeof SkillInstallResult.Type;

export const SkillFileChange = Schema.Struct({
  path: Schema.String,
  status: Schema.Literals(["added", "removed", "changed"]),
  /** A unified diff; absent for binary or very large files. */
  diff: Schema.optionalKey(Schema.String),
  binary: Schema.optionalKey(Schema.Boolean),
});
export type SkillFileChange = typeof SkillFileChange.Type;

export const SkillUpdateCheck = Schema.Struct({
  slug: SkillSlug,
  upToDate: Schema.Boolean,
  /** Present when there is something to apply. */
  token: Schema.optionalKey(TrimmedNonEmptyString),
  files: Schema.Array(SkillFileChange),
});
export type SkillUpdateCheck = typeof SkillUpdateCheck.Type;

export const SkillSlugInput = Schema.Struct({ slug: SkillSlug });
export type SkillSlugInput = typeof SkillSlugInput.Type;

export const SkillApplyUpdateInput = Schema.Struct({
  slug: SkillSlug,
  token: TrimmedNonEmptyString,
});
export type SkillApplyUpdateInput = typeof SkillApplyUpdateInput.Type;

export const SkillImportInput = Schema.Struct({
  /** A provider-listed SKILL.md path, as `SkillRow.providers` and provider snapshots give it. */
  path: TrimmedNonEmptyString,
  driver: ProviderDriverKind,
  slug: Schema.optional(SkillSlug),
});
export type SkillImportInput = typeof SkillImportInput.Type;

/** Switches a skill for the environment, or for one project when `projectId` is given. */
export const SkillSetEnabledInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  projectId: Schema.optional(ProjectId),
});
export type SkillSetEnabledInput = typeof SkillSetEnabledInput.Type;

export const SkillSearchInput = Schema.Struct({
  query: TrimmedNonEmptyString,
  limit: Schema.optional(Schema.Number),
});
export type SkillSearchInput = typeof SkillSearchInput.Type;

export const SkillRegistryHit = Schema.Struct({
  name: Schema.String,
  /** Pass as `source` to preview it. */
  source: Schema.String,
  installs: Schema.optionalKey(Schema.Number),
  url: Schema.optionalKey(Schema.String),
});
export type SkillRegistryHit = typeof SkillRegistryHit.Type;

export const SkillSearchResult = Schema.Struct({ skills: Schema.Array(SkillRegistryHit) });
export type SkillSearchResult = typeof SkillSearchResult.Type;

export const SkillReadInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  /** A file inside the skill folder; SKILL.md when absent. */
  file: Schema.optional(TrimmedNonEmptyString),
  threadId: Schema.optional(ThreadId),
  projectId: Schema.optional(ProjectId),
});
export type SkillReadInput = typeof SkillReadInput.Type;

export const SkillFileRead = Schema.Struct({
  name: Schema.String,
  origin: SkillOrigin,
  /** Richer origin display label without extending strict `SkillOrigin`. */
  originLabel: Schema.optionalKey(Schema.String),
  /** Extra origin detail without extending strict `SkillOrigin`. */
  originDetail: Schema.optionalKey(Schema.String),
  /** The folder on the environment, absent for an MCP skill. */
  directory: Schema.optionalKey(Schema.String),
  file: Schema.String,
  text: Schema.String,
  truncated: Schema.optionalKey(Schema.Boolean),
  /** Other files in the skill, relative to its folder. */
  files: Schema.Array(Schema.String),
});
export type SkillFileRead = typeof SkillFileRead.Type;

export const SkillsErrorReason = Schema.Literals([
  "not-found",
  "slug-taken",
  "invalid-source",
  "fetch-failed",
  "no-skills",
  "too-large",
  "stale-token",
  "read-only",
  "io",
]);
export type SkillsErrorReason = typeof SkillsErrorReason.Type;

export class SkillsError extends Schema.TaggedError<SkillsError>()("SkillsError", {
  reason: SkillsErrorReason,
  message: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {}
