import {
  PluginError,
  type PluginFormat,
  type PluginHooks,
  type PluginSurfaces,
  type PluginUserConfigField,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { PluginTreeFile } from "./PluginTree.ts";

export const AGENT_PLUGINS_SCHEMA_1_0 =
  "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";

/** Manifest locations, in the order a format is recognized. */
const MANIFESTS: ReadonlyArray<{
  readonly path: string;
  readonly format: PluginFormat;
  /** Root `plugin.json` is Agent Plugins only with its `$schema`; otherwise Antigravity's own. */
  readonly root?: true;
}> = [
  { path: "plugin.json", format: "agentPlugins", root: true },
  { path: ".claude-plugin/plugin.json", format: "claude" },
  { path: ".antigravity-plugin/plugin.json", format: "antigravity" },
  { path: ".gemini-plugin/plugin.json", format: "antigravity" },
  { path: ".codex-plugin/plugin.json", format: "codex" },
  { path: ".cursor-plugin/plugin.json", format: "cursor" },
];

/** Claude-shaped hooks: event → matcher groups. */
export type ClaudeHookEvents = Readonly<Record<string, ReadonlyArray<ClaudeHookGroup>>>;
export interface ClaudeHookGroup {
  readonly matcher?: string;
  readonly hooks: ReadonlyArray<Readonly<Record<string, unknown>>>;
}

/** A plugin MCP server as declared, before Onicode maps it. */
export interface PluginMcpEntry {
  readonly name: string;
  readonly config: Readonly<Record<string, unknown>>;
}

export interface PluginAnalysis {
  readonly format: PluginFormat;
  /** The manifest file, relative; absent for a Claude plugin without one. */
  readonly manifestPath: string | undefined;
  readonly manifest: Readonly<Record<string, unknown>>;
  readonly name: string;
  readonly version: string | undefined;
  readonly description: string | undefined;
  readonly surfaces: PluginSurfaces;
  /** Skill folders, relative, by the skill's name. */
  readonly skillDirs: ReadonlyArray<{ readonly name: string; readonly dir: string }>;
  /** Command files, relative, by the name the command is invoked with. */
  readonly commandFiles: ReadonlyArray<{ readonly name: string; readonly file: string }>;
  readonly ruleFiles: ReadonlyArray<string>;
  /** Claude-format hooks with the manifest's inline ones merged in; empty for other formats. */
  readonly claudeHooks: ClaudeHookEvents;
  /** Files the provider copies must leave out because Onicode serves what they declare. */
  readonly mcpFiles: ReadonlyArray<string>;
  readonly mcpServers: ReadonlyArray<PluginMcpEntry>;
  readonly userConfigFields: ReadonlyArray<PluginUserConfigField>;
  readonly executables: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringList = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === "string")
      : [];

/** A manifest path as a relative folder or file inside the plugin, or undefined when it leaves it. */
export function pluginRelativePath(value: string): string | undefined {
  const parts: Array<string> = [];
  for (const part of value.replaceAll("\\", "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") return undefined;
    parts.push(part);
  }
  return parts.join("/");
}

/** `name` and `description` from a Markdown file's leading YAML block. */
export function markdownFrontmatter(markdown: string): {
  readonly name?: string;
  readonly description?: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (match === null) return {};
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const field = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (field === null) continue;
    fields[field[1]!] = field[2]!.trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return {
    ...(fields.name ? { name: fields.name } : {}),
    ...(fields.description ? { description: fields.description } : {}),
  };
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Claude-format hook events from a hooks file or an inline manifest value. */
function claudeHookEvents(value: unknown): ClaudeHookEvents {
  if (!isRecord(value)) return {};
  const events = isRecord(value.hooks) ? value.hooks : value;
  const result: Record<string, Array<ClaudeHookGroup>> = {};
  for (const [event, groups] of Object.entries(events)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!isRecord(group) || !Array.isArray(group.hooks)) continue;
      // Own keys only: an event named `toString` must not reach Object.prototype.
      (Object.hasOwn(result, event) ? result[event]! : (result[event] = [])).push({
        ...(typeof group.matcher === "string" ? { matcher: group.matcher } : {}),
        hooks: group.hooks.filter(isRecord),
      });
    }
  }
  return result;
}

