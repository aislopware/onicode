import * as EffectNodeStream from "@effect/platform-node/NodeStream";
import type { ClaudeSettings, ServerProviderSkill } from "@onicode/contracts";
import { directoryCandidateNames } from "@onicode/shared/directoryEntries";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HostProcess from "@onicode/shared/HostProcess";
import { tokenizeCliArgs } from "@onicode/shared/cliArgs";
import { fromLenientJson } from "@onicode/shared/schemaJson";
import { SKILL_MENTION_PATTERN } from "@onicode/shared/composerInlineTokens";
import { windowsEnvironmentValue } from "@onicode/shared/windowsSystem";

import { expandHomePath } from "@onicode/provider-core/server/pathExpansion";

import { parseGitfileTarget } from "../../project/worktreeContainer.ts";
import { openZipArchive } from "../../zipArchive.ts";
import { FRONTMATTER_PATTERN } from "./ClaudeSkillDispatch.ts";
import { quoteColonPlainScalars } from "./skillFrontmatter.ts";

type ClaudeSkillScope = "user" | "project" | "onicode";

type ClaudeSkillRoot = {
  readonly directory: string;
  readonly scope: ClaudeSkillScope;
  readonly prefix?: string;
  /** For a plugin zip: SKILL.md contents by path in the plugin, and this root's folder there. */
  readonly archive?: {
    readonly path: string;
    readonly skillFiles: ReadonlyMap<string, string>;
    readonly folder: string;
  };
};

type SkillFrontmatter =
  | { readonly kind: "missing" }
  | { readonly kind: "malformed" }
  | {
      readonly kind: "parsed";
      readonly name?: string;
      readonly description?: string;
      readonly userInvocationOnly?: boolean;
      readonly userInvocable?: boolean;
    };

/** Claude accepts YAML 1.1 booleans that this YAML 1.2 parser leaves as strings or numbers. */
function parseFrontmatterBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    return value === 1 ? true : value === 0 ? false : undefined;
  }
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "true":
    case "yes":
    case "on":
    case "y":
      return true;
    case "false":
    case "no":
    case "off":
    case "n":
      return false;
    default:
      return undefined;
  }
}

type ParseYamlDocument = typeof import("yaml").parse;

function parseSkillFrontmatter(
  frontmatter: string,
  parseYamlDocument: ParseYamlDocument,
): SkillFrontmatter {
  let parsed: unknown;
  try {
    parsed = parseYamlDocument(frontmatter);
  } catch {
    const repaired = quoteColonPlainScalars(frontmatter);
    try {
      parsed = parseYamlDocument(repaired);
    } catch {
      return { kind: "malformed" };
    }
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { kind: "malformed" };
  }

  const record = parsed as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const description = typeof record.description === "string" ? record.description.trim() : "";
  return {
    kind: "parsed",
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(parseFrontmatterBoolean(record["disable-model-invocation"]) === true
      ? { userInvocationOnly: true }
      : {}),
    ...(parseFrontmatterBoolean(record["user-invocable"]) === false
      ? { userInvocable: false }
      : {}),
  };
}

function claudeManagedDirectory(
  path: Path.Path,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
): string | undefined {
  if (platform === "darwin") {
    return "/Library/Application Support/ClaudeCode";
  }
  if (platform === "win32") {
    const programFiles = windowsEnvironmentValue(environment, "ProgramFiles")?.trim();
    return programFiles ? path.join(programFiles, "ClaudeCode") : undefined;
  }
  return "/etc/claude-code";
}

function claudeManagedSettingsPaths(
  path: Path.Path,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
): ReadonlyArray<string> {
  const managedDirectory = claudeManagedDirectory(path, platform, environment);
  const programData =
    platform === "win32" ? windowsEnvironmentValue(environment, "ProgramData")?.trim() : undefined;
  return [
    ...(programData ? [path.join(programData, "ClaudeCode", "managed-settings.json")] : []),
    ...(managedDirectory ? [path.join(managedDirectory, "managed-settings.json")] : []),
  ];
}

/** Claude Code settings files, lowest precedence first. */
function claudeSettingsPaths(
  path: Path.Path,
  configDirPath: string,
  cwd: string | undefined,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  repositoryRoot?: string,
): ReadonlyArray<string> {
  const root = repositoryRoot !== undefined && repositoryRoot !== cwd ? repositoryRoot : undefined;
  return [
    path.join(configDirPath, "settings.json"),
    ...(cwd
      ? [
          path.join(cwd, ".claude", "settings.json"),
          path.join(cwd, ".claude", "settings.local.json"),
        ]
      : []),
    ...(root ? [path.join(root, ".claude", "settings.local.json")] : []),
    ...claudeManagedSettingsPaths(path, platform, environment),
  ];
}

