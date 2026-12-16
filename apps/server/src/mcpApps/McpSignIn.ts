import {
  type McpGatewayServerInput,
  type McpGatewaySignOutInput,
  type McpGatewayServers,
  type McpGatewayServersInput,
  type McpServerIcons as McpServerIconsResult,
  type McpGatewaySignInCompleteInput,
  type McpGatewaySignInStartResult,
  type McpServerConfig,
  type McpServerProjectOverride,
  type McpServerTransport,
  type McpServerName,
  type ProjectId,
  type ProviderInstanceId,
  type ServerSettings as ServerSettingsValue,
  mcpServerTransportSummary,
  mcpServerVariableRecord,
  ProviderMcpSignInError,
  type ResolvedMcpServer,
  type ProviderMcpSignInCompleteInput,
  type ProviderMcpSignInCompleteResult,
  type ProviderMcpSignInStartInput,
  type ProviderMcpSignInStartResult,
  type ServerSettingsError,
  type ThreadId,
} from "@onicode/contracts";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as UpstreamMcpPool from "../codeMode/upstream/UpstreamMcpPool.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as McpServerIcons from "../mcp/McpServerIcons.ts";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import { resolveEnvironmentReferencesKeepUnset } from "../mcp/mcpEnvironmentReferences.ts";
import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { parseCredentialDestination } from "../mcp/mcpUpstreamDestination.ts";
import { resolveAgentTools, withPluginServers } from "../mcp/resolveAgentTools.ts";
import { EMPTY_PLUGIN_TOOLS } from "../plugins/PluginMcpServers.ts";
import { PluginService } from "../plugins/PluginService.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

export type McpServerSave = {
  readonly threadId: ThreadId | undefined;
  readonly name: McpServerName;
} & (
  | { readonly projectId?: undefined; readonly config: McpServerConfig | null }
  | { readonly projectId: ProjectId; readonly config: McpServerProjectOverride | null }
);

/**
 * One scope's server about to change: the environment's, or with `saving` that project's own. A
 * project entry without a transport has no address of its own.
 */
interface ServerChange {
  readonly current: ServerSettingsValue;
  readonly saving: ProjectId | undefined;
  readonly name: string;
  readonly before: McpServerTransport | undefined;
  readonly after: McpServerTransport | undefined;
}

/**
 * Signs an MCP server in for a thread. A server the thread's scripts reach through code mode is
 * signed in by Onicode, which keeps the token; any other goes through the agent's own sign-in, and
 * the agent keeps the credential. Neither starts a session.
 */
export class McpSignIn extends Context.Service<
  McpSignIn,
  {
    readonly start: (
      input: ProviderMcpSignInStartInput,
    ) => Effect.Effect<ProviderMcpSignInStartResult, ProviderMcpSignInError>;
    readonly complete: (
      input: ProviderMcpSignInCompleteInput,
    ) => Effect.Effect<ProviderMcpSignInCompleteResult, ProviderMcpSignInError>;
    /**
     * The environment's servers as code mode reaches them, or one project's own, for
     * Settings → Tools. No secrets.
     */
    readonly gatewayServers: (
      input: McpGatewayServersInput,
    ) => Effect.Effect<McpGatewayServers, ServerSettingsError>;
    /** Each server's icon, without the status checks `gatewayServers` makes. */
    readonly serverIcons: Effect.Effect<McpServerIconsResult, ServerSettingsError>;
    /** Onicode's own sign-in to one of the environment's servers or a project's own, outside any thread. */
    readonly gatewaySignInStart: (
      input: McpGatewayServerInput,
    ) => Effect.Effect<McpGatewaySignInStartResult, ProviderMcpSignInError>;
    readonly gatewaySignInComplete: (
      input: McpGatewaySignInCompleteInput,
    ) => Effect.Effect<ProviderMcpSignInCompleteResult, ProviderMcpSignInError>;
    /** Forgets Onicode's sign-in; scripts that reach the server are asked to sign in again. */
    readonly gatewaySignOut: (
      input: McpGatewaySignOutInput,
    ) => Effect.Effect<void, ProviderMcpSignInError>;
    /**
     * Saves an environment server, or with `projectId` a project's own; `null` removes it. A stale
     * grant at the new address goes first; the old address is signed out after, unless another
     * scope's server there still uses it. An OAuth server asks the agent's thread to sign in.
     */
    readonly saveServer: (
      input: McpServerSave,
    ) => Effect.Effect<ServerSettingsValue, ServerSettingsError | ProviderMcpSignInError>;
  }
