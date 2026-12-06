import {
  AgentInstructionsText,
  BackgroundActivityProfile,
  BackgroundActivityProfileSelection,
  ExecutionEnvironmentDescriptor,
  HostPressureLevel,
  McpServerName,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProjectId,
  RepositoryMcpServer,
  ServerSettings,
  SecretRef,
  ServerSettingsPatch,
  TrimmedNonEmptyString,
} from "@onicode/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as InstructionsProposals from "../../../instructions/InstructionsProposals.ts";
import * as InstructionsService from "../../../instructions/InstructionsService.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as RepositoryMcpServers from "../../RepositoryMcpServers.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const PreferenceFields = {
  defaultThreadEnvMode: ServerSettings.fields.defaultThreadEnvMode,
  newWorktreesStartFromOrigin: ServerSettings.fields.newWorktreesStartFromOrigin,
  enableProviderUpdateChecks: ServerSettings.fields.enableProviderUpdateChecks,
  backgroundActivity: Schema.Struct({ profile: BackgroundActivityProfileSelection }),
  sourceControlWritingStyle: Schema.Struct({
    mode: Schema.String,
    followChangeRequestTemplates: Schema.Boolean,
    customInstructions: Schema.String,
    truncated: Schema.Boolean,
  }),
};
const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    Settings.ServerSettingsService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    HostResources.HostResources,
    McpSignIn.McpSignIn,
  ],
};
const Machine = Schema.Struct({
  pressure: Schema.Struct({
    memory: HostPressureLevel,
    cpu: HostPressureLevel,
    io: HostPressureLevel,
    disk: HostPressureLevel,
  }).annotate({
    description:
      "Whether work here is stalling, by cause. `none` is fine even when busy; `elevated` slows agents; `severe` stalls or fails them.",
  }),
  cpuCount: Schema.Number,
  cpuUsedPercent: Schema.NullOr(Schema.Number),
  memoryAvailableGb: Schema.Number,
  memoryTotalGb: Schema.Number,
  diskFreeGb: Schema.NullOr(Schema.Number),
});
const EnvironmentReadTool = Tool.make("oni_environment_read", {
  ...shared,
  description:
    "Read this server's identity, preferences and current machine load. To pick the least loaded machine, read each linked environment and compare `machine`. Providers and models: `orchestrator_capabilities`.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
  success: Schema.Struct({
    environmentId: ExecutionEnvironmentDescriptor.fields.environmentId,
    label: Schema.String,
    serverVersion: Schema.String,
    platform: ExecutionEnvironmentDescriptor.fields.platform,
    preferences: Schema.Struct(PreferenceFields),
    /** Absent from older servers. */
    machine: Schema.optionalKey(Machine),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const EnvironmentPreferencesTool = Tool.make("oni_environment_preferences_update", {
  ...shared,
  description:
    "Update environment-wide preferences. Live full-access or default caller thread only. Omitted fields are unchanged; `customInstructions: ''` clears it.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    defaultThreadEnvMode: ServerSettingsPatch.fields.defaultThreadEnvMode,
    newWorktreesStartFromOrigin: ServerSettingsPatch.fields.newWorktreesStartFromOrigin,
    enableProviderUpdateChecks: ServerSettingsPatch.fields.enableProviderUpdateChecks,
    backgroundActivity: Schema.optionalKey(Schema.Struct({ profile: BackgroundActivityProfile })),
    sourceControlWritingStyle: ServerSettingsPatch.fields.sourceControlWritingStyle,
  }),
  success: Schema.Struct(PreferenceFields),
}).annotate(Tool.Destructive, true);
// A secret is never a plain value: settings.json holds plain values as written.
const McpValueRead = Schema.Union([Schema.String, Schema.Struct({ stored: Schema.Boolean })]);
const McpValueWrite = Schema.Union([
  Schema.String,
  Schema.Struct({ secretRef: SecretRef, prefix: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ stored: Schema.Literal(true) }),
]);
const mcpServerFields = <Value extends Schema.Top>(value: Value) =>
  Schema.Struct({
    enabled: Schema.optionalKey(Schema.Boolean),
    command: Schema.optionalKey(TrimmedNonEmptyString),
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    env: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    url: Schema.optionalKey(TrimmedNonEmptyString),
    headers: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    oauth: Schema.optionalKey(
      Schema.Struct({
        clientId: TrimmedNonEmptyString,
        clientSecret: Schema.optionalKey(value),
      }),
    ),
  });
const McpServerRead = Schema.Struct({
  ...mcpServerFields(McpValueRead).fields,
  missingVariables: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The `.mcp.json` name it was trusted from. */
  repository: Schema.optionalKey(Schema.String),
});
const mcpShared = {
  ...shared,
  dependencies: [...shared.dependencies, SecretRequests.SecretRequests, Project.ProjectService],
};
const repositoryShared = {
  ...mcpShared,
  dependencies: [...mcpShared.dependencies, RepositoryMcpServers.RepositoryMcpServers],
};
const McpServersReadTool = Tool.make("oni_mcp_servers_read", {
  ...repositoryShared,
  description:
    "List the MCP servers this environment gives agents, or with `projectId` that project's own entries plus `suggested`: the servers its `.mcp.json` names, which never run until trusted. A secret shows as `{ stored }`. `missingVariables`: unset, so sessions leave the server out.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    servers: Schema.Record(McpServerName, McpServerRead),
    suggested: Schema.optionalKey(Schema.Array(RepositoryMcpServer)),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const McpServerUpdateTool = Tool.make("oni_mcp_server_update", {
  ...mcpShared,
  description:
    "Add, replace or remove (`server: null`) an MCP server this environment gives agents. Live full-access or default caller only. `command` (+ `args`, `env`) or `url` (+ `headers`, `oauth` for a client the user registered with a server that needs one, such as Google's). Values are saved as written, so a secret is `${ENV_VAR}`, `{ secretRef, prefix? }` from `request_secret`, or `{ stored: true }` to keep one. `{ enabled }` alone switches an existing server. With `projectId`, that project only; there it switches the project's own server, else the environment's.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    name: McpServerName,
    server: Schema.NullOr(mcpServerFields(McpValueWrite)),
  }),
  success: Schema.Struct({ servers: Schema.Record(McpServerName, McpServerRead) }),
}).annotate(Tool.Destructive, true);
const instructionsShared = {
  ...shared,
  dependencies: [
    ...shared.dependencies,
    InstructionsService.InstructionsService,
    InstructionsProposals.InstructionsProposals,
  ],
};
const InstructionsScopeText = Schema.Struct({
  text: Schema.String,
  updatedAt: Schema.NullOr(Schema.String),
  bytes: Schema.Number,
});
const InstructionsReadTool = Tool.make("oni_instructions_read", {
  ...instructionsShared,
  description:
    "Read the user's saved Onicode instructions: `environment` for every project here, `project` for one (yours unless `projectId`). Your conversation starts with them in `<user_instructions>`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    environment: InstructionsScopeText,
    project: Schema.optionalKey(
      Schema.Struct({ projectId: ProjectId, ...InstructionsScopeText.fields }),
    ),
    warnBytes: Schema.Number,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const InstructionsProposeTool = Tool.make("oni_instructions_propose", {
  ...instructionsShared,
  description:
    "Ask the user to replace a scope's saved instructions with `text`, the whole new text (read first; keep what stays). They approve or decline the diff on a card; nothing changes before. Use when the user states a rule for later threads. `project`: yours unless `projectId`. Waits for the answer.",
  parameters: Schema.Struct({
    scope: Schema.Literals(["environment", "project"]),
    projectId: Schema.optional(ProjectId),
    text: AgentInstructionsText,
    reason: Schema.optional(
      Schema.String.annotate({ description: "Why, in one sentence, for the card." }),
    ),
  }),
  success: Schema.Struct({
    status: Schema.Literals(["approved", "declined", "expired", "conflict", "unchanged"]).annotate({
      description: "`conflict`: edited meanwhile; read again before proposing.",
    }),
    bytes: Schema.Number,
    oversized: Schema.Boolean,
  }),
})
  .annotate(Tool.Destructive, false)
  // The card goes to the calling thread's user, which an outside client has none of.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const McpRepositoryServerTrustTool = Tool.make("oni_mcp_repository_server_trust", {
  ...repositoryShared,
  description:
    "Trust a server the project's `.mcp.json` names (from `suggested`), copying that entry into the project's servers; `sha256: null` removes the copy. Live full-access or default caller only. Send the `sha256` you reviewed: a file edited since is refused. One that `runsWorkspaceFile` starts only in Full access threads.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
    name: TrimmedNonEmptyString,
    sha256: Schema.NullOr(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({ servers: Schema.Record(McpServerName, McpServerRead) }),
}).annotate(Tool.Destructive, true);
export const EnvironmentToolkit = Toolkit.make(
  EnvironmentReadTool,
  EnvironmentPreferencesTool,
  McpServersReadTool,
  McpServerUpdateTool,
  InstructionsReadTool,
  InstructionsProposeTool,
  McpRepositoryServerTrustTool,
);