// Untraced: skill discovery resolves every distinct plugin project path, too often for spans.
const findRepositoryRoot = Effect.fnUntraced(function* (
  cwd: string,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = path.resolve(cwd);
  while (true) {
    const isRoot = yield* fileSystem
      .exists(path.join(current, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (isRoot) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
});

const findPluginRepositoryRoot = Effect.fnUntraced(function* (cwd: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* findRepositoryRoot(cwd);
  if (root === undefined) return undefined;
  const gitFile = yield* fileSystem
    .readFileString(path.join(root, ".git"))
    .pipe(Effect.orElseSucceed(() => ""));
  const gitFileTarget = parseGitfileTarget(gitFile);
  if (gitFileTarget === undefined) return root;
  const gitDirectory = path.resolve(root, gitFileTarget);
  const commonFile = yield* fileSystem
    .readFileString(path.join(gitDirectory, "commondir"))
    .pipe(Effect.orElseSucceed(() => ""));
  const worktreeFile = yield* fileSystem
    .readFileString(path.join(gitDirectory, "gitdir"))
    .pipe(Effect.orElseSucceed(() => ""));
  if (!commonFile.trim() || !worktreeFile.trim()) return root;
  const commonDirectory = path.resolve(gitDirectory, commonFile.trim());
  const backlinkPath = yield* fileSystem
    .realPath(path.resolve(gitDirectory, worktreeFile.trim()))
    .pipe(Effect.orElseSucceed(() => undefined));
  const worktreeGitPath = yield* fileSystem
    .realPath(path.join(root, ".git"))
    .pipe(Effect.orElseSucceed(() => undefined));
  if (
    path.dirname(gitDirectory) !== path.join(commonDirectory, "worktrees") ||
    backlinkPath === undefined ||
    backlinkPath !== worktreeGitPath
  ) {
    return root;
  }
  // Claude shares plugin install records across linked worktrees, using their common repository.
  return path.basename(commonDirectory) === ".git"
    ? path.dirname(commonDirectory)
    : commonDirectory;
});

/**
 * The CLI validates the whole map, not each entry: verified against it, one
 * entry with an unknown value (or a boolean) makes it drop every override in
 * that file, so this schema does the same rather than applying the valid
 * siblings the CLI ignores.
 */
const SkillOverrideValue = Schema.Literals(["on", "name-only", "user-invocable-only", "off"]);

// Lenient because these settings files are hand-edited and Claude Code itself
// tolerates comments and trailing commas in them.
const SkillSettings = fromLenientJson(
  Schema.Struct({
    skillOverrides: Schema.optional(Schema.Record(Schema.String, SkillOverrideValue)),
    enabledPlugins: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const decodeSkillSettings = Schema.decodeUnknownEffect(SkillSettings);

type SkillOverride = {
  readonly enabled: boolean;
  readonly userInvocationOnly: boolean;
};

function parseSkillOverride(value: typeof SkillOverrideValue.Type): SkillOverride {
  switch (value) {
    case "off":
      return { enabled: false, userInvocationOnly: false };
    case "user-invocable-only":
      return { enabled: true, userInvocationOnly: true };
    case "on":
    case "name-only":
      return { enabled: true, userInvocationOnly: false };
  }
}

const readSkillSettings = Effect.fn("readSkillSettings")(function* (
  configDirPath: string,
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const overridesByName = new Map<string, SkillOverride>();
  const enabledPlugins = new Map<string, boolean>();
  const managedPluginNames = new Set<string>();
  const managedPaths = new Set(claudeManagedSettingsPaths(path, platform, environment));
  const repositoryRoot = cwd === undefined ? undefined : yield* findRepositoryRoot(cwd);

  for (const settingsPath of claudeSettingsPaths(
    path,
    configDirPath,
    cwd,
    platform,
    environment,
    repositoryRoot,
  )) {
    const contents = yield* fileSystem
      .readFileString(settingsPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (contents === undefined) {
      continue;
    }

    const parsed = yield* decodeSkillSettings(contents).pipe(
      Effect.tapError((cause) =>
        Effect.logDebug("claude settings file is unreadable; ignoring skill settings", {
          path: settingsPath,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => undefined),
    );
    for (const [name, value] of Object.entries(parsed?.skillOverrides ?? {})) {
      overridesByName.set(name, parseSkillOverride(value));
    }
    for (const [key, enabled] of Object.entries(parsed?.enabledPlugins ?? {})) {
      if (typeof enabled === "boolean") {
        enabledPlugins.set(key, enabled);
        if (managedPaths.has(settingsPath) && key.includes("@")) {
          managedPluginNames.add(pluginNameKey(key.slice(0, key.indexOf("@"))));
        }
      } else {
        // Extended formats replace lower-precedence values without enabling the plugin here.
        enabledPlugins.delete(key);
      }
    }
  }

  return { skillOverrides: overridesByName, enabledPlugins, managedPluginNames };
});

const InstalledPlugins = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Record(Schema.String, Schema.Array(Schema.Unknown)) }),
);
const decodeInstalledPlugin = Schema.decodeUnknownOption(
  Schema.Struct({
    scope: Schema.Literals(["user", "project", "local", "managed"]),
    installPath: Schema.NonEmptyString,
    projectPath: Schema.optional(Schema.NonEmptyString),
  }),
);
const PluginManifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.optional(Schema.NonEmptyString),
    skills: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
    defaultEnabled: Schema.optional(Schema.Unknown),
  }),
);
const KnownMarketplaces = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeKnownMarketplace = Schema.decodeUnknownOption(
  Schema.Struct({
    installLocation: Schema.NonEmptyString,
    source: Schema.optional(Schema.Struct({ source: Schema.String })),
  }),
);
const MarketplaceManifest = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Array(Schema.Unknown) }),
);
const decodeMarketplaceEntry = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.String,
    source: Schema.Unknown,
    skills: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  }),
);

