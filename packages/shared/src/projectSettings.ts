import {
  type DisabledSkills,
  type DisabledSkillsProjectOverride,
  isUnconfiguredDefaultInstanceEnabled,
  type McpServerConfig,
  type McpServerProjectOverride,
  type McpServerProjectOverrides,
  type McpServers,
  type ModelSelection,
  PROJECT_FILE_BACKED_SETTINGS,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  PROJECT_SCOPED_SYNC_RULES,
  type ProjectFileBackedSettingKey,
  type ProjectId,
  type ProjectProviderInstanceOverride,
  type ProjectScopedServerSettingKey,
  type ProjectSettingsOverrides,
  type ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type ResolvedServerSettings,
  type ServerSettings,
  type ServerSettingsPatch,
  textGeneratorForSelection,
  type OniProjectFile,
  type ThreadEnvMode,
  type WorktreeCleanupRules,
} from "@onicode/contracts";
import { readCustomModelEntries } from "./model.ts";
import { isWindowsAbsolutePath, normalizeProjectPathForComparison } from "./path.ts";
import { fallbackTextGenerationModelSelection } from "./serverSettings.ts";

export type ProjectSettingSource = "environment" | "project" | "onicode.json";

export type SyncProjectSettingSource = "environment" | "shared-repo" | "project" | "onicode.json";

export type ProjectSettingSources = Readonly<
  Record<ProjectScopedServerSettingKey, ProjectSettingSource>
>;

export type SyncProjectSettingSources = Readonly<
  Record<ProjectScopedServerSettingKey, SyncProjectSettingSource>
>;

export interface ResolveProjectSettingsSyncOptions {
  /** Synced `repo-settings/<repoScopeKey>` overrides (below This Checkout, above This Machine). */
  readonly sharedRepoOverrides?: ProjectSettingsOverrides | null | undefined;
  /** Explicit `This Machine` override keys (`machine_override_keys`) for asymmetric clamping. */
  readonly machineOverrideKeys?: ReadonlySet<string> | undefined;
  /** Skills explicitly disabled on `This Machine` (clamps Shared Repo `false`). */
  readonly machineDisabledSkills?: ReadonlySet<string> | undefined;
  /** MCP servers explicitly disabled on `This Machine` (clamps Shared Repo `{ enabled: true }`). */
  readonly machineDisabledMcpServers?: ReadonlySet<string> | undefined;
}

export interface ResolvedProjectSettings<Settings extends ServerSettings = ServerSettings> {
  readonly settings: Settings;
  readonly sources: ProjectSettingSources;
  readonly overrides: ProjectSettingsOverrides;
  readonly syncSources?: SyncProjectSettingSources;
}

const EMPTY_OVERRIDES: ProjectSettingsOverrides = {};

const ENVIRONMENT_SOURCES: ProjectSettingSources = Object.fromEntries(
  PROJECT_SCOPED_SERVER_SETTING_KEYS.map((key) => [key, "environment"]),
) as Record<ProjectScopedServerSettingKey, ProjectSettingSource>;

const LOCAL_ONLY_PROJECT_KEYS: ReadonlySet<ProjectScopedServerSettingKey> = new Set(
  PROJECT_SCOPED_SERVER_SETTING_KEYS.filter((key) => PROJECT_SCOPED_SYNC_RULES[key] === "local"),
);

export const MODEL_SELECTION_SETTING_KEYS = [
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "speechPostProcessingModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
] as const;
export type ModelSelectionSettingKey = (typeof MODEL_SELECTION_SETTING_KEYS)[number];

const TEXT_GEN_CAPABLE_MODEL_KEYS: ReadonlySet<ModelSelectionSettingKey> = new Set([
  "textGenerationModelSelection",
  "speechPostProcessingModelSelection",
  "sourceControlWriterModelSelection",
]);

export interface ResolvedModelSelection<
  Selection extends ModelSelection | null = ModelSelection | null,
> {
  readonly effective: Selection;
  readonly unavailableReason?: string;
}

/**
 * Resolves provider enabled state across `This Machine -> Shared Repo (clamped) -> This Checkout`.
 * Shared Repo `true` cannot override `This Machine` disabled (`false`), while `false` still disables for the repo.
 */
