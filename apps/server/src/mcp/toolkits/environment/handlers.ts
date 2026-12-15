import {
  type AgentInstructionsEntry,
  type EnvironmentId,
  INSTRUCTIONS_WARN_BYTES,
  InstructionsError,
  type McpServerConfig,
  type PluginError,
  type PluginId,
  type PluginInspection,
  type PluginList,
  type PluginNativeProvider,
  type PluginSource,
  type PluginStagingId,
  type PluginSummary,
  type PluginUserConfigField,
  type PluginUserConfigInput,
  type McpServerProjectOverride,
  type McpServerVariable,
  OrchestratorMcpFailure,
  type ProjectId,
  type ProviderApprovalDecision,
  type RepositoryMcpServerError,
  type SecretRef,
  type ServerSettings,
} from "@onicode/contracts";
import { graphemeFloor } from "@onicode/shared/String";
import { secretDestination } from "@onicode/shared/secretDestination";
import { randomUuidV4 } from "@onicode/provider-core/server/randomUuid";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HubApprovalRegistry from "../../../codeMode/HubApprovalRegistry.ts";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import type * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import {
  pluginInstallConsentPrompt,
  pluginUninstallConsentPrompt,
} from "../../../plugins/pluginConsent.ts";
import * as PluginService from "../../../plugins/PluginService.ts";
import * as ProfileSyncService from "../../../profileSync/ProfileSyncService.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as InstructionsProposals from "../../../instructions/InstructionsProposals.ts";
import * as InstructionsService from "../../../instructions/InstructionsService.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as RepositoryMcpServers from "../../RepositoryMcpServers.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertNotLinked } from "../../linkOrigin.ts";
import { leftOutEnvironmentReferences } from "../../mcpEnvironmentReferences.ts";
import { backgroundSubagentRunId, readCaller, unavailable } from "../../threadAccess.ts";
import { EnvironmentToolkit } from "./tools.ts";

// Keep whole grapheme clusters within the code point limit so a flag or joined emoji is never cut.
function cutInstructions(text: string, limit: number) {
  let end = 0;
  for (let kept = 0; kept < limit && end < text.length; kept++) {
    end += (text.codePointAt(end) ?? 0) > 0xffff ? 2 : 1;
  }
  if (end >= text.length) return { text, truncated: false };
  return { text: text.slice(0, graphemeFloor(text, end)), truncated: true };
}

export function preferences(settings: ServerSettings) {
  const {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity,
    sourceControlWritingStyle,
  } = settings;
  const instructions = cutInstructions(sourceControlWritingStyle.customInstructions, 4000);
  return {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity: { profile: backgroundActivity.profile },
    sourceControlWritingStyle: {
      ...sourceControlWritingStyle,
      customInstructions: instructions.text,
      truncated: instructions.truncated,
    },
  };
}
type McpServerEntry = McpServerConfig | McpServerProjectOverride;

/** A server by name, never a member of `Object.prototype` such as `constructor`. */
const ownServer = <A>(servers: { readonly [name: string]: A } | undefined, name: string) =>
  servers !== undefined && Object.hasOwn(servers, name) ? servers[name] : undefined;

/** MCP servers as `oni_mcp_servers_read` shows them: a secret only as `{ stored }`. */
const mcpServersView = Effect.fn("EnvironmentToolkit.mcpServersView")(function* (servers: {
  readonly [name: string]: McpServerEntry;
}) {
  const leftOut = yield* leftOutEnvironmentReferences(
    Object.entries(servers).flatMap(([name, server]) =>
      server.enabled !== false && server.transport !== undefined
        ? [{ name, transport: server.transport }]
        : [],
    ),
    yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner),
  );
  const missing = (name: string) => {
    const missingVariables = leftOut.find((left) => left.name === name)?.missingVariables;
    return missingVariables === undefined ? {} : { missingVariables };
  };
  const values = (variables: ReadonlyArray<McpServerVariable>) =>
    Object.fromEntries(
      variables.map((variable) => [
        variable.name,
        variable.sensitive ? { stored: variable.value !== "" } : variable.value,
      ]),
    );
  const repository = (entry: McpServerEntry) =>
    "repository" in entry && entry.repository !== undefined
      ? { repository: entry.repository.name }
      : {};
  return {
    servers: Object.fromEntries(
      Object.entries(servers).map(([name, entry]) => {
        const { enabled, transport } = entry;
        return [
          name,
          transport === undefined
            ? { enabled, ...repository(entry) }
            : transport.type === "stdio"
              ? {
                  enabled,
                  command: transport.command,
                  args: transport.args,
                  env: values(transport.env),
                  ...missing(name),
                  ...repository(entry),
                }
              : {
                  enabled,
                  url: transport.url,
                  headers: values(transport.headers),
                  ...missing(name),
                  ...repository(entry),
                  ...(transport.oauth === undefined
                    ? {}
                    : {
                        oauth: {
                          clientId: transport.oauth.clientId,
                          ...(transport.oauth.callbackPort === undefined
                            ? {}
                            : { callbackPort: transport.oauth.callbackPort }),
                          ...(transport.oauth.clientSecret === undefined
                            ? {}
                            : {
                                clientSecret: transport.oauth.clientSecret.sensitive
                                  ? { stored: transport.oauth.clientSecret.value !== "" }
                                  : transport.oauth.clientSecret.value,
                              }),
                        },
                      }),
                },
        ];
      }),
    ),
  };
});

type McpValue =
  | string
  | { readonly secretRef: SecretRef; readonly prefix?: string }
  | { readonly stored: true };
interface McpServerInput {
  readonly enabled?: boolean;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: { readonly [name: string]: McpValue };
  readonly url?: string;
  readonly headers?: { readonly [name: string]: McpValue };
  readonly oauth?: {
    readonly clientId: string;
    readonly clientSecret?: McpValue;
    readonly callbackPort?: number;
  };
}
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const missing = (message: string) => new OrchestratorMcpFailure({ code: "not_found", message });

