// oxlint-disable effecttsgo/node-builtin-import -- Effect has no synchronous digest.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import { isSkillDisabled } from "@onicode/shared/agentTools";
import * as HostProcess from "@onicode/shared/HostProcess";
import type {
  McpProviderSessionTools,
  OnicodeSessionSkill,
  SessionPlugin,
} from "@onicode/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { randomUuidV4 } from "@onicode/provider-core/server/randomUuid";

import { parseSkillFrontmatter, skillSlugFor } from "../skills/skillTree.ts";
import { classifyBinaryFile, isBinaryCompatibleWithHost } from "./PluginTree.ts";

/** Bump when the shape of a view changes, so old views are rebuilt. */
const VIEW_VERSION = 3;
/** Marks a folder in an Antigravity profile as one Onicode wrote, so only those are ever removed. */
export const ANTIGRAVITY_PLUGIN_MARKER = ".onicode-plugin";

export type PluginViewDriver = "claude" | "antigravity" | "codex";

export interface PluginViewHostPlatform {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
}

const resolveHostPlatform = Effect.fnUntraced(function* (
  host?: PluginViewHostPlatform,
): Effect.fn.Return<PluginViewHostPlatform> {
  if (host !== undefined) return host;
  return {
    platform: yield* HostProcess.Platform,
    arch: yield* HostProcess.Architecture,
  };
});

export interface PluginBinCompatibilityReport {
  readonly keptBins: ReadonlyArray<string>;
  readonly filteredBins: ReadonlyArray<string>;
  readonly rosettaBins: ReadonlyArray<string>;
  readonly noCompatibleBinaries: boolean;
  readonly warnings: ReadonlyArray<string>;
}

/**
 * Inspects files inside `bin/` using the 4 KiB magic-byte classifier. Files outside `bin/`
 * (such as `prebuilds/<os>-<arch>/*.node`) are never inspected or filtered.
 */
export const inspectPluginBinCompatibility = Effect.fn("PluginViews.inspectBinCompatibility")(
  function* (pluginRoot: string, files: ReadonlyArray<string>, hostInput?: PluginViewHostPlatform) {
    const host = yield* resolveHostPlatform(hostInput);
    const path = yield* Path.Path;
    const keptBins: Array<string> = [];
    const filteredBins: Array<string> = [];
    const rosettaBins: Array<string> = [];
    let nativeCount = 0;
    let compatibleNativeCount = 0;

    for (const relative of files) {
      if (!relative.startsWith("bin/")) continue;
      const absolute = path.join(pluginRoot, ...relative.split("/"));
      const classification = yield* classifyBinaryFile(absolute);
      if (classification.kind === "native") nativeCount += 1;
      const compat = isBinaryCompatibleWithHost(classification, host.platform, host.arch);
      if (!compat.compatible) {
        filteredBins.push(relative);
        continue;
      }
      if (classification.kind === "native") compatibleNativeCount += 1;
      if (compat.rosetta === true) rosettaBins.push(relative);
      keptBins.push(relative);
    }

    const noCompatibleBinaries =
      nativeCount > 0 && compatibleNativeCount === 0 && keptBins.length === 0;
    const warnings: Array<string> = [];
    if (rosettaBins.length > 0) {
      warnings.push(
        `Plugin bin entries require Rosetta on darwin-arm64: ${rosettaBins.join(", ")}.`,
      );
    }
    if (noCompatibleBinaries) {
      warnings.push(
        `None of this plugin's native bin/ binaries match ${host.platform}-${host.arch}.`,
      );
    }
    return {
      keptBins,
      filteredBins,
      rosettaBins,
      noCompatibleBinaries,
      warnings,
    } satisfies PluginBinCompatibilityReport;
  },
);

const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonObject = Schema.decodeEffect(JsonObject);
const encodeJsonObject = Schema.encodeEffect(JsonObject);

const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

/**
 * The plugin's skills, and commands that copies turn into skills, a thread has switched off, by
 * plain or `<plugin>:<name>` name. Settings lists a plugin's skill by its store slug, so a
 * declared `Code Review` is switched off as `code-review`.
 */
function disabledPluginSkills(
  plugin: Pick<SessionPlugin, "name" | "skills" | "commands">,
  disabledSkills: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const off = (name: string) =>
    isSkillDisabled(disabledSkills, `${plugin.name}:${name}`) ||
    isSkillDisabled(disabledSkills, name);
  return [
    ...plugin.skills.filter((entry) => off(entry.name) || off(skillSlugFor(entry.name))),
    ...plugin.commands.filter((entry) => off(entry.name)),
  ]
    .map((entry) => entry.name)
    .toSorted();
}

