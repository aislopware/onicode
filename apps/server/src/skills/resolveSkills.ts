import type {
  AgentToolsSkill,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderSkill,
  ServerSettings,
  SkillProviderView,
  SkillRow,
  SkillSource,
  ThreadToolOverrides,
} from "@onicode/contracts";
import type { OnicodeSessionSkill } from "@onicode/provider-core/server/mcpSession";
import { applyThreadToolOverrides, isSkillDisabled } from "@onicode/shared/agentTools";
import { resolveProjectSettings } from "@onicode/shared/projectSettings";

import { ONICODE_SKILL_SCOPE, type LinkedNativeSkill } from "./providerSkills.ts";
import { skillSlugFor } from "./skillTree.ts";
import type { StoredSkill } from "./SkillStore.ts";

/** Providers that apply Onicode's skill switches to their own skills. */
const SWITCHABLE_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "codex",
  "opencode",
  "antigravity",
]);

const SKILL_MD_PATH = /(?:^|[\\/])skill\.md$/i;

export interface McpSkill {
  readonly server: string;
  readonly name: string;
  readonly description?: string;
}

interface PluginSkillDescriptor {
  readonly id: string;
  readonly name: string;
  readonly root?: string;
  readonly viewsRoot?: string;
  readonly skills: ReadonlyArray<{ readonly name: string }>;
}

const agentSkillQualifiedNames = new WeakMap<AgentToolsSkill, ReadonlyArray<string>>();

/** Qualified `plugin:skill` aliases attached to an `AgentToolsSkill` from `resolveSkillCatalog`. */
export function qualifiedNamesOfAgentSkill(
  skill: AgentToolsSkill & { readonly qualifiedNames?: ReadonlyArray<string> | undefined },
): ReadonlyArray<string> {
  return skill.qualifiedNames ?? agentSkillQualifiedNames.get(skill) ?? [];
}

const normalizeSkillPath = (value: string) => value.replaceAll("\\", "/");
const isSkillPathInside = (filePath: string, directory: string): boolean => {
  const normalizedDir = normalizeSkillPath(directory).replace(/\/+$/, "");
  if (normalizedDir.length === 0) return false;
  const normalizedFile = normalizeSkillPath(filePath);
  return normalizedFile === normalizedDir || normalizedFile.startsWith(`${normalizedDir}/`);
};

function nativePluginNameOf(
  skill: Pick<ServerProviderSkill, "name" | "displayName">,
): string | undefined {
  const displayName = skill.displayName;
  if (displayName === undefined) return undefined;
  const suffix = `:${skill.name}`;
  if (
    displayName.length > suffix.length &&
    displayName.toLowerCase().endsWith(suffix.toLowerCase())
  ) {
    const pluginName = displayName.slice(0, -suffix.length).trim();
    return pluginName.length > 0 ? pluginName : undefined;
  }
  const colon = displayName.indexOf(":");
  if (colon > 0) {
    const pluginName = displayName.slice(0, colon).trim();
    return pluginName.length > 0 ? pluginName : undefined;
  }
  return undefined;
}

function isSkillPathInsidePluginViews(
  skillPath: string,
  viewsRoot: string,
  pluginId: string,
): boolean {
  const normalizedRoot = normalizeSkillPath(viewsRoot).replace(/\/+$/, "");
  if (normalizedRoot.length === 0) return false;
  const normalizedFile = normalizeSkillPath(skillPath);
  if (!normalizedFile.startsWith(`${normalizedRoot}/`)) return false;
  const segments = normalizedFile
    .slice(normalizedRoot.length + 1)
    .split("/")
    .filter((segment) => segment.length > 0);
  // PluginViews writes `<viewsRoot>/<driver>/<plugin.id>/<key>/...`; keep `<viewsRoot>/<plugin.id>/...` too.
  return segments[0] === pluginId || (segments.length >= 2 && segments[1] === pluginId);
}

