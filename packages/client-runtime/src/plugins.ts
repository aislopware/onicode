import {
  type PluginDelivery,
  pluginDelivery,
  type PluginList,
  type PluginNativeEntry,
  type PluginNativeProvider,
  type PluginProviderGroup,
  type PluginSource,
  type PluginStagingId,
  type PluginSurfaceName,
  type PluginSummary,
  type PluginSurfaces,
  type PluginUserConfigField,
  type PluginUserConfigInput,
  type PluginUserConfigValue,
} from "@onicode/contracts";
import { mFallback, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

/** The provider columns an install review shows, in order. */
export const PLUGIN_PROVIDER_GROUPS: ReadonlyArray<PluginProviderGroup> = [
  "claude",
  "codex",
  "antigravity",
  "other",
];

const SURFACE_ORDER: ReadonlyArray<PluginSurfaceName> = [
  "mcpServers",
  "skills",
  "commands",
  "agents",
  "hooks",
  "rules",
  "lspServers",
  "outputStyles",
  "monitors",
  "bin",
];

export interface PluginDeliveryRow {
  readonly surface: PluginSurfaceName;
  /** Names the plugin gives, or hook events. */
  readonly names: ReadonlyArray<string>;
  readonly delivery: Readonly<Record<PluginProviderGroup, PluginDelivery>>;
}

/** One row per surface the plugin has: what it is and how each provider gets it. */
export function pluginDeliveryRows(surfaces: PluginSurfaces): ReadonlyArray<PluginDeliveryRow> {
  const byGroup = Object.fromEntries(
    PLUGIN_PROVIDER_GROUPS.map((group) => [group, pluginDelivery(surfaces, group)]),
  ) as Record<PluginProviderGroup, ReturnType<typeof pluginDelivery>>;
  return SURFACE_ORDER.flatMap((surface) => {
    const claude = byGroup.claude[surface];
    if (claude === undefined) return [];
    return [
      {
        surface,
        names: surface === "hooks" ? (surfaces.hooks?.events ?? []) : surfaces[surface],
        delivery: {
          claude,
          codex: byGroup.codex[surface] ?? "none",
          antigravity: byGroup.antigravity[surface] ?? "none",
          other: byGroup.other[surface] ?? "none",
        },
      },
    ];
  });
}

const GIT_URL = /^(?:https:\/\/|ssh:\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:(?!\/\/))\S+$/;
const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;

export type PluginSourceProblem = "empty" | "relativePath" | "homePath";

/** What the user typed as a plugin's location: a full folder path or a Git URL. */
export function pluginSourceFromInput(input: {
  readonly location: string;
  readonly ref?: string;
  readonly subdir?: string;
}): { readonly source: PluginSource } | { readonly problem: PluginSourceProblem } {
  const location = input.location.trim();
  if (location === "") return { problem: "empty" };
  if (GIT_URL.test(location)) {
    const ref = input.ref?.trim() ?? "";
    const subdir = input.subdir?.trim() ?? "";
    return {
      source: {
        type: "git",
        url: location,
        ...(ref === "" ? {} : { ref }),
        ...(subdir === "" ? {} : { subdir }),
      },
    };
  }
  if (location.startsWith("~")) return { problem: "homePath" };
  if (!ABSOLUTE_PATH.test(location)) return { problem: "relativePath" };
  return { source: { type: "local", path: location } };
}

/** A settings form's value per key: text for fields, a flag for switches. */
export type PluginConfigDraft = Readonly<Record<string, string | boolean>>;

/**
 * The form's starting values: what is set, or the default. A stored secret is never read back, so
 * its field starts empty (a switch starts unset) and the form keeps it unless the user changes it.
 */
export function pluginConfigDraft(
  fields: ReadonlyArray<PluginUserConfigField>,
  values: Readonly<Record<string, PluginUserConfigValue>> = {},
): PluginConfigDraft {
  const draft: Record<string, string | boolean> = {};
  for (const field of fields) {
    const value = values[field.key];
    if (typeof value === "object" && value.stored) {
      if (field.type !== "boolean") draft[field.key] = "";
      continue;
    }
    const initial = value === undefined || typeof value === "object" ? field.default : value;
    draft[field.key] =
      field.type === "boolean" ? initial === true : initial === undefined ? "" : String(initial);
  }
  return draft;
}

/**
 * What the form sends. A sensitive field left as it started keeps the stored value unless the user
 * cleared it; another field left empty clears it.
 */
export function pluginConfigInput(
  fields: ReadonlyArray<PluginUserConfigField>,
  draft: PluginConfigDraft,
  /** Sensitive settings whose stored value the user chose to remove. */
  cleared: ReadonlyArray<string> = [],
): Readonly<Record<string, PluginUserConfigInput>> {
  const input: Record<string, PluginUserConfigInput> = {};
  for (const field of fields) {
    const value = draft[field.key];
    if (!field.sensitive) input[field.key] = value ?? "";
    else if (value !== undefined && value !== "") input[field.key] = value;
    else input[field.key] = cleared.includes(field.key) ? "" : { stored: true };
  }
  return input;
}

/** Required settings the form leaves without a value, counting a stored secret as one. */
export function pluginConfigMissing(
  fields: ReadonlyArray<PluginUserConfigField>,
  draft: PluginConfigDraft,
  values: Readonly<Record<string, PluginUserConfigValue>> = {},
): ReadonlyArray<string> {
  return fields
    .filter((field) => {
      if (!field.required || field.type === "boolean") return false;
      const typed = draft[field.key];
      if (typeof typed === "string" && typed.trim() !== "") return false;
      const current = values[field.key];
      return !(field.sensitive && typeof current === "object" && current.stored);
    })
    .map((field) => field.key);
}

/** Whether a settings form may offer to remove a field's stored secret: optional ones only. */
export function pluginConfigClearable(
  field: PluginUserConfigField,
  values: Readonly<Record<string, PluginUserConfigValue>>,
): boolean {
  const value = values[field.key];
  return field.sensitive && !field.required && typeof value === "object" && value.stored;
}

/**
 * The one fetched copy a plugin review holds until it is installed, applied or dropped. A copy
 * that arrives after the review closed is dropped at once, so none waits on the server to expire.
 */
export function pluginStagingHolder(discard: (stagingId: PluginStagingId) => void) {
  let held: PluginStagingId | null = null;
  let closed = false;
  const drop = () => {
    if (held !== null) discard(held);
    held = null;
  };
  return {
    /** Keeps a fetched copy; false when the review closed meanwhile and the copy was dropped. */
    hold: (stagingId: PluginStagingId): boolean => {
      if (closed) {
        discard(stagingId);
        return false;
      }
      if (held !== stagingId) drop();
      held = stagingId;
      return true;
    },
    /** The copy was installed or applied, so nothing is left to drop. */
    release: () => {
      held = null;
    },
    /** Drops the held copy; the review stays open for another fetch. */
    drop,
    /** Opens again after a close, as a remount does. */
    open: () => {
      closed = false;
    },
    /** The review is gone: drops its copy, and any copy still on its way when it lands. */
    close: () => {
      closed = true;
      drop();
    },
  };
}

export type PluginStagingHolder = ReturnType<typeof pluginStagingHolder>;

/** Provider installs waiting on the user: removed here, a name taken, or unreadable. */
export function pluginNativeAttention(
  list: PluginList | undefined,
): ReadonlyArray<PluginNativeEntry> {
  return (list?.native ?? []).filter((entry) => entry.state !== "imported");
}

const NATIVE_PROVIDER_NAMES: Readonly<Record<PluginNativeProvider, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  antigravity: "Antigravity",
};

