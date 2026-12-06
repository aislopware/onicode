import {
  type PluginDelivery,
  pluginDelivery,
  type PluginList,
  type PluginNativeEntry,
  type PluginNativeProvider,
  type PluginProviderGroup,
  type PluginSource,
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

/** The form's starting values: what is set, or the default; sensitive fields start empty. */
export function pluginConfigDraft(
  fields: ReadonlyArray<PluginUserConfigField>,
  values: Readonly<Record<string, PluginUserConfigValue>> = {},
): PluginConfigDraft {
  const draft: Record<string, string | boolean> = {};
  for (const field of fields) {
    const value = values[field.key];
    const initial = value === undefined || typeof value === "object" ? field.default : value;
    draft[field.key] =
      field.type === "boolean" ? initial === true : initial === undefined ? "" : String(initial);
  }
  return draft;
}

/**
 * What the form sends. A sensitive field left empty keeps the stored value; another field left
 * empty clears it.
 */
export function pluginConfigInput(
  fields: ReadonlyArray<PluginUserConfigField>,
  draft: PluginConfigDraft,
): Readonly<Record<string, PluginUserConfigInput>> {
  const input: Record<string, PluginUserConfigInput> = {};
  for (const field of fields) {
    const value = draft[field.key];
    if (typeof value === "boolean") input[field.key] = value;
    else if (field.sensitive && (value ?? "") === "") input[field.key] = { stored: true };
    else input[field.key] = value ?? "";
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