const mcpServerConfig = Effect.fn("EnvironmentToolkit.mcpServerConfig")(function* (
  server: McpServerInput,
  existing: McpServerEntry | undefined,
  projectId: ProjectId | undefined,
) {
  const onlyEnabled =
    server.command === undefined &&
    server.url === undefined &&
    server.args === undefined &&
    server.env === undefined &&
    server.headers === undefined &&
    server.oauth === undefined;
  // `existing` holds resolved secret values, so saving it back keeps its stored secrets.
  if (onlyEnabled && existing?.transport !== undefined) {
    return {
      enabled: server.enabled ?? existing.enabled,
      transport: existing.transport,
    } satisfies McpServerConfig;
  }
  if (onlyEnabled && existing === undefined) {
    return yield* missing("No server by that name; give `command` or `url` to add one.");
  }
  if ((server.command === undefined) === (server.url === undefined)) {
    return yield* invalid("Give either `command` or `url`.");
  }
  if (server.command !== undefined && server.headers !== undefined) {
    return yield* invalid("`headers` go with `url`.");
  }
  if (server.url !== undefined && (server.args !== undefined || server.env !== undefined)) {
    return yield* invalid("`args` and `env` go with `command`.");
  }
  if (server.command !== undefined && server.oauth !== undefined) {
    return yield* invalid("`oauth` goes with `url`.");
  }
  const entries = Object.entries(
    (server.command === undefined ? server.headers : server.env) ?? {},
  );
  // Keys are stored per transport (env or header), so one survives only on the same transport.
  const transport = existing?.transport;
  const sameTransport =
    transport !== undefined && (server.command !== undefined) === (transport.type === "stdio");
  // A saved key goes only to the address it was saved for; the save drops it at a new one.
  const moved =
    transport?.type === "http" &&
    server.url !== undefined &&
    secretDestination(transport.url) !== secretDestination(server.url);
  const stored = new Set(
    (!sameTransport ? [] : transport.type === "stdio" ? transport.env : transport.headers).flatMap(
      (variable) => (variable.sensitive && variable.value !== "" ? [variable.name] : []),
    ),
  );
  const fromRequestSecret = "with a `secretRef` from `request_secret`";
  // Checked before any secretRef is used: each one is good for a single save.
  for (const [name, value] of entries) {
    if (typeof value === "string") continue;
    if ("stored" in value && !stored.has(name)) {
      return yield* missing(`No secret is stored for ${name}.`);
    }
    if ("stored" in value && moved) {
      return yield* invalid(
        `The key saved for ${name} stays with the old \`url\`. Give it again ${fromRequestSecret}.`,
      );
    }
    if ("secretRef" in value && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  const oauthSecret = server.oauth?.clientSecret;
  const storedOAuthSecret =
    transport?.type === "http" &&
    transport.oauth?.clientSecret?.sensitive === true &&
    transport.oauth.clientSecret.value !== "";
  if (oauthSecret !== undefined && typeof oauthSecret !== "string") {
    if ("stored" in oauthSecret && !storedOAuthSecret) {
      return yield* missing("No OAuth client secret is stored for this server.");
    }
    if ("stored" in oauthSecret && moved) {
      return yield* invalid(
        `The saved OAuth client secret stays with the old \`url\`. Give it again ${fromRequestSecret}.`,
      );
    }
    if (
      "stored" in oauthSecret &&
      transport?.type === "http" &&
      transport.oauth?.clientId !== server.oauth?.clientId
    ) {
      return yield* invalid(
        `The saved OAuth client secret belongs to the old \`clientId\`. Give the new client's secret ${fromRequestSecret}.`,
      );
    }
    if ("secretRef" in oauthSecret && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  const secretRequests = yield* SecretRequests.SecretRequests;
  const variables = yield* Effect.forEach(
    entries,
    ([name, value]): Effect.Effect<McpServerVariable, OrchestratorMcpFailure> =>
      typeof value === "string"
        ? Effect.succeed({ name, value, sensitive: false })
        : "stored" in value
          ? Effect.succeed({ name, value: "", sensitive: true, valueRedacted: true })
          : secretRequests.consume({ ref: value.secretRef, projectId: projectId! }).pipe(
              Effect.mapError((error) => invalid(error.message)),
              Effect.map((secret) => ({
                name,
                value: (value.prefix ?? "") + secret,
                sensitive: true,
              })),
            ),
  );
  const clientSecret =
    oauthSecret === undefined
      ? undefined
      : typeof oauthSecret === "string"
        ? { value: oauthSecret, sensitive: false }
        : "stored" in oauthSecret
          ? { value: "", sensitive: true, valueRedacted: true }
          : yield* secretRequests
              .consume({ ref: oauthSecret.secretRef, projectId: projectId! })
              .pipe(
                Effect.mapError((error) => invalid(error.message)),
                Effect.map((secret) => ({
                  value: (oauthSecret.prefix ?? "") + secret,
                  sensitive: true,
                })),
              );
  // The tool can't show or set issuer/tokenEndpoint; they belong to that client at that server.
  const pinned =
    transport?.type === "http" &&
    server.url !== undefined &&
    !moved &&
    transport.oauth?.clientId === server.oauth?.clientId
      ? transport.oauth
      : undefined;
  const oauth =
    server.oauth === undefined
      ? {}
      : {
          oauth: {
            clientId: server.oauth.clientId,
            ...(pinned?.issuer === undefined ? {} : { issuer: pinned.issuer }),
            ...(pinned?.tokenEndpoint === undefined ? {} : { tokenEndpoint: pinned.tokenEndpoint }),
            ...(server.oauth.callbackPort === undefined
              ? {}
              : { callbackPort: server.oauth.callbackPort }),
            ...(clientSecret === undefined ? {} : { clientSecret }),
          },
        };
  return {
    enabled: server.enabled ?? existing?.enabled ?? true,
    transport:
      server.command === undefined
        ? { type: "http" as const, url: server.url!, headers: variables, ...oauth }
        : {
            type: "stdio" as const,
            command: server.command,
            args: server.args ?? [],
            env: variables,
          },
  } satisfies McpServerConfig;
});

/**
 * A project's entry: its own server, or with only `enabled`, a switch on its own server when it
 * has one, else on the environment's.
 */
const projectServerEntry = Effect.fn("EnvironmentToolkit.projectServerEntry")(function* (
  server: McpServerInput,
  existing: McpServerProjectOverride | undefined,
  inherited: McpServerConfig | undefined,
  projectId: ProjectId | undefined,
) {
  if (
    server.command !== undefined ||
    server.url !== undefined ||
    existing?.transport !== undefined
  ) {
    const config: McpServerProjectOverride = yield* mcpServerConfig(server, existing, projectId);
    // A switch keeps a trusted repository copy's pin; a new transport makes the entry the caller's.
    return existing?.repository !== undefined && config.transport === existing.transport
      ? { ...config, repository: existing.repository }
      : config;
  }
  if (
    server.args !== undefined ||
    server.env !== undefined ||
    server.headers !== undefined ||
    server.oauth !== undefined
  ) {
    return yield* invalid(
      "Give `command` or `url`, or only `enabled` to switch the project's server or the environment's.",
    );
  }
  if (inherited === undefined) {
    return yield* missing("The environment has no server by that name to switch.");
  }
  return {
    enabled: server.enabled ?? existing?.enabled ?? true,
  } satisfies McpServerProjectOverride;
});

const requireProject = Effect.fn("EnvironmentToolkit.requireProject")(function* (
  projectId: ProjectId,
) {
  const projects = yield* Project.ProjectService;
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) return yield* missing("The project was not found.");
  return project.value;
});

const repositoryFailure = (error: RepositoryMcpServerError) =>
  new OrchestratorMcpFailure({
    code: error.changed === true ? "conflict" : "orchestration_error",
    message: error.message,
  });

const GB = 1e9;
const gigabytes = (bytes: number) => Math.round((bytes / GB) * 10) / 10;

const machine = Effect.gen(function* () {
  const hostResources = yield* HostResources.HostResources;
  const [snapshot, pressure] = yield* Effect.all([hostResources.read, hostResources.readPressure], {
    concurrency: "unbounded",
  });
  return {
    pressure: {
      memory: pressure.memory,
      cpu: pressure.cpu,
      io: pressure.io,
      disk: pressure.disk,
    },
    cpuCount: snapshot.cpuCount,
    cpuUsedPercent:
      snapshot.cpuUtilization === null ? null : Math.round(snapshot.cpuUtilization * 100),
    memoryAvailableGb: gigabytes(snapshot.availableMemoryBytes),
    memoryTotalGb: gigabytes(snapshot.totalMemoryBytes),
    diskFreeGb:
      snapshot.diskFreeBytes === undefined || snapshot.diskFreeBytes === null
        ? null
        : gigabytes(snapshot.diskFreeBytes),
  };
});

const access = Effect.gen(function* () {
  const context = yield* readCaller();
  const environment = yield* Environment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  if (descriptor.environmentId !== context.scope.environmentId)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential belongs to another environment.",
    });
  return { ...context, descriptor, settings: yield* Settings.ServerSettingsService };
});
const isInstructionsError = Schema.is(InstructionsError);
const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);

