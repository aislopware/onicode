import {
  type AgentToolsList,
  type AgentToolsMcpServer,
  type AgentToolsSkill,
  mcpServerTransportSummary,
  type ProjectId,
  type ProviderInstanceId,
  type ResolvedMcpServer,
  type ServerProvider,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@onicode/contracts";
import {
  applyThreadToolOverrides,
  isSkillDisabled,
  withThreadToolOverride,
} from "@onicode/shared/agentTools";
import { resolveProjectSettings } from "@onicode/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  BROWSER_MCP_SERVER_NAME,
  COMPUTER_MCP_SERVER_NAME,
  type McpLeftOutServer,
  type McpProviderSessionTools,
  type OnicodeSessionSkill,
} from "@onicode/provider-core/server/mcpSession";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import type { LinkedNativeSkill } from "../skills/providerSkills.ts";
import { skillSlugFor } from "../skills/skillTree.ts";
import type { StoredSkill } from "../skills/SkillStore.ts";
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
): McpProviderSessionTools {
  const effective = applyThreadToolOverrides(
    resolveProjectSettings(withPluginServers(settings, plugins), projectId).settings,
    threadOverrides,
  );
  const servers: ResolvedMcpServer[] = Object.entries(effective.mcpServers)
    .filter(([, server]) => server.enabled)
    .map(([name, server]) => ({ name, transport: server.transport }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
  return agentTools(servers, effective.disabledSkills, [], plugins);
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

/** The servers plugins bring, which reach agents only through code mode's pool. */
export function pluginServerNames(tools: McpProviderSessionTools): ReadonlySet<string> {
  return new Set(tools.plugins?.flatMap((plugin) => plugin.mcpServerNames) ?? []);
}

export function agentTools(
  servers: ReadonlyArray<ResolvedMcpServer>,
  skills: ReadonlyArray<string>,
  leftOut: ReadonlyArray<McpLeftOutServer> = [],
  extra: Pick<
    McpProviderSessionTools,
    "fullAccessOnly" | "repositoryMcpServerNames" | "plugins" | "nativePluginsOff"
  > = {},
  onicodeSkills: ReadonlyArray<OnicodeSessionSkill> = [],
): McpProviderSessionTools {
  const disabledSkills = [...new Set(skills)].toSorted();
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
    fullAccessOnly.length === 0 &&
    repositoryMcpServerNames.length === 0 &&
    delivered.length === 0 &&
    plugins.length === 0 &&
    !hasNativeOff
      ? ""
      : JSON.stringify({
          servers,
          disabledSkills,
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
  const owned = stored.filter((skill) => skill.source._tag !== "native");
  const names = new Set(owned.map((skill) => skill.name.toLowerCase()));
  const slugs = new Set(owned.map((skill) => skill.slug));
  const linkedSkills = linked
    .filter((skill) => !names.has(skill.name.toLowerCase()))
    .map((skill): OnicodeSessionSkill => {
      const base = skillSlugFor(skill.name);
      let slug = base;
      for (let index = 2; slugs.has(slug); index++) slug = `${base.slice(0, 60)}-${index}`;
      slugs.add(slug);
      return {
        slug,
        name: skill.name,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        directory: skill.directory,
        contentHash: `native:${skill.path}`,
        nativeTo: skill.nativeTo,
      };
    });
  const onicodeSkills = [
    ...owned
      .filter(
        (skill) =>
          skill.source._tag !== "plugin" ||
          !isSkillDisabled(tools.disabledSkills, `${skill.source.pluginName}:${skill.name}`),
      )
      .map((skill): OnicodeSessionSkill => ({
        slug: skill.slug,
        name: skill.name,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        directory: skill.directory,
        contentHash: skill.contentHash,
        ...(skill.nativeTo === undefined ? {} : { nativeTo: skill.nativeTo }),
      })),
    ...linkedSkills,
  ].filter((skill) => !isSkillDisabled(tools.disabledSkills, skill.name));
  return agentTools(
    tools.servers,
    tools.disabledSkills,
    tools.leftOut,
    agentToolExtras(tools),
    onicodeSkills,
  );
}

/** The parts of a session's tools that are not servers or skills, to carry into a rebuilt set. */
export const agentToolExtras = (
  tools: McpProviderSessionTools,
): Pick<
  McpProviderSessionTools,
  "fullAccessOnly" | "repositoryMcpServerNames" | "plugins" | "nativePluginsOff"
> => ({
  ...(tools.fullAccessOnly === undefined ? {} : { fullAccessOnly: tools.fullAccessOnly }),
  ...(tools.repositoryMcpServerNames === undefined
    ? {}
    : { repositoryMcpServerNames: tools.repositoryMcpServerNames }),
  ...(tools.plugins === undefined ? {} : { plugins: tools.plugins }),
  ...(tools.nativePluginsOff === undefined ? {} : { nativePluginsOff: tools.nativePluginsOff }),
});

/** Onicode's own servers that replace a user server of the same name, while their setting is on. */
function onicodeMcpServerNames(
  settings: ServerSettings,
  projectId: ProjectId | null,
  providerInstanceId: ProviderInstanceId | undefined,
) {
  const effective = resolveProjectSettings(settings, projectId).settings;
  const computer =
    effective.enableAgentComputerAccess &&
    (providerInstanceId === undefined ||
      settings.agentComputerAccessProviders[providerInstanceId] !== false);
  const browserUse =
    effective.enableAgentBrowserUse &&
    (settings.agentBrowserUseTarget !== "panel" || effective.enableAgentBrowserAccess);
  return new Set([
    ...(computer ? [COMPUTER_MCP_SERVER_NAME] : []),
    ...(browserUse ? [BROWSER_MCP_SERVER_NAME] : []),
  ]);
}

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
  /** The thread's provider; computer use can be off for one provider. */
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  /** Trusted repository servers that run a workspace file: only Full access threads start them. */
  readonly fullAccessOnly?: ReadonlySet<string>;
  readonly plugins?: PluginToolsSnapshot;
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
  const onicodeServers = onicodeMcpServerNames(
    input.settings,
    input.projectId,
    input.providerInstanceId,
  );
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
        ...(onicodeServers.has(name) ? { replacedByOnicode: true } : {}),
        ...(input.fullAccessOnly?.has(name) === true ? { fullAccessOnly: true } : {}),
        ...(pluginOf.has(name) && !Object.hasOwn(input.settings.mcpServers, name)
          ? { plugin: pluginOf.get(name)! }
          : {}),
      };
    })
    .toSorted(byName);
  const skills = new Map<
    string,
    { name: string; description?: string; providers: ProviderInstanceId[] }
  >();
  for (const provider of input.providers) {
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.cwd);
    for (const skill of workspace?.skills ?? provider.skills) {
      if (!skill.enabled) continue;
      const key = skill.name.toLowerCase();
      const entry = skills.get(key) ?? {
        name: skill.name,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        providers: [],
      };
      if (!entry.providers.includes(provider.instanceId)) entry.providers.push(provider.instanceId);
      skills.set(key, entry);
    }
  }
  return {
    mcpServers,
    skills: [...skills.values()]
      .map((skill): AgentToolsSkill => ({
        ...skill,
        settingsEnabled: !isSkillDisabled(project.disabledSkills, skill.name),
        enabled: !isSkillDisabled(effective.disabledSkills, skill.name),
      }))
      .toSorted(byName),
  };
}