function pluginSkillForPath(
  skillPath: string,
  plugins: ReadonlyArray<PluginSkillDescriptor> | undefined,
  skillName: string,
): { readonly pluginName: string; readonly declaredName: string } | undefined {
  if (plugins === undefined || plugins.length === 0) return undefined;
  const lowered = skillName.toLowerCase();
  for (const plugin of plugins) {
    const matched = plugin.skills.find(
      (entry) =>
        entry.name.toLowerCase() === lowered || skillSlugFor(entry.name).toLowerCase() === lowered,
    );
    if (matched === undefined) continue;
    if (plugin.root !== undefined && isSkillPathInside(skillPath, plugin.root)) {
      return { pluginName: plugin.name, declaredName: matched.name };
    }
    if (
      plugin.viewsRoot !== undefined &&
      isSkillPathInsidePluginViews(skillPath, plugin.viewsRoot, plugin.id)
    ) {
      return { pluginName: plugin.name, declaredName: matched.name };
    }
  }
  return undefined;
}

/** Minimal identity needed to evaluate skill switches (bare name and optional `plugin:skill`). */
interface SkillSwitchTarget {
  readonly name: string;
  readonly pluginName?: string;
  readonly qualifiedNames?: ReadonlyArray<string>;
}

/**
 * Shared switch predicate used by listing, agent tools, delivery, and reading.
 * Matches bare skill names and `pluginName:skillName` keys (case-insensitive).
 */
export function isSkillOff(
  disabledSkills: ReadonlyArray<string>,
  target: SkillSwitchTarget,
): boolean {
  if (isSkillDisabled(disabledSkills, target.name)) return true;
  if (
    target.pluginName !== undefined &&
    isSkillDisabled(disabledSkills, `${target.pluginName}:${target.name}`)
  ) {
    return true;
  }
  if (target.qualifiedNames !== undefined) {
    for (const qualified of target.qualifiedNames) {
      if (isSkillDisabled(disabledSkills, qualified)) return true;
    }
  }
  return false;
}

/**
 * Maps lowercase skill names to owning plugin display names from stored skills, plugin snapshots,
 * and enabled providers' native plugin skills (`displayName` = `"Plugin:skill"`).
 */
export function pluginNamesBySkill(
  stored?: ReadonlyArray<StoredSkill>,
  plugins?: ReadonlyArray<PluginSkillDescriptor>,
  providers?: ReadonlyArray<ServerProvider>,
  cwd?: string,
): ReadonlyMap<string, ReadonlySet<string>> {
  const bySkill = new Map<string, Set<string>>();
  const record = (skillName: string, pluginName: string) => {
    const key = skillName.toLowerCase();
    let set = bySkill.get(key);
    if (set === undefined) {
      set = new Set<string>();
      bySkill.set(key, set);
    }
    set.add(pluginName);
  };
  for (const skill of stored ?? []) {
    if (skill.source._tag === "plugin") {
      record(skill.name, skill.source.pluginName);
    }
  }
  for (const plugin of plugins ?? []) {
    for (const skill of plugin.skills) {
      record(skill.name, plugin.name);
      const slug = skillSlugFor(skill.name);
      if (slug !== skill.name.toLowerCase()) {
        record(slug, plugin.name);
      }
    }
  }
  for (const provider of providers ?? []) {
    if (!provider.enabled) continue;
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
    for (const skill of workspace?.skills ?? provider.skills ?? []) {
      if (skill.scope === ONICODE_SKILL_SCOPE || !skill.enabled) continue;
      const pluginName = nativePluginNameOf(skill);
      if (pluginName !== undefined) {
        record(skill.name, pluginName);
      }
    }
  }
  return bySkill;
}

/**
 * Applies thread skill overrides over project settings, clearing matching `plugin:skill` entries
 * when a thread explicitly re-enables a plugin skill by its bare name.
 */