export function resolveClampedProjectProviderInstanceEnabled(
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
  instanceId: ProviderInstanceId,
  sharedRepoOverrides?: ProjectSettingsOverrides | null,
): boolean {
  const instanceConfig = Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;
  if (instanceConfig?.driver === "grok") return false;
  const localOverride =
    projectId === null
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.providerInstances?.[instanceId]?.enabled;
  if (localOverride !== undefined) return localOverride;
  const machineEnabled =
    instanceConfig !== undefined
      ? resolveProviderInstanceEnabled(instanceConfig)
      : isUnconfiguredDefaultInstanceEnabled(instanceId);
  const sharedOverride = sharedRepoOverrides?.providerInstances?.[instanceId]?.enabled;
  if (sharedOverride === false) return false;
  if (sharedOverride === true) return machineEnabled;
  return machineEnabled;
}

function resolveClampedTextGenerationEnabled(
  settings: Pick<
    ServerSettings,
    "providerInstances" | "projectSettingsOverrides" | "textGenerators"
  >,
  projectId: ProjectId | null,
  instanceId: ProviderInstanceId,
  sharedRepoOverrides?: ProjectSettingsOverrides | null,
): boolean {
  return (
    textGeneratorForSelection(settings, instanceId)?.enabled ??
    resolveClampedProjectProviderInstanceEnabled(
      settings,
      projectId,
      instanceId,
      sharedRepoOverrides,
    )
  );
}

/**
 * Evaluates any of the 6 model selection settings against this machine's configured/enabled
 * providers and text generators, returning a graceful fallback plus an `unavailableReason`.
 */
export function resolveAvailableModelSelection<K extends ModelSelectionSettingKey>(input: {
  readonly key: K;
  readonly selection: ServerSettings[K];
  readonly settings: Pick<
    ServerSettings,
    "providerInstances" | "projectSettingsOverrides" | "textGenerators" | "defaultModelSelection"
  >;
  readonly projectId: ProjectId | null;
  readonly sharedRepoOverrides?: ProjectSettingsOverrides | null;
  readonly fallback?: ServerSettings[K];
}): ResolvedModelSelection<ServerSettings[K]> {
  const { key, selection, settings, projectId, sharedRepoOverrides } = input;
  if (selection === null) {
    return { effective: null as ServerSettings[K] };
  }
  const instanceId = selection.instanceId;
  if (TEXT_GEN_CAPABLE_MODEL_KEYS.has(key)) {
    const textGenerator = textGeneratorForSelection(settings, instanceId);
    if (textGenerator !== undefined) {
      if (textGenerator.enabled) return { effective: selection };
      return fallbackUnavailableSelection(
        input,
        `Text generator "${instanceId}" is disabled here.`,
      );
    }
  }
  const configured = Object.hasOwn(settings.providerInstances, instanceId);
  if (!configured && !isUnconfiguredDefaultInstanceEnabled(instanceId)) {
    return fallbackUnavailableSelection(
      input,
      `Provider "${instanceId}" is not set up on this machine.`,
    );
  }
  const enabled = resolveClampedProjectProviderInstanceEnabled(
    settings,
    projectId,
    instanceId,
    sharedRepoOverrides,
  );
  if (!enabled) {
    return fallbackUnavailableSelection(input, `Provider "${instanceId}" is disabled here.`);
  }
  return { effective: selection };
}

function fallbackUnavailableSelection<K extends ModelSelectionSettingKey>(
  input: {
    readonly key: K;
    readonly selection: ServerSettings[K];
    readonly settings: Pick<
      ServerSettings,
      "providerInstances" | "projectSettingsOverrides" | "textGenerators" | "defaultModelSelection"
    >;
    readonly projectId: ProjectId | null;
    readonly sharedRepoOverrides?: ProjectSettingsOverrides | null;
    readonly fallback?: ServerSettings[K];
  },
  unavailableReason: string,
): ResolvedModelSelection<ServerSettings[K]> {
  if (input.key === "textGenerationModelSelection") {
    const fallback =
      input.fallback ??
      fallbackTextGenerationModelSelection(
        input.settings.providerInstances,
        (instanceId) =>
          resolveClampedProjectProviderInstanceEnabled(
            input.settings,
            input.projectId,
            instanceId,
            input.sharedRepoOverrides,
          ),
        { defaultModelSelection: input.settings.defaultModelSelection },
      ) ??
      input.selection;
    return { effective: fallback as ServerSettings[K], unavailableReason };
  }
  return {
    effective: (input.fallback ?? null) as ServerSettings[K],
    unavailableReason,
  };
}

export function hasProjectSettingsOverrides(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
): boolean {
  for (const entry of Object.values(settings.projectSettingsOverrides)) {
    // Forward-compatible decoding can leave a present undefined, which is not an override.
    if (Object.values(entry).some((value) => value !== undefined)) return true;
  }
  return false;
}