/** How the provider install a plugin was copied from changed since; null when it did not. */
export function pluginNativeChangeNote(
  plugin: Pick<PluginSummary, "source" | "nativeChange">,
  resolve: M = mFallback,
): string | null {
  if (plugin.source.type !== "native" || plugin.nativeChange === undefined) return null;
  const provider = NATIVE_PROVIDER_NAMES[plugin.source.provider];
  return (
    resolve(
      plugin.nativeChange === "updated"
        ? msg`${{ provider }} has a newer version. Check for update to review it.`
        : msg`${{ provider }} no longer has it installed. Onicode still uses this copy.`,
    ) ?? null
  );
}

/** What a plugin brings, counted: "2 skills, 1 command, hooks"; empty when it brings nothing. */
export function pluginSurfaceSummary(surfaces: PluginSurfaces, resolve: M = mFallback): string {
  const counted = (total: number, message: (count: number) => Parameters<M>[0]): string | null =>
    total > 0 ? (resolve(message(total)) ?? null) : null;
  return [
    counted(
      surfaces.skills.length,
      (count) =>
        msg`${plural({ count }, { one: part`${{ count }} skill`, other: part`${{ count }} skills` })}`,
    ),
    counted(
      surfaces.commands.length,
      (count) =>
        msg`${plural({ count }, { one: part`${{ count }} command`, other: part`${{ count }} commands` })}`,
    ),
    counted(
      surfaces.agents.length,
      (count) =>
        msg`${plural({ count }, { one: part`${{ count }} subagent`, other: part`${{ count }} subagents` })}`,
    ),
    counted(
      surfaces.mcpServers.length,
      (count) =>
        msg`${plural({ count }, { one: part`${{ count }} MCP server`, other: part`${{ count }} MCP servers` })}`,
    ),
    counted(
      surfaces.rules.length,
      (count) =>
        msg`${plural({ count }, { one: part`${{ count }} rule`, other: part`${{ count }} rules` })}`,
    ),
    counted(
      surfaces.lspServers.length,
      (count) =>
        msg`${plural({ count }, { one: part`${{ count }} language server`, other: part`${{ count }} language servers` })}`,
    ),
    counted(
      surfaces.outputStyles.length,
      (count) =>
        msg`${plural({ count }, { one: part`${{ count }} output style`, other: part`${{ count }} output styles` })}`,
    ),
    counted(
      surfaces.monitors.length,
      (count) =>
        msg`${plural({ count }, { one: part`${{ count }} monitor`, other: part`${{ count }} monitors` })}`,
    ),
    counted(
      surfaces.bin.length,
      (count) =>
        msg`${plural({ count }, { one: part`${{ count }} command-line tool`, other: part`${{ count }} command-line tools` })}`,
    ),
    surfaces.hooks === null ? null : resolve(msg("hooks")),
  ]
    .filter((entry) => entry !== null)
    .join(", ");
}