export function applySkillOverrides(
  projectDisabledSkills: ReadonlyArray<string>,
  overrides: ThreadToolOverrides | undefined,
  pluginMap?: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlyArray<string> {
  const skillOverrides = overrides?.skills;
  if (skillOverrides === undefined || Object.keys(skillOverrides).length === 0) {
    return projectDisabledSkills;
  }
  const expanded: Record<string, boolean> = { ...skillOverrides };
  if (pluginMap !== undefined) {
    for (const [name, on] of Object.entries(skillOverrides)) {
      if (!on) continue;
      const plugins = pluginMap.get(name.toLowerCase());
      if (plugins === undefined) continue;
      for (const pluginName of plugins) {
        const qualified = `${pluginName}:${name}`;
        if (isSkillDisabled(projectDisabledSkills, qualified)) {
          expanded[qualified] = true;
        }
      }
    }
  }
  return applyThreadToolOverrides(
    { disabledSkills: projectDisabledSkills, mcpServers: {} },
    { skills: expanded },
  ).disabledSkills;
}

function switchUnsupported(
  driver: ProviderDriverKind | undefined,
  skill: {
    readonly name: string;
    readonly path: string;
    readonly displayName?: string | undefined;
  },
): boolean {
  if (driver === undefined || !SWITCHABLE_DRIVERS.has(driver)) return true;
  if (driver !== "antigravity") return false;
  // agy turns a plugin on or off whole, and its skills.json `exclude` matches folder names only.
  const folder = skill.path.replaceAll("\\", "/").split("/").filter(Boolean).at(-2);
  return skill.displayName?.includes(":") === true || folder !== skill.name;
}

function originMetadata(
  input:
    | { readonly origin: "onicode"; readonly source: SkillSource }
    | {
        readonly origin: "native";
        readonly driver: ProviderDriverKind | undefined;
        readonly path: string;
      }
    | { readonly origin: "mcp"; readonly mcpServer: string; readonly name: string },
): { readonly originLabel?: string; readonly originDetail?: string } {
  if (input.origin === "mcp") {
    return { originLabel: input.mcpServer, originDetail: `skill://${input.name}/SKILL.md` };
  }
  if (input.origin === "native") {
    return {
      ...(input.driver === undefined ? {} : { originLabel: input.driver }),
      ...(input.path.length === 0 ? {} : { originDetail: input.path }),
    };
  }
  switch (input.source._tag) {
    case "plugin":
      return { originLabel: input.source.pluginName, originDetail: input.source.pluginId };
    case "git":
      return { originLabel: "git", originDetail: input.source.url };
    case "registry":
      return { originLabel: "registry", originDetail: input.source.id };
    case "local":
      return { originLabel: "local", originDetail: input.source.path };
    case "imported":
      return { originLabel: input.source.driver, originDetail: input.source.path };
    case "native":
      return { originLabel: input.source.driver, originDetail: input.source.path };
  }
}

function isDriverExplicitlyDisabled(
  providers: ReadonlyArray<ServerProvider>,
  driver: ProviderDriverKind,
): boolean {
  const matching = providers.filter((provider) => provider.driver === driver);
  return matching.length > 0 && matching.every((provider) => !provider.enabled);
}

type ResolvedSkillReadTarget =
  | {
      readonly kind: "onicode";
      readonly name: string;
      readonly slug: string;
      readonly directory: string;
      readonly source: SkillSource;
      readonly originLabel?: string;
      readonly originDetail?: string;
    }
  | {
      readonly kind: "native";
      readonly name: string;
      readonly path: string;
      readonly driver?: ProviderDriverKind;
      readonly qualifiedNames?: ReadonlyArray<string>;
      readonly originLabel?: string;
      readonly originDetail?: string;
    }
  | {
      readonly kind: "mcp";
      readonly name: string;
      readonly server: string;
      readonly originLabel?: string;
      readonly originDetail?: string;
    };

interface ResolvedSkillCatalog {
  readonly projectDisabledSkills: ReadonlyArray<string>;
  readonly effectiveDisabledSkills: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<SkillRow>;
  readonly agentToolsSkills: ReadonlyArray<AgentToolsSkill>;
  readonly readTargets: ReadonlyArray<ResolvedSkillReadTarget>;
}

interface ResolveSkillCatalogInput {
  readonly stored?: ReadonlyArray<StoredSkill> | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly overrides: ThreadToolOverrides | undefined;
  readonly cwd?: string | undefined;
  readonly mcpSkills?: ReadonlyArray<McpSkill> | undefined;
  readonly plugins?: ReadonlyArray<PluginSkillDescriptor> | undefined;
}

interface CatalogRowState {
  base: Omit<SkillRow, "providers" | "settingsEnabled" | "enabled">;
  readonly providers: Array<SkillProviderView>;
  pluginName?: string;
  readonly qualifiedNames: Set<string>;
  readableNativePath?: string;
  readableNativeDriver?: ProviderDriverKind;
}

/**
 * Single canonical skill catalog for `buildSkillsList`, `listAgentTools`, and `readAnySkill`.
 * Skips disabled providers, evaluates switches with `isSkillOff`, and keeps overridden skills
 * listed in `agentToolsSkills` so `withThreadToolSwitches` can always toggle or clear them.
 */
export function resolveSkillCatalog(input: ResolveSkillCatalogInput): ResolvedSkillCatalog {
  const stored = input.stored ?? [];
  const providers = input.providers ?? [];
  const mcpSkills = input.mcpSkills ?? [];
  const pluginMap = pluginNamesBySkill(stored, input.plugins, providers, input.cwd);
  const projectDisabledSkills = resolveProjectSettings(input.settings, input.projectId).settings
    .disabledSkills;
  const effectiveDisabledSkills = applySkillOverrides(
    projectDisabledSkills,
    input.overrides,
    pluginMap,
  );

  const switchesFor = (target: SkillSwitchTarget) => ({
    settingsEnabled: !isSkillOff(projectDisabledSkills, target),
    enabled: !isSkillOff(effectiveDisabledSkills, target),
  });

  const installed = new Map<string, CatalogRowState>();
  const linked = new Map<string, CatalogRowState>();
  const onicodeReadTargets: Array<Extract<ResolvedSkillReadTarget, { readonly kind: "onicode" }>> =
    [];

  for (const skill of stored) {
    const key = skill.name.toLowerCase();
    if (skill.source._tag === "native") {
      if (isDriverExplicitlyDisabled(providers, skill.source.driver)) continue;
      const meta = originMetadata({
        origin: "native",
        driver: skill.source.driver,
        path: skill.source.path,
      });
      const row: CatalogRowState = {
        base: {
          name: skill.name,
          ...(skill.description === undefined ? {} : { description: skill.description }),
          origin: "native",
          ...meta,
          path: skill.source.path,
          driver: skill.source.driver,
          source: skill.source,
        },
        providers: [],
        qualifiedNames: new Set<string>(),
        ...(SKILL_MD_PATH.test(skill.source.path)
          ? { readableNativePath: skill.source.path, readableNativeDriver: skill.source.driver }
          : {}),
      };
      linked.set(key, row);
      continue;
    }

    const meta = originMetadata({ origin: "onicode", source: skill.source });
    const row: CatalogRowState = {
      base: {
        name: skill.name,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        origin: "onicode",
        ...meta,
        slug: skill.slug,
        installedAt: skill.installedAt,
        updatedAt: skill.updatedAt,
        source: skill.source,
      },
      providers: [],
      ...(skill.source._tag === "plugin" ? { pluginName: skill.source.pluginName } : {}),
      qualifiedNames: new Set<string>(),
    };
    installed.set(key, row);
    onicodeReadTargets.push({
      kind: "onicode",
      name: skill.name,
      slug: skill.slug,
      directory: skill.directory,
      source: skill.source,
      ...meta,
    });
  }

  // Rows made from a copy Onicode delivered, which names the provider it went to.
  const deliveredOnly = new Set<string>();
  const linkedRow = (
    provider: ServerProvider,
    skill: ServerProviderSkill,
    delivered = false,
  ): CatalogRowState => {
    const key = skill.name.toLowerCase();
    const meta = originMetadata({ origin: "native", driver: provider.driver, path: skill.path });
    const base: CatalogRowState["base"] = {
      name: skill.name,
      ...(skill.description === undefined ? {} : { description: skill.description }),
      origin: "native",
      ...meta,
      path: skill.path,
      ...(provider.driver === undefined
        ? {}
        : {
            driver: provider.driver,
            source: { _tag: "native", driver: provider.driver, path: skill.path },
          }),
    };
    const existing = linked.get(key);
    if (existing !== undefined) {
      // The provider whose own folder holds the skill owns the row, whichever is listed first.
      if (!delivered && deliveredOnly.delete(key)) existing.base = base;
      return existing;
    }
    const row: CatalogRowState = { base, providers: [], qualifiedNames: new Set<string>() };
    linked.set(key, row);
    if (delivered) deliveredOnly.add(key);
    return row;
  };

  const addView = (row: CatalogRowState, view: SkillProviderView) => {
    if (!row.providers.some((entry) => entry.instanceId === view.instanceId)) {
      row.providers.push(view);
    }
  };

  const addPluginQualifiedNames = (
    row: CatalogRowState,
    match: { readonly pluginName: string; readonly declaredName: string } | undefined,
  ) => {
    if (match === undefined) return;
    const addUnique = (candidate: string) => {
      const lower = candidate.toLowerCase();
      for (const existing of row.qualifiedNames) {
        if (existing.toLowerCase() === lower) return;
      }
      row.qualifiedNames.add(candidate);
    };
    addUnique(`${match.pluginName}:${row.base.name}`);
    addUnique(`${match.pluginName}:${match.declaredName}`);
    addUnique(`${match.pluginName}:${skillSlugFor(match.declaredName)}`);
  };

  for (const provider of providers) {
    if (!provider.enabled) continue;
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.cwd);
    for (const skill of workspace?.skills ?? provider.skills ?? []) {
      const key = skill.name.toLowerCase();
      if (skill.scope === ONICODE_SKILL_SCOPE) {
        const own = installed.get(key);
        if (own !== undefined) {
          addView(own, { instanceId: provider.instanceId });
        } else {
          const row = linkedRow(provider, skill, true);
          addPluginQualifiedNames(row, pluginSkillForPath(skill.path, input.plugins, skill.name));
          addView(row, { instanceId: provider.instanceId, delivered: true });
        }
        continue;
      }
      if (!skill.enabled) continue;
      const own = installed.get(key);
      if (own !== undefined) addView(own, { instanceId: provider.instanceId, shadowed: true });
      const row = linkedRow(provider, skill);
      if (skill.displayName?.includes(":")) {
        row.qualifiedNames.add(skill.displayName);
      } else {
        addPluginQualifiedNames(row, pluginSkillForPath(skill.path, input.plugins, skill.name));
      }
      if (row.readableNativePath === undefined && SKILL_MD_PATH.test(skill.path)) {
        row.readableNativePath = skill.path;
        if (provider.driver !== undefined) {
          row.readableNativeDriver = provider.driver;
        }
      }
      addView(row, {
        instanceId: provider.instanceId,
        ...(skill.scope === undefined ? {} : { scope: skill.scope }),
        ...(switchUnsupported(provider.driver, skill) ? { switchUnsupported: true } : {}),
      });
    }
  }

  const rowSwitchTarget = (row: CatalogRowState): SkillSwitchTarget => ({
    name: row.base.name,
    ...(row.pluginName === undefined ? {} : { pluginName: row.pluginName }),
    ...(row.qualifiedNames.size === 0 ? {} : { qualifiedNames: [...row.qualifiedNames] }),
  });

  const rows: Array<SkillRow> = [
    ...[...installed.values(), ...linked.values()].map((row): SkillRow => ({
      ...row.base,
      providers: row.providers,
      ...switchesFor(rowSwitchTarget(row)),
    })),
    ...mcpSkills.map((skill): SkillRow => ({
      name: skill.name,
      ...(skill.description === undefined ? {} : { description: skill.description }),
      origin: "mcp",
      ...originMetadata({ origin: "mcp", mcpServer: skill.server, name: skill.name }),
      mcpServer: skill.server,
      providers: [],
      ...switchesFor({ name: skill.name }),
    })),
  ].toSorted(
    (left, right) => left.name.localeCompare(right.name) || left.origin.localeCompare(right.origin),
  );

  // One agent-tools entry per skill name (case-insensitive) uniting enabled providers across origins.
  const agentMap = new Map<
    string,
    {
      name: string;
      description?: string;
      providers: Array<ProviderInstanceId>;
      pluginName?: string;
      qualifiedNames: Set<string>;
    }
  >();
  const recordAgentEntry = (row: CatalogRowState) => {
    const key = row.base.name.toLowerCase();
    let entry = agentMap.get(key);
    if (entry === undefined) {
      entry = {
        name: row.base.name,
        ...(row.base.description === undefined ? {} : { description: row.base.description }),
        providers: [],
        ...(row.pluginName === undefined ? {} : { pluginName: row.pluginName }),
        qualifiedNames: new Set(row.qualifiedNames),
      };
      agentMap.set(key, entry);
    } else {
      if (entry.description === undefined && row.base.description !== undefined) {
        entry.description = row.base.description;
      }
      if (entry.pluginName === undefined && row.pluginName !== undefined) {
        entry.pluginName = row.pluginName;
      }
      for (const qualified of row.qualifiedNames) entry.qualifiedNames.add(qualified);
    }
    for (const view of row.providers) {
      if (!entry.providers.includes(view.instanceId)) {
        entry.providers.push(view.instanceId);
      }
    }
  };
  for (const row of installed.values()) recordAgentEntry(row);
  for (const row of linked.values()) recordAgentEntry(row);

  // Keep existing thread overrides listed so `withThreadToolSwitches` can toggle or clear them.
  for (const overrideName of Object.keys(input.overrides?.skills ?? {})) {
    const key = overrideName.toLowerCase();
    if (agentMap.has(key)) continue;
    const qualifiedNames = new Set<string>();
    for (const pluginName of pluginMap.get(key) ?? []) {
      qualifiedNames.add(`${pluginName}:${overrideName}`);
    }
    agentMap.set(key, {
      name: overrideName,
      providers: [],
      qualifiedNames,
    });
  }

  const agentToolsSkills: Array<AgentToolsSkill> = [...agentMap.values()]
    .map((entry): AgentToolsSkill => {
      const qualified = new Set<string>(entry.qualifiedNames);
      if (entry.pluginName !== undefined) {
        qualified.add(`${entry.pluginName}:${entry.name}`);
      }
      const item: AgentToolsSkill = {
        name: entry.name,
        ...(entry.description === undefined ? {} : { description: entry.description }),
        providers: entry.providers,
        ...switchesFor({
          name: entry.name,
          ...(entry.pluginName === undefined ? {} : { pluginName: entry.pluginName }),
          ...(entry.qualifiedNames.size === 0 ? {} : { qualifiedNames: [...entry.qualifiedNames] }),
        }),
      };
      if (qualified.size > 0) {
        agentSkillQualifiedNames.set(item, [...qualified]);
      }
      return item;
    })
    .toSorted((left, right) => left.name.localeCompare(right.name));

  const nativeReadTargets: Array<Extract<ResolvedSkillReadTarget, { readonly kind: "native" }>> =
    [];
  for (const row of linked.values()) {
    if (row.readableNativePath === undefined) continue;
    const driver = row.readableNativeDriver ?? row.base.driver;
    const meta = originMetadata({ origin: "native", driver, path: row.readableNativePath });
    nativeReadTargets.push({
      kind: "native",
      name: row.base.name,
      path: row.readableNativePath,
      ...(driver === undefined ? {} : { driver }),
      ...(row.qualifiedNames.size === 0 ? {} : { qualifiedNames: [...row.qualifiedNames] }),
      ...meta,
    });
  }

  const mcpReadTargets: Array<Extract<ResolvedSkillReadTarget, { readonly kind: "mcp" }>> =
    mcpSkills.map((skill) => ({
      kind: "mcp",
      name: skill.name,
      server: skill.server,
      ...originMetadata({ origin: "mcp", mcpServer: skill.server, name: skill.name }),
    }));

  return {
    projectDisabledSkills,
    effectiveDisabledSkills,
    rows,
    agentToolsSkills,
    readTargets: [...onicodeReadTargets, ...nativeReadTargets, ...mcpReadTargets],
  };
}