/** Legacy aggregate fields apply only until folded into overrides, so stale values cannot undo later resets. */
export interface LegacyProjectSettingsFields {
  readonly defaultModelSelection?: ModelSelection | null | undefined;
  readonly defaultThreadEnvMode?: ThreadEnvMode | null | undefined;
}

export function resolveProjectSettings(
  settings: ServerSettings,
  projectId: ProjectId | null,
  project?: LegacyProjectSettingsFields | null,
): ResolvedProjectSettings;
export function resolveProjectSettings(
  settings: ServerSettings,
  projectId: ProjectId | null,
  project: LegacyProjectSettingsFields | null | undefined,
  projectFile: OniProjectFile | null,
  syncOptions?: ResolveProjectSettingsSyncOptions,
): ResolvedProjectSettings<ResolvedServerSettings>;
export function resolveProjectSettings(
  settings: ServerSettings,
  projectId: ProjectId | null,
  project: LegacyProjectSettingsFields | null | undefined,
  projectFile: undefined,
  syncOptions?: ResolveProjectSettingsSyncOptions,
): ResolvedProjectSettings;
export function resolveProjectSettings(
  settings: ServerSettings,
  projectId: ProjectId | null,
  project?: LegacyProjectSettingsFields | null,
  projectFile?: OniProjectFile | null,
  syncOptions?: ResolveProjectSettingsSyncOptions,
): ResolvedProjectSettings {
  const resolved = resolveProjectOverrides(settings, projectId, project, syncOptions);
  return projectFile === undefined ? resolved : applyProjectFile(resolved, projectFile);
}

function applyProjectFile(
  resolved: ResolvedProjectSettings,
  projectFile: OniProjectFile | null,
): ResolvedProjectSettings {
  let effective: Record<string, unknown> | null = null;
  let sources: Record<ProjectScopedServerSettingKey, ProjectSettingSource> | null = null;
  let syncSources: Record<ProjectScopedServerSettingKey, SyncProjectSettingSource> | null = null;
  for (const key of Object.keys(PROJECT_FILE_BACKED_SETTINGS) as ProjectFileBackedSettingKey[]) {
    if (resolved.settings[key] !== null) continue;
    const { value, source } = resolveProjectFileBackedSetting(key, null, projectFile);
    effective ??= { ...resolved.settings };
    sources ??= { ...resolved.sources };
    if (resolved.syncSources !== undefined) {
      syncSources ??= { ...resolved.syncSources };
      syncSources[key] = source;
    }
    effective[key] = value;
    sources[key] = source;
  }
  return effective === null || sources === null
    ? resolved
    : {
        ...resolved,
        settings: effective as ServerSettings,
        sources,
        ...(syncSources !== null ? { syncSources } : {}),
      };
}

export function resolveProjectFileBackedSetting<K extends ProjectFileBackedSettingKey>(
  key: K,
  setting: ServerSettings[K],
  projectFile: OniProjectFile | null,
): { value: ResolvedServerSettings[K]; source: ProjectSettingSource } {
  if (setting !== null) {
    return { value: setting as ResolvedServerSettings[K], source: "environment" };
  }
  const { field, builtIn } = PROJECT_FILE_BACKED_SETTINGS[key];
  const fromFile = projectFile?.[field] as ResolvedServerSettings[K] | undefined;
  return fromFile === undefined
    ? { value: builtIn as ResolvedServerSettings[K], source: "environment" }
    : { value: fromFile, source: "onicode.json" };
}

function machineClampedDisabledSkills(
  settings: Pick<ServerSettings, "disabledSkills">,
  syncOptions: ResolveProjectSettingsSyncOptions | undefined,
): ReadonlySet<string> | boolean {
  if (syncOptions?.machineDisabledSkills !== undefined) {
    return syncOptions.machineDisabledSkills;
  }
  if (syncOptions?.machineOverrideKeys !== undefined) {
    if (syncOptions.machineOverrideKeys.has("disabledSkills")) return true;
    const clamped = new Set<string>();
    for (const skill of settings.disabledSkills) {
      const lower = skill.toLowerCase();
      if (syncOptions.machineOverrideKeys.has(`disabledSkills:${lower}`)) clamped.add(lower);
    }
    return clamped;
  }
  return true;
}