/**
 * Every name a provider may list a thread's switched-off plugin skills and commands under, the
 * declared one bare and as `<plugin>:<name>`, for providers that switch them off by name.
 */
export function disabledPluginSkillNames(
  tools: Pick<McpProviderSessionTools, "plugins" | "disabledSkills">,
): ReadonlyArray<string> {
  return (tools.plugins ?? []).flatMap((plugin) =>
    disabledPluginSkills(plugin, tools.disabledSkills).flatMap((name) => [
      name,
      `${plugin.name}:${name}`,
    ]),
  );
}

function pluginViewKey(
  plugin: Pick<SessionPlugin, "contentHash">,
  driver: PluginViewDriver,
  variant: ReadonlyArray<string>,
  host: PluginViewHostPlatform,
): string {
  // Led by the content hash, so cleanup can tell views of an older copy without reading them.
  const digest = sha256(
    JSON.stringify([
      VIEW_VERSION,
      `${host.platform}-${host.arch}`,
      plugin.contentHash,
      driver,
      variant,
    ]),
  );
  return `${plugin.contentHash.slice(0, 16)}-${digest.slice(0, 16)}`;
}

/** Where a provider's copy of a plugin lives, for these disabled skills. */
function pluginViewPath(
  plugin: Pick<SessionPlugin, "id" | "name" | "skills" | "commands" | "contentHash" | "viewsRoot">,
  driver: PluginViewDriver,
  disabledSkills: ReadonlyArray<string>,
  host: PluginViewHostPlatform,
): string {
  const key = pluginViewKey(
    plugin,
    driver,
    driver === "antigravity" ? [] : disabledPluginSkills(plugin, disabledSkills),
    host,
  );
  return NodePath.join(plugin.viewsRoot, driver, plugin.id, key);
}

/** Builds a folder at `target` once, in a temp folder renamed into place. */
const materialize = Effect.fnUntraced(function* <E, R>(
  target: string,
  build: (temp: string) => Effect.Effect<void, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (yield* fs.exists(target)) return target;
  const temp = `${target}.${yield* randomUuidV4}.tmp`;
  yield* Effect.gen(function* () {
    yield* fs.makeDirectory(temp, { recursive: true });
    yield* build(temp);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.rename(temp, target).pipe(
      // Another session built the same view first; theirs is identical.
      Effect.catch((error) =>
        fs
          .exists(target)
          .pipe(Effect.flatMap((exists) => (exists ? Effect.void : Effect.fail(error)))),
      ),
    );
  }).pipe(Effect.ensuring(fs.remove(temp, { recursive: true, force: true }).pipe(Effect.ignore)));
  return target;
});

const commandSkillSlug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "command";