/** Event names and commands of Antigravity's `hooks.json`: named hooks, each with its events. */
function antigravityHooks(value: unknown) {
  const events = new Set<string>();
  const commands: Array<{ event: string; command: string }> = [];
  if (!isRecord(value)) return { events: [], commands };
  for (const spec of Object.values(value)) {
    if (!isRecord(spec)) continue;
    for (const [event, handlers] of Object.entries(spec)) {
      if (!Array.isArray(handlers)) continue;
      events.add(event);
      for (const handler of handlers) {
        if (!isRecord(handler)) continue;
        const nested = Array.isArray(handler.hooks) ? handler.hooks.filter(isRecord) : [handler];
        for (const entry of nested) {
          if (typeof entry.command === "string") commands.push({ event, command: entry.command });
        }
      }
    }
  }
  return { events: [...events].toSorted(), commands };
}

function mcpEntries(value: unknown): ReadonlyArray<PluginMcpEntry> {
  if (!isRecord(value)) return [];
  const servers = isRecord(value.mcpServers) ? value.mcpServers : value;
  return Object.entries(servers).flatMap(([name, config]) =>
    isRecord(config) ? [{ name, config }] : [],
  );
}

function userConfigFields(value: unknown): ReadonlyArray<PluginUserConfigField> {
  if (!isRecord(value)) return [];
  const types = new Set(["string", "number", "boolean", "directory", "file"]);
  return Object.entries(value).flatMap(([key, raw]): Array<PluginUserConfigField> => {
    if (!isRecord(raw) || key.trim() === "") return [];
    const type =
      typeof raw.type === "string" && types.has(raw.type)
        ? (raw.type as PluginUserConfigField["type"])
        : "string";
    const defaultValue =
      typeof raw.default === "string" ||
      typeof raw.default === "number" ||
      typeof raw.default === "boolean"
        ? raw.default
        : undefined;
    return [
      {
        key,
        title: typeof raw.title === "string" && raw.title.trim() !== "" ? raw.title : key,
        ...(typeof raw.description === "string" ? { description: raw.description } : {}),
        type,
        sensitive: raw.sensitive === true,
        required: raw.required === true,
        ...(defaultValue === undefined ? {} : { default: defaultValue }),
      },
    ];
  });
}

/** Where a plugin's format puts each component by default. */
const DEFAULTS: Readonly<
  Record<
    PluginFormat,
    {
      readonly skills: string;
      readonly commands?: string;
      readonly agents?: string;
      readonly rules?: string;
      readonly mcp: ReadonlyArray<string>;
      readonly hooks?: { readonly file: string; readonly format: PluginHooks["format"] };
      readonly lsp?: string;
      readonly outputStyles?: string;
    }
  >
> = {
  claude: {
    skills: "skills",
    commands: "commands",
    agents: "agents",
    mcp: [".mcp.json"],
    hooks: { file: "hooks/hooks.json", format: "claude" },
    lsp: ".lsp.json",
    outputStyles: "output-styles",
  },
  codex: {
    skills: "skills",
    commands: "commands",
    mcp: [".mcp.json"],
    hooks: { file: "hooks/hooks.json", format: "claude" },
  },
  cursor: {
    skills: "skills",
    commands: "commands",
    agents: "agents",
    rules: "rules",
    mcp: [".mcp.json", "mcp.json"],
    hooks: { file: "hooks/hooks.json", format: "claude" },
  },
  agentPlugins: { skills: "skills", mcp: ["mcp.json"] },
  antigravity: {
    skills: "skills",
    agents: "agents",
    rules: "rules",
    mcp: ["mcp_config.json"],
    hooks: { file: "hooks.json", format: "antigravity" },
  },
};

/**
 * Reads what a plugin folder contributes. `files` is the copied tree (relative paths), so every
 * read stays inside it.
 */