/** Looks up a readable skill from the canonical catalog: Onicode's first, then native, then MCP. */
export function resolveSkillReadTarget(
  catalog: Pick<ResolvedSkillCatalog, "readTargets">,
  name: string,
): ResolvedSkillReadTarget | undefined {
  const key = name.toLowerCase();
  for (const target of catalog.readTargets) {
    if (target.kind !== "onicode") continue;
    if (target.name.toLowerCase() === key) return target;
    if (
      target.source._tag === "plugin" &&
      `${target.source.pluginName}:${target.name}`.toLowerCase() === key
    ) {
      return target;
    }
  }
  for (const target of catalog.readTargets) {
    if (target.kind !== "native") continue;
    if (target.name.toLowerCase() === key) return target;
    if (target.qualifiedNames?.some((qualified) => qualified.toLowerCase() === key)) {
      return target;
    }
  }
  for (const target of catalog.readTargets) {
    if (target.kind === "mcp" && target.name.toLowerCase() === key) return target;
  }
  return undefined;
}

/**
 * The Onicode-delivered skills for a session whose switches leave them on: stored non-native
 * skills first, then linked native skills not shadowed by the store. Uses `isSkillOff`.
 */
export function resolveDeliveredSkills(input: {
  readonly disabledSkills: ReadonlyArray<string>;
  readonly stored: ReadonlyArray<StoredSkill>;
  readonly linked?: ReadonlyArray<LinkedNativeSkill> | undefined;
}): ReadonlyArray<OnicodeSessionSkill> {
  const owned = input.stored.filter((skill) => skill.source._tag !== "native");
  const names = new Set(owned.map((skill) => skill.name.toLowerCase()));
  const slugs = new Set(owned.map((skill) => skill.slug));
  const candidates: Array<{
    readonly skill: OnicodeSessionSkill;
    readonly target: SkillSwitchTarget;
  }> = [
    ...owned.map((skill) => ({
      skill: {
        slug: skill.slug,
        name: skill.name,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        directory: skill.directory,
        contentHash: skill.contentHash,
        ...(skill.nativeTo === undefined ? {} : { nativeTo: skill.nativeTo }),
      },
      target: {
        name: skill.name,
        ...(skill.source._tag === "plugin" ? { pluginName: skill.source.pluginName } : {}),
      },
    })),
    ...(input.linked ?? [])
      .filter((skill) => !names.has(skill.name.toLowerCase()))
      .map((skill) => {
        const base = skillSlugFor(skill.name);
        let slug = base;
        for (let index = 2; slugs.has(slug); index++) slug = `${base.slice(0, 60)}-${index}`;
        slugs.add(slug);
        return {
          skill: {
            slug,
            name: skill.name,
            ...(skill.description === undefined ? {} : { description: skill.description }),
            directory: skill.directory,
            contentHash: `native:${skill.path}`,
            nativeTo: skill.nativeTo,
          },
          target: { name: skill.name },
        };
      }),
  ];
  return candidates
    .filter(({ target }) => !isSkillOff(input.disabledSkills, target))
    .map(({ skill }) => skill);
}