/**
 * A thread's overrides with switches set by name, each as {@link withThreadToolOverride} sets one.
 * A name `listed` lacks is refused: a thread switches servers and skills, it never defines one.
 */
export function withThreadToolSwitches(
  listed: AgentToolsList,
  overrides: ThreadToolOverrides | undefined,
  switches: ThreadToolOverrides,
): { readonly overrides: ThreadToolOverrides } | { readonly unknown: string } {
  let next = overrides ?? {};
  for (const kind of ["mcpServers", "skills"] as const) {
    const rows: ReadonlyArray<{ readonly name: string; readonly settingsEnabled: boolean }> =
      kind === "mcpServers" ? listed.mcpServers : listed.skills;
    for (const [name, on] of Object.entries(switches[kind] ?? {})) {
      const row = rows.find((entry) =>
        kind === "skills" ? entry.name.toLowerCase() === name.toLowerCase() : entry.name === name,
      );
      if (row === undefined) return { unknown: name };
      next = withThreadToolOverride(next, kind, row.name, on, row.settingsEnabled);
    }
  }
  return { overrides: next };
}

export interface AgentToolsThread {
  readonly worktreePath: string | null;
  readonly toolOverrides?: ThreadToolOverrides | undefined;
  readonly modelSelection?: { readonly instanceId: ProviderInstanceId } | undefined;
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
  if (cwd !== undefined && input.rescan !== false) {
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
  return {
    cwd,
    settings: yield* (yield* ServerSettingsService.ServerSettingsService).getSettings,
    providers: yield* providerRegistry.getProviders,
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
  const overrides = input.thread?.toolOverrides;
  // Sessions read the login shell through the server's spawner; without one, only the environment.
  const leftOut = yield* leftOutEnvironmentReferences(
    resolveAgentTools(settings, input.projectId, overrides, plugins).servers,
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
    providerInstanceId: input.thread?.modelSelection?.instanceId,
    fullAccessOnly,
    plugins,
  });
});