const instructionsFailure = (error: InstructionsError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "project_not_found"
        ? "not_found"
        : error.reason === "conflict"
          ? "conflict"
          : error.reason === "too_large"
            ? "invalid_request"
            : "orchestration_error",
    message: error.message,
  });

const pluginFailure = (error: PluginError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "not_found"
        ? "not_found"
        : error.reason === "exists"
          ? "conflict"
          : error.reason === "storage"
            ? "orchestration_error"
            : "invalid_request",
    message: error.detail,
  });

/** The calling thread's live run, where the consent card shows; agents outside a turn cannot ask. */
const consentRun = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const parent =
    scope.thread === undefined
      ? undefined
      : yield* threads
          .getLiveThreadRecords(scope.thread.threadId, ["runs"])
          .pipe(Effect.mapError(unavailable));
  const run = parent === undefined ? undefined : ThreadManagementService.latestActiveRun(parent);
  if (scope.thread === undefined || run === undefined || run.rootNodeId === null) {
    return yield* new OrchestratorMcpFailure({
      code: "parent_not_active",
      message:
        "Plugins change what agents run, so the user approves each one on a card in the calling thread. Call this during a turn of that thread.",
    });
  }
  return { threadId: scope.thread.threadId, runId: run.id };
});

const CONSENT_PROMPT_LIMIT = 4_000;
// Unanswered for this long, the card expires and the plugin change does not happen.
const CONSENT_TIMEOUT = Duration.minutes(60);
const REMOTE_DISCARD_TIMEOUT = Duration.seconds(5);

const requireLinkedCaller = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.client?.linked !== true) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a linked environment can call this tool.",
    });
  }
});

const askPluginConsent = Effect.fn("EnvironmentToolkit.askPluginConsent")(function* (
  key: string,
  prompt: string,
) {
  const where = yield* consentRun;
  const cards = yield* HubApprovalRegistry.HubApprovalRegistry;
  const card = {
    ...where,
    key: `plugin:${key}`,
    appName: "Plugins",
    prompt:
      prompt.length > CONSENT_PROMPT_LIMIT
        ? `${prompt.slice(0, CONSENT_PROMPT_LIMIT - 1)}…`
        : prompt,
  };
  const decision = yield* cards
    .confirm({ ...card, timeout: CONSENT_TIMEOUT })
    .pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
      ),
    );
  return { decision, withdraw: cards.withdrawApproval(card) };
});

/** A consent card's answer as the review's end: a cancelled card expired or was stopped. */
const reviewEnd = (decision: ProviderApprovalDecision) =>
  decision === "cancel" ? ("expired" as const) : ("declined" as const);

/** Plain plugin settings for a linked environment: `secretRef` stays on the environment that asked. */
const remotePluginConfigValues = Effect.fn("EnvironmentToolkit.remotePluginConfigValues")(
  function* (
    values: Readonly<Record<string, string | number | boolean | { readonly secretRef: SecretRef }>>,
  ) {
    const result: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(values)) {
      if (typeof value === "object") {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "A `secretRef` belongs to this environment and cannot be sent to a linked environment. Configure sensitive plugin settings directly on that environment.",
        });
      }
      result[key] = value;
    }
    return result;
  },
);

const withdrawOnFailure =
  (withdraw: Effect.Effect<void>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.onError((cause) =>
        Option.exists(Cause.findErrorOption(cause), PeerMcpClient.outcomeMayHaveRun)
          ? Effect.void
          : withdraw,
      ),
    );

const remoteEnvironmentLabel = (remote: McpToolAccess.RemoteInvocation) =>
  remote.forwarding
    .linkLabel(remote.environmentId)
    .pipe(Effect.map((label) => (label?.trim() ? label.trim() : String(remote.environmentId))));

const instructionsRunId = Effect.fn("EnvironmentToolkit.instructionsRunId")(function* () {
  const context = yield* access;
  const caller = context.caller;
  const runId =
    caller?.activeRunId ??
    backgroundSubagentRunId(
      caller ?? null,
      context.scope.thread?.providerInstanceId,
      context.scope.codeExec,
    );
  if (caller === undefined || runId === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "parent_not_active",
      message: "Proposing instructions needs an active run in the calling thread.",
    });
  }
  return { context, caller, runId };
});

const discardRemoteStaging = (
  forwarding: PeerForwarding.PeerForwarding["Service"],
  scope: McpInvocationContext.McpInvocationScope,
  environmentId: EnvironmentId,
  stagingId: PluginStagingId,
  outcome: "declined" | "expired" | "abandoned",
) =>
  forwarding
    .call(scope, EnvironmentToolkit.tools.oni_plugin_peer, environmentId, {
      action: "discard_staging",
      stagingId,
      outcome,
    })
    .pipe(
      Effect.timeoutOption(REMOTE_DISCARD_TIMEOUT),
      Effect.flatMap((result) =>
        Option.isNone(result)
          ? Effect.logWarning("Timed out discarding remote plugin staging.", {
              environmentId,
              stagingId,
              outcome,
            })
          : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to discard remote plugin staging.", {
          environmentId,
          stagingId,
          outcome,
          cause: Cause.pretty(cause),
        }),
      ),
    );

const withRemoteStagedConsent = <Staged extends { readonly inspection: PluginInspection }, Done>(
  remote: McpToolAccess.RemoteInvocation,
  input: {
    readonly acquire: Effect.Effect<
      | { readonly kind: "staged"; readonly staged: Staged }
      | { readonly kind: "done"; readonly value: Done },
      OrchestratorMcpFailure
    >;
    readonly onDeclined: (staged: Staged) => Done;
    readonly commit: (staged: Staged) => Effect.Effect<Done, OrchestratorMcpFailure>;
  },
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const acquired = yield* restore(input.acquire);
      if (acquired.kind === "done") return acquired.value;
      const { staged } = acquired;
      let discard: "abandoned" | "declined" | "expired" | undefined = "abandoned";
      return yield* Effect.ensuring(
        restore(
          Effect.gen(function* () {
            const environmentLabel = yield* remoteEnvironmentLabel(remote);
            const { decision, withdraw } = yield* askPluginConsent(
              `${remote.environmentId}:${staged.inspection.stagingId}`,
              pluginInstallConsentPrompt(staged.inspection, environmentLabel),
            );
            if (decision !== "accept") {
              discard = reviewEnd(decision);
              return input.onDeclined(staged);
            }
            return yield* Effect.gen(function* () {
              yield* remote.check;
              const result = yield* input.commit(staged).pipe(
                Effect.tapError((error) =>
                  PeerMcpClient.outcomeMayHaveRun(error)
                    ? Effect.sync(() => {
                        discard = undefined;
                      })
                    : Effect.void,
                ),
              );
              discard = undefined;
              return result;
            }).pipe(withdrawOnFailure(withdraw));
          }),
        ),
        Effect.suspend(() =>
          discard === undefined
            ? Effect.void
            : discardRemoteStaging(
                remote.forwarding,
                remote.scope,
                remote.environmentId,
                staged.inspection.stagingId,
                discard,
              ),
        ),
      );
    }),
  );

