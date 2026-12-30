import type { ResolvedMcpServer } from "@onicode/contracts/agentTools";
import type { ProjectId } from "@onicode/contracts/baseSchemas";
import type { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type { AgentBrowserUseTarget, ServerSettings } from "@onicode/contracts/settings";
import type { McpProviderSessionTools } from "@onicode/provider-core/server/mcpSession";
import { resolveProjectSettings } from "@onicode/shared/projectSettings";

import { agentTools } from "./resolveAgentTools.ts";

/** A local MCP server Onicode runs for an agent, beside the user's own. */
export interface McpStdioServer {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

/** Browser use (obu) and computer use (cua-driver). Each replaces a user server of its name. */
export type OnicodeMcpServers = Readonly<
  Partial<Record<"browser" | "computer", McpStdioServer | undefined>>
>;

export interface OnicodeMcpAccess {
  readonly computer: boolean;
  readonly browserUse:
    | { readonly target: AgentBrowserUseTarget; readonly port: number | null }
    | undefined;
}

export const NO_ONICODE_MCP_ACCESS: OnicodeMcpAccess = { computer: false, browserUse: undefined };

/** `projectId` is null when the thread's project is gone; an override somewhere then counts as off. */
export function onicodeMcpAccess(input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly providerInstanceId: ProviderInstanceId;
  /** Whether the agent gets the Browser panel, which a driver in the panel needs. */
  readonly browser: boolean;
}): OnicodeMcpAccess {
  const { settings, projectId } = input;
  const effective = resolveProjectSettings(settings, projectId).settings;
  const overridden = (key: "enableAgentComputerAccess" | "enableAgentBrowserUse") =>
    projectId === null &&
    Object.values(settings.projectSettingsOverrides).some((entry) => entry[key] !== undefined);
  return {
    computer:
      effective.enableAgentComputerAccess &&
      !overridden("enableAgentComputerAccess") &&
      settings.agentComputerAccessProviders[input.providerInstanceId] !== false,
    browserUse:
      effective.enableAgentBrowserUse &&
      !overridden("enableAgentBrowserUse") &&
      (settings.agentBrowserUseTarget !== "panel" || input.browser)
        ? { target: settings.agentBrowserUseTarget, port: settings.agentBrowserUsePort }
        : undefined,
  };
}

/** Applied after gateway routing: these run on this machine and need no sign-in. */
export function withOnicodeMcpServers(
  tools: McpProviderSessionTools,
  servers: OnicodeMcpServers,
): McpProviderSessionTools {
  const own = Object.entries(servers).flatMap(([name, server]): ResolvedMcpServer[] =>
    server === undefined
      ? []
      : [
          {
            name,
            transport: {
              type: "stdio",
              command: server.command,
              args: [...server.args],
              env: Object.entries(server.env).map(([variable, value]) => ({
                name: variable,
                value,
                sensitive: false,
              })),
            },
          },
        ],
  );
  if (own.length === 0) return tools;
  const names = new Set(own.map((server) => server.name));
  return agentTools(
    [...tools.servers.filter((server) => !names.has(server.name)), ...own],
    tools.disabledSkills,
    tools.disabledAgentMcpServers,
  );
}