export const analyzePlugin = Effect.fn("PluginManifest.analyze")(function* (input: {
  readonly root: string;
  readonly files: ReadonlyArray<PluginTreeFile>;
  /** The name to use when a Claude plugin has no manifest. */
  readonly fallbackName: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const paths = new Set(input.files.map((file) => file.path));
  const read = (relative: string) =>
    paths.has(relative)
      ? fs
          .readFileString(path.join(input.root, ...relative.split("/")))
          .pipe(Effect.orElseSucceed((): string | undefined => undefined))
      : Effect.undefined;
  const readJson = (relative: string) =>
    read(relative).pipe(Effect.map((text) => (text === undefined ? undefined : parseJson(text))));
  const under = (dir: string) => {
    const prefix = dir === "" ? "" : `${dir}/`;
    return input.files.filter((file) => file.path.startsWith(prefix));
  };
  const warnings: Array<string> = [];
  const invalid = (detail: string) => new PluginError({ reason: "invalid_manifest", detail });

  let format: PluginFormat | undefined;
  let manifestPath: string | undefined;
  let manifest: Record<string, unknown> = {};
  for (const candidate of MANIFESTS) {
    if (!paths.has(candidate.path)) continue;
    const parsed = yield* readJson(candidate.path);
    if (!isRecord(parsed)) return yield* invalid(`${candidate.path} is not a JSON object.`);
    if (candidate.root) {
      const schema = parsed.$schema;
      if (typeof schema === "string" && schema.includes("agent-plugins.org")) {
        if (schema !== AGENT_PLUGINS_SCHEMA_1_0) {
          return yield* invalid(
            `${schema} is not a published Agent Plugins version. Onicode reads 1.0.0 plugins.`,
          );
        }
        format = "agentPlugins";
      } else {
        format = "antigravity";
      }
    } else {
      format = candidate.format;
    }
    manifestPath = candidate.path;
    manifest = parsed;
    break;
  }
  if (format === undefined) {
    // A Claude plugin needs no manifest: its folders alone make it one.
    const claudeShaped = ["skills/", "commands/", "agents/", "hooks/hooks.json", ".mcp.json"].some(
      (prefix) => input.files.some((file) => file.path.startsWith(prefix)),
    );
    if (!claudeShaped) {
      return yield* new PluginError({
        reason: "no_manifest",
        detail:
          "No plugin manifest found: expected .claude-plugin/plugin.json, plugin.json, or a .codex-plugin or .cursor-plugin manifest.",
      });
    }
    format = "claude";
  }
  const defaults = DEFAULTS[format];
  const name =
    typeof manifest.name === "string" && manifest.name.trim() !== ""
      ? manifest.name.trim()
      : input.fallbackName;
  const version = typeof manifest.version === "string" ? manifest.version : undefined;
  const description = typeof manifest.description === "string" ? manifest.description : undefined;
  const claudeLike = format === "claude" || format === "codex" || format === "cursor";

  const resolveAll = (values: ReadonlyArray<string>, field: string) =>
    values.flatMap((value) => {
      const relative = pluginRelativePath(value);
      if (relative === undefined) {
        warnings.push(`${field}: ${value} points outside the plugin and is ignored.`);
        return [];
      }
      return [relative];
    });

  // Skills: manifest paths add to the default folder (Claude); one level of <name>/SKILL.md.
  const skillRoots = [
    defaults.skills,
    ...(claudeLike ? resolveAll(stringList(manifest.skills), "skills") : []),
  ];
  const skillDirs: Array<{ name: string; dir: string }> = [];
  // `"skills": "./"` makes the plugin's root, "", a skill root.
  const inDir = (dir: string, rest: string) => (dir === "" ? rest : `${dir}/${rest}`);
  for (const root of new Set(skillRoots)) {
    const direct = paths.has(inDir(root, "SKILL.md")) ? [root] : [];
    const children = [
      ...new Set(
        under(root).flatMap((file) => {
          const rest = file.path.slice(root === "" ? 0 : root.length + 1).split("/");
          return rest.length === 2 && rest[1] === "SKILL.md" ? [inDir(root, rest[0]!)] : [];
        }),
      ),
    ];
    for (const dir of [...direct, ...children]) {
      const text = yield* read(inDir(dir, "SKILL.md"));
      const front = markdownFrontmatter(text ?? "");
      const skillName = front.name ?? (dir === "" ? name : dir.split("/").at(-1)!);
      if (!skillDirs.some((entry) => entry.dir === dir)) skillDirs.push({ name: skillName, dir });
    }
  }

  // Commands and agents: manifest paths replace the default folder.
  const replaced = (field: unknown, fallback: string | undefined, label: string) => {
    const declared = resolveAll(stringList(field), label);
    return declared.length > 0 ? declared : fallback === undefined ? [] : [fallback];
  };
  const markdownUnder = (roots: ReadonlyArray<string>) =>
    roots.flatMap((root) =>
      paths.has(root) && root.endsWith(".md")
        ? [{ root: root.split("/").slice(0, -1).join("/"), file: root }]
        : under(root)
            .filter((file) => file.path.endsWith(".md"))
            .map((file) => ({ root, file: file.path })),
    );
  const commandFiles = (
    claudeLike ? markdownUnder(replaced(manifest.commands, defaults.commands, "commands")) : []
  ).map(({ root, file }) => ({
    name: file
      .slice(root === "" ? 0 : root.length + 1)
      .replace(/\.md$/, "")
      .replaceAll("/", ":"),
    file,
  }));
  const agentNames: Array<string> = [];
  const agentRoots =
    format === "antigravity"
      ? defaults.agents === undefined
        ? []
        : [defaults.agents]
      : claudeLike
        ? replaced(manifest.agents, defaults.agents, "agents")
        : [];
  for (const { file } of markdownUnder(agentRoots)) {
    const front = markdownFrontmatter((yield* read(file)) ?? "");
    agentNames.push(front.name ?? file.split("/").at(-1)!.replace(/\.md$/, ""));
  }

  const ruleFiles =
    defaults.rules === undefined
      ? []
      : under(defaults.rules)
          .map((file) => file.path)
          .filter((file) => /\.(md|mdc)$/i.test(file));

  // Hooks.
  const executables: Array<string> = [];
  let hooks: PluginHooks | null = null;
  let claudeHooks: Record<string, Array<ClaudeHookGroup>> = {};
  if (defaults.hooks?.format === "claude") {
    const fromFile = claudeHookEvents(yield* readJson(defaults.hooks.file));
    const merged: Record<string, Array<ClaudeHookGroup>> = {};
    const add = (events: ClaudeHookEvents) => {
      for (const [event, groups] of Object.entries(events)) {
        (Object.hasOwn(merged, event) ? merged[event]! : (merged[event] = [])).push(...groups);
      }
    };
    add(fromFile);
    if (claudeLike) {
      for (const entry of Array.isArray(manifest.hooks) ? manifest.hooks : [manifest.hooks]) {
        if (typeof entry === "string") {
          const relative = pluginRelativePath(entry);
          if (relative === undefined) warnings.push(`hooks: ${entry} points outside the plugin.`);
          else if (relative !== defaults.hooks.file)
            add(claudeHookEvents(yield* readJson(relative)));
        } else if (isRecord(entry)) {
          add(claudeHookEvents(entry));
        }
      }
    }
    claudeHooks = merged;
    const events = Object.keys(merged).toSorted();
    if (events.length > 0) hooks = { format: "claude", events };
    for (const [event, groups] of Object.entries(merged)) {
      for (const group of groups) {
        for (const handler of group.hooks) {
          if (typeof handler.command === "string") {
            executables.push(`hook ${event}: ${handler.command}`);
          } else if (handler.type !== undefined && handler.type !== "command") {
            warnings.push(`hook ${event}: "${String(handler.type)}" hooks run on Claude only.`);
          }
        }
      }
    }
  } else if (defaults.hooks?.format === "antigravity") {
    const parsed = antigravityHooks(yield* readJson(defaults.hooks.file));
    if (parsed.events.length > 0) hooks = { format: "antigravity", events: parsed.events };
    for (const { event, command } of parsed.commands) {
      executables.push(`hook ${event}: ${command}`);
    }
  }

  // MCP servers: files of the format plus the manifest's inline or path value.
  const mcpFiles = defaults.mcp.filter((file) => paths.has(file));
  const servers = new Map<string, PluginMcpEntry>();
  for (const file of mcpFiles) {
    for (const entry of mcpEntries(yield* readJson(file))) servers.set(entry.name, entry);
  }
  if (claudeLike) {
    for (const value of Array.isArray(manifest.mcpServers)
      ? manifest.mcpServers
      : [manifest.mcpServers]) {
      if (typeof value === "string") {
        const relative = pluginRelativePath(value);
        if (relative === undefined || !paths.has(relative)) {
          warnings.push(`mcpServers: ${value} is not a file in the plugin.`);
          continue;
        }
        if (!mcpFiles.includes(relative)) mcpFiles.push(relative);
        for (const entry of mcpEntries(yield* readJson(relative))) servers.set(entry.name, entry);
      } else if (isRecord(value)) {
        for (const entry of mcpEntries(value)) servers.set(entry.name, entry);
      }
    }
  }
  for (const { name: serverName, config } of servers.values()) {
    if (typeof config.command === "string") {
      executables.push(
        `MCP server ${serverName}: ${[config.command, ...stringList(config.args)].join(" ")}`,
      );
    }
  }

  // LSP servers, output styles, monitors and bin (Claude).
  const lspServers: Array<string> = [];
  const outputStyles: Array<string> = [];
  const monitors: Array<string> = [];
  if (format === "claude") {
    const lspSources = [
      yield* readJson(".lsp.json"),
      ...(typeof manifest.lspServers === "string"
        ? [yield* readJson(pluginRelativePath(manifest.lspServers) ?? "")]
        : [manifest.lspServers]),
    ];
    for (const source of lspSources) {
      if (!isRecord(source)) continue;
      for (const [lspName, config] of Object.entries(source)) {
        if (!isRecord(config)) continue;
        lspServers.push(lspName);
        if (typeof config.command === "string") {
          executables.push(
            `LSP server ${lspName}: ${[config.command, ...stringList(config.args)].join(" ")}`,
          );
        }
      }
    }
    for (const { file } of markdownUnder(
      replaced(manifest.outputStyles, defaults.outputStyles, "outputStyles"),
    )) {
      outputStyles.push(file.split("/").at(-1)!.replace(/\.md$/, ""));
    }
    const experimental = isRecord(manifest.experimental) ? manifest.experimental : {};
    for (const source of [manifest.monitors, experimental.monitors]) {
      if (!isRecord(source)) continue;
      for (const [monitorName, config] of Object.entries(source)) {
        monitors.push(monitorName);
        if (isRecord(config) && typeof config.command === "string") {
          executables.push(`monitor ${monitorName}: ${config.command}`);
        }
      }
    }
  }
  const bin = format === "claude" ? under("bin").map((file) => file.path) : [];
  for (const file of input.files) {
    if (file.executable || bin.includes(file.path)) executables.push(file.path);
  }
  if (paths.has(".app.json")) {
    warnings.push(".app.json names ChatGPT connectors, which only ChatGPT and Codex can use.");
  }

  return {
    format,
    manifestPath,
    manifest,
    name,
    version,
    description,
    surfaces: {
      skills: skillDirs.map((skill) => skill.name),
      commands: commandFiles.map((command) => command.name),
      agents: agentNames,
      hooks,
      mcpServers: [...servers.keys()],
      rules: ruleFiles,
      lspServers,
      outputStyles,
      monitors,
      bin,
    },
    skillDirs,
    commandFiles,
    ruleFiles,
    claudeHooks,
    mcpFiles,
    mcpServers: [...servers.values()],
    userConfigFields: claudeLike ? userConfigFields(manifest.userConfig) : [],
    executables: [...new Set(executables)],
    warnings,
  } satisfies PluginAnalysis;
});