/** A command as a skill, as `agy plugin install` and `codex plugin add` convert them. */
function commandAsSkill(name: string, markdown: string): string {
  const front = parseSkillFrontmatter(markdown);
  const body = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const description = (front.description ?? `The /${name} command.`).replaceAll("\n", " ");
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n${body}`;
}

const MAX_BIN_COMPAT_CACHE = 512;
const binCompatCache = new Map<string, PluginBinCompatibilityReport>();

const cachedBinCompatibility = Effect.fnUntraced(function* (
  plugin: Pick<SessionPlugin, "contentHash" | "root" | "files">,
  host: PluginViewHostPlatform,
) {
  const key = `${plugin.contentHash}\0${plugin.root}\0${host.platform}\0${host.arch}`;
  const cached = binCompatCache.get(key);
  if (cached !== undefined) {
    binCompatCache.delete(key);
    binCompatCache.set(key, cached);
    return cached;
  }
  const report = yield* inspectPluginBinCompatibility(plugin.root, plugin.files, host);
  binCompatCache.delete(key);
  if (binCompatCache.size >= MAX_BIN_COMPAT_CACHE) {
    const oldest = binCompatCache.keys().next().value;
    if (oldest !== undefined) binCompatCache.delete(oldest);
  }
  binCompatCache.set(key, report);
  return report;
});

/**
 * A provider's copy of a plugin, without the MCP declarations and rules Onicode serves or switched-off
 * skills. Antigravity's copy sits in a profile every session shares, so it has a root manifest and no
 * skills: those reach each thread through its own skill view ({@link antigravityCommandSkills}).
 */
export const buildPluginViewWithDiagnostics = Effect.fn("PluginViews.buildWithDiagnostics")(
  function* (input: {
    readonly plugin: SessionPlugin;
    readonly driver: PluginViewDriver;
    /** Ignored for Antigravity, whose one copy serves every thread. */
    readonly disabledSkills: ReadonlyArray<string>;
    readonly host?: PluginViewHostPlatform;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { plugin, driver } = input;
    const host = yield* resolveHostPlatform(input.host);
    const binReport = yield* cachedBinCompatibility(plugin, host);
    const filteredBins = new Set(binReport.filteredBins);
    const disabled = disabledPluginSkills(plugin, input.disabledSkills);
    const leftOut = plugin.skills.filter(
      (skill) => driver === "antigravity" || disabled.includes(skill.name),
    );
    // A skill at the plugin's root leaves out only its SKILL.md, not the whole plugin.
    const leftOutDirs = leftOut.filter((skill) => skill.dir !== "").map((skill) => `${skill.dir}/`);
    // Rules reach every provider through Onicode's instructions block instead.
    const left = new Set([
      ...plugin.mcpFiles,
      ...plugin.ruleFiles,
      ...filteredBins,
      ...(leftOut.some((skill) => skill.dir === "") ? ["SKILL.md"] : []),
    ]);
    const skip = (relative: string) =>
      left.has(relative) || leftOutDirs.some((dir) => relative.startsWith(dir));
    const dir = yield* materialize(
      pluginViewPath(plugin, driver, input.disabledSkills, host),
      Effect.fnUntraced(function* (temp: string) {
        const write = Effect.fnUntraced(function* (relative: string, contents: string) {
          const to = path.join(temp, ...relative.split("/"));
          yield* fs.makeDirectory(path.dirname(to), { recursive: true });
          yield* fs.writeFileString(to, contents);
        });
        for (const relative of plugin.files) {
          if (skip(relative)) continue;
          const from = path.join(plugin.root, ...relative.split("/"));
          const to = path.join(temp, ...relative.split("/"));
          yield* fs.makeDirectory(path.dirname(to), { recursive: true });
          yield* fs.copyFile(from, to);
          const info = yield* fs.stat(from);
          yield* fs.chmod(to, (info.mode & 0o111) !== 0 ? 0o755 : 0o644);
        }
        // An inline server in the manifest would start beside Onicode's copy of it.
        if (plugin.manifestPath !== undefined && plugin.manifestHasMcp) {
          const { mcpServers: _served, ...manifest } = yield* decodeJsonObject(
            yield* fs.readFileString(path.join(plugin.root, ...plugin.manifestPath.split("/"))),
          );
          yield* write(plugin.manifestPath, `${yield* encodeJsonObject(manifest)}\n`);
        }
        if (
          driver === "antigravity" &&
          plugin.format !== "antigravity" &&
          plugin.format !== "agentPlugins"
        ) {
          const manifest = yield* encodeJsonObject({
            name: plugin.name,
            ...(plugin.version === undefined ? {} : { version: plugin.version }),
            ...(plugin.description === undefined ? {} : { description: plugin.description }),
          });
          yield* write("plugin.json", `${manifest}\n`);
        }
        if (driver === "codex") {
          for (const command of commandSkills(plugin)) {
            if (isSkillDisabled(disabled, command.name)) continue;
            const markdown = yield* fs.readFileString(
              path.join(plugin.root, ...command.file.split("/")),
            );
            yield* write(`skills/${command.slug}/SKILL.md`, commandAsSkill(command.name, markdown));
          }
        }
      }),
    );
    return { dir, binReport };
  },
);

export const buildPluginView = Effect.fn("PluginViews.build")(function* (input: {
  readonly plugin: SessionPlugin;
  readonly driver: PluginViewDriver;
  /** Ignored for Antigravity, whose one copy serves every thread. */
  readonly disabledSkills: ReadonlyArray<string>;
  readonly host?: PluginViewHostPlatform;
}) {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* resolveHostPlatform(input.host);
  const target = pluginViewPath(input.plugin, input.driver, input.disabledSkills, host);
  if (yield* fs.exists(target)) return target;
  return (yield* buildPluginViewWithDiagnostics({ ...input, host })).dir;
});

/**
 * The plugin's commands that become skills: not those whose name one of its skills already has,
 * by declared name or by its folder under `skills/`, where the command's folder would go.
 */
function commandSkills(plugin: Pick<SessionPlugin, "skills" | "commands">) {
  const taken = new Set(
    plugin.skills.flatMap((skill) => {
      const folder = /^skills\/([^/]+)$/.exec(skill.dir)?.[1];
      return [skill.name.toLowerCase(), ...(folder === undefined ? [] : [folder.toLowerCase()])];
    }),
  );
  return plugin.commands.flatMap((command) => {
    const slug = commandSkillSlug(command.name);
    if (taken.has(slug) || taken.has(command.name.toLowerCase())) return [];
    taken.add(slug);
    return [{ ...command, slug }];
  });
}

/**
 * Antigravity's skills for a plugin's commands, which agy reads through the thread's skill view so
 * the thread's switches reach them, as they reach the plugin's skills through Onicode's store. One
 * folder per plugin version holds every command; a plugin whose folder cannot be built is left out
 * and logged.
 */
export const antigravityCommandSkills = Effect.fn("PluginViews.antigravityCommandSkills")(
  function* (
    tools:
      | {
          readonly plugins?: ReadonlyArray<SessionPlugin>;
          readonly disabledSkills: ReadonlyArray<string>;
        }
      | undefined,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* resolveHostPlatform();
    const skills: Array<OnicodeSessionSkill> = [];
    for (const plugin of tools?.plugins ?? []) {
      const commands = commandSkills(plugin);
      if (commands.length === 0) continue;
      const folder = yield* materialize(
        path.join(
          plugin.viewsRoot,
          "antigravity",
          plugin.id,
          pluginViewKey(plugin, "antigravity", ["commands"], host),
        ),
        Effect.fnUntraced(function* (temp: string) {
          for (const command of commands) {
            const markdown = yield* fs.readFileString(
              path.join(plugin.root, ...command.file.split("/")),
            );
            yield* fs.makeDirectory(path.join(temp, command.slug));
            yield* fs.writeFileString(
              path.join(temp, command.slug, "SKILL.md"),
              commandAsSkill(command.name, markdown),
            );
          }
        }),
      ).pipe(
        Effect.map((built): string | undefined => built),
        Effect.catch((cause) =>
          Effect.logWarning("Left out a plugin's commands whose skills could not be built.", {
            plugin: plugin.id,
            cause,
          }).pipe(Effect.as(undefined)),
        ),
      );
      if (folder === undefined) continue;
      for (const command of commands) {
        if (
          isSkillDisabled(tools?.disabledSkills ?? [], `${plugin.name}:${command.name}`) ||
          isSkillDisabled(tools?.disabledSkills ?? [], command.name)
        ) {
          continue;
        }
        skills.push({
          slug: command.slug,
          name: command.name,
          directory: path.join(folder, command.slug),
          contentHash: `${plugin.contentHash}:${command.slug}`,
        });
      }
    }
    return skills;
  },
);

// ── Codex: Claude-format hooks as trusted session-flag hooks ────────

const CODEX_EVENT_LABELS: Readonly<Record<string, string>> = {
  PreToolUse: "pre_tool_use",
  PermissionRequest: "permission_request",
  PostToolUse: "post_tool_use",
  PreCompact: "pre_compact",
  PostCompact: "post_compact",
  SessionStart: "session_start",
  SessionEnd: "session_end",
  UserPromptSubmit: "user_prompt_submit",
  SubagentStart: "subagent_start",
  SubagentStop: "subagent_stop",
  Stop: "stop",
};
/** Codex ignores the matcher of these events when it hashes and runs a hook. */
const CODEX_UNMATCHED_EVENTS = new Set(["UserPromptSubmit", "Stop"]);
const CODEX_SESSION_FLAGS_SOURCE = "/<session-flags>/config.toml";

const sortedJson = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sortedJson)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .toSorted()
            .map((key) => [key, sortedJson((value as Record<string, unknown>)[key])]),
        )
      : value;

/**
 * The trust hash Codex 0.172 computes for a session-flag hook (`hooks/src/engine/discovery.rs`
 * `hook_hash`): sha256 of the sorted-key JSON of its normalized identity.
 */
export function codexHookTrustHash(
  event: string,
  matcher: string | undefined,
  handler: Readonly<Record<string, unknown>>,
): string {
  const identity = {
    event_name: CODEX_EVENT_LABELS[event],
    ...(matcher === undefined ? {} : { matcher }),
    hooks: [handler],
  };
  return `sha256:${sha256(JSON.stringify(sortedJson(identity)))}`;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

export interface CodexPluginHookInput {
  readonly root: string;
  readonly dataDir: string;
  readonly hooks: SessionPlugin["claudeHooks"];
}

/**
 * Thread config for Codex: each plugin's Claude-format hooks as session-flag hooks, with the
 * plugin's variables set, and the trust entry for each one, since the user approved them at
 * install. Codex reads both from the thread's `config` (its session-flags layer).
 */
export function codexPluginHooksConfig(
  plugins: ReadonlyArray<CodexPluginHookInput>,
): Readonly<Record<string, Schema.Json>> | undefined {
  const events: Record<string, Array<{ readonly [key: string]: Schema.Json }>> = {};
  const state: Record<string, { trusted_hash: string }> = {};
  for (const plugin of plugins) {
    // Exported, so every command of a compound hook (`a && b`, `if …`) sees them.
    const prefix = `export ${[
      `PLUGIN_ROOT=${shellQuote(plugin.root)}`,
      `CLAUDE_PLUGIN_ROOT=${shellQuote(plugin.root)}`,
      `PLUGIN_DATA=${shellQuote(plugin.dataDir)}`,
      `CLAUDE_PLUGIN_DATA=${shellQuote(plugin.dataDir)}`,
    ].join(" ")};`;
    for (const [event, groups] of Object.entries(plugin.hooks)) {
      const label = Object.hasOwn(CODEX_EVENT_LABELS, event)
        ? CODEX_EVENT_LABELS[event]
        : undefined;
      if (label === undefined) continue;
      for (const group of groups) {
        const handlers = group.hooks.flatMap((handler) => {
          if ((handler.type ?? "command") !== "command" || typeof handler.command !== "string") {
            return [];
          }
          const command = handler.command
            .replaceAll("${CLAUDE_PLUGIN_ROOT}", plugin.root)
            .replaceAll("${PLUGIN_ROOT}", plugin.root)
            .replaceAll("${CLAUDE_PLUGIN_DATA}", plugin.dataDir)
            .replaceAll("${PLUGIN_DATA}", plugin.dataDir);
          const shortLived = event === "SessionEnd";
          const timeout =
            typeof handler.timeout === "number" && handler.timeout >= 1
              ? shortLived
                ? Math.min(Math.floor(handler.timeout), 3)
                : Math.floor(handler.timeout)
              : shortLived
                ? 1
                : 600;
          return [
            {
              type: "command",
              command: `${prefix} ${command}`,
              timeout,
              async: handler.async === true,
              ...(typeof handler.statusMessage === "string"
                ? { statusMessage: handler.statusMessage }
                : {}),
            },
          ];
        });
        if (handlers.length === 0) continue;
        const matcher = CODEX_UNMATCHED_EVENTS.has(event) ? undefined : group.matcher;
        const list = (events[event] ??= []);
        const groupIndex = list.length;
        list.push({
          ...(group.matcher === undefined ? {} : { matcher: group.matcher }),
          hooks: handlers,
        });
        handlers.forEach((handler, handlerIndex) => {
          state[`${CODEX_SESSION_FLAGS_SOURCE}:${label}:${groupIndex}:${handlerIndex}`] = {
            trusted_hash: codexHookTrustHash(event, matcher, handler),
          };
        });
      }
    }
  }
  return Object.keys(events).length === 0 ? undefined : { ...events, state };
}

// ── Antigravity: plugin folders in Onicode's own profile ─────────────

const profileLocks = new Map<string, Semaphore.Semaphore>();

const syncProfile = Effect.fnUntraced(function* (input: {
  readonly profileDirectory: string;
  readonly views: ReadonlyArray<{
    readonly id: string;
    readonly view: string;
    readonly key: string;
  }>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pluginsDir = path.join(input.profileDirectory, "config", "plugins");
  yield* fs.makeDirectory(pluginsDir, { recursive: true });
  const wanted = new Map(input.views.map((entry) => [entry.id, entry]));
  for (const name of yield* fs.readDirectory(pluginsDir)) {
    const dir = path.join(pluginsDir, name);
    // A copy a crash cut off before its rename; Antigravity would load it as a plugin.
    if (/\.[0-9a-f-]{36}\.tmp$/.test(name)) {
      yield* fs.remove(dir, { recursive: true, force: true });
      continue;
    }
    const marker = yield* fs
      .readFileString(path.join(dir, ANTIGRAVITY_PLUGIN_MARKER))
      .pipe(Effect.orElseSucceed((): string | undefined => undefined));
    if (marker === undefined) continue;
    if (wanted.get(name)?.key === marker.trim()) {
      wanted.delete(name);
      continue;
    }
    yield* fs.remove(dir, { recursive: true, force: true });
  }
  for (const entry of wanted.values()) {
    const dir = path.join(pluginsDir, entry.id);
    if (yield* fs.exists(dir)) continue;
    const temp = `${dir}.${yield* randomUuidV4}.tmp`;
    yield* Effect.gen(function* () {
      yield* fs.copy(entry.view, temp);
      yield* fs.writeFileString(path.join(temp, ANTIGRAVITY_PLUGIN_MARKER), `${entry.key}\n`);
      yield* fs.rename(temp, dir);
    }).pipe(Effect.ensuring(fs.remove(temp, { recursive: true, force: true }).pipe(Effect.ignore)));
  }
});

/**
 * Puts each view at `<profile>/config/plugins/<id>`, each file only when it differs, and removes
 * folders Onicode wrote earlier for plugins no longer given. Folders without the marker, such as
 * Onicode's own `onicode` plugin or anything the user put there, are never touched.
 */
export const syncAntigravityPlugins = Effect.fn("PluginViews.syncAntigravity")(function* (input: {
  readonly profileDirectory: string;
  readonly views: ReadonlyArray<{
    readonly id: string;
    readonly view: string;
    readonly key: string;
  }>;
}) {
  // Sessions of one instance share its profile and can start together.
  let lock = profileLocks.get(input.profileDirectory);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    profileLocks.set(input.profileDirectory, lock);
  }
  yield* lock.withPermit(syncProfile(input));
});

/**
 * A provider's copies of the session's plugins. A plugin whose copy cannot be built is left out
 * and logged, so one broken plugin never stops a turn.
 */
export const sessionPluginViews = Effect.fn("PluginViews.forSession")(function* (
  tools:
    | {
        readonly plugins?: ReadonlyArray<SessionPlugin>;
        readonly disabledSkills: ReadonlyArray<string>;
      }
    | undefined,
  driver: PluginViewDriver,
) {
  const views: Array<{
    readonly plugin: SessionPlugin;
    readonly dir: string;
    readonly key: string;
  }> = [];
  for (const plugin of tools?.plugins ?? []) {
    const dir = yield* buildPluginView({
      plugin,
      driver,
      disabledSkills: tools?.disabledSkills ?? [],
    }).pipe(
      Effect.map((built): string | undefined => built),
      Effect.catch((cause) =>
        Effect.logWarning("Left out a plugin whose copy could not be built.", {
          plugin: plugin.id,
          driver,
          cause,
        }).pipe(Effect.as(undefined)),
      ),
    );
    if (dir !== undefined) {
      views.push({ plugin, dir, key: NodePath.basename(dir) });
    }
  }
  return views;
});

/**
 * Codex filters skills per thread itself (`skills.config`), so its copy keeps every skill and one
 * copy serves every thread of the shared app-server.
 */
export const CODEX_VIEW_DISABLED_SKILLS: ReadonlyArray<string> = [];

/**
 * Thread config for a Codex session's plugins: their Claude-format hooks, run from Codex's copy,
 * and Codex's own installs of plugins Onicode imported, switched off. Codex runs hooks through a
 * POSIX shell, so Windows gets no hooks.
 */
export function codexSessionPluginConfig(
  tools: Pick<McpProviderSessionTools, "plugins" | "nativePluginsOff">,
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture = HostProcess.Architecture.defaultValue(),
): {
  readonly hooks?: Readonly<Record<string, Schema.Json>>;
  readonly plugins?: Readonly<Record<string, { readonly enabled: false }>>;
} {
  const host: PluginViewHostPlatform = { platform, arch };
  const hooks =
    platform === "win32"
      ? undefined
      : codexPluginHooksConfig(
          (tools.plugins ?? [])
            .filter((plugin) => plugin.hookFormat === "claude")
            .map((plugin) => ({
              root: pluginViewPath(plugin, "codex", CODEX_VIEW_DISABLED_SKILLS, host),
              dataDir: plugin.dataDir,
              hooks: plugin.claudeHooks,
            })),
        );
  const nativeOff = tools.nativePluginsOff?.codex ?? [];
  return {
    ...(hooks === undefined ? {} : { hooks }),
    ...(nativeOff.length === 0
      ? {}
      : { plugins: Object.fromEntries(nativeOff.map((id) => [id, { enabled: false as const }])) }),
  };
}