function machineClampedDisabledMcpServers(
  settings: Pick<ServerSettings, "mcpServers">,
  syncOptions: ResolveProjectSettingsSyncOptions | undefined,
): ReadonlySet<string> | boolean {
  if (syncOptions?.machineDisabledMcpServers !== undefined) {
    return syncOptions.machineDisabledMcpServers;
  }
  if (syncOptions?.machineOverrideKeys !== undefined) {
    if (syncOptions.machineOverrideKeys.has("mcpServers")) return true;
    const clamped = new Set<string>();
    for (const [name, config] of Object.entries(settings.mcpServers)) {
      if (
        !config.enabled &&
        (syncOptions.machineOverrideKeys.has(`mcpServers.${name}`) ||
          syncOptions.machineOverrideKeys.has(`mcp-switch/${name}`))
      ) {
        clamped.add(name);
      }
    }
    return clamped;
  }
  return true;
}

function isModelOverrideUsable(
  settings: ServerSettings,
  projectId: ProjectId | null,
  key: ProjectScopedServerSettingKey,
  value: unknown,
  sharedRepoOverrides: ProjectSettingsOverrides | null | undefined,
): boolean {
  if (value === undefined || value === null) return true;
  if (
    key !== "defaultModelSelection" &&
    key !== "textGenerationModelSelection" &&
    key !== "sourceControlWriterModelSelection" &&
    key !== "reviewGuideModelSelection"
  ) {
    return true;
  }
  const selection = value as ModelSelection;
  const enabled =
    key === "textGenerationModelSelection" || key === "sourceControlWriterModelSelection"
      ? resolveClampedTextGenerationEnabled(
          settings,
          projectId,
          selection.instanceId,
          sharedRepoOverrides,
        )
      : resolveClampedProjectProviderInstanceEnabled(
          settings,
          projectId,
          selection.instanceId,
          sharedRepoOverrides,
        );
  if (!enabled) return false;
  if (key === "defaultModelSelection") {
    const config = settings.providerInstances[selection.instanceId]?.config as
      | { customModels?: unknown }
      | undefined;
    if (
      settings.providerModelPreferences?.[selection.instanceId]?.hiddenModels?.includes(
        selection.model,
      ) &&
      !readCustomModelEntries(config?.customModels).some((entry) => entry.slug === selection.model)
    ) {
      return false;
    }
  }
  return true;
}