function isInsideDirectory(path: Path.Path, directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function pluginNameKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

const decodePluginManifest = Schema.decodeEffect(PluginManifest);

// Per-plugin inner loop helpers: traced under discoverClaudeSkillTargets to avoid span floods.
const readPluginManifest = Effect.fnUntraced(function* (pluginPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem
    .readFileString(path.join(pluginPath, ".claude-plugin", "plugin.json"))
    .pipe(
      Effect.flatMap(decodePluginManifest),
      Effect.orElseSucceed(() => undefined),
    );
});

/** Declared skill folders that exist inside the install, through symlinks too, as the native loader requires. */
const containedSkillDirectories = Effect.fnUntraced(function* (
  installPath: string,
  declared: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const canonicalInstallPath = yield* fileSystem
    .realPath(installPath)
    .pipe(Effect.orElseSucceed(() => undefined));
  const directories: Array<string> = [];
  for (const relative of declared) {
    const directory = path.resolve(installPath, relative);
    if (!isInsideDirectory(path, installPath, directory) || canonicalInstallPath === undefined) {
      continue;
    }
    const canonicalDirectory = yield* fileSystem
      .realPath(directory)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (
      canonicalDirectory !== undefined &&
      isInsideDirectory(path, canonicalInstallPath, canonicalDirectory)
    ) {
      directories.push(directory);
    }
  }
  return directories;
});

const pluginSkillRoots = Effect.fnUntraced(function* (
  installPath: string,
  scope: ClaudeSkillScope,
  prefix: string,
  manifest: typeof PluginManifest.Type | undefined,
  entrySkills?: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const defaultDirectory = path.join(installPath, "skills");
  // A root-sourced marketplace entry's skills list replaces the plugin's skills; `./` means skills/.
  const entryDirectories =
    entrySkills === undefined ? [] : yield* containedSkillDirectories(installPath, entrySkills);
  if (entryDirectories.length > 0) {
    return entryDirectories.map((directory) => ({
      directory: directory === installPath ? defaultDirectory : directory,
      scope,
      prefix,
    }));
  }
  const roots: Array<ClaudeSkillRoot> = [];
  const hasDefaultDirectory = yield* fileSystem
    .exists(defaultDirectory)
    .pipe(Effect.orElseSucceed(() => false));
  if (hasDefaultDirectory) roots.push({ directory: defaultDirectory, scope, prefix });
  const declared = manifest?.skills;
  if (declared === undefined && !hasDefaultDirectory) {
    const hasRootSkill = yield* fileSystem
      .exists(path.join(installPath, "SKILL.md"))
      .pipe(Effect.orElseSucceed(() => false));
    if (hasRootSkill) roots.push({ directory: installPath, scope, prefix });
  }
  const declaredDirectories = yield* containedSkillDirectories(
    installPath,
    typeof declared === "string" ? [declared] : (declared ?? []),
  );
  for (const directory of declaredDirectories) roots.push({ directory, scope, prefix });
  return roots;
});

/** A plugin folder itself, or else the manifest-bearing plugins directly inside it. */
const expandInlinePluginDirectory = Effect.fnUntraced(function* (directory: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = (candidate: string) =>
    fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
  for (const component of [path.join(".claude-plugin", "plugin.json"), "skills", "SKILL.md"]) {
    if (yield* exists(path.join(directory, component))) return [directory];
  }
  const children = yield* fileSystem.readDirectoryEntries(directory).pipe(
    Effect.map(directoryCandidateNames),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
  return yield* Effect.filter(
    [...children].sort().map((child) => path.join(directory, child)),
    (child) => exists(path.join(child, ".claude-plugin", "plugin.json")),
  );
});

const PLUGIN_ROOT_NAMES = [
  ".claude-plugin",
  "commands",
  "skills",
  "agents",
  "hooks",
  "themes",
  "output-styles",
  "monitors",
  "workflows",
  "SKILL.md",
  ".mcp.json",
  ".lsp.json",
];
const PLUGIN_ARCHIVE_MEMBER = /^(?:(?:[^/]+\/)?\.claude-plugin\/plugin\.json|(?:.*\/)?SKILL\.md)$/;
const PLUGIN_ARCHIVE_MANIFEST = /^(?:([^/]+)\/)?\.claude-plugin\/plugin\.json$/;
const MAX_PLUGIN_ARCHIVE_ENTRIES = 10_000;
const MAX_PLUGIN_ARCHIVE_MEMBER_BYTES = 1024 * 1024;
const MAX_PLUGIN_ARCHIVE_TOTAL_BYTES = 8 * 1024 * 1024;

const isArchiveJunk = (name: string) => name === "__MACOSX" || name === ".DS_Store";

/** The manifest, entry names and SKILL.md files of a plugin zip, read as Claude extracts it. */
const readInlinePluginArchive = Effect.fn("readInlinePluginArchive")(
  function* (archivePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    if (!archivePath.toLowerCase().endsWith(".zip")) return undefined;
    if ((yield* fileSystem.stat(archivePath)).type !== "File") return undefined;
    const archive = yield* openZipArchive(archivePath, (detail) => detail);
    if (archive.entryCount > MAX_PLUGIN_ARCHIVE_ENTRIES) return undefined;
    const names: Array<string> = [];
    const members = new Map<string, string>();
    const topNames = new Set<string>();
    let budget = MAX_PLUGIN_ARCHIVE_TOTAL_BYTES;
    for (;;) {
      const entry = yield* archive.next;
      if (!entry) break;
      names.push(entry.fileName);
      const top = entry.fileName.split("/")[0] ?? "";
      if (!isArchiveJunk(top)) topNames.add(top);
      // The manifest skips the budget wherever it sits: once at the root, and once in the
      // wrapper while that is still the only top-level folder.
      const manifest = PLUGIN_ARCHIVE_MANIFEST.exec(entry.fileName);
      const exempt =
        manifest !== null &&
        !members.has(entry.fileName) &&
        (manifest[1] === undefined || (topNames.size === 1 && topNames.has(manifest[1])));
      const limit = exempt
        ? MAX_PLUGIN_ARCHIVE_MEMBER_BYTES
        : Math.min(MAX_PLUGIN_ARCHIVE_MEMBER_BYTES, budget);
      // The wrapper folder and manifest skill paths are known only after every name,
      // so every candidate is read. Yauzl fails a member whose size differs from its header.
      if (
        !PLUGIN_ARCHIVE_MEMBER.test(entry.fileName) ||
        entry.fileName.split("/").some((segment) => segment === "" || segment === ".") ||
        (entry.generalPurposeBitFlag & 1) !== 0 ||
        entry.uncompressedSize > limit
      ) {
        continue;
      }
      if (!exempt) budget -= entry.uncompressedSize;
      const contents = yield* archive.streamEntry(entry).pipe(
        Effect.flatMap((readable) =>
          EffectNodeStream.toString(() => readable, {
            maxBytes: MAX_PLUGIN_ARCHIVE_MEMBER_BYTES,
            onError: () => "The archive member could not be read.",
          }),
        ),
        Effect.scoped,
      );
      members.set(entry.fileName, contents);
    }

    // Claude unwraps one top-level folder that holds the plugin, unless the root holds it.
    const top = new Set(
      names.map((name) => name.split("/")[0] ?? "").filter((name) => !isArchiveJunk(name)),
    );
    const [wrapper] = top;
    let root = "";
    if (wrapper !== undefined && top.size === 1 && !top.has(".claude-plugin")) {
      const children = new Set(
        names
          .filter((name) => name.startsWith(`${wrapper}/`))
          .map((name) => name.split("/")[1] ?? "")
          .filter((name) => name && !isArchiveJunk(name)),
      );
      if (
        children.has(".claude-plugin") ||
        (!PLUGIN_ROOT_NAMES.includes(wrapper) &&
          PLUGIN_ROOT_NAMES.some((name) => children.has(name)))
      ) {
        root = `${wrapper}/`;
      }
    }

    const manifestContents = members.get(`${root}.claude-plugin/plugin.json`);
    const manifest =
      manifestContents === undefined
        ? undefined
        : yield* decodePluginManifest(manifestContents).pipe(Effect.orElseSucceed(() => undefined));
    const skillFiles = new Map<string, string>();
    for (const [name, contents] of members) {
      if (name.startsWith(root) && name.endsWith("SKILL.md")) {
        skillFiles.set(name.slice(root.length), contents);
      }
    }
    const entries = names
      .filter((name) => name.startsWith(root))
      .map((name) => name.slice(root.length));
    return { root, manifest, entries, skillFiles };
  },
  Effect.scoped,
  Effect.orElseSucceed(() => undefined),
);

/** A manifest skills path as a folder inside the plugin, or undefined when it leaves the plugin. */
function archiveSkillFolder(relative: string): string | undefined {
  if (relative.startsWith("/")) return undefined;
  const segments: Array<string> = [];
  for (const segment of relative.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") segments.push(segment);
    else if (segments.pop() === undefined) return undefined;
  }
  return segments.join("/");
}

/** The skill roots of a plugin zip, by the same rules as an unpacked plugin's. */
function archivePluginSkillRoots(
  path: Path.Path,
  archivePath: string,
  archive: NonNullable<Effect.Success<ReturnType<typeof readInlinePluginArchive>>>,
  prefix: string,
): Array<ClaudeSkillRoot> {
  const toRoot = (folder: string): ClaudeSkillRoot => ({
    directory: path.join(archivePath, archive.root, ...folder.split("/")),
    scope: "user",
    prefix,
    archive: { path: archivePath, skillFiles: archive.skillFiles, folder },
  });
  const roots: Array<ClaudeSkillRoot> = [];
  const hasDefaultDirectory = archive.entries.some((name) => name.startsWith("skills/"));
  if (hasDefaultDirectory) roots.push(toRoot("skills"));
  const declared = archive.manifest?.skills;
  if (declared === undefined && !hasDefaultDirectory && archive.skillFiles.has("SKILL.md")) {
    roots.push(toRoot(""));
  }
  for (const relative of typeof declared === "string" ? [declared] : (declared ?? [])) {
    const folder = archiveSkillFolder(relative);
    if (folder !== undefined) roots.push(toRoot(folder));
  }
  return roots;
}

/** Files of an archived skill root, by the path below its folder. */
const archivedSkillFile = (
  archive: NonNullable<ClaudeSkillRoot["archive"]>,
  ...segments: ReadonlyArray<string>
) => archive.skillFiles.get([archive.folder, ...segments].filter(Boolean).join("/"));

/** Folders directly inside an archived skill root that hold a SKILL.md. */
const archivedSkillFolders = (archive: NonNullable<ClaudeSkillRoot["archive"]>) => {
  const prefix = archive.folder ? `${archive.folder}/` : "";
  return [...archive.skillFiles.keys()].flatMap((name) => {
    if (!name.startsWith(prefix)) return [];
    const [folder, file, ...rest] = name.slice(prefix.length).split("/");
    return folder && file === "SKILL.md" && rest.length === 0 ? [folder] : [];
  });
};

/**
 * Plugin folders and zips Claude Code loads inline, from --plugin-dir launch arguments and then
 * CLAUDE_CODE_PLUGIN_DIRS, and their plugin names.
 */
const discoverInlinePluginSkillRoots = Effect.fn("discoverInlinePluginSkillRoots")(function* (
  launchArgPluginDirectories: ReadonlyArray<string>,
  environmentPluginDirectories: string | undefined,
  cwd: string | undefined,
  enabledPlugins: ReadonlyMap<string, boolean>,
  managedPluginNames: ReadonlySet<string>,
  watchedPaths: Set<string>,
) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const roots: Array<ClaudeSkillRoot> = [];
  const names = new Set<string>();
  const seen = new Set<string>();
  const directories = [
    // Claude resolves a relative --plugin-dir against its cwd and expands no `~` in it.
    ...launchArgPluginDirectories
      .filter((directory) => directory && (cwd || path.isAbsolute(directory)))
      .map((directory) => path.resolve(cwd ?? ".", directory)),
    // Claude skips relative CLAUDE_CODE_PLUGIN_DIRS entries rather than resolving them.
    ...(environmentPluginDirectories ?? "")
      .split(platform === "win32" ? ";" : ":")
      .map((entry) => expandHomePath(entry.trim(), home))
      .filter((directory) => directory && path.isAbsolute(directory))
      .map((directory) => path.resolve(directory)),
  ];
  for (const directory of directories) {
    watchedPaths.add(directory);
    const archive = yield* readInlinePluginArchive(directory);
    const installPaths = archive ? [directory] : yield* expandInlinePluginDirectory(directory);
    for (const installPath of installPaths) {
      if (seen.has(installPath)) continue;
      seen.add(installPath);
      if (!archive) {
        watchedPaths.add(installPath);
        watchedPaths.add(path.join(installPath, ".claude-plugin", "plugin.json"));
      }
      const manifest = archive ? archive.manifest : yield* readPluginManifest(installPath);
      const prefix = manifest?.name ?? path.basename(installPath).replace(/\.zip$/i, "");
      // A `<name>@inline` setting wins; otherwise the manifest's `defaultEnabled` decides.
      const setting = enabledPlugins.get(`${prefix}@inline`);
      if (setting === false || (setting === undefined && manifest?.defaultEnabled === false)) {
        continue;
      }
      // Managed enabledPlugins entries, true or false, lock the name against inline copies.
      if (managedPluginNames.has(pluginNameKey(prefix))) continue;
      names.add(pluginNameKey(prefix));
      roots.push(
        ...(archive
          ? archivePluginSkillRoots(path, installPath, archive, prefix)
          : yield* pluginSkillRoots(installPath, "user", prefix, manifest)),
      );
    }
  }
  return { roots, names };
});

const discoverPluginSkillRoots = Effect.fn("discoverPluginSkillRoots")(function* (
  configDirPath: string,
  cwd: string | undefined,
  enabledPlugins: ReadonlyMap<string, boolean>,
  inlinePluginNames: ReadonlySet<string>,
  environment: NodeJS.ProcessEnv,
  watchedPaths: Set<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const pluginDirectory = environment.CLAUDE_CODE_PLUGIN_CACHE_DIR;
  const pluginsPath = pluginDirectory
    ? path.resolve(cwd ?? ".", expandHomePath(pluginDirectory, home))
    : path.join(configDirPath, "plugins");
  const installed = yield* fileSystem
    .readFileString(path.join(pluginsPath, "installed_plugins.json"))
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(InstalledPlugins)),
      Effect.orElseSucceed(() => undefined),
    );
  if (installed === undefined) return [];
  const roots: Array<ClaudeSkillRoot> = [];
  // The CLI's process.cwd() resolves symlinks; registry projectPath values remain lexical.
  const workspace =
    cwd === undefined
      ? undefined
      : yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => path.resolve(cwd)));
  const memoByKey = <A>(fn: (key: string) => Effect.Effect<A>) => {
    const inflight = new Map<string, Deferred.Deferred<A>>();
    return (key: string): Effect.Effect<A> =>
      Effect.suspend(() => {
        const existing = inflight.get(key);
        if (existing !== undefined) return Deferred.await(existing);
        const deferred = Deferred.makeUnsafe<A>();
        inflight.set(key, deferred);
        return fn(key).pipe(
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              if (!Exit.isSuccess(exit) && inflight.get(key) === deferred) {
                inflight.delete(key);
              }
              return Deferred.done(deferred, exit);
            }),
          ),
        );
      });
  };
  // Install records repeat project paths, often hundreds of times per discovery.
  const projectRepositoryRoot = memoByKey((projectPath) =>
    findPluginRepositoryRoot(projectPath).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    ),
  );
  const repositoryRoot =
    workspace === undefined ? undefined : yield* findPluginRepositoryRoot(workspace);
  const knownMarketplaces = yield* fileSystem
    .readFileString(path.join(pluginsPath, "known_marketplaces.json"))
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(KnownMarketplaces)),
      Effect.orElseSucceed((): Record<string, unknown> => ({})),
    );
  const marketplaces = memoByKey((marketplace) =>
    Effect.gen(function* () {
      const known = Option.getOrUndefined(decodeKnownMarketplace(knownMarketplaces[marketplace]));
      const manifestPath =
        known === undefined
          ? undefined
          : path.join(known.installLocation, ".claude-plugin", "marketplace.json");
      if (manifestPath !== undefined) watchedPaths.add(manifestPath);
      const manifest =
        manifestPath === undefined
          ? undefined
          : yield* fileSystem.readFileString(manifestPath).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(MarketplaceManifest)),
              Effect.orElseSucceed(() => undefined),
            );
      return {
        directory: known?.source?.source === "directory" ? known.installLocation : undefined,
        entries: manifest?.plugins ?? [],
      };
    }),
  );
  const readMarketplaceEntry = Effect.fnUntraced(function* (marketplace: string, plugin: string) {
    const cached = yield* marketplaces(marketplace);
    const entry = cached.entries
      .flatMap((candidate) => Option.toArray(decodeMarketplaceEntry(candidate)))
      .find((candidate) => candidate.name === plugin);
    if (entry === undefined || typeof entry.source !== "string") return {};
    // Claude loads a local-folder marketplace's relative-source plugin from the folder, not the cache.
    const sourcePath =
      cached.directory === undefined ? undefined : path.resolve(cached.directory, entry.source);
    const livePath =
      sourcePath !== undefined &&
      cached.directory !== undefined &&
      isInsideDirectory(path, cached.directory, sourcePath)
        ? sourcePath
        : undefined;
    // Claude applies an entry's skills list only when the entry's source is the marketplace root.
    const isRootSource = entry.source
      .split(/[\\/]/)
      .every((segment) => segment === "" || segment === ".");
    const entrySkills =
      entry.skills === undefined || !isRootSource
        ? undefined
        : typeof entry.skills === "string"
          ? [entry.skills]
          : entry.skills;
    return { livePath, entrySkills };
  });

  const rootLists = yield* Effect.forEach(
    Object.entries(installed.plugins).sort(),
    ([key, entries]) =>
      Effect.gen(function* () {
        if (enabledPlugins.get(key) !== true) return [] as ReadonlyArray<ClaudeSkillRoot>;
        const applicable = yield* Effect.filter(
          entries.flatMap((entry) => Option.toArray(decodeInstalledPlugin(entry))),
          (record) =>
            Effect.gen(function* () {
              if (record.scope === "user" || record.scope === "managed") return true;
              if (record.projectPath === undefined || workspace === undefined) return false;
              const projectPath = path.resolve(record.projectPath);
              if (projectPath === workspace) return true;
              if (repositoryRoot === undefined) return false;
              return (yield* projectRepositoryRoot(projectPath)) === repositoryRoot;
            }),
        );
        // The native loader keeps registry order, preferring the first install that exists.
        const existing = yield* Effect.findFirst(applicable, (record) =>
          fileSystem
            .exists(path.resolve(cwd ?? ".", record.installPath))
            .pipe(Effect.orElseSucceed(() => false)),
        );
        const install = Option.getOrElse(existing, () => applicable[0]);
        if (!install) return [] as ReadonlyArray<ClaudeSkillRoot>;
        const scope = install.scope === "user" || install.scope === "managed" ? "user" : "project";
        const separator = key.lastIndexOf("@");
        const { livePath, entrySkills } =
          separator > 0
            ? yield* readMarketplaceEntry(key.slice(separator + 1), key.slice(0, separator))
            : {};
        const liveExists =
          livePath !== undefined &&
          (yield* fileSystem.exists(livePath).pipe(Effect.orElseSucceed(() => false)));
        const installPath = liveExists ? livePath : path.resolve(cwd ?? ".", install.installPath);
        watchedPaths.add(path.join(installPath, ".claude-plugin", "plugin.json"));
        const manifest = yield* readPluginManifest(installPath);
        const prefix = manifest?.name ?? key.split("@")[0];
        if (!prefix || inlinePluginNames.has(pluginNameKey(prefix))) {
          return [] as ReadonlyArray<ClaudeSkillRoot>;
        }
        return yield* pluginSkillRoots(installPath, scope, prefix, manifest, entrySkills);
      }),
    { concurrency: 8 },
  );
  for (const list of rootLists) roots.push(...list);
  return roots;
});