type InstallSourceInput =
  | { readonly path: string }
  | { readonly url: string; readonly ref?: string; readonly subdir?: string }
  | { readonly nativeId: string; readonly provider?: PluginNativeProvider };

/** Resolves a plugin install source, rescanning provider installs once when `nativeId` is unseen. */
const resolveInstallSource = Effect.fn("EnvironmentToolkit.resolveInstallSource")(function* (
  source: InstallSourceInput,
) {
  if ("url" in source)
    return { kind: "source" as const, resolved: { type: "git" as const, ...source } };
  if ("path" in source)
    return { kind: "source" as const, resolved: { type: "local" as const, path: source.path } };
  const named = (lists: ReturnType<typeof listsOf>) =>
    lists.native.filter(
      (entry) =>
        entry.nativeId === source.nativeId &&
        (source.provider === undefined || entry.provider === source.provider),
    );
  const known = named(yield* pluginLists);
  // One installed after the last look: look again, which imports it if nothing blocks it.
  const rescanned = known.length === 0;
  const candidates = rescanned ? named(yield* rescannedPluginLists) : known;
  const native = candidates.find((entry) => entry.state !== "imported");
  if (native === undefined) {
    const pluginId = candidates.find((entry) => entry.pluginId !== undefined)?.pluginId;
    if (pluginId === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "not_found",
        message: `No provider install ${source.nativeId} is waiting to be imported. See oni.plugins.list.`,
      });
    }
    if (!rescanned) {
      return yield* new OrchestratorMcpFailure({
        code: "conflict",
        message: `${source.nativeId} is already imported as ${pluginId}.`,
      });
    }
    return { kind: "already_imported" as const, pluginId };
  }
  return {
    kind: "source" as const,
    resolved: {
      type: "native" as const,
      provider: native.provider,
      nativeId: native.nativeId,
      path: native.path,
    } satisfies PluginSource,
  };
});

/** Settings values with each `secretRef` read once, from the calling thread's project. */
const pluginConfigValues = Effect.fn("EnvironmentToolkit.pluginConfigValues")(function* (
  values: Readonly<Record<string, string | number | boolean | { readonly secretRef: SecretRef }>>,
  projectId: ProjectId | undefined,
) {
  const secretRequests = yield* SecretRequests.SecretRequests;
  const result: Record<string, PluginUserConfigInput> = {};
  for (const [key, value] of Object.entries(values)) {
    if (typeof value !== "object") {
      result[key] = value;
      continue;
    }
    if (projectId === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A `secretRef` can only be used from the thread that asked for it.",
      });
    }
    result[key] = yield* secretRequests.consume({ ref: value.secretRef, projectId }).pipe(
      Effect.tapError((cause) =>
        Effect.logDebug("mcp.environment.secret_ref_unavailable", { key, cause }),
      ),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `The secret for ${key} is no longer available. Ask for it again with request_secret.`,
          }),
      ),
    );
  }
  return result;
});

/** The settings `install` refuses, checked before the card so an approval is never spent on them. */
const checkPluginConfig = Effect.fn("EnvironmentToolkit.checkPluginConfig")(function* (
  fields: ReadonlyArray<PluginUserConfigField>,
  values: Readonly<Record<string, PluginUserConfigInput>>,
) {
  for (const [key, value] of Object.entries(values)) {
    const field = fields.find((entry) => entry.key === key);
    const problem =
      field === undefined
        ? `The plugin has no setting ${key}.`
        : field.type === "number" &&
            typeof value === "string" &&
            value !== "" &&
            (value.trim() === "" || !Number.isFinite(Number(value)))
          ? `${field.title} must be a number.`
          : undefined;
    if (problem !== undefined) {
      return yield* new OrchestratorMcpFailure({ code: "invalid_request", message: problem });
    }
  }
});

const listsOf = (list: PluginList) => ({ plugins: list.plugins, native: list.native ?? [] });

const pluginLists = Effect.gen(function* () {
  return listsOf(yield* (yield* PluginService.PluginService).list);
});

/** Provider installs found since the last look are imported, as the user's Look again does. */
const rescannedPluginLists = Effect.gen(function* () {
  const list = yield* (yield* PluginService.PluginService).rescanNative.pipe(
    Effect.mapError(pluginFailure),
  );
  return listsOf(list);
});

const pluginsView = (lists: ReturnType<typeof listsOf>, id: PluginId | undefined) => {
  if (id === undefined) return Effect.succeed(lists);
  const plugin = lists.plugins.find((entry) => entry.id === id);
  if (plugin === undefined) {
    return Effect.fail(
      new OrchestratorMcpFailure({ code: "not_found", message: `No plugin ${id} is installed.` }),
    );
  }
  return Effect.succeed({
    plugins: [plugin],
    native: lists.native.filter((entry) => entry.pluginId === id),
  });
};

