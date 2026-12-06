import type { PluginNativeProvider } from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseToml } from "smol-toml";

/** A plugin a provider installed itself, found on disk; Onicode reads it and never writes there. */
export interface NativePlugin {
  readonly provider: PluginNativeProvider;
  /** The provider's id: `name@marketplace`, or the folder name for Antigravity. */
  readonly nativeId: string;
  readonly name: string;
  readonly path: string;
  /** Whether the provider loads it today. A switched-off one is imported switched off. */
  readonly enabled: boolean;
  /** Antigravity updates a plugin in place, so its manifest version is what tells a new one apart. */
  readonly version?: string;
}

const CODEX_BUNDLED_MARKETPLACE = "openai-bundled";
const AGY_MANIFESTS = [
  "plugin.json",
  ".antigravity-plugin/plugin.json",
  ".gemini-plugin/plugin.json",
];

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Claude and Codex ids are `name@marketplace`; the plugin's name is the part before the `@`. */
const nameOf = (id: string) => (id.includes("@") ? id.slice(0, id.lastIndexOf("@")) : id);

/** `local` wins, as in Codex; otherwise the highest version by numeric parts. */
export function activeVersion(versions: ReadonlyArray<string>): string | undefined {
  if (versions.includes("local")) return "local";
  const parts = (version: string) =>
    version.split(/[.+-]/).map((part) => Number.parseInt(part, 10));
  return versions.toSorted((left, right) => {
    const a = parts(left);
    const b = parts(right);
    for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
      const difference = (b[index] ?? -1) - (a[index] ?? -1);
      if (!Number.isNaN(difference) && difference !== 0) return difference;
    }
    return right.localeCompare(left);
  })[0];
}

/** Fields a marketplace entry holds about the listing, not the plugin. */
const MARKETPLACE_ONLY_FIELDS = new Set(["source", "strict", "category", "tags"]);

/**
 * The manifest a Claude marketplace entry carries for an install with no
 * `.claude-plugin/plugin.json` (as `strict: false` plugins ship): Claude reads the entry instead.
 */
export const claudeMarketplaceManifest = Effect.fn("NativePlugins.claudeMarketplaceManifest")(
  function* (input: { readonly nativeId: string; readonly path: string }) {
    const at = input.nativeId.lastIndexOf("@");
    if (at <= 0) return undefined;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const exists = yield* fs
      .exists(path.join(input.path, ".claude-plugin", "plugin.json"))
      .pipe(Effect.orElseSucceed(() => false));
    if (exists) return undefined;
    const home = yield* HostProcess.HomeDirectory;
    const env = yield* HostProcess.Environment;
    const claudeConfig = env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude");
    const claudePlugins = env.CLAUDE_CODE_PLUGIN_CACHE_DIR ?? path.join(claudeConfig, "plugins");
    const marketplace = yield* fs
      .readFileString(
        path.join(
          claudePlugins,
          "marketplaces",
          input.nativeId.slice(at + 1),
          ".claude-plugin",
          "marketplace.json",
        ),
      )
      .pipe(
        Effect.flatMap(decodeJson),
        Effect.orElseSucceed((): unknown => undefined),
      );
    if (!isRecord(marketplace) || !Array.isArray(marketplace.plugins)) return undefined;
    const name = nameOf(input.nativeId);
    const entry = marketplace.plugins.find(
      (plugin): plugin is Record<string, unknown> => isRecord(plugin) && plugin.name === name,
    );
    if (entry === undefined) return undefined;
    return Object.fromEntries(
      Object.entries(entry).filter(([key]) => !MARKETPLACE_ONLY_FIELDS.has(key)),
    );
  },
);