const resolveClaudeConfigDirPath = Effect.fn("resolveClaudeConfigDirPath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const homePath = config.homePath.trim();
  if (homePath.length > 0) {
    return path.resolve(expandHomePath(homePath, home));
  }
  // Match the spawned CLI: preserve a literal ~ and resolve relative config against workspace cwd.
  const environmentConfigDir = environment.CLAUDE_CONFIG_DIR?.trim() ?? "";
  if (environmentConfigDir.length > 0) {
    return cwd ? path.resolve(cwd, environmentConfigDir) : path.resolve(environmentConfigDir);
  }
  return path.join(home, ".claude");
});

const SettingsEnv = Schema.Struct({
  ANTHROPIC_BASE_URL: Schema.optional(Schema.String),
  CLAUDE_CODE_ENTRYPOINT: Schema.optional(Schema.String),
  CLAUDE_CODE_PLUGIN_DIRS: Schema.optional(Schema.String),
  // Unquoted JSON values must not fail the decode and drop ANTHROPIC_BASE_URL with them.
  CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: Schema.optional(Schema.Unknown),
  CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS: Schema.optional(Schema.Unknown),
});
const decodeSettingsEnv = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Struct({ env: Schema.optional(SettingsEnv) })),
);

/** The `env` values Onicode reads from Claude's user and managed settings; later files win. */
export const readClaudeSettingsEnv = Effect.fn("readClaudeSettingsEnv")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<typeof SettingsEnv.Type, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const configDirPath = yield* resolveClaudeConfigDirPath(config, environment, cwd);
  const settingsEnv: typeof SettingsEnv.Type = {};
  for (const settingsPath of claudeSettingsPaths(
    path,
    configDirPath,
    undefined,
    platform,
    environment,
  )) {
    const contents = yield* fileSystem
      .readFileString(settingsPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (contents === undefined) continue;
    const parsed = yield* decodeSettingsEnv(contents).pipe(Effect.orElseSucceed(() => undefined));
    Object.assign(settingsEnv, parsed?.env);
  }
  return settingsEnv;
});