function resolveProjectOverrides(
  settings: ServerSettings,
  projectId: ProjectId | null,
  project?: LegacyProjectSettingsFields | null,
  syncOptions?: ResolveProjectSettingsSyncOptions,
): ResolvedProjectSettings {
  const sharedRepo = syncOptions?.sharedRepoOverrides ?? null;
  const stored = projectId === null ? undefined : settings.projectSettingsOverrides[projectId];
  const overrides: ProjectSettingsOverrides =
    project == null || settings.projectSettingsFolded
      ? (stored ?? EMPTY_OVERRIDES)
      : {
          ...(project.defaultModelSelection != null
            ? { defaultModelSelection: project.defaultModelSelection }
            : {}),
          ...(project.defaultThreadEnvMode != null
            ? { defaultThreadEnvMode: project.defaultThreadEnvMode }
            : {}),
          ...stored,
        };
  const hasSharedRepo = sharedRepo !== null && Object.keys(sharedRepo).length > 0;
  if (Object.keys(overrides).length === 0 && !hasSharedRepo) {
    return { settings, sources: ENVIRONMENT_SOURCES, overrides: EMPTY_OVERRIDES };
  }
  const sources: Record<ProjectScopedServerSettingKey, ProjectSettingSource> = {
    ...ENVIRONMENT_SOURCES,
  };
  const syncSources: Record<ProjectScopedServerSettingKey, SyncProjectSettingSource> | undefined =
    hasSharedRepo ? { ...ENVIRONMENT_SOURCES } : undefined;
  const effective: Record<string, unknown> = { ...settings };

  if (sharedRepo !== null) {
    const clampedSkills = machineClampedDisabledSkills(settings, syncOptions);
    const clampedMcp = machineClampedDisabledMcpServers(settings, syncOptions);
    for (const key of PROJECT_SCOPED_SERVER_SETTING_KEYS) {
      if (LOCAL_ONLY_PROJECT_KEYS.has(key)) continue;
      if (!Object.hasOwn(sharedRepo, key)) continue;
      const value = sharedRepo[key];
      if (value === undefined) continue;
      if (key === "mcpServers") {
        effective[key] = mergeProjectMcpServers(
          effective.mcpServers as McpServers,
          sharedRepo.mcpServers,
          { clampedDisabled: clampedMcp, stripRepositoryPinned: true },
        );
        sources[key] = "project";
        if (syncSources !== undefined) syncSources[key] = "shared-repo";
        continue;
      }
      if (key === "disabledSkills") {
        effective[key] = mergeProjectDisabledSkills(
          effective.disabledSkills as DisabledSkills,
          sharedRepo.disabledSkills,
          { clampedDisabled: clampedSkills },
        );
        sources[key] = "project";
        if (syncSources !== undefined) syncSources[key] = "shared-repo";
        continue;
      }
      if (!isModelOverrideUsable(settings, projectId, key, value, sharedRepo)) {
        continue;
      }
      effective[key] = value;
      sources[key] = "project";
      if (syncSources !== undefined) syncSources[key] = "shared-repo";
    }
  }

  for (const key of PROJECT_SCOPED_SERVER_SETTING_KEYS) {
    if (!Object.hasOwn(overrides, key)) continue;
    const value = overrides[key];
    // Forward-compatible decoding can leave a present undefined, which is not an override.
    if (value === undefined) continue;
    // Sparse per-name overrides: the project adds to and switches the
    // environment's entries instead of replacing the whole value, so a server
    // or skill added to the environment later still reaches the project.
    if (key === "mcpServers") {
      effective[key] = mergeProjectMcpServers(
        effective.mcpServers as McpServers,
        overrides.mcpServers,
      );
      sources[key] = "project";
      if (syncSources !== undefined) syncSources[key] = "project";
      continue;
    }
    if (key === "disabledSkills") {
      effective[key] = mergeProjectDisabledSkills(
        effective.disabledSkills as DisabledSkills,
        overrides.disabledSkills,
      );
      sources[key] = "project";
      if (syncSources !== undefined) syncSources[key] = "project";
      continue;
    }
    if (!isModelOverrideUsable(settings, projectId, key, value, sharedRepo)) {
      continue;
    }
    effective[key] = value;
    sources[key] = "project";
    if (syncSources !== undefined) syncSources[key] = "project";
  }
  const textGeneration = effective.textGenerationModelSelection as ModelSelection;
  if (
    !resolveClampedTextGenerationEnabled(settings, projectId, textGeneration.instanceId, sharedRepo)
  ) {
    const fallback = fallbackTextGenerationModelSelection(
      settings.providerInstances,
      (instanceId) =>
        resolveClampedProjectProviderInstanceEnabled(settings, projectId, instanceId, sharedRepo),
      { defaultModelSelection: effective.defaultModelSelection as ModelSelection | null },
    );
    if (fallback !== null) effective.textGenerationModelSelection = fallback;
  }
  return {
    settings: effective as ServerSettings,
    sources,
    overrides,
    ...(syncSources !== undefined ? { syncSources } : {}),
  };
}

export interface MergeProjectMcpServersOptions {
  /** Machine-disabled MCP server names that cannot be re-enabled by Shared Repo switches. */
  readonly clampedDisabled?: ReadonlySet<string> | boolean;
  /** Strip `.mcp.json` trusted entries (`repository !== undefined`), which never sync. */
  readonly stripRepositoryPinned?: boolean;
}

/**
 * The environment's servers with a project's entries applied by name: an
 * entry with a transport adds or replaces a server, one without only switches
 * the inherited server. A switch for a server the environment no longer has
 * is dropped.
 */
export function mergeProjectMcpServers(
  environment: McpServers,
  project: McpServerProjectOverrides | undefined,
  options?: MergeProjectMcpServersOptions,
): McpServers {
  if (project === undefined) return environment;
  const clampedDisabled = options?.clampedDisabled;
  const stripRepositoryPinned = options?.stripRepositoryPinned === true;
  const merged: Record<string, McpServerConfig> = { ...environment };
  for (const [name, entry] of Object.entries(project)) {
    if (stripRepositoryPinned && entry.repository !== undefined) continue;
    if (entry.transport !== undefined) {
      merged[name] = { enabled: entry.enabled, transport: entry.transport };
      continue;
    }
    const inherited = Object.hasOwn(environment, name) ? environment[name] : undefined;
    if (inherited !== undefined) {
      const isMachineDisabled =
        !inherited.enabled &&
        (clampedDisabled === true ||
          (typeof clampedDisabled === "object" && clampedDisabled.has(name)));
      merged[name] = {
        ...inherited,
        enabled: isMachineDisabled && entry.enabled ? false : entry.enabled,
      };
    }
  }
  return merged as McpServers;
}

