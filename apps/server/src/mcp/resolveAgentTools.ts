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
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  BROWSER_MCP_SERVER_NAME,
  COMPUTER_MCP_SERVER_NAME,
  type McpLeftOutServer,
  type McpProviderSessionTools,
} from "@onicode/provider-core/server/mcpSession";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { EMPTY_PLUGIN_TOOLS, type PluginToolsSnapshot } from "../plugins/PluginMcpServers.ts";
import { pluginSessionTools } from "../plugins/PluginService.ts";
import { leftOutEnvironmentReferences } from "./mcpEnvironmentReferences.ts";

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
  pluginTools: Pick<McpProviderSessionTools, "plugins" | "nativePluginsOff"> = {},
): McpProviderSessionTools {
  const disabledSkills = [...new Set(skills)].toSorted();
  const plugins = pluginTools.plugins ?? [];
  const nativeOff = pluginTools.nativePluginsOff;
  const hasNativeOff =
    nativeOff !== undefined && nativeOff.claude.length + nativeOff.codex.length > 0;
  const fingerprint =
    servers.length === 0 && disabledSkills.length === 0 && plugins.length === 0 && !hasNativeOff
      ? ""
      : JSON.stringify({
          servers,
          disabledSkills,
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
    ...(plugins.length === 0 ? {} : { plugins }),
    ...(hasNativeOff ? { nativePluginsOff: nativeOff } : {}),
  };
}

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

/**
 * What a thread's sessions get, or without a thread what a new one in the project gets, as
 * clients and agents list it. Refreshes the providers' skill scans of the thread's folder first.
 */
export const listThreadAgentTools = Effect.fn("AgentTools.list")(function* (input: {
  readonly projectId: ProjectId | null;
  readonly thread?:
    | {
        readonly worktreePath: string | null;
        readonly toolOverrides?: ThreadToolOverrides | undefined;
        readonly modelSelection?: { readonly instanceId: ProviderInstanceId } | undefined;
      }
    | undefined;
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
  const settings = yield* (yield* ServerSettingsService.ServerSettingsService).getSettings;
  const plugins = yield* pluginSessionTools;
  const overrides = input.thread?.toolOverrides;
  // Sessions read the login shell through the server's spawner; without one, only the environment.
  const leftOut = yield* leftOutEnvironmentReferences(
    resolveAgentTools(settings, input.projectId, overrides, plugins).servers,
    yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner),
  );
  return listAgentTools({
    settings,
    projectId: input.projectId,
    overrides,
    providers: yield* providerRegistry.getProviders,
    cwd,
    leftOut,
    providerInstanceId: input.thread?.modelSelection?.instanceId,
    plugins,
  });
});