const decodeProcessSettings = Schema.decodeUnknownEffect(
  fromLenientJson(
    Schema.Struct({
      env: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
      apiKeyHelper: Schema.optional(Schema.Unknown),
      autoCompactWindow: Schema.optional(Schema.Unknown),
      enableArtifact: Schema.optional(Schema.Unknown),
      disableArtifact: Schema.optional(Schema.Unknown),
    }),
  ),
);

/**
 * The `env` names Claude's user and managed settings set, and which of the top-level keys Onicode
 * decides a Claude process's defaults by they set. Values are not kept: some are credentials.
 */
export const readClaudeProcessSettingKeys = Effect.fn("readClaudeProcessSettingKeys")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<ReadonlySet<string>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const configDirPath = yield* resolveClaudeConfigDirPath(config, environment);
  const set = new Set<string>();
  const isSet = (value: unknown) => value !== undefined && value !== null && value !== "";
  for (const settingsPath of claudeSettingsPaths(
    path,
    configDirPath,
    undefined,
    platform,
    environment,
  )) {
    const contents = yield* fileSystem
      .readFileString(settingsPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (contents === undefined) continue;
    const parsed = yield* decodeProcessSettings(contents).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (parsed === undefined) continue;
    const { env, ...keys } = parsed;
    for (const [name, value] of [...Object.entries(env ?? {}), ...Object.entries(keys)]) {
      if (isSet(value)) set.add(name);
    }
  }
  return set;
});