export interface MergeProjectDisabledSkillsOptions {
  /** Skills disabled on This Machine that Shared Repo `false` cannot re-enable. */
  readonly clampedDisabled?: ReadonlySet<string> | boolean;
}

/**
 * The environment's disabled skills with a project's per-name switches
 * applied. Names match ignoring case, as agents and the composer match them.
 */
export function mergeProjectDisabledSkills(
  environment: DisabledSkills,
  project: DisabledSkillsProjectOverride | undefined,
  options?: MergeProjectDisabledSkillsOptions,
): DisabledSkills {
  if (project === undefined) return environment;
  const disabled = new Map(environment.map((name) => [name.toLowerCase(), name]));
  const clamped = options?.clampedDisabled;
  const clampedSet: ReadonlySet<string> | null =
    clamped === true
      ? new Set(disabled.keys())
      : typeof clamped === "object"
        ? new Set([...clamped].map((name) => name.toLowerCase()))
        : null;
  for (const [name, off] of Object.entries(project)) {
    const lower = name.toLowerCase();
    if (off) {
      disabled.set(lower, disabled.get(lower) ?? name);
    } else if (clampedSet === null || !clampedSet.has(lower)) {
      disabled.delete(lower);
    }
  }
  return [...disabled.values()].sort();
}

function canonicalJsonValue(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJsonValue).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonValue(v)}`).join(",")}}`;
}

export interface ExtractedPromotableRepoOverrides {
  /** All promotable overrides (shared + exec), never containing local keys or `.mcp.json` entries. */
  readonly promoted: ProjectSettingsOverrides;
  /** Class A shared repo overrides (`repo-settings/<repoScopeKey>`). */
  readonly promotedShared: ProjectSettingsOverrides;
  /** Class B approval-gated repo overrides (`repo-exec/<repoScopeKey>`). */
  readonly promotedExec: ProjectSettingsOverrides;
  /** Per-checkout overrides left behind after promotion (local keys, `.mcp.json`, and divergent keys). */
  readonly remainingByProjectId: Readonly<Record<string, ProjectSettingsOverrides>>;
}

/**
 * Join-time promotion across bound checkouts of one repository: promotes keys/entries identical
 * across all checkouts while strictly excluding all 6 host-posture local keys and every
 * `.mcp.json`-trusted MCP server (`repository !== undefined`).
 */
