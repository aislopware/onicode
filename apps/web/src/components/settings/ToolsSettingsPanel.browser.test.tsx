import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ManagedPolicySummary,
  type ServerSettings,
} from "@onicode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { render } from "../../../test/render";
import { McpStartupFailuresSection, type McpStartupFailureRow } from "./ToolsSettingsPanel";

const ENV_ID = EnvironmentId.make("env-tools-test");
const PROJECT_ID = ProjectId.make("project-alpha");

describe("McpStartupFailuresSection managed policy locks", () => {
  it("locks Remove on project-defined MCP failures when managed policy locks mcpServers.<name> or mcpServers", async () => {
    const httpTransport = {
      type: "http" as const,
      url: "https://mcp.example/v1",
      headers: [],
    };
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: {
        "env-locked": { enabled: true, transport: httpTransport },
      },
      projectSettingsOverrides: {
        [PROJECT_ID]: {
          mcpServers: {
            "project-locked": { enabled: true, transport: httpTransport },
            "project-open": { enabled: true, transport: httpTransport },
          },
        },
      },
    };
    const failures: ReadonlyArray<McpStartupFailureRow> = [
      {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        provider: "Claude",
        name: "project-locked",
        definedBy: "project",
        projectId: PROJECT_ID,
        canDisable: true,
      },
      {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        provider: "Claude",
        name: "project-open",
        definedBy: "project",
        projectId: PROJECT_ID,
        canDisable: true,
      },
      {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        provider: "Claude",
        name: "env-locked",
        definedBy: "settings",
        projectId: null,
        canDisable: true,
      },
      {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        provider: "Claude",
        name: "agent-only",
        definedBy: "agent",
        projectId: PROJECT_ID,
        canDisable: true,
      },
    ];
    const checkoutLabels = new Map([
      [PROJECT_ID, { label: "Alpha", workspaceRoot: "/repo/alpha" }],
    ]);

    const renderSection = (policy: ManagedPolicySummary | undefined) => (
      <RegistryContext.Provider value={appAtomRegistry}>
        <McpStartupFailuresSection
          environmentId={ENV_ID}
          settings={settings}
          failures={failures}
          checkoutLabels={checkoutLabels}
          policy={policy}
          managed={policy ? `Managed by ${policy.organization}.` : undefined}
          canEdit={true}
          canWriteSettings={true}
          editDisabledReason={undefined}
          onOpenThread={vi.fn()}
        />
      </RegistryContext.Provider>
    );

    // Case 1: per-server locks (`mcpServers.project-locked` and `mcpServers.env-locked`).
    await using screen = await render(
      renderSection({
        organization: "Acme Corp",
        lockedSettings: ["mcpServers.project-locked", "mcpServers.env-locked"],
      }),
      { router: false },
    );

    const removeButton = (server: string) =>
      screen.container.querySelector<HTMLButtonElement>(
        `#mcp-failures button[aria-label="Remove ${server} from Onicode"]`,
      );

    expect(removeButton("project-locked")?.disabled).toBe(true);
    expect(removeButton("env-locked")?.disabled).toBe(true);
    expect(removeButton("project-open")?.disabled).toBe(false);
    expect(removeButton("agent-only")?.disabled).toBe(false);

    // Case 2: top-level `mcpServers` lock reaches every project-defined MCP failure too,
    // without locking agent-defined servers controlled by `disabledAgentMcpServers`.
    await screen.rerender(
      renderSection({
        organization: "Acme Corp",
        lockedSettings: ["mcpServers"],
      }),
    );

    expect(removeButton("project-locked")?.disabled).toBe(true);
    expect(removeButton("project-open")?.disabled).toBe(true);
    expect(removeButton("env-locked")?.disabled).toBe(true);
    expect(removeButton("agent-only")?.disabled).toBe(false);

    // Case 3: locking `disabledAgentMcpServers` locks only the agent-defined failure.
    await screen.rerender(
      renderSection({
        organization: "Acme Corp",
        lockedSettings: ["disabledAgentMcpServers"],
      }),
    );

    expect(removeButton("project-locked")?.disabled).toBe(false);
    expect(removeButton("project-open")?.disabled).toBe(false);
    expect(removeButton("env-locked")?.disabled).toBe(false);
    expect(removeButton("agent-only")?.disabled).toBe(true);
  });
});