const decodePermissionSettings = Schema.decodeUnknownEffect(
  fromLenientJson(
    Schema.Struct({
      permissions: Schema.optional(
        Schema.Struct({ deny: Schema.optional(Schema.Array(Schema.Unknown)) }),
      ),
    }),
  ),
);

/** Whole-tool deny rules from Claude's user, managed and cached server-managed settings. */
export const readClaudeDeniedTools = Effect.fn("readClaudeDeniedTools")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<ReadonlySet<string>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const configDirPath = yield* resolveClaudeConfigDirPath(config, environment);
  const denied = new Set<string>();
  for (const settingsPath of [
    ...claudeSettingsPaths(path, configDirPath, undefined, platform, environment),
    path.join(configDirPath, "remote-settings.json"),
  ]) {
    const contents = yield* fileSystem
      .readFileString(settingsPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (contents === undefined) continue;
    const parsed = yield* decodePermissionSettings(contents).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    for (const rule of parsed?.permissions?.deny ?? []) {
      if (typeof rule === "string") denied.add(rule.trim());
    }
  }
  return denied;
});

const decodeSettingsRecord = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);

/** Claude's user settings file as written; undefined when it is missing or not a JSON object. */
export const readClaudeUserSettings = Effect.fn("readClaudeUserSettings")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<Record<string, unknown> | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configDirPath = yield* resolveClaudeConfigDirPath(config, environment, cwd);
  return yield* fileSystem.readFileString(path.join(configDirPath, "settings.json")).pipe(
    Effect.flatMap(decodeSettingsRecord),
    Effect.orElseSucceed(() => undefined),
  );
});

/** The host of an `ANTHROPIC_BASE_URL` that is not Anthropic's own API. */
export function customClaudeApiEndpointHost(baseUrl: string | undefined): string | undefined {
  const endpoint = URL.parse(baseUrl?.trim() ?? "");
  return endpoint !== null &&
    (endpoint.protocol === "http:" || endpoint.protocol === "https:") &&
    endpoint.hostname !== "" &&
    endpoint.hostname !== "api.anthropic.com"
    ? endpoint.hostname
    : undefined;
}

// Claude's --add-dir is repeatable and variadic; parseCliArgs keeps only one value.
export function claudeLaunchArgDirectories(launchArgs?: string): ReadonlyArray<string> {
  const directories: string[] = [];
  let collecting = false;
  for (const token of tokenizeCliArgs(launchArgs)) {
    if (token === "--") break;
    if (token === "--add-dir") {
      collecting = true;
    } else if (token.startsWith("--add-dir=")) {
      directories.push(token.slice("--add-dir=".length));
      collecting = false;
    } else if (token.startsWith("-")) {
      collecting = false;
    } else if (collecting) {
      directories.push(token);
    }
  }
  return directories;
}

// The Claude CLI takes the next token as this flag's value even when it starts with `--`.
export const claudeLaunchArgParseOptions = { valueFlags: ["append-system-prompt"] };

// Claude's --plugin-dir is repeatable; parseCliArgs keeps only the last one.
export function claudeLaunchArgPluginDirectories(launchArgs?: string): ReadonlyArray<string> {
  const tokens = tokenizeCliArgs(launchArgs);
  const directories: string[] = [];
  for (let index = 0; index < tokens.length && tokens[index] !== "--"; index++) {
    const token = tokens[index]!;
    if (!token.startsWith("--") || token.includes("=")) {
      if (token.startsWith("--plugin-dir=")) directories.push(token.slice("--plugin-dir=".length));
      continue;
    }
    const next = tokens[index + 1];
    const takesNext =
      next !== undefined &&
      (!next.startsWith("--") || claudeLaunchArgParseOptions.valueFlags.includes(token.slice(2)));
    if (!takesNext) continue;
    if (token === "--plugin-dir") directories.push(next);
    index++;
  }
  return directories;
}

