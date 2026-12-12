import {
  type AgentToolsList,
  type AgentToolsMcpServer,
  mcpServerTransportSummary,
  type ProjectId,
  type ResolvedMcpServer,
  type ServerProvider,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@onicode/contracts";
import {
  applyThreadToolOverrides,
  isOniMcpServer,
  withThreadToolOverride,
} from "@onicode/shared/agentTools";
import { resolveProjectSettings } from "@onicode/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  type McpLeftOutServer,
  type McpProviderSessionTools,
  type OnicodeSessionSkill,
} from "@onicode/provider-core/server/mcpSession";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import type { LinkedNativeSkill } from "../skills/providerSkills.ts";
import {
  applySkillOverrides,
  pluginNamesBySkill,
  qualifiedNamesOfAgentSkill,
  resolveDeliveredSkills,
  resolveSkillCatalog,
} from "../skills/resolveSkills.ts";
import { SkillStore, type StoredSkill } from "../skills/SkillStore.ts";
import { EMPTY_PLUGIN_TOOLS, type PluginToolsSnapshot } from "../plugins/PluginMcpServers.ts";
import { pluginSessionTools } from "../plugins/PluginService.ts";
import { leftOutEnvironmentReferences } from "./mcpEnvironmentReferences.ts";
import { runsWorkspaceFile } from "./RepositoryMcpServers.ts";

/**
 * A thread's tools from secret-materialized settings: project overrides, then
 * the thread's own, disabled servers dropped. The fingerprint covers the full
 * config (a rotated secret counts) and is only compared, never sent.
 */