export function extractPromotableRepoOverrides(
  projectOverridesByProjectId: Readonly<Record<string, ProjectSettingsOverrides>>,
): ExtractedPromotableRepoOverrides {
  const projectEntries = Object.entries(projectOverridesByProjectId);
  if (projectEntries.length === 0) {
    return {
      promoted: {},
      promotedShared: {},
      promotedExec: {},
      remainingByProjectId: {},
    };
  }
  const promoted: Record<string, unknown> = {};
  const promotedShared: Record<string, unknown> = {};
  const promotedExec: Record<string, unknown> = {};
  const remaining: Record<string, Record<string, unknown>> = Object.fromEntries(
    projectEntries.map(([projectId]) => [projectId, {}]),
  );

  // Copy all 6 host-posture local keys directly to remaining; never promote them.
  for (const [projectId, overrides] of projectEntries) {
    for (const key of LOCAL_ONLY_PROJECT_KEYS) {
      if (Object.hasOwn(overrides, key) && overrides[key] !== undefined) {
        remaining[projectId]![key] = overrides[key];
      }
    }
  }

  // Promote scalar/whole-value keys where every checkout has the exact same value.
  for (const key of PROJECT_SCOPED_SERVER_SETTING_KEYS) {
    if (LOCAL_ONLY_PROJECT_KEYS.has(key) || key === "mcpServers" || key === "disabledSkills") {
      continue;
    }
    const first = projectEntries[0]![1][key];
    const allHaveSame =
      first !== undefined &&
      projectEntries.every(
        ([, overrides]) =>
          Object.hasOwn(overrides, key) &&
          overrides[key] !== undefined &&
          canonicalJsonValue(overrides[key]) === canonicalJsonValue(first),
      );
    if (allHaveSame) {
      promoted[key] = first;
      if (PROJECT_SCOPED_SYNC_RULES[key] === "approval") {
        promotedExec[key] = first;
      } else {
        promotedShared[key] = first;
      }
    } else {
      for (const [projectId, overrides] of projectEntries) {
        if (Object.hasOwn(overrides, key) && overrides[key] !== undefined) {
          remaining[projectId]![key] = overrides[key];
        }
      }
    }
  }

  // Promote per-skill disabledSkills switches that match across all checkouts.
  promoteRecordSubkeys<boolean>(
    projectEntries,
    "disabledSkills",
    (overrides) => overrides.disabledSkills,
    () => true,
    (skillName, value) => {
      const target = (promoted.disabledSkills ??= {}) as Record<string, boolean>;
      target[skillName] = value;
      const sharedTarget = (promotedShared.disabledSkills ??= {}) as Record<string, boolean>;
      sharedTarget[skillName] = value;
    },
    remaining,
  );

  // Promote per-instance providerInstances overrides that match across all checkouts.
  promoteRecordSubkeys<ProjectProviderInstanceOverride>(
    projectEntries,
    "providerInstances",
    (overrides) => overrides.providerInstances,
    () => true,
    (instanceId, value) => {
      const target = (promoted.providerInstances ??= {}) as Record<
        string,
        ProjectProviderInstanceOverride
      >;
      target[instanceId] = value;
      const sharedTarget = (promotedShared.providerInstances ??= {}) as Record<
        string,
        ProjectProviderInstanceOverride
      >;
      sharedTarget[instanceId] = value;
    },
    remaining,
  );

  // Promote non-`.mcp.json` MCP entries; any entry with `repository !== undefined` stays local forever.
  promoteRecordSubkeys<McpServerProjectOverride>(
    projectEntries,
    "mcpServers",
    (overrides) => overrides.mcpServers,
    (entry) => entry.repository === undefined,
    (serverName, entry) => {
      const target = (promoted.mcpServers ??= {}) as Record<string, McpServerProjectOverride>;
      target[serverName] = entry;
      if (entry.transport !== undefined) {
        const execTarget = (promotedExec.mcpServers ??= {}) as Record<
          string,
          McpServerProjectOverride
        >;
        execTarget[serverName] = entry;
      } else {
        const sharedTarget = (promotedShared.mcpServers ??= {}) as Record<
          string,
          McpServerProjectOverride
        >;
        sharedTarget[serverName] = entry;
      }
    },
    remaining,
  );

  const remainingByProjectId: Record<string, ProjectSettingsOverrides> = {};
  for (const [projectId, entry] of Object.entries(remaining)) {
    if (Object.keys(entry).length > 0) {
      remainingByProjectId[projectId] = entry as ProjectSettingsOverrides;
    }
  }

  return {
    promoted: promoted as ProjectSettingsOverrides,
    promotedShared: promotedShared as ProjectSettingsOverrides,
    promotedExec: promotedExec as ProjectSettingsOverrides,
    remainingByProjectId,
  };
}

function promoteRecordSubkeys<V>(
  projectEntries: ReadonlyArray<readonly [string, ProjectSettingsOverrides]>,
  fieldName: string,
  readMap: (overrides: ProjectSettingsOverrides) => Readonly<Record<string, V>> | undefined,
  isPromotable: (value: V) => boolean,
  onPromote: (subkey: string, value: V) => void,
  remaining: Record<string, Record<string, unknown>>,
): void {
  const allSubkeys = new Set<string>();
  for (const [, overrides] of projectEntries) {
    const map = readMap(overrides);
    if (map === undefined) continue;
    for (const subkey of Object.keys(map)) allSubkeys.add(subkey);
  }
  for (const subkey of allSubkeys) {
    const firstMap = readMap(projectEntries[0]![1]);
    const firstVal =
      firstMap !== undefined && Object.hasOwn(firstMap, subkey) ? firstMap[subkey] : undefined;
    const allMatch =
      firstVal !== undefined &&
      isPromotable(firstVal) &&
      projectEntries.every(([, overrides]) => {
        const map = readMap(overrides);
        if (map === undefined || !Object.hasOwn(map, subkey)) return false;
        const val = map[subkey];
        return (
          val !== undefined &&
          isPromotable(val) &&
          canonicalJsonValue(val) === canonicalJsonValue(firstVal)
        );
      });
    if (allMatch) {
      onPromote(subkey, firstVal);
    } else {
      for (const [projectId, overrides] of projectEntries) {
        const map = readMap(overrides);
        if (map !== undefined && Object.hasOwn(map, subkey) && map[subkey] !== undefined) {
          const remMap = (remaining[projectId]![fieldName] ??= {}) as Record<string, V>;
          remMap[subkey] = map[subkey]!;
        }
      }
    }
  }
}