/** A skill from a plugin zip also carries its SKILL.md, which Claude's Read tool cannot open. */
export type ClaudeDiscoveredSkill = ServerProviderSkill & {
  readonly instructions?: string;
  readonly archive?: string;
};

/** First name wins: managed skills, then user skills, then project skills. */
/** The folders a thread's process gets Onicode's skills from, as `deliveredSkillRoots` names them. */
export function deliveredSkillRoots(directory: string | undefined): ReadonlyArray<string> {
  return directory === undefined ? [] : [directory];
}

const CLAUDE_SKILL_DISCOVERY_CACHE_MAX = 128;
const CLAUDE_SKILL_DISCOVERY_CACHE_TTL_MS = 30_000;
const CLAUDE_SKILL_DISCOVERY_MTIME_SETTLE_MS = 2_000;

interface CachedSkillDiscovery {
  readonly at: number;
  readonly stamps: ReadonlyArray<readonly [path: string, stamp: string]>;
  readonly skills: ReadonlyArray<ClaudeDiscoveredSkill>;
}

const discoveryCaches = new WeakMap<FileSystem.FileSystem, Map<string, CachedSkillDiscovery>>();

const stampPathForCache = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
  now: number,
): Effect.fn.Return<{ readonly stamp: string; readonly stable: boolean }> {
  const info = yield* fileSystem.stat(filePath).pipe(Effect.option);
  if (Option.isNone(info)) {
    return { stamp: "missing", stable: true };
  }
  const mtimeMs = Option.match(info.value.mtime, {
    onNone: () => -1,
    onSome: (date) => date.getTime(),
  });
  // Files or directories touched in the last 2s may receive another same-ms edit; bypass cache until settled.
  const stable = mtimeMs >= 0 && now - mtimeMs >= CLAUDE_SKILL_DISCOVERY_MTIME_SETTLE_MS;
  return {
    stamp: `${info.value.type}:${String(info.value.size)}:${mtimeMs}`,
    stable,
  };
});