>()("onicode/mcpApps/McpSignIn") {}

/** How long a server may take to say whether it takes a sign-in before the page shows none. */
const GATEWAY_STATUS_WAIT = "10 seconds";

const isSignInError = Schema.is(ProviderMcpSignInError);

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;

  const pool = yield* Effect.serviceOption(UpstreamMcpPool.UpstreamMcpPool);
  const oauth = yield* Effect.serviceOption(McpClientOAuth.McpClientOAuth);
  const icons = yield* Effect.serviceOption(McpServerIcons.McpServerIcons);

  const fail = (server: string, detail: string) => new ProviderMcpSignInError({ server, detail });

  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const pluginsService = yield* Effect.serviceOption(PluginService);
  const readPluginSessionTools = Option.isSome(pluginsService)
    ? pluginsService.value.sessionTools
    : Effect.succeed(EMPTY_PLUGIN_TOOLS);
  const expansion = (servers: ReadonlyArray<ResolvedMcpServer>) =>
    resolveEnvironmentReferencesKeepUnset(servers, spawner);
  const expanded = (servers: ReadonlyArray<ResolvedMcpServer>) =>
    expansion(servers).pipe(Effect.map((result) => result.servers));
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const notices = yield* McpSignInNotices.McpSignInNotices;
  /** The server as code mode reaches it for this thread's scripts, when they use it. */
  const codeModeServer = (threadId: ThreadId, server: string) =>
    Option.isNone(pool) ? Effect.undefined : pool.value.signInTarget(threadId, server);
  const codeModeServerChanged = (server: string) =>
    Option.isNone(pool) ? Effect.void : pool.value.serverChanged(server);
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  /** A sign-in clears the server's startup failure and turns its notice back on. */
  const signedIn = Effect.fn("McpSignIn.signedIn")(
    function* (
      server: string,
      target?: ProviderMcpSignInStartInput & {
        readonly owner: "onicode" | "agent";
        readonly instanceId?: ProviderInstanceId;
      },
      projectId?: ProjectId,
    ) {
      if (target === undefined) {
        yield* mcpSessions.clearStartupFailures(
          (entry) =>
            entry.name === server &&
            (projectId !== undefined
              ? entry.definedBy === "project" && entry.projectId === projectId
              : entry.definedBy === "settings"),
        );
      } else {
        const session = yield* mcpSessions.read(target.threadId);
        let scope =
          session !== undefined
            ? McpProviderSessions.startupFailureScope(session, server)
            : undefined;
        // A code-mode sign-in can finish after the thread's provider session idled out; recover
        // the Onicode scope from the thread's project and current settings.
        if (scope === undefined && target.owner === "onicode" && Option.isSome(settings)) {
          const read = yield* Effect.all([
            settings.value.getSettings,
            projections.getThreadShell(target.threadId),
          ]).pipe(Effect.option);
          if (Option.isSome(read)) {
            const [current, thread] = read.value;
            const projectId = thread?.projectId ?? null;
            const projectOwn =
              projectId !== null &&
              current.projectSettingsOverrides[projectId]?.mcpServers?.[server]?.transport !==
                undefined;
            scope = projectOwn
              ? { definedBy: "project", projectId }
              : { definedBy: "settings", projectId: null };
          }
        }
        const effectiveScope = scope ?? McpProviderSessions.startupFailureScope(undefined, server);
        const instanceId = target.instanceId ?? session?.providerInstanceId;
        yield* mcpSessions.clearStartupFailures((entry) => {
          if (entry.name !== server) return false;
          if (
            entry.signIn?.threadId === target.threadId &&
            entry.signIn.providerThreadId === target.providerThreadId
          ) {
            return true;
          }
          if (entry.signIn === undefined) return false;
          if (target.owner === "onicode") {
            return (
              scope !== undefined &&
              entry.definedBy === scope.definedBy &&
              entry.projectId === scope.projectId
            );
          }
          return (
            instanceId !== undefined &&
            entry.instanceId === instanceId &&
            entry.definedBy === effectiveScope.definedBy &&
            entry.projectId === effectiveScope.projectId
          );
        });
      }
      if (Option.isNone(settings)) return;
      const current = yield* settings.value.getSettings;
      if (current.dismissedMcpSignIns.includes(server)) {
        yield* settings.value.updateSettings({
          setMcpSignInDismissals: [{ server, dismissed: false }],
        });
      }
    },
    Effect.ignoreCause({ log: true }),
  );
  /**
   * Who runs each sign-in, fixed when it starts, so completion can't switch owners. Each start
   * stores a new entry, so a completion clears only its own, never a newer attempt's.
   */
  const owners = new Map<string, { readonly owner: "onicode" | "agent" }>();
  const ownerKey = (input: ProviderMcpSignInStartInput) =>
    `${input.threadId}\u0000${input.providerThreadId}\u0000${input.server}`;

  /** The server, when Onicode signs it in itself rather than the agent: one the thread's scripts reach. */
  const onicodeTarget = Effect.fn("McpSignIn.onicodeTarget")(function* (
    input: ProviderMcpSignInStartInput,
  ) {
    if (Option.isNone(oauth)) return undefined;
    const server = yield* codeModeServer(input.threadId, input.server);
    if (server === undefined) return undefined;
    return server.transport.type === "http" &&
      parseCredentialDestination(server.transport.url) !== undefined
      ? { server, oauth: oauth.value }
      : undefined;
  });

  const stopped = (server: string) =>
    fail(server, "The agent session has ended. Send a message, then sign in again.");

  const resolve = Effect.fn("McpSignIn.resolve")(function* (input: ProviderMcpSignInStartInput) {
    const projection = yield* threadManagement.getLiveThreadRecords(input.threadId, [
      "providerThreads",
    ]);
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === input.providerThreadId,
    );
    if (providerThread?.providerSessionId == null) return yield* stopped(input.server);
    const runtime = Option.getOrUndefined(
      yield* providerSessions.get(providerThread.providerSessionId),
    );
    if (runtime === undefined) return yield* stopped(input.server);
    if (runtime.mcpSignIn === undefined) {
      return yield* fail(input.server, "This agent can't sign MCP servers in from Onicode.");
    }
    return { providerThread, mcpSignIn: runtime.mcpSignIn };
  });

  /** Adapter and lookup failures can echo URLs or tokens, so callers see only a generic line. */
  const toSignInError = (input: ProviderMcpSignInStartInput, detail: string) => (cause: unknown) =>
    isSignInError(cause)
      ? Effect.fail(cause)
      : Predicate.isTagged(cause, "ProviderAdapterSessionStoppedError")
        ? Effect.fail(stopped(input.server))
        : Effect.logWarning("mcp-sign-in.failed", {
            threadId: input.threadId,
            server: input.server,
            cause: Predicate.hasProperty(cause, "_tag") ? cause._tag : "unknown",
          }).pipe(Effect.andThen(Effect.fail(fail(input.server, detail))));

  const start = Effect.fn("McpSignIn.start")(
    function* (input: ProviderMcpSignInStartInput) {
      const key = ownerKey(input);
      owners.delete(key);
      const target = yield* onicodeTarget(input);
      if (target !== undefined) {
        // The agent never sees a server code mode reaches, so it can't sign that one in.
        const { authorizationUrl } = yield* target.oauth
          .start(target.server)
          .pipe(Effect.mapError((error) => fail(input.server, error.detail)));
        owners.set(key, { owner: "onicode" });
        return { authorizationUrl, signedInAt: null };
      }
      const { providerThread, mcpSignIn } = yield* resolve(input);
      owners.set(key, { owner: "agent" });
      const { authorizationUrl } = yield* mcpSignIn.start({
        providerThread,
        server: input.server,
      });
      if (authorizationUrl === null) {
        yield* signedIn(input.server, {
          ...input,
          owner: "agent",
          instanceId: providerThread.providerInstanceId,
        });
      }
      return {
        authorizationUrl,
        signedInAt: authorizationUrl === null ? DateTime.formatIso(yield* DateTime.now) : null,
      };
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch(toSignInError(input, `Couldn't start the sign-in to ${input.server}.`)),
      ),
  );

  const complete = Effect.fn("McpSignIn.complete")(
    function* (input: ProviderMcpSignInCompleteInput) {
      const key = ownerKey(input);
      const attempt = owners.get(key);
      const forget = () => {
        if (owners.get(key) === attempt) owners.delete(key);
      };
      if (attempt?.owner === "onicode") {
        // The thread's scripts must still reach the server.
        const target = yield* onicodeTarget(input);
        if (target === undefined) {
          forget();
          return yield* fail(input.server, `Start the sign-in to ${input.server} again.`);
        }
        yield* target.oauth
          .complete(target.server, input.callbackUrl)
          .pipe(Effect.mapError((error) => fail(input.server, error.detail)));
        forget();
        yield* signedIn(input.server, { ...input, owner: "onicode" });
        // Code mode reads a fresh token for every request, so its agent session stays as it is.
        yield* codeModeServerChanged(input.server);
        return { signedInAt: DateTime.formatIso(yield* DateTime.now) };
      }
      const { providerThread, mcpSignIn } = yield* resolve(input);
      yield* mcpSignIn.complete({
        providerThread,
        server: input.server,
        callbackUrl: input.callbackUrl,
      });
      yield* signedIn(input.server, {
        ...input,
        owner: "agent",
        instanceId: providerThread.providerInstanceId,
      });
      return { signedInAt: DateTime.formatIso(yield* DateTime.now) };
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch(toSignInError(input, `Couldn't finish the sign-in to ${input.server}.`)),
      ),
  );

  /**
   * The environment's own servers, or one project's own, from current settings with secrets
   * materialized. A project's switch on an inherited server is not a server of its own.
   */
  const configuredServers = Effect.fn("McpSignIn.configuredServers")(function* (
    projectId: ProjectId | undefined,
  ) {
    const none = {
      enabled: false,
      servers: [] as const,
      switchedOn: new Set<string>(),
      usedThroughCodeMode: new Set<string>(),
      summaries: new Map<string, string>(),
    };
    if (Option.isNone(settings)) return none;
    // A failed read is reported: an empty list would look like no servers at all.
    // Plugins' servers sign in like the user's own.
    const current = withPluginServers(
      yield* settings.value.getSettings,
      yield* readPluginSessionTools,
    );
    // Every configured server, switched off ones included, so a sign-in they hold can go.
    const switchedOn = new Set(
      resolveAgentTools(current, projectId ?? null).servers.map((server) => server.name),
    );
    const own =
      projectId === undefined
        ? current.mcpServers
        : (current.projectSettingsOverrides[projectId]?.mcpServers ?? {});
    const saved = Object.entries(own)
      .flatMap(([name, { transport }]) => (transport === undefined ? [] : [{ name, transport }]))
      .toSorted((left, right) => left.name.localeCompare(right.name));
    const { servers, leftOut } = yield* expansion(saved);
    // Summaries come from the saved config: an expanded one can hold a variable's secret value.
    const summaries = new Map(
      saved.map((server) => [server.name, mcpServerTransportSummary(server.transport)] as const),
    );
    // Code-mode sessions route the same servers: switched on and not left out. Without a thread,
    // no project or thread switch applies.
    const usedThroughCodeMode = new Set([...switchedOn].filter((name) => !leftOut.has(name)));
    return {
      // Onicode is the only MCP path: its grant serves every agent.
      enabled: true,
      servers,
      switchedOn,
      usedThroughCodeMode,
      summaries,
    };
  });
  const serversFor = ({ server, projectId }: McpGatewayServerInput) =>
    configuredServers(projectId).pipe(
      Effect.mapError(() => fail(server, "Couldn't read this environment's settings.")),
    );
  const notConfigured = ({ server, projectId }: McpGatewayServerInput) =>
    fail(
      server,
      projectId === undefined
        ? `${server} isn't one of this environment's servers.`
        : `${server} isn't one of this project's servers.`,
    );

  const unavailableReason = (switchedOn: ReadonlySet<string>, server: ResolvedMcpServer) =>
    server.transport.type !== "http"
      ? ("runs-locally" as const)
      : !switchedOn.has(server.name)
        ? ("turned-off" as const)
        : parseCredentialDestination(server.transport.url) === undefined
          ? ("insecure-address" as const)
          : undefined;

  /**
   * Signed in, the server is asked for the icon it advertises, as an agent's request would. The
   * token is fetched outside the icon lookup's time limit, so a refresh isn't cut off.
   */
  const iconOf = Effect.fn("McpSignIn.iconOf")(function* (
    server: ResolvedMcpServer,
    holds: boolean,
  ) {
    if (Option.isNone(icons) || server.transport.type !== "http") return undefined;
    const signedIn = holds && Option.isSome(oauth);
    // Warm cache hits skip OAuth token reads/refreshes altogether.
    const cached = yield* icons.value.peekCached(server.transport.url, signedIn, server.name);
    if (Option.isSome(cached)) return cached.value;
    // A refresh it starts must finish and save, or a rotated token could be lost.
    const token = signedIn
      ? yield* oauth.value.accessToken(server).pipe(Effect.uninterruptible)
      : undefined;
    return yield* icons.value.iconFor(
      server.transport.url,
      token === undefined
        ? undefined
        : {
            ...mcpServerVariableRecord(server.transport.headers),
            authorization: `Bearer ${token}`,
          },
      server.name,
    );
  });

  const serverIcons = Effect.gen(function* () {
    const { servers } = yield* configuredServers(undefined);
    const found = yield* Effect.forEach(
      servers,
      (server) =>
        Effect.gen(function* () {
          const holds =
            Option.isSome(oauth) &&
            server.transport.type === "http" &&
            (yield* oauth.value.holdsToken(server));
          const icon = yield* iconOf(server, holds);
          return icon === undefined ? [] : [[server.name, icon] as const];
        }),
      { concurrency: 4 },
    );
    return { icons: Object.fromEntries(found.flat()) };
  }).pipe(Effect.withSpan("McpSignIn.serverIcons"));

  const gatewayServers = Effect.fn("McpSignIn.gatewayServers")(function* ({
    projectId,
  }: McpGatewayServersInput) {
    const { enabled, servers, switchedOn, usedThroughCodeMode, summaries } =
      yield* configuredServers(projectId);
    const listed = yield* Effect.forEach(
      servers,
      (server) =>
        Effect.gen(function* () {
          const unavailable = unavailableReason(switchedOn, server);
          // A grant Onicode holds is a sign-in, through any outage, and it must stay possible to sign
          // out of. Only without one is the server asked: a status check may refresh a held
          // grant, and a timeout cutting that short could lose a rotated token.
          const holds =
            Option.isSome(oauth) &&
            server.transport.type === "http" &&
            (yield* oauth.value.holdsToken(server));
          const signIn = holds
            ? ("signedIn" as const)
            : Option.isNone(oauth) ||
                unavailable === "runs-locally" ||
                unavailable === "insecure-address"
              ? undefined
              : yield* oauth.value.status(server).pipe(
                  Effect.timeoutOption(GATEWAY_STATUS_WAIT),
                  // Too slow to answer reads the same as no answer.
                  Effect.map(Option.getOrElse(() => "unreachable" as const)),
                );
          const icon = yield* iconOf(server, holds);
          // The icon's token refresh can find the grant revoked and drop it.
          const stillHolds =
            holds && Option.isSome(oauth) ? yield* oauth.value.holdsToken(server) : holds;
          return {
            name: server.name,
            summary: summaries.get(server.name) ?? "",
            ...(icon === undefined ? {} : { icon }),
            ...(unavailable === undefined ? {} : { unavailable }),
            ...(usedThroughCodeMode.has(server.name) ? { usedThroughCodeMode: true as const } : {}),
            signIn:
              signIn === "signedIn" && stillHolds
                ? ("signed-in" as const)
                : signIn === "signedIn"
                  ? ("signed-out" as const)
                  : signIn === "signedOut"
                    ? ("signed-out" as const)
                    : signIn === "unreachable"
                      ? ("unreachable" as const)
                      : ("no-sign-in" as const),
          };
        }),
      { concurrency: 4 },
    );
    return { enabled, servers: listed, ...(projectId === undefined ? {} : { projectId }) };
  });

  /** A server Onicode may sign in to for code mode right now. */
  const gatewayServer = Effect.fn("McpSignIn.gatewayServer")(function* (
    input: McpGatewayServerInput,
  ) {
    const name = input.server;
    const { servers, switchedOn } = yield* serversFor(input);
    const server = servers.find((candidate) => candidate.name === name);
    if (server === undefined) return yield* notConfigured(input);
    const unavailable = unavailableReason(switchedOn, server);
    if (unavailable !== undefined || Option.isNone(oauth)) {
      return yield* fail(name, `Onicode can't sign ${name} in.`);
    }
    return { server, oauth: oauth.value };
  });

  const gatewaySignInStart = Effect.fn("McpSignIn.gatewaySignInStart")(function* (
    input: McpGatewayServerInput,
  ) {
    const { server, oauth: client } = yield* gatewayServer(input);
    const { authorizationUrl } = yield* client
      .start(server)
      .pipe(Effect.mapError((error) => fail(input.server, error.detail)));
    return { authorizationUrl };
  });

  const gatewaySignInComplete = Effect.fn("McpSignIn.gatewaySignInComplete")(function* (
    input: McpGatewaySignInCompleteInput,
  ) {
    const { server, oauth: client } = yield* gatewayServer(input);
    yield* client
      .complete(server, input.callbackUrl)
      .pipe(Effect.mapError((error) => fail(input.server, error.detail)));
    yield* signedIn(input.server, undefined, input.projectId);
    yield* codeModeServerChanged(input.server);
    return { signedInAt: DateTime.formatIso(yield* DateTime.now) };
  });

  /**
   * Whether a server of this name in another scope than the one being saved sits at this address
   * and can use Onicode's grant there: the environment's own when a project's is saved, and every
   * other project's own. Both sides are compared expanded: `${MCP_URL}` and the address it names
   * are one server.
   */
  const othersUse = Effect.fn("McpSignIn.othersUse")(function* (
    current: ServerSettingsValue,
    saving: ProjectId | undefined,
    name: string,
    transport: McpServerTransport,
  ) {
    if (transport.type !== "http") return false;
    const environment =
      saving === undefined || !Object.hasOwn(current.mcpServers, name)
        ? undefined
        : current.mcpServers[name]?.transport;
    const projects = Object.entries(current.projectSettingsOverrides).flatMap(
      ([projectId, overrides]) =>
        projectId === saving ||
        overrides.mcpServers === undefined ||
        !Object.hasOwn(overrides.mcpServers, name)
          ? []
          : [overrides.mcpServers[name]?.transport],
    );
    const others = [environment, ...projects].flatMap((own) =>
      own?.type === "http" ? [{ name, transport: own }] : [],
    );
    if (others.length === 0) return false;
    const [target, ...theirs] = yield* expanded([{ name, transport }, ...others]);
    const url = target?.transport.type === "http" ? target.transport.url : undefined;
    // Only one that can use the grant: the same client and registration mode, not just the address.
    for (const server of theirs) {
      if (server.transport.type !== "http" || server.transport.url !== url) continue;
      if (Option.isSome(oauth) && (yield* oauth.value.holdsToken(server))) return true;
    }
    return false;
  });

  // A switched-off server can still be signed out of: every sign-in needs a way out.
  const gatewaySignOut = Effect.fn("McpSignIn.gatewaySignOut")(function* (
    input: McpGatewaySignOutInput,
  ) {
    if (Option.isNone(settings) || Option.isNone(oauth)) {
      return yield* fail(input.server, "This environment's sign-ins aren't available.");
    }
    const raw = yield* settings.value.getSettings.pipe(
      Effect.mapError(() => fail(input.server, "Couldn't read this environment's settings.")),
    );
    const { server: name, removingFrom } = input;
    const projectId = removingFrom === undefined ? input.projectId : removingFrom;
    const current =
      removingFrom === undefined ? withPluginServers(raw, yield* readPluginSessionTools) : raw;
    const ownServers =
      projectId == null
        ? current.mcpServers
        : (current.projectSettingsOverrides[projectId]?.mcpServers ?? {});
    const transport = Object.hasOwn(ownServers, name) ? ownServers[name]?.transport : undefined;
    if (!transport) return yield* fail(name, `${name} isn't configured here.`);
    if (
      removingFrom !== undefined &&
      (yield* othersUse(current, removingFrom ?? undefined, name, transport))
    ) {
      return;
    }
    const [server] = yield* expanded([{ name, transport }]);
    if (!server) return yield* fail(name, `Couldn't resolve ${name}.`);
    yield* oauth.value
      .signOut(server)
      .pipe(Effect.mapError((error) => fail(input.server, error.detail)));
    // Open connections end, so each script's next call finds no sign-in and asks for one.
    yield* codeModeServerChanged(input.server);
  });

  /** Whether two HTTP configs share one OAuth client identity (ignoring `callbackPort`). */
  const sameOAuthClient = (left: McpServerTransport, right: McpServerTransport): boolean =>
    left.type === "http" &&
    right.type === "http" &&
    left.oauth?.clientId === right.oauth?.clientId &&
    left.oauth?.issuer === right.oauth?.issuer &&
    left.oauth?.tokenEndpoint === right.oauth?.tokenEndpoint;

  /** Whether two configs of a server reach the same address once `${NAME}` references expand. */
  const sameAddress = Effect.fn("McpSignIn.sameAddress")(function* (
    name: string,
    left: McpServerTransport,
    right: McpServerTransport,
  ) {
    if (left.type !== "http" || right.type !== "http") return false;
    if (left.url === right.url) return true;
    const [a, b] = yield* expanded([
      { name, transport: left },
      { name, transport: right },
    ]);
    return (
      a?.transport.type === "http" &&
      b?.transport.type === "http" &&
      a.transport.url === b.transport.url
    );
  });

  /**
   * The underlying failure, kept in diagnostics: the error agents get is a wire error, which
   * carries only its sanitized detail.
   */
  const signOutFailed = (
    server: string,
    stage: "before-save" | "after-save",
    cause: McpClientOAuth.McpClientOAuthError,
  ) => Effect.logWarning("mcp-sign-in.sign-out-failed", { server, stage, cause });

  /**
   * Before a server is saved at an address it doesn't have yet: a grant Onicode holds there is
   * left over, such as from a removal whose sign-out failed. It goes first, so a failure stops the
   * save rather than letting the server come back already signed in.
   */
  const beforeServerSaved = Effect.fn("McpSignIn.beforeServerSaved")(function* (
    change: ServerChange,
  ) {
    const { name, before, after } = change;
    if (Option.isNone(oauth) || after?.type !== "http") return;
    if (
      before !== undefined &&
      (yield* sameAddress(name, before, after)) &&
      sameOAuthClient(before, after)
    ) {
      return;
    }
    // Another scope's server there shares the grant, which is then in use, not left over.
    if (yield* othersUse(change.current, change.saving, name, after)) return;
    const [added] = yield* expanded([{ name, transport: after }]);
    if (added === undefined || !(yield* oauth.value.holdsToken(added))) return;
    yield* oauth.value.signOut(added).pipe(
      Effect.tapError((error) => signOutFailed(name, "before-save", error)),
      Effect.mapError((error) =>
        fail(name, `Couldn't clear an old sign-in for this address: ${error.detail}`),
      ),
    );
  });

  const serverSaved = Effect.fn("McpSignIn.serverSaved")(function* (
    change: ServerChange & { readonly threadId: ThreadId | undefined },
  ) {
    if (Option.isNone(oauth)) return;
    const { name, before, after, threadId } = change;
    if (
      before?.type === "http" &&
      (after === undefined ||
        !(yield* sameAddress(name, before, after)) ||
        !sameOAuthClient(before, after))
    ) {
      const [previous] = yield* expanded([{ name, transport: before }]);
      // Another scope's server at the old address still uses the grant.
      if (
        previous !== undefined &&
        !(yield* othersUse(change.current, change.saving, name, before))
      ) {
        yield* oauth.value.signOut(previous).pipe(
          Effect.tapError((error) => signOutFailed(name, "after-save", error)),
          Effect.mapError((error) =>
            fail(name, `Saved, but Onicode couldn't sign out of the old address: ${error.detail}`),
          ),
        );
      }
      yield* codeModeServerChanged(name);
    }
    if (threadId === undefined || after?.type !== "http" || Option.isNone(settings)) return;
    // The server this thread reaches under that name, a project's own one included: only the one
    // just saved is announced.
    const read = yield* Effect.all([
      settings.value.getSettings,
      projections.getThreadShell(threadId),
      readPluginSessionTools,
    ]).pipe(Effect.option);
    if (Option.isNone(read)) return;
    const [current, thread, plugins] = read.value;
    const candidate =
      thread === null
        ? undefined
        : resolveAgentTools(current, thread.projectId, thread.toolOverrides, plugins).servers.find(
            (server) => server.name === name,
          );
    if (candidate?.transport.type !== "http" || candidate.transport.url !== after.url) return;
    const [server] = yield* expanded([candidate]);
    if (
      server?.transport.type !== "http" ||
      parseCredentialDestination(server.transport.url) === undefined ||
      (yield* oauth.value.holdsToken(server))
    ) {
      return;
    }
    const status = yield* oauth.value
      .status(server)
      .pipe(Effect.timeoutOption(GATEWAY_STATUS_WAIT), Effect.map(Option.getOrUndefined));
    if (status === "signedOut") yield* notices.announce(threadId, name, true);
  });

  const saveServer = Effect.fn("McpSignIn.saveServer")(function* (input: McpServerSave) {
    if (Option.isNone(settings)) {
      return yield* fail(input.name, "This environment's settings aren't available.");
    }
    const service = settings.value;
    const current = yield* service.getSettings;
    const own =
      input.projectId === undefined
        ? current.mcpServers
        : (current.projectSettingsOverrides[input.projectId]?.mcpServers ?? {});
    const change: ServerChange = {
      current,
      saving: input.projectId,
      name: input.name,
      before: Object.hasOwn(own, input.name) ? own[input.name]?.transport : undefined,
      after: input.config?.transport,
    };
    yield* beforeServerSaved(change);
    // Once the save commits, its cleanup must run: cancelled in between, an old address's grant
    // would outlive the server it belonged to.
    return yield* Effect.gen(function* () {
      const saved = yield* input.projectId === undefined
        ? service.updateSettings({ mcpServers: { [input.name]: input.config } })
        : service.updateProjectMcpServer(input.projectId, input.name, input.config);
      yield* serverSaved({ ...change, threadId: input.threadId });
      return saved;
    }).pipe(Effect.uninterruptible);
  });

  return McpSignIn.of({
    start,
    complete,
    gatewayServers,
    serverIcons,
    gatewaySignInStart,
    gatewaySignInComplete,
    gatewaySignOut,
    saveServer,
  });
});

export const layer = Layer.effect(McpSignIn, make);