/** New name-only projects use their checkout until the first thread, even when the default is worktree. */
export function resolveNewThreadEnvMode(input: {
  readonly projectSettings: ResolvedProjectSettings<ResolvedServerSettings>;
  readonly workspaceRoot: string | null;
  readonly newProjectsRoot: string | null | undefined;
  readonly projectHasThreads: boolean;
}): ThreadEnvMode {
  const configured = input.projectSettings.settings.defaultThreadEnvMode;
  if (
    configured === "local" ||
    input.projectHasThreads ||
    input.projectSettings.sources.defaultThreadEnvMode !== "environment" ||
    input.workspaceRoot === null ||
    input.newProjectsRoot == null
  ) {
    return configured;
  }
  const root = normalizeProjectPathForComparison(input.newProjectsRoot);
  const folder = normalizeProjectPathForComparison(input.workspaceRoot);
  const separator = isWindowsAbsolutePath(root) ? "\\" : "/";
  const prefix = root.endsWith(separator) ? root : `${root}${separator}`;
  const isNewProjectFolder =
    folder.startsWith(prefix) &&
    folder.length > prefix.length &&
    !folder.slice(prefix.length).includes(separator);
  return isNewProjectFolder ? "local" : configured;
}

/** Worktree mode needs a repository: the project folder, or a folder the project tracks. */
export function resolveSendEnvMode(input: {
  readonly requestedEnvMode: ThreadEnvMode;
  readonly isGitRepo: boolean;
  readonly tracksGitRepositories?: boolean;
  /** No project never has git, even while its status loads and isGitRepo still assumes it does. */
  readonly isScratchProject?: boolean;
}): ThreadEnvMode {
  if (input.isScratchProject === true) return "local";
  return input.isGitRepo || input.tracksGitRepositories === true ? input.requestedEnvMode : "local";
}

export function clearProjectSettingsOverrides(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectId: ProjectId,
  keys: readonly ProjectScopedServerSettingKey[],
): ProjectSettingsOverrides | null {
  const current = settings.projectSettingsOverrides[projectId];
  if (current === undefined) return null;
  const next = { ...current };
  for (const key of keys) delete next[key];
  return Object.keys(next).length === 0 ? null : next;
}

export interface ProjectOverrideWrite {
  readonly projectId: ProjectId;
  /** The project's entry after the write, built from this client's copy; null when empty. */
  readonly next: ProjectSettingsOverrides | null;
  /** The keys the write changes. */
  readonly keys: readonly string[];
}

/**
 * Servers that merge per key get only the changed keys, so a write from a stale copy cannot
 * restore a key another device changed meanwhile. Older servers get whole entries.
 */
export function projectOverridesPatch(
  writes: readonly ProjectOverrideWrite[],
  perKey: boolean,
): ServerSettingsPatch {
  if (!perKey) {
    return {
      projectSettingsOverrides: Object.fromEntries(
        writes.map(({ projectId, next }) => [projectId, next]),
      ),
    };
  }
  const stored = (next: ProjectSettingsOverrides | null, key: string) =>
    next !== null && Object.hasOwn(next, key);
  return {
    projectSettingsOverrideKeys: Object.fromEntries(
      writes.map(({ projectId, next, keys }) => [
        projectId,
        {
          set: Object.fromEntries(
            keys.flatMap((key) =>
              stored(next, key) ? [[key, next?.[key as keyof ProjectSettingsOverrides]]] : [],
            ),
          ) as ProjectSettingsOverrides,
          unset: keys.filter((key) => !stored(next, key)),
        },
      ]),
    ),
  };
}

export function resolveWorktreeCleanup(
  settings: ServerSettings,
  projectId: ProjectId | null,
): WorktreeCleanupRules {
  const policy = resolveProjectSettings(settings, projectId).settings.worktreeCleanup;
  if (policy?.mode === "custom") return policy.rules;
  if (policy?.mode === "off")
    return {
      worktreeKeepWhen: settings.storageCleanup.worktreeKeepWhen,
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
    };
  const {
    worktreeKeepWhen,
    worktreeAfterDays,
    worktreeSettledAfterDays,
    worktreeOnMerge,
    worktreeOnDelete,
    worktreeUnchanged,
  } = settings.storageCleanup;
  return {
    worktreeKeepWhen,
    worktreeAfterDays,
    worktreeSettledAfterDays,
    worktreeOnMerge,
    worktreeOnDelete,
    worktreeUnchanged,
  };
}