export const discoverClaudeSkillTargets = Effect.fn("discoverClaudeSkillTargets")(function* (
  config: Pick<ClaudeSettings, "homePath"> & Partial<Pick<ClaudeSettings, "launchArgs">>,
  cwd?: string,
  environment?: NodeJS.ProcessEnv,
  /** Onicode's skill views the process gets as added folders, each holding `.claude/skills`. */
  onicodeDirectories: ReadonlyArray<string> = [],
  /** Onicode's copies of its plugins, which the process loads as local plugins. */
  pluginDirectories: ReadonlyArray<string> = [],
): Effect.fn.Return<
  ReadonlyArray<ClaudeDiscoveredSkill>,
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = environment ?? process.env;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const configDirPath = yield* resolveClaudeConfigDirPath(config, env, cwd);
  const pluginDirectory = env.CLAUDE_CODE_PLUGIN_CACHE_DIR;
  const pluginsPath = pluginDirectory
    ? path.resolve(cwd ?? ".", expandHomePath(pluginDirectory, home))
    : path.join(configDirPath, "plugins");
  const now = yield* Clock.currentTimeMillis;

  let fsCache = discoveryCaches.get(fileSystem);
  if (fsCache === undefined) {
    fsCache = new Map();
    discoveryCaches.set(fileSystem, fsCache);
  }
  const cacheKey = [
    configDirPath,
    pluginsPath,
    cwd ?? "",
    config.launchArgs ?? "",
    env.CLAUDE_CODE_PLUGIN_DIRS ?? "",
    env.CLAUDE_CODE_PLUGIN_CACHE_DIR ?? "",
    env.CLAUDE_CONFIG_DIR ?? "",
    env.XDG_CONFIG_HOME ?? "",
    env.HOME ?? "",
    env.USERPROFILE ?? "",
    env.APPDATA ?? "",
    windowsEnvironmentValue(env, "ProgramData") ?? "",
    windowsEnvironmentValue(env, "ProgramFiles") ?? "",
    home,
    platform,
    onicodeDirectories.join("\u0001"),
    pluginDirectories.join("\u0001"),
  ].join("\0");
  const cached = fsCache.get(cacheKey);
  if (cached !== undefined && now - cached.at < CLAUDE_SKILL_DISCOVERY_CACHE_TTL_MS) {
    let valid = true;
    for (const [watchedPath, expectedStamp] of cached.stamps) {
      const current = yield* stampPathForCache(fileSystem, watchedPath, now);
      if (!current.stable || current.stamp !== expectedStamp) {
        valid = false;
        break;
      }
    }
    if (valid) {
      fsCache.delete(cacheKey);
      fsCache.set(cacheKey, cached);
      return cached.skills;
    }
  }

  const repositoryRoot = cwd === undefined ? undefined : yield* findRepositoryRoot(cwd);
  const watchedPaths = new Set<string>([
    ...claudeSettingsPaths(path, configDirPath, cwd, platform, env, repositoryRoot),
    path.join(pluginsPath, "installed_plugins.json"),
    path.join(pluginsPath, "known_marketplaces.json"),
  ]);
  const { skillOverrides, enabledPlugins, managedPluginNames } = yield* readSkillSettings(
    configDirPath,
    cwd,
    env,
  );
  const managedDirectory = claudeManagedDirectory(path, platform, env);
  // Claude applies its settings `env` over the inherited environment.
  const inlinePluginDirectories =
    (yield* readClaudeSettingsEnv(config, cwd, env)).CLAUDE_CODE_PLUGIN_DIRS ??
    env.CLAUDE_CODE_PLUGIN_DIRS;
  const inlinePlugins = yield* discoverInlinePluginSkillRoots(
    [...claudeLaunchArgPluginDirectories(config.launchArgs), ...pluginDirectories],
    inlinePluginDirectories,
    cwd,
    enabledPlugins,
    managedPluginNames,
    watchedPaths,
  );

  const roots: ReadonlyArray<ClaudeSkillRoot> = [
    ...(managedDirectory
      ? [{ directory: path.join(managedDirectory, ".claude", "skills"), scope: "user" as const }]
      : []),
    { directory: path.join(configDirPath, "skills"), scope: "user" },
    ...(cwd ? [{ directory: path.join(cwd, ".claude", "skills"), scope: "project" as const }] : []),
    ...claudeLaunchArgDirectories(config.launchArgs)
      .filter((directory) => directory && (cwd || path.isAbsolute(directory)))
      .map((directory) => ({
        directory: path.join(path.resolve(cwd ?? ".", directory), ".claude", "skills"),
        scope: "project" as const,
      })),
    ...onicodeDirectories.map((directory) => ({
      directory: path.join(directory, ".claude", "skills"),
      scope: "onicode" as const,
    })),
    ...inlinePlugins.roots,
    ...(yield* discoverPluginSkillRoots(
      configDirPath,
      cwd,
      enabledPlugins,
      inlinePlugins.names,
      env,
      watchedPaths,
    )),
  ];

  const scannedRoots = yield* Effect.forEach(
    roots,
    (root) =>
      Effect.gen(function* () {
        const archive = root.archive;
        const singleSkill =
          root.prefix !== undefined &&
          (archive
            ? archivedSkillFile(archive, "SKILL.md") !== undefined
            : yield* fileSystem
                .exists(path.join(root.directory, "SKILL.md"))
                .pipe(Effect.orElseSucceed(() => false)));
        const rootName = path.basename(root.directory);
        const entries = singleSkill
          ? [archive ? rootName.replace(/\.zip$/i, "") : rootName]
          : archive
            ? archivedSkillFolders(archive)
            : yield* fileSystem.readDirectoryEntries(root.directory).pipe(
                Effect.map(directoryCandidateNames),
                Effect.orElseSucceed((): ReadonlyArray<string> => []),
              );

        const files = yield* Effect.forEach(
          [...entries].sort(),
          (entry) =>
            Effect.gen(function* () {
              const skillPath = singleSkill
                ? path.join(root.directory, "SKILL.md")
                : path.join(root.directory, entry, "SKILL.md");
              if (!archive) {
                watchedPaths.add(skillPath);
              }
              const contents = archive
                ? archivedSkillFile(archive, ...(singleSkill ? [] : [entry]), "SKILL.md")
                : yield* fileSystem
                    .readFileString(skillPath)
                    .pipe(Effect.orElseSucceed(() => undefined));
              return contents === undefined ? undefined : { entry, skillPath, contents };
            }),
          { concurrency: 8 },
        );
        return { root, archive, singleSkill, files };
      }),
    { concurrency: 8 },
  );

  const skillsByName = new Map<string, ClaudeDiscoveredSkill>();
  for (const { root, archive, singleSkill, files } of scannedRoots) {
    for (const item of files) {
      if (item === undefined) continue;
      const { entry, skillPath, contents } = item;
      const frontmatterMatch = FRONTMATTER_PATTERN.exec(contents);
      const frontmatter: SkillFrontmatter = frontmatterMatch
        ? parseSkillFrontmatter(
            frontmatterMatch[1] ?? "",
            (yield* Effect.promise(() => import("yaml"))).parse,
          )
        : { kind: "missing" };
      if (frontmatter.kind === "malformed") {
        continue;
      }

      const directoryName = entry.trim();
      if (!directoryName) continue;
      let name = directoryName;
      if (root.prefix) {
        // Native folder skills use their folder; only a single SKILL.md uses its name field.
        const declaredName = singleSkill && frontmatter.kind === "parsed" ? frontmatter.name : "";
        const unprefixedName = declaredName?.startsWith(`${root.prefix}:`)
          ? declaredName.slice(root.prefix.length + 1)
          : declaredName;
        name = `${root.prefix}:${(unprefixedName || entry).replace(/[^a-zA-Z0-9_-]/g, "-")}`;
        // Advertise only exact native names the shared composer grammar can invoke.
        const [mention] = `$${name}`.matchAll(SKILL_MENTION_PATTERN);
        if (mention?.[2] !== name) continue;
      }

      if (skillsByName.has(name)) {
        continue;
      }

      const override = root.prefix ? undefined : skillOverrides.get(name);
      const userInvocationOnly =
        (frontmatter.kind === "parsed" && frontmatter.userInvocationOnly === true) ||
        override?.userInvocationOnly === true;
      skillsByName.set(name, {
        name,
        path: skillPath,
        enabled: override?.enabled ?? true,
        scope: root.scope,
        ...(frontmatter.kind === "parsed" && frontmatter.description
          ? { description: frontmatter.description }
          : {}),
        ...(userInvocationOnly ? { userInvocationOnly: true } : {}),
        ...(frontmatter.kind === "parsed" && frontmatter.userInvocable === false
          ? { userInvocable: false }
          : {}),
        ...(archive ? { instructions: contents, archive: archive.path } : {}),
      });
    }
  }

  const result = [...skillsByName.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );

  for (const root of roots) {
    watchedPaths.add(root.archive ? root.archive.path : root.directory);
  }
  for (const skill of result) {
    if (skill.archive === undefined) watchedPaths.add(skill.path);
  }
  const stamps: Array<readonly [string, string]> = [];
  let allStable = true;
  for (const watchedPath of watchedPaths) {
    const stamped = yield* stampPathForCache(fileSystem, watchedPath, now);
    if (!stamped.stable) {
      allStable = false;
      break;
    }
    stamps.push([watchedPath, stamped.stamp]);
  }
  if (allStable) {
    fsCache.delete(cacheKey);
    if (fsCache.size >= CLAUDE_SKILL_DISCOVERY_CACHE_MAX) {
      const oldest = fsCache.keys().next().value;
      if (oldest !== undefined) fsCache.delete(oldest);
    }
    fsCache.set(cacheKey, { at: now, stamps, skills: result });
  } else {
    fsCache.delete(cacheKey);
  }

  return result;
});

export const discoverClaudeSkills = Effect.fn("discoverClaudeSkills")(function* (
  ...args: Parameters<typeof discoverClaudeSkillTargets>
) {
  const skills = yield* discoverClaudeSkillTargets(...args);
  return skills.map(
    ({ instructions: _instructions, archive: _archive, ...skill }): ServerProviderSkill => skill,
  );
});