export function resolveAgentTools(
  settings: ServerSettings,
  projectId: ProjectId | null,
  threadOverrides?: ThreadToolOverrides,
  plugins: PluginToolsSnapshot = EMPTY_PLUGIN_TOOLS,
  stored?: ReadonlyArray<StoredSkill>,
  providers?: ReadonlyArray<ServerProvider>,
  cwd?: string,
): McpProviderSessionTools {
  const withPlugins = withPluginServers(settings, plugins);
  const project = resolveProjectSettings(withPlugins, projectId).settings;
  const effective = applyThreadToolOverrides(project, threadOverrides);
  const hasSkillOverrides =
    threadOverrides?.skills !== undefined && Object.keys(threadOverrides.skills).length > 0;
  const disabledSkills = hasSkillOverrides
    ? applySkillOverrides(
        project.disabledSkills,
        threadOverrides,
        pluginNamesBySkill(stored, plugins.plugins, providers, cwd),
      )
    : project.disabledSkills;
  const servers: ResolvedMcpServer[] = Object.entries(effective.mcpServers)
    .filter(([, server]) => server.enabled)
    .map(([name, server]) => ({ name, transport: server.transport }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
  // A server Onicode itself gives the agent has its own switch; the list only reaches the agent's own.
  const disabledAgentMcpServers = settings.disabledAgentMcpServers.filter(
    (name) => !isOniMcpServer(withPlugins, name),
  );
  return agentTools(servers, disabledSkills, [], {
    ...plugins,
    ...(disabledAgentMcpServers.length === 0 ? {} : { disabledAgentMcpServers }),
  });
}

/**
 * Settings with enabled plugins' servers beside the user's, so project and thread switches apply
 * to them by name. A server the user configured under the same name wins.
 */
export function withPluginServers(
  settings: ServerSettings,
  plugins: PluginToolsSnapshot,
): ServerSettings {
  if (Object.keys(plugins.servers).length === 0) return settings;
  return { ...settings, mcpServers: { ...plugins.servers, ...settings.mcpServers } };
}

export function agentTools(
  servers: ReadonlyArray<ResolvedMcpServer>,
  skills: ReadonlyArray<string>,
  leftOut: ReadonlyArray<McpLeftOutServer> = [],
  extra: Pick<
    McpProviderSessionTools,
    | "fullAccessOnly"
    | "repositoryMcpServerNames"
    | "plugins"
    | "nativePluginsOff"
    | "disabledAgentMcpServers"
  > = {},
  onicodeSkills: ReadonlyArray<OnicodeSessionSkill> = [],
): McpProviderSessionTools {
  const disabledSkills = [...new Set(skills)].toSorted();
  const disabledAgentMcpServers = [...new Set(extra.disabledAgentMcpServers ?? [])].toSorted();
  const fullAccessOnly = [...new Set(extra.fullAccessOnly ?? [])].toSorted();
  const repositoryMcpServerNames = [...new Set(extra.repositoryMcpServerNames ?? [])].toSorted();
  const delivered = onicodeSkills.map((skill) => `${skill.slug}@${skill.contentHash}`);
  const plugins = extra.plugins ?? [];
  const nativeOff = extra.nativePluginsOff;
  const hasNativeOff =
    nativeOff !== undefined && nativeOff.claude.length + nativeOff.codex.length > 0;
  const fingerprint =
    servers.length === 0 &&
    disabledSkills.length === 0 &&
    disabledAgentMcpServers.length === 0 &&
    fullAccessOnly.length === 0 &&
    repositoryMcpServerNames.length === 0 &&
    delivered.length === 0 &&
    plugins.length === 0 &&
    !hasNativeOff
      ? ""
      : JSON.stringify({
          servers,
          disabledSkills,
          ...(disabledAgentMcpServers.length === 0 ? {} : { disabledAgentMcpServers }),
          ...(fullAccessOnly.length === 0 ? {} : { fullAccessOnly }),
          ...(repositoryMcpServerNames.length === 0 ? {} : { repositoryMcpServerNames }),
          ...(delivered.length === 0 ? {} : { onicodeSkills: delivered }),
          ...(plugins.length === 0
            ? {}
            : { plugins: plugins.map((plugin) => [plugin.id, plugin.contentHash]) }),
          ...(hasNativeOff ? { nativeOff } : {}),
        });
  return {
    servers,
    disabledSkills,
    fingerprint,
    ...(leftOut.length === 0 ? {} : { leftOut }),
    ...(disabledAgentMcpServers.length === 0 ? {} : { disabledAgentMcpServers }),
    ...(fullAccessOnly.length === 0 ? {} : { fullAccessOnly }),
    ...(repositoryMcpServerNames.length === 0 ? {} : { repositoryMcpServerNames }),
    ...(onicodeSkills.length === 0 ? {} : { onicodeSkills }),
    ...(plugins.length === 0 ? {} : { plugins }),
    ...(hasNativeOff ? { nativePluginsOff: nativeOff } : {}),
  };
}

/**
 * A thread's tools with the skills Onicode delivers that its switches leave on: the store's, then
 * the skills linked from providers' folders for the thread's folder.
 */
export function withOnicodeSkills(
  tools: McpProviderSessionTools,
  stored: ReadonlyArray<StoredSkill>,
  linked: ReadonlyArray<LinkedNativeSkill> = [],
): McpProviderSessionTools {
  return agentTools(
    tools.servers,
    tools.disabledSkills,
    tools.leftOut,
    agentToolExtras(tools),
    resolveDeliveredSkills({ disabledSkills: tools.disabledSkills, stored, linked }),
  );
}

/** The parts of a session's tools that are not servers or skills, to carry into a rebuilt set. */
export const agentToolExtras = (
  tools: McpProviderSessionTools,
): Pick<
  McpProviderSessionTools,
  | "fullAccessOnly"
  | "repositoryMcpServerNames"
  | "plugins"
  | "nativePluginsOff"
  | "disabledAgentMcpServers"
> => ({
  ...(tools.fullAccessOnly === undefined ? {} : { fullAccessOnly: tools.fullAccessOnly }),
  ...(tools.repositoryMcpServerNames === undefined
    ? {}
    : { repositoryMcpServerNames: tools.repositoryMcpServerNames }),
  ...(tools.plugins === undefined ? {} : { plugins: tools.plugins }),
  ...(tools.nativePluginsOff === undefined ? {} : { nativePluginsOff: tools.nativePluginsOff }),
  ...(tools.disabledAgentMcpServers === undefined
    ? {}
    : { disabledAgentMcpServers: tools.disabledAgentMcpServers }),
});

const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name.localeCompare(right.name);

/**
 * What a thread's sessions get, for a client to show. Skills come from the
 * providers' own scans; one a provider's config already turns off is left out,
 * since Onicode can only add "off" rules.
 */
export function listAgentTools(input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly overrides: ThreadToolOverrides | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The folder the thread's agents work in; its scanned skills replace the machine's, as in the composer. */
  readonly cwd?: string | undefined;
  /** Enabled servers sessions leave out, from {@link leftOutEnvironmentReferences}. */
  readonly leftOut?: ReadonlyArray<McpLeftOutServer>;
  /** Trusted repository servers that run a workspace file: only Full access threads start them. */
  readonly fullAccessOnly?: ReadonlySet<string>;
  readonly plugins?: PluginToolsSnapshot;
  readonly stored?: ReadonlyArray<StoredSkill>;
}): AgentToolsList {
  const plugins = input.plugins ?? EMPTY_PLUGIN_TOOLS;
  const pluginOf = new Map(
    plugins.plugins.flatMap((plugin) =>
      plugin.mcpServerNames.map((name) => [name, plugin.name] as const),
    ),
  );
  const project = resolveProjectSettings(
    withPluginServers(input.settings, plugins),
    input.projectId,
  ).settings;
  const effective = applyThreadToolOverrides(project, input.overrides);
  const projectEntries =
    input.projectId === null
      ? undefined
      : input.settings.projectSettingsOverrides[input.projectId]?.mcpServers;
  const mcpServers = Object.entries(project.mcpServers)
    .map(([name, server]): AgentToolsMcpServer => {
      const own = projectEntries !== undefined && Object.hasOwn(projectEntries, name);
      const missingVariables = input.leftOut?.find((left) => left.name === name)?.missingVariables;
      return {
        name,
        summary: mcpServerTransportSummary(server.transport),
        definedBy: own && projectEntries[name]!.transport !== undefined ? "project" : "settings",
        settingsEnabled: server.enabled,
        enabled: effective.mcpServers[name]!.enabled,
        ...(missingVariables === undefined ? {} : { missingVariables }),
        ...(input.fullAccessOnly?.has(name) === true ? { fullAccessOnly: true } : {}),
        ...(pluginOf.has(name) && !Object.hasOwn(input.settings.mcpServers, name)
          ? { plugin: pluginOf.get(name)! }
          : {}),
      };
    })
    .toSorted(byName);
  const catalog = resolveSkillCatalog({
    stored: input.stored,
    providers: input.providers,
    settings: input.settings,
    projectId: input.projectId,
    overrides: input.overrides,
    cwd: input.cwd,
    plugins: plugins.plugins,
  });
  return {
    mcpServers,
    skills: catalog.agentToolsSkills,
  };
}

type SwitchableAgentToolsSkill = AgentToolsList["skills"][number] & {
  readonly qualifiedNames?: ReadonlyArray<string> | undefined;
};

type SwitchableAgentToolsList = {
  readonly mcpServers: AgentToolsList["mcpServers"];
  readonly skills: ReadonlyArray<SwitchableAgentToolsSkill>;
};

/**
 * A thread's overrides with switches set by name, each as {@link withThreadToolOverride} sets one.
 * A name `listed` lacks is refused: a thread switches servers and skills, it never defines one.
 */
export function withThreadToolSwitches(
  listed: SwitchableAgentToolsList,
  overrides: ThreadToolOverrides | undefined,
  switches: ThreadToolOverrides,
): { readonly overrides: ThreadToolOverrides } | { readonly unknown: string } {
  let next = overrides ?? {};
  for (const [name, on] of Object.entries(switches.mcpServers ?? {})) {
    const row = listed.mcpServers.find((entry) => entry.name === name);
    if (row === undefined) return { unknown: name };
    next = withThreadToolOverride(next, "mcpServers", row.name, on, row.settingsEnabled);
  }
  for (const [name, on] of Object.entries(switches.skills ?? {})) {
    const lowered = name.toLowerCase();
    let matchedRow: SwitchableAgentToolsSkill | undefined = listed.skills.find(
      (entry) => entry.name.toLowerCase() === lowered,
    );
    let matchedName = matchedRow?.name;
    if (matchedRow === undefined) {
      for (const entry of listed.skills) {
        const qualified = qualifiedNamesOfAgentSkill(entry).find(
          (candidate) => candidate.toLowerCase() === lowered,
        );
        if (qualified !== undefined) {
          matchedRow = entry;
          matchedName = qualified;
          break;
        }
      }
    }
    if (matchedRow === undefined || matchedName === undefined) return { unknown: name };
    next = withThreadToolOverride(next, "skills", matchedName, on, matchedRow.settingsEnabled);
  }
  return { overrides: next };
}

export interface AgentToolsThread {
  readonly worktreePath: string | null;
  readonly toolOverrides?: ThreadToolOverrides | undefined;
}

/**
 * The folder a thread's agents work in (its worktree or the project root), the settings, and the
 * providers after their skill scans of that folder are refreshed.
 */
export const threadToolsContext = Effect.fn("AgentTools.context")(function* (input: {
  readonly projectId: ProjectId | null;
  readonly thread?: AgentToolsThread | undefined;
  /** False reads the snapshots as they are. */
  readonly rescan?: boolean;
}) {
  const projects = yield* ProjectService.ProjectService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  // Some providers (Claude) scan skills per folder: the thread's worktree or project root.
  const cwd =
    input.thread?.worktreePath ??
    (input.projectId === null
      ? undefined
      : Option.getOrUndefined(
          Option.map(
            yield* projects
              .getById(input.projectId)
              .pipe(Effect.orElseSucceed(() => Option.none())),
            (project) => project.workspaceRoot,
          ),
        ));
  let providers: ReadonlyArray<ServerProvider>;
  if (input.rescan !== false) {
    if (cwd !== undefined) {
      const scanCwd = yield* projects.workspaceScanDirectory(cwd);
      yield* Effect.forEach(
        (yield* providerRegistry.getProviders).filter((provider) => provider.enabled),
        (provider) =>
          providerRegistry.refreshWorkspaceSnapshot({
            instanceId: provider.instanceId,
            cwd,
            scanCwd,
          }),
        { concurrency: "unbounded", discard: true },
      );
    }
    providers = yield* providerRegistry.pruneMissingSkills(cwd === undefined ? undefined : { cwd });
  } else {
    providers = yield* providerRegistry.getProviders;
  }
  return {
    cwd,
    settings: yield* (yield* ServerSettingsService.ServerSettingsService).getSettings,
    providers,
  };
});

/**
 * What a thread's sessions get, or without a thread what a new one in the project gets, as
 * clients and agents list it. Refreshes the providers' skill scans of the thread's folder first.
 */
export const listThreadAgentTools = Effect.fn("AgentTools.list")(function* (input: {
  readonly projectId: ProjectId | null;
  readonly thread?: AgentToolsThread | undefined;
}) {
  const { cwd, settings, providers } = yield* threadToolsContext(input);
  const plugins = yield* pluginSessionTools;
  const skillStore = yield* Effect.serviceOption(SkillStore);
  const stored = Option.isSome(skillStore) ? yield* skillStore.value.list : [];
  const overrides = input.thread?.toolOverrides;
  // Sessions read the login shell through the server's spawner; without one, only the environment.
  const leftOut = yield* leftOutEnvironmentReferences(
    resolveAgentTools(settings, input.projectId, overrides, plugins, stored, providers, cwd)
      .servers,
    yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner),
  );
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  const projectServers =
    input.projectId === null
      ? {}
      : (settings.projectSettingsOverrides[input.projectId]?.mcpServers ?? {});
  const fullAccessOnly = new Set<string>();
  if (cwd !== undefined && Option.isSome(fileSystem) && Option.isSome(path)) {
    for (const [name, entry] of Object.entries(projectServers)) {
      if (entry.repository === undefined || entry.transport === undefined) continue;
      const runs = yield* runsWorkspaceFile(entry.transport, cwd).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem.value),
        Effect.provideService(Path.Path, path.value),
      );
      if (runs) fullAccessOnly.add(name);
    }
  }
  return listAgentTools({
    settings,
    projectId: input.projectId,
    overrides,
    providers,
    cwd,
    leftOut,
    fullAccessOnly,
    plugins,
    stored,
  });
});