export const discoverNativePlugins = Effect.fn("NativePlugins.discover")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const readJson = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.flatMap(decodeJson),
      Effect.orElseSucceed((): unknown => undefined),
    );
  const list = (dir: string) =>
    fs.readDirectory(dir).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const isDirectory = (dir: string) =>
    fs.stat(dir).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );
  const found: Array<NativePlugin> = [];

  // Claude Code: user- and managed-scope installs. Project installs stay with their project.
  const claudeConfig = env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude");
  const claudePlugins = env.CLAUDE_CODE_PLUGIN_CACHE_DIR ?? path.join(claudeConfig, "plugins");
  const installed = yield* readJson(path.join(claudePlugins, "installed_plugins.json"));
  const claudeSettings = yield* readJson(path.join(claudeConfig, "settings.json"));
  const enabledPlugins =
    isRecord(claudeSettings) && isRecord(claudeSettings.enabledPlugins)
      ? claudeSettings.enabledPlugins
      : {};
  if (isRecord(installed) && isRecord(installed.plugins)) {
    for (const [id, records] of Object.entries(installed.plugins).toSorted()) {
      if (!Array.isArray(records)) continue;
      for (const record of records) {
        if (!isRecord(record) || typeof record.installPath !== "string") continue;
        if (record.scope !== "user" && record.scope !== "managed") continue;
        if (!(yield* isDirectory(record.installPath))) continue;
        found.push({
          provider: "claude",
          nativeId: id,
          name: nameOf(id),
          path: record.installPath,
          enabled: enabledPlugins[id] === true,
        });
        break;
      }
    }
  }

  // Codex: its install cache, switched on per id in config.toml.
  const codexHome = env.CODEX_HOME ?? path.join(home, ".codex");
  const codexConfig = yield* fs.readFileString(path.join(codexHome, "config.toml")).pipe(
    Effect.map((text): Record<string, unknown> => {
      try {
        return parseToml(text);
      } catch {
        // Codex refuses a broken config.toml too; nothing in it is switched on.
        return {};
      }
    }),
    Effect.orElseSucceed((): Record<string, unknown> => ({})),
  );
  const codexPluginConfig = isRecord(codexConfig.plugins) ? codexConfig.plugins : {};
  const codexDefault = isRecord(codexPluginConfig._default) ? codexPluginConfig._default : {};
  const codexCache = path.join(codexHome, "plugins", "cache");
  for (const marketplace of (yield* list(codexCache)).toSorted()) {
    // Codex's own bundled tools are part of Codex, not plugins the user installed.
    if (marketplace === CODEX_BUNDLED_MARKETPLACE) continue;
    for (const plugin of (yield* list(path.join(codexCache, marketplace))).toSorted()) {
      const dir = path.join(codexCache, marketplace, plugin);
      const version = activeVersion(yield* list(dir));
      if (version === undefined || !(yield* isDirectory(path.join(dir, version)))) continue;
      const id = `${plugin}@${marketplace}`;
      const entry = codexPluginConfig[id];
      if (!isRecord(entry)) continue;
      found.push({
        provider: "codex",
        nativeId: id,
        name: plugin,
        path: path.join(dir, version),
        enabled:
          entry.enabled !== false && (entry.enabled === true || codexDefault.enabled !== false),
      });
    }
  }

  // Antigravity: the user's own profile, except Onicode's plugin.
  const geminiConfig = path.join(env.GEMINI_HOME ?? path.join(home, ".gemini"), "config");
  const agyConfig = yield* readJson(path.join(geminiConfig, "config.json"));
  const agyPlugins = isRecord(agyConfig) && isRecord(agyConfig.plugins) ? agyConfig.plugins : {};
  for (const name of (yield* list(path.join(geminiConfig, "plugins"))).toSorted()) {
    if (name === "onicode" || name.startsWith(".")) continue;
    const dir = path.join(geminiConfig, "plugins", name);
    if (!(yield* isDirectory(dir))) continue;
    const setting = agyPlugins[name];
    let version: string | undefined;
    for (const manifest of AGY_MANIFESTS) {
      const parsed = yield* readJson(path.join(dir, manifest));
      if (!isRecord(parsed)) continue;
      if (typeof parsed.version === "string") version = parsed.version;
      break;
    }
    found.push({
      provider: "antigravity",
      nativeId: name,
      name,
      path: dir,
      enabled: !(isRecord(setting) && setting.enabled === false),
      ...(version === undefined ? {} : { version }),
    });
  }

  // Cursor: marketplace installs in its cache.
  const cursorCache = path.join(home, ".cursor", "plugins", "cache");
  for (const marketplace of (yield* list(cursorCache)).toSorted()) {
    for (const plugin of (yield* list(path.join(cursorCache, marketplace))).toSorted()) {
      const dir = path.join(cursorCache, marketplace, plugin);
      const versions = yield* list(dir);
      const version = activeVersion(versions);
      const root =
        version !== undefined && (yield* isDirectory(path.join(dir, version)))
          ? path.join(dir, version)
          : dir;
      found.push({
        provider: "cursor",
        nativeId: `${plugin}@${marketplace}`,
        name: plugin,
        path: root,
        enabled: true,
      });
    }
  }
  return found;
});