export const layer = McpToolAccess.toLayer(EnvironmentToolkit, {
  oni_environment_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { descriptor, settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        serverVersion: descriptor.serverVersion,
        platform: descriptor.platform,
        preferences: preferences(current),
        machine: yield* machine,
      };
    }),
  ),
  oni_environment_preferences_update: McpToolAccess.writesEnvironment((patch, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const { settings } = yield* access;
        const updated = yield* settings.updateSettings(patch).pipe(Effect.mapError(unavailable));
        return preferences(updated);
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
  oni_instructions_read: McpToolAccess.reads(({ projectId }) =>
    Effect.gen(function* () {
      const context = yield* access;
      const instructions = yield* InstructionsService.InstructionsService;
      const target = projectId ?? context.caller?.projectId;
      const read = yield* instructions
        .read(target === undefined ? {} : { projectId: target })
        .pipe(Effect.mapError(instructionsFailure));
      const view = (entry: Pick<AgentInstructionsEntry, "text" | "updatedAt" | "bytes">) => ({
        text: entry.text,
        updatedAt: entry.updatedAt,
        bytes: entry.bytes,
      });
      return {
        environment: view(read.environment),
        ...(read.shared === undefined ? {} : { shared: view(read.shared) }),
        ...(read.project === undefined || target === undefined
          ? {}
          : { project: { projectId: target, ...view(read.project) } }),
        ...(read.repo === undefined
          ? {}
          : {
              repo: {
                ...(read.repoScopeKey === undefined ? {} : { repoScopeKey: read.repoScopeKey }),
                ...view(read.repo),
              },
            }),
        warnBytes: read.warnBytes,
      };
    }),
  ),
  oni_instructions_propose: McpToolAccess.withRemote(
    McpToolAccess.actsAsCaller(({ scope, syncedScope, projectId, text, reason }) =>
      Effect.gen(function* () {
        if (syncedScope === "shared" && scope !== "environment") {
          return yield* invalid('`syncedScope: "shared"` requires `scope: "environment"`.');
        }
        if (syncedScope === "repo" && scope !== "project") {
          return yield* invalid('`syncedScope: "repo"` requires `scope: "project"`.');
        }
        const { context, caller, runId } = yield* instructionsRunId();
        yield* assertNotLinked(context, "propose changes to this environment's instructions");
        const proposals = yield* InstructionsProposals.InstructionsProposals;
        return yield* proposals
          .propose({
            threadId: caller.id,
            runId,
            scope:
              scope === "environment"
                ? { type: "environment" }
                : { type: "project", projectId: projectId ?? caller.projectId },
            ...(syncedScope === undefined ? {} : { syncedScope }),
            text,
            reason,
          })
          .pipe(Effect.mapError(instructionsFailure));
      }),
    ),
    ({ scope, syncedScope, projectId, text, reason }, remote) =>
      Effect.gen(function* () {
        if (syncedScope === "shared" && scope !== "environment") {
          return yield* invalid('`syncedScope: "shared"` requires `scope: "environment"`.');
        }
        if (syncedScope === "repo" && scope !== "project") {
          return yield* invalid('`syncedScope: "repo"` requires `scope: "project"`.');
        }
        const { context, caller, runId } = yield* instructionsRunId();
        if (scope === "project" && projectId === undefined) {
          return yield* invalid(
            "Pass `projectId` when proposing project instructions on a linked environment.",
          );
        }
        const environmentLabel = yield* remoteEnvironmentLabel(remote);
        const proposals = yield* InstructionsProposals.InstructionsProposals;
        const targetScope =
          scope === "environment"
            ? ({ type: "environment" } as const)
            : ({ type: "project", projectId: projectId! } as const);
        return yield* proposals
          .proposeWith<OrchestratorMcpFailure>({
            threadId: caller.id,
            runId,
            scope: targetScope,
            ...(syncedScope === undefined ? {} : { syncedScope }),
            text,
            reason,
            target: {
              read: remote.forwarding
                .call(
                  remote.scope,
                  EnvironmentToolkit.tools.oni_instructions_peer,
                  remote.environmentId,
                  {
                    action: "prepare",
                    scope,
                    ...(syncedScope === undefined ? {} : { syncedScope }),
                    ...(projectId === undefined ? {} : { projectId }),
                  },
                )
                .pipe(
                  Effect.flatMap((prepared) => {
                    // Reject older linked peers that ignore `syncedScope` so we never silently
                    // prepare/overwrite local instructions under a synced-scope approval card.
                    if (syncedScope !== undefined && prepared.syncedScopeApplied !== syncedScope) {
                      return invalid(
                        "The target linked environment does not support synced instructions yet. Update that server or omit `syncedScope`.",
                      );
                    }
                    if (
                      syncedScope === "repo" &&
                      (prepared.repoScopeKey === undefined ||
                        prepared.repoScopeKey.trim().length === 0)
                    ) {
                      return invalid(
                        "The target linked environment did not return a repository identity for synced repo instructions.",
                      );
                    }
                    return Effect.succeed({
                      text: prepared.text ?? "",
                      updatedAt: prepared.updatedAt,
                      bytes: prepared.bytes,
                      warnBytes: prepared.warnBytes ?? INSTRUCTIONS_WARN_BYTES,
                      projectTitle: prepared.projectTitle,
                      environmentLabel,
                      ...(prepared.repoScopeKey === undefined
                        ? {}
                        : { repoScopeKey: prepared.repoScopeKey }),
                    });
                  }),
                ),
              write: ({ text: nextText, expectedUpdatedAt, expectedRepoScopeKey }) =>
                remote.forwarding
                  .call(
                    remote.scope,
                    EnvironmentToolkit.tools.oni_instructions_peer,
                    remote.environmentId,
                    {
                      action: "write",
                      scope,
                      ...(syncedScope === undefined ? {} : { syncedScope }),
                      ...(projectId === undefined ? {} : { projectId }),
                      text: nextText,
                      expectedUpdatedAt,
                      ...(expectedRepoScopeKey === undefined ? {} : { expectedRepoScopeKey }),
                    },
                  )
                  .pipe(
                    Effect.flatMap((written) => {
                      if (syncedScope !== undefined && written.syncedScopeApplied !== syncedScope) {
                        return invalid(
                          "The target linked environment did not confirm a synced instructions write.",
                        );
                      }
                      return Effect.succeed({
                        status: "written" as const,
                        bytes: written.bytes,
                        oversized: written.oversized,
                      });
                    }),
                    Effect.catchIf(
                      (error) => error.code === "conflict",
                      () => Effect.succeed({ status: "conflict" as const }),
                    ),
                  ),
              beforeWrite: remote.check.pipe(
                Effect.asVoid,
                Effect.provideService(McpInvocationContext.McpInvocationContext, remote.scope),
                Effect.provideService(
                  ThreadManagementService.ThreadManagementService,
                  context.threads,
                ),
              ),
              isExpectedError: (error) =>
                isOrchestratorMcpFailure(error) && error.code !== "orchestration_error",
              shouldWithdraw: (error) => !PeerMcpClient.outcomeMayHaveRun(error),
            },
          })
          .pipe(
            Effect.mapError((error) =>
              isInstructionsError(error) ? instructionsFailure(error) : error,
            ),
          );
      }),
    { requireFullAccessThread: true },
  ),
  oni_instructions_peer: McpToolAccess.writesEnvironment(
    ({ action, scope, syncedScope, projectId, text, expectedUpdatedAt, expectedRepoScopeKey }) =>
      Effect.gen(function* () {
        yield* requireLinkedCaller;
        const instructions = yield* InstructionsService.InstructionsService;
        if (syncedScope === "shared" && scope !== "environment") {
          return yield* invalid('`syncedScope: "shared"` requires `scope: "environment"`.');
        }
        if (syncedScope === "repo" && scope !== "project") {
          return yield* invalid('`syncedScope: "repo"` requires `scope: "project"`.');
        }
        if (scope === "project" && projectId === undefined) {
          return yield* invalid("Pass `projectId` for project instructions.");
        }
        const profileSyncOpt = yield* Effect.serviceOption(ProfileSyncService.ProfileSyncService);
        if (syncedScope === "shared" || syncedScope === "repo") {
          const active = Option.isSome(profileSyncOpt)
            ? yield* profileSyncOpt.value.isActive.pipe(Effect.orElseSucceed(() => false))
            : false;
          if (!active) {
            return yield* invalid("Synced instructions require an active Sync Profile.");
          }
        }
        if (action === "prepare") {
          if (syncedScope === "shared") {
            const sharedEntry = yield* instructions
              .readShared({ type: "shared" })
              .pipe(Effect.mapError(instructionsFailure));
            return {
              text: sharedEntry.text,
              updatedAt: sharedEntry.updatedAt,
              bytes: sharedEntry.bytes,
              warnBytes: INSTRUCTIONS_WARN_BYTES,
              oversized: sharedEntry.bytes > INSTRUCTIONS_WARN_BYTES,
              syncedScopeApplied: "shared" as const,
            };
          }
          const read = yield* instructions
            .read(scope === "project" ? { projectId: projectId! } : {})
            .pipe(Effect.mapError(instructionsFailure));
          const projectTitle =
            scope === "project"
              ? Option.getOrUndefined(
                  yield* (yield* Project.ProjectService)
                    .getById(projectId!)
                    .pipe(Effect.orElseSucceed(Option.none)),
                )?.title
              : undefined;
          if (syncedScope === "repo") {
            if (read.repoScopeKey === undefined) {
              return yield* invalid("This project is not linked to a synced repository.");
            }
            const repoEntry = yield* instructions
              .readShared({ type: "repo", projectId: projectId! }, read.repoScopeKey)
              .pipe(Effect.mapError(instructionsFailure));
            return {
              ...(projectTitle === undefined ? {} : { projectTitle }),
              text: repoEntry.text,
              updatedAt: repoEntry.updatedAt,
              bytes: repoEntry.bytes,
              warnBytes: read.warnBytes,
              oversized: repoEntry.bytes > read.warnBytes,
              syncedScopeApplied: "repo" as const,
              repoScopeKey: read.repoScopeKey,
            };
          }
          const entry = scope === "environment" ? read.environment : read.project;
          if (entry === undefined) return yield* missing("The project was not found.");
          return {
            ...(projectTitle === undefined ? {} : { projectTitle }),
            text: entry.text,
            updatedAt: entry.updatedAt,
            bytes: entry.bytes,
            warnBytes: read.warnBytes,
            oversized: entry.bytes > read.warnBytes,
          };
        }
        if (text === undefined) {
          return yield* invalid("Pass `text` to save instructions.");
        }
        if (syncedScope === "shared" || syncedScope === "repo") {
          let repoScopeKey: string | undefined;
          if (syncedScope === "repo") {
            const read = yield* instructions
              .read({ projectId: projectId! })
              .pipe(Effect.mapError(instructionsFailure));
            if (read.repoScopeKey === undefined) {
              return yield* invalid("This project is not linked to a synced repository.");
            }
            if (expectedRepoScopeKey !== undefined && read.repoScopeKey !== expectedRepoScopeKey) {
              return yield* new OrchestratorMcpFailure({
                code: "conflict",
                message:
                  "The project's linked repository changed before this proposal was applied.",
              });
            }
            repoScopeKey = read.repoScopeKey;
          }
          const written = yield* instructions
            .writeShared({
              scope:
                syncedScope === "shared"
                  ? { type: "shared" }
                  : { type: "repo", projectId: projectId! },
              ...(repoScopeKey === undefined ? {} : { repoScopeKey }),
              text,
              ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }),
            })
            .pipe(Effect.mapError(instructionsFailure));
          if (Option.isSome(profileSyncOpt)) {
            yield* profileSyncOpt.value
              .publishLocalSharedInstruction({
                scope: syncedScope,
                ...(repoScopeKey === undefined ? {} : { repoScopeKey }),
                text: written.entry.text,
                fromLocalStore: true,
              })
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning(
                    "Failed to publish linked synced instruction update to profile sync",
                    { error },
                  ),
                ),
              );
          }
          return {
            updatedAt: written.entry.updatedAt,
            bytes: written.entry.bytes,
            oversized: written.oversized,
            syncedScopeApplied: syncedScope,
          };
        }
        const written = yield* instructions
          .write({
            scope:
              scope === "environment"
                ? { type: "environment" }
                : { type: "project", projectId: projectId! },
            text,
            ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }),
          })
          .pipe(Effect.mapError(instructionsFailure));
        return {
          updatedAt: written.entry.updatedAt,
          bytes: written.entry.bytes,
          oversized: written.oversized,
        };
      }),
  ),
  oni_mcp_servers_read: McpToolAccess.reads(({ projectId }) =>
    Effect.gen(function* () {
      const { settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      if (projectId === undefined) return yield* mcpServersView(current.mcpServers);
      const project = yield* requireProject(projectId);
      const view = yield* mcpServersView(
        current.projectSettingsOverrides[projectId]?.mcpServers ?? {},
      );
      const suggested = yield* (yield* RepositoryMcpServers.RepositoryMcpServers)
        .list(projectId, project.workspaceRoot, "agent")
        .pipe(Effect.mapError(repositoryFailure));
      return suggested.servers.length === 0 ? view : { ...view, suggested: suggested.servers };
    }),
  ),
  oni_mcp_server_update: McpToolAccess.writesEnvironment(({ projectId, name, server }, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        const { caller } = yield* check;
        const { settings } = yield* access;
        const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        const save = (input: McpSignIn.McpServerSave) =>
          McpSignIn.McpSignIn.pipe(
            Effect.flatMap((signIn) => signIn.saveServer(input)),
            Effect.mapError((error) =>
              error._tag === "ProviderMcpSignInError"
                ? new OrchestratorMcpFailure({ code: "orchestration_error", message: error.detail })
                : unavailable(),
            ),
          );
        const threadId = scope.thread?.threadId;
        if (projectId !== undefined) {
          yield* requireProject(projectId);
          const entry =
            server === null
              ? null
              : yield* projectServerEntry(
                  server,
                  ownServer(current.projectSettingsOverrides[projectId]?.mcpServers, name),
                  ownServer(current.mcpServers, name),
                  caller?.projectId,
                );
          const saved = yield* save({ threadId, projectId, name, config: entry });
          return yield* mcpServersView(saved.projectSettingsOverrides[projectId]?.mcpServers ?? {});
        }
        const config =
          server === null
            ? null
            : yield* mcpServerConfig(
                server,
                ownServer(current.mcpServers, name),
                caller?.projectId,
              );
        const saved = yield* save({ threadId, name, config });
        return yield* mcpServersView(saved.mcpServers);
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
  oni_mcp_repository_server_trust: McpToolAccess.writesEnvironment(
    ({ projectId, name, sha256 }, check) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const repository = yield* RepositoryMcpServers.RepositoryMcpServers;
        const update = Effect.gen(function* () {
          yield* check;
          const project = yield* requireProject(projectId);
          const signIn = yield* McpSignIn.McpSignIn;
          const saved = yield* repository
            .trust(
              { projectId, name, sha256 },
              project.workspaceRoot,
              (target, server, config) =>
                signIn.saveServer({
                  threadId: scope.thread?.threadId,
                  projectId: target,
                  name: server,
                  config,
                }),
              "agent",
            )
            .pipe(Effect.mapError(repositoryFailure));
          return yield* mcpServersView(saved.projectSettingsOverrides[projectId]?.mcpServers ?? {});
        });
        return yield* scope.thread === undefined
          ? update
          : executor.withLock(scope.thread.threadId, update);
      }),
  ),
  oni_plugins_read: McpToolAccess.either(
    (input) => input.rescan !== true,
    McpToolAccess.reads(({ id }) =>
      Effect.gen(function* () {
        yield* access;
        return yield* pluginsView(yield* pluginLists, id);
      }),
    ),
    McpToolAccess.writesEnvironment(({ id }, check) =>
      Effect.gen(function* () {
        yield* check;
        yield* access;
        return yield* pluginsView(yield* rescannedPluginLists, id);
      }),
    ),
  ),
  oni_plugin_install: McpToolAccess.withRemote(
    McpToolAccess.writesEnvironment(({ source, userConfig }, check) =>
      Effect.gen(function* () {
        const { caller } = yield* check;
        yield* access;
        // Before fetching anything: a caller no card can reach cannot install.
        yield* consentRun;
        const plugins = yield* PluginService.PluginService;
        const sourceResult = yield* resolveInstallSource(source);
        if (sourceResult.kind === "already_imported") {
          // Looking again imported it, as Onicode imports every provider install it finds.
          const plugin =
            userConfig === undefined
              ? yield* plugins.get(sourceResult.pluginId).pipe(Effect.mapError(pluginFailure))
              : yield* plugins
                  .setConfig({
                    id: sourceResult.pluginId,
                    userConfig: yield* pluginConfigValues(userConfig, caller?.projectId),
                  })
                  .pipe(Effect.mapError(pluginFailure));
          return { status: "installed" as const, plugin };
        }
        const inspection = yield* plugins
          .inspect(sourceResult.resolved)
          .pipe(Effect.mapError(pluginFailure));
        // An install or a declined card drops the staging itself; any other end drops it here.
        return yield* Effect.gen(function* () {
          if (inspection.update !== undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "conflict",
              message: `${inspection.name} is already installed as ${inspection.id}. Use oni.plugins.update with update: true.`,
            });
          }
          // Read and checked before the card, so an approval is never spent on settings that fail.
          const values = yield* pluginConfigValues(userConfig ?? {}, caller?.projectId);
          yield* checkPluginConfig(inspection.userConfigFields, values);
          const { decision, withdraw } = yield* askPluginConsent(
            inspection.stagingId,
            pluginInstallConsentPrompt(inspection),
          );
          if (decision !== "accept") {
            yield* plugins.discardStaging(inspection.stagingId, reviewEnd(decision));
            return { status: "declined" as const };
          }
          // The card can wait an hour; the caller may no longer be allowed to install.
          return yield* Effect.gen(function* () {
            yield* check;
            const plugin = yield* plugins
              .install({ stagingId: inspection.stagingId, userConfig: values })
              .pipe(Effect.mapError(pluginFailure));
            return { status: "installed" as const, plugin };
          }).pipe(Effect.onError(() => withdraw));
        }).pipe(Effect.onError(() => plugins.discardStaging(inspection.stagingId, "abandoned")));
      }),
    ),
    ({ source, userConfig }, remote) =>
      Effect.gen(function* () {
        yield* access;
        const plainConfig =
          userConfig === undefined ? undefined : yield* remotePluginConfigValues(userConfig);
        // Before fetching anything on the peer: a caller no card can reach cannot install.
        yield* consentRun;
        return yield* withRemoteStagedConsent<
          { readonly inspection: PluginInspection },
          | { readonly status: "installed"; readonly plugin: PluginSummary }
          | { readonly status: "declined" }
        >(remote, {
          acquire: Effect.gen(function* () {
            const inspected = yield* remote.forwarding.call(
              remote.scope,
              EnvironmentToolkit.tools.oni_plugin_peer,
              remote.environmentId,
              {
                action: "inspect",
                source,
                ...(plainConfig === undefined ? {} : { userConfig: plainConfig }),
              },
            );
            if (inspected.kind === "already_imported" && inspected.plugin !== undefined) {
              return {
                kind: "done" as const,
                value: { status: "installed" as const, plugin: inspected.plugin },
              };
            }
            if (inspected.kind !== "staged" || inspected.inspection === undefined) {
              return yield* unavailable();
            }
            return {
              kind: "staged" as const,
              staged: { inspection: inspected.inspection },
            };
          }),
          onDeclined: () => ({ status: "declined" as const }),
          commit: Effect.fn("EnvironmentToolkit.installRemotePlugin")(function* ({ inspection }) {
            const installed = yield* remote.forwarding.call(
              remote.scope,
              EnvironmentToolkit.tools.oni_plugin_peer,
              remote.environmentId,
              {
                action: "install",
                stagingId: inspection.stagingId,
                ...(plainConfig === undefined ? {} : { userConfig: plainConfig }),
              },
            );
            if (installed.kind !== "installed" || installed.plugin === undefined) {
              return yield* unavailable();
            }
            return { status: "installed" as const, plugin: installed.plugin };
          }),
        });
      }),
    { requireFullAccessThread: true },
  ),
  oni_plugin_update: McpToolAccess.withRemote(
    McpToolAccess.writesEnvironment(({ id, enabled, userConfig, update }, check) =>
      Effect.gen(function* () {
        const { caller } = yield* check;
        yield* access;
        const plugins = yield* PluginService.PluginService;
        let plugin = yield* plugins.get(id).pipe(Effect.mapError(pluginFailure));
        let status: "updated" | "unchanged" | "declined" = "unchanged";
        // Read before any card, so an approved update is never left half applied by a spent ref.
        const values =
          userConfig === undefined
            ? undefined
            : yield* pluginConfigValues(userConfig, caller?.projectId);
        if (update === true) {
          const inspection = yield* plugins.checkUpdate(id).pipe(Effect.mapError(pluginFailure));
          if (inspection.update?.changed !== true) {
            yield* plugins.discardStaging(inspection.stagingId, "abandoned");
          } else {
            const updated = yield* Effect.gen(function* () {
              const { decision, withdraw } = yield* askPluginConsent(
                inspection.stagingId,
                pluginInstallConsentPrompt(inspection),
              );
              if (decision !== "accept") {
                yield* plugins.discardStaging(inspection.stagingId, reviewEnd(decision));
                return undefined;
              }
              return yield* Effect.gen(function* () {
                yield* check;
                return yield* plugins
                  .applyUpdate({ id, stagingId: inspection.stagingId })
                  .pipe(Effect.mapError(pluginFailure));
              }).pipe(Effect.onError(() => withdraw));
            }).pipe(
              Effect.onError(() => plugins.discardStaging(inspection.stagingId, "abandoned")),
            );
            if (updated === undefined) return { status: "declined" as const, plugin };
            plugin = updated;
            status = "updated";
          }
        }
        if (values !== undefined) {
          plugin = yield* plugins
            .setConfig({ id, userConfig: values })
            .pipe(Effect.mapError(pluginFailure));
          status = "updated";
        }
        if (enabled !== undefined && enabled !== plugin.enabled) {
          plugin = yield* plugins.setEnabled({ id, enabled }).pipe(Effect.mapError(pluginFailure));
          status = "updated";
        }
        return { status, plugin };
      }),
    ),
    ({ id, enabled, userConfig, update }, remote) =>
      Effect.gen(function* () {
        yield* access;
        const plainConfig =
          userConfig === undefined ? undefined : yield* remotePluginConfigValues(userConfig);
        const forwardSettingsOnly = () =>
          remote.forwarding.call(
            remote.scope,
            EnvironmentToolkit.tools.oni_plugin_update,
            remote.environmentId,
            {
              id,
              ...(enabled === undefined ? {} : { enabled }),
              ...(plainConfig === undefined ? {} : { userConfig: plainConfig }),
            },
          );
        if (update !== true) {
          return yield* forwardSettingsOnly();
        }
        yield* consentRun;
        const outcome = yield* withRemoteStagedConsent<
          { readonly inspection: PluginInspection; readonly plugin: PluginSummary },
          { readonly status: "updated" | "unchanged" | "declined"; readonly plugin: PluginSummary }
        >(remote, {
          acquire: Effect.gen(function* () {
            const checked = yield* remote.forwarding.call(
              remote.scope,
              EnvironmentToolkit.tools.oni_plugin_peer,
              remote.environmentId,
              {
                action: "check_update",
                id,
                ...(plainConfig === undefined ? {} : { userConfig: plainConfig }),
              },
            );
            if (checked.kind === "unchanged" && checked.plugin !== undefined) {
              return {
                kind: "done" as const,
                value: { status: "unchanged" as const, plugin: checked.plugin },
              };
            }
            if (
              checked.kind !== "staged" ||
              checked.inspection === undefined ||
              checked.plugin === undefined
            ) {
              return yield* unavailable();
            }
            return {
              kind: "staged" as const,
              staged: { inspection: checked.inspection, plugin: checked.plugin },
            };
          }),
          onDeclined: ({ plugin }) => ({ status: "declined" as const, plugin }),
          commit: Effect.fn("EnvironmentToolkit.applyRemotePluginUpdate")(function* ({
            inspection,
          }) {
            const applied = yield* remote.forwarding.call(
              remote.scope,
              EnvironmentToolkit.tools.oni_plugin_peer,
              remote.environmentId,
              {
                action: "apply_update",
                id,
                stagingId: inspection.stagingId,
              },
            );
            if (applied.kind !== "updated" || applied.plugin === undefined) {
              return yield* unavailable();
            }
            return { status: "updated" as const, plugin: applied.plugin };
          }),
        });
        if (outcome.status === "declined") return outcome;
        if (plainConfig !== undefined || enabled !== undefined) {
          const settings = yield* forwardSettingsOnly();
          return {
            status: outcome.status === "updated" ? ("updated" as const) : settings.status,
            plugin: settings.plugin,
          };
        }
        return outcome;
      }),
  ),
  oni_plugin_uninstall: McpToolAccess.withRemote(
    McpToolAccess.writesEnvironment(({ id }, check) =>
      Effect.gen(function* () {
        yield* check;
        yield* access;
        const plugins = yield* PluginService.PluginService;
        const plugin = yield* plugins.get(id).pipe(Effect.mapError(pluginFailure));
        // A fresh key per call: a declined card's key would never show a card again.
        const { decision, withdraw } = yield* askPluginConsent(
          `uninstall:${id}:${yield* randomUuidV4}`,
          pluginUninstallConsentPrompt(plugin),
        );
        if (decision !== "accept") return { status: "declined" as const };
        return yield* Effect.gen(function* () {
          yield* check;
          yield* plugins.uninstall(id).pipe(Effect.mapError(pluginFailure));
          return { status: "uninstalled" as const };
        }).pipe(Effect.onError(() => withdraw));
      }),
    ),
    ({ id }, remote) =>
      Effect.gen(function* () {
        yield* access;
        yield* consentRun;
        const prepared = yield* remote.forwarding.call(
          remote.scope,
          EnvironmentToolkit.tools.oni_plugin_peer,
          remote.environmentId,
          { action: "prepare_uninstall", id },
        );
        if (prepared.kind !== "uninstall_ready" || prepared.plugin === undefined) {
          return yield* unavailable();
        }
        const environmentLabel = yield* remoteEnvironmentLabel(remote);
        const { decision, withdraw } = yield* askPluginConsent(
          `${remote.environmentId}:uninstall:${id}:${yield* randomUuidV4}`,
          pluginUninstallConsentPrompt(prepared.plugin, environmentLabel),
        );
        if (decision !== "accept") return { status: "declined" as const };
        return yield* Effect.gen(function* () {
          yield* remote.check;
          yield* remote.forwarding.call(
            remote.scope,
            EnvironmentToolkit.tools.oni_plugin_peer,
            remote.environmentId,
            { action: "uninstall", id },
          );
          return { status: "uninstalled" as const };
        }).pipe(withdrawOnFailure(withdraw));
      }),
    { requireFullAccessThread: true },
  ),
  oni_plugin_peer: McpToolAccess.either(
    (input) => input.action === "discard_staging",
    // A downgraded calling thread on the peer may still clean up a staging it opened before.
    McpToolAccess.writes(
      ({ stagingId, outcome }) =>
        Effect.gen(function* () {
          yield* requireLinkedCaller;
          if (stagingId === undefined) return yield* invalid("Pass `stagingId` to discard.");
          const plugins = yield* PluginService.PluginService;
          yield* plugins.discardStaging(stagingId, outcome);
          return { kind: "discarded" as const };
        }),
      { linkedCallers: { refused: "manage this environment's plugins" } },
    ),
    McpToolAccess.writesEnvironment(({ action, source, id, stagingId, userConfig }) =>
      Effect.gen(function* () {
        yield* requireLinkedCaller;
        const plugins = yield* PluginService.PluginService;
        switch (action) {
          case "inspect": {
            if (source === undefined) return yield* invalid("Pass `source` to inspect a plugin.");
            const sourceResult = yield* resolveInstallSource(source);
            if (sourceResult.kind === "already_imported") {
              const plugin =
                userConfig === undefined
                  ? yield* plugins.get(sourceResult.pluginId).pipe(Effect.mapError(pluginFailure))
                  : yield* plugins
                      .setConfig({ id: sourceResult.pluginId, userConfig })
                      .pipe(Effect.mapError(pluginFailure));
              return { kind: "already_imported" as const, plugin };
            }
            const inspection = yield* plugins
              .inspect(sourceResult.resolved)
              .pipe(Effect.mapError(pluginFailure));
            return yield* Effect.gen(function* () {
              if (inspection.update !== undefined) {
                return yield* new OrchestratorMcpFailure({
                  code: "conflict",
                  message: `${inspection.name} is already installed as ${inspection.id}. Use oni.plugins.update with update: true.`,
                });
              }
              if (userConfig !== undefined) {
                yield* checkPluginConfig(inspection.userConfigFields, userConfig);
              }
              return { kind: "staged" as const, inspection };
            }).pipe(
              Effect.onError(() => plugins.discardStaging(inspection.stagingId, "abandoned")),
            );
          }
          case "install": {
            if (stagingId === undefined) return yield* invalid("Pass `stagingId` to install.");
            const plugin = yield* plugins
              .install({ stagingId, userConfig: userConfig ?? {} })
              .pipe(Effect.mapError(pluginFailure));
            return { kind: "installed" as const, plugin };
          }
          case "check_update": {
            if (id === undefined) return yield* invalid("Pass `id` to check for an update.");
            const plugin = yield* plugins.get(id).pipe(Effect.mapError(pluginFailure));
            const inspection = yield* plugins.checkUpdate(id).pipe(Effect.mapError(pluginFailure));
            if (inspection.update?.changed !== true) {
              yield* plugins.discardStaging(inspection.stagingId, "abandoned");
              return { kind: "unchanged" as const, plugin };
            }
            return yield* Effect.gen(function* () {
              if (userConfig !== undefined) {
                yield* checkPluginConfig(inspection.userConfigFields, userConfig);
              }
              return { kind: "staged" as const, plugin, inspection };
            }).pipe(
              Effect.onError(() => plugins.discardStaging(inspection.stagingId, "abandoned")),
            );
          }
          case "apply_update": {
            if (id === undefined || stagingId === undefined) {
              return yield* invalid("Pass `id` and `stagingId` to apply an update.");
            }
            const plugin = yield* plugins
              .applyUpdate({ id, stagingId })
              .pipe(Effect.mapError(pluginFailure));
            return { kind: "updated" as const, plugin };
          }
          case "prepare_uninstall": {
            if (id === undefined) return yield* invalid("Pass `id` to uninstall.");
            const plugin = yield* plugins.get(id).pipe(Effect.mapError(pluginFailure));
            return { kind: "uninstall_ready" as const, plugin };
          }
          case "uninstall": {
            if (id === undefined) return yield* invalid("Pass `id` to uninstall.");
            yield* plugins.uninstall(id).pipe(Effect.mapError(pluginFailure));
            return { kind: "uninstalled" as const };
          }
          case "discard_staging":
            return yield* unavailable();
        }
      }),
    ),
  ),
});
