// `test` for desktop scenarios: e2e's web test, driving the dev desktop window, plus `onicode`,
// which seeds state and opens the app. `oni-mobile.ts` is the same for the iOS app.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { test as base } from "@e2e-dev/web";
import { CommandId, ProjectId, RunId, ThreadId } from "@onicode/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@onicode/contracts/environment";
import { EnvironmentHttpApi } from "@onicode/contracts/environmentHttp";
import type { OrchestrationV2RunStatus } from "@onicode/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendResult,
} from "@onicode/contracts/orchestratorMcp";
import type { ProjectMutation } from "@onicode/contracts/project";
import { WsRpcGroup } from "@onicode/contracts/rpc";
import type { ClientSettings } from "@onicode/contracts/settings";
import * as HostProcess from "@onicode/shared/HostProcess";
import { discardResponseBody, responsePayloads } from "@onicode/shared/mcpResponsePayloads";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import { APP_DIR, ONICODE_HOME, readDesktopStack } from "../e2e.config.ts";
import {
  evaluateInMain,
  setWindowContentSizeScript,
  wrapBrowserViewportSync,
} from "./desktop-main.ts";
import { run, ScenarioError } from "./shell.ts";

export interface OniState {
  /** Creates a git repository holding `files` and adds it as a project. Returns its path. */
  readonly project: (
    title: string,
    files?: Readonly<Record<string, string | Uint8Array>>,
  ) => Promise<string>;
  /**
   * Starts a thread in a project and plays one replayed turn per message before returning.
   * `model` is a dev replay recording: showcase, todo-list, approval, question, multi-turn,
   * command-output.
   */
  readonly thread: (input: {
    readonly project: string;
    readonly title: string;
    readonly messages: ReadonlyArray<string>;
    readonly model?: string;
  }) => Promise<OniThread>;
}

export interface OniThread {
  readonly threadId: string;
}

export interface Onicode extends OniState {
  /** Registers a project created through the UI for deletion during fixture teardown. */
  readonly trackProject: (id: string) => void;
  /**
   * Opens the app at a path or on a thread `onicode.thread` returned. Opening the thread
   * by its link is the reliable way to reach it: a sidebar row covers its own title text.
   */
  readonly open: (target?: string | OniThread, settings?: Partial<ClientSettings>) => Promise<void>;
}

/** e2e's fixtures are promise functions; this is the one place an Effect becomes a promise. */
export const runPromise = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));

const TERMINAL_RUN_STATUSES = new Set<OrchestrationV2RunStatus>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

const MCP_PROTOCOL_VERSION = "2025-06-18";

/** The HTTP client scenario API calls use. */
export const ScenarioHttpClientLayer = FetchHttpClient.layer;

const decodeLaunchedCli = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ threadId: Schema.String })),
);

const decodeAgentToken = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ token: Schema.String })),
);

const decodeRuntimeState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ origin: Schema.String, startedAt: Schema.String })),
);

const decodeDiskRuntimeMode = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ defaultRuntimeMode: Schema.optional(Schema.String) })),
);

const McpToolResult = Schema.Struct({
  isError: Schema.optional(Schema.Boolean),
  structuredContent: Schema.optional(Schema.Unknown),
  content: Schema.optional(
    Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) })),
  ),
});
const decodeMcpToolResult = Schema.decodeUnknownEffect(McpToolResult);
const decodeMcpFailureText = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestratorMcpFailure),
);

const ThreadLaunchResult = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  runId: Schema.NullOr(RunId),
});

interface McpClient {
  readonly call: <S extends Schema.Decoder<unknown>>(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    schema: S,
  ) => Effect.Effect<S["Type"], ScenarioError>;
}

type ServerApi = {
  readonly client: HttpApiClient.ForApi<typeof EnvironmentHttpApi>;
  readonly headers: { readonly authorization: string };
  readonly origin: string;
  readonly token: string;
  readonly mcp: McpClient | undefined;
};

/** One persistent HTTP MCP session for `origin`, avoiding per-turn `bin.ts` subprocess boots. */
const makeMcpClient = Effect.fn("scenario.makeMcpClient")(function* (
  origin: string,
  authorization: string,
) {
  const endpoint = `${origin}/mcp`;
  let sessionId: string | null = null;
  let protocolVersion: string | null = null;
  let nextId = 0;

  const requestHeaders = () => ({
    accept: "application/json, text/event-stream",
    authorization,
    ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
    ...(protocolVersion === null ? {} : { "mcp-protocol-version": protocolVersion }),
  });

  const post = Effect.fn("scenario.mcp.post")(function* (message: unknown) {
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- loopback MCP endpoint for scenario seeding
        fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", ...requestHeaders() },
          // oxlint-disable-next-line effecttsgo/global-json-in-effect -- JSON-RPC wire payload
          body: JSON.stringify(message),
          signal,
        }),
      catch: (cause) => new ScenarioError({ message: `MCP request failed: ${cause}` }),
    });
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    if (!response.ok) {
      yield* discardResponseBody(response);
      return yield* new ScenarioError({ message: `MCP HTTP ${response.status}` });
    }
    const payloads: Array<unknown> = [];
    yield* Stream.runForEach(
      responsePayloads(
        response,
        (cause) => new ScenarioError({ message: `MCP response failed: ${cause}` }),
      ),
      (payload) =>
        Effect.sync(() => {
          const record =
            typeof payload === "object" && payload !== null
              ? (payload as { readonly result?: { readonly protocolVersion?: unknown } })
              : null;
          if (typeof record?.result?.protocolVersion === "string") {
            protocolVersion = record.result.protocolVersion;
          }
          payloads.push(payload);
        }),
    );
    return payloads;
  });

  const rpc = Effect.fn("scenario.mcp.rpc")(function* (method: string, params: unknown) {
    const id = `scenario-${nextId++}`;
    const responses = yield* post({ jsonrpc: "2.0", id, method, params });
    const envelope = responses.find(
      (
        entry,
      ): entry is { readonly id: string; readonly result?: unknown; readonly error?: unknown } =>
        typeof entry === "object" &&
        entry !== null &&
        (entry as { readonly id?: unknown }).id === id,
    );
    if (envelope === undefined || envelope.error !== undefined) {
      const detail =
        typeof envelope?.error === "object" &&
        envelope.error !== null &&
        typeof (envelope.error as { readonly message?: unknown }).message === "string"
          ? (envelope.error as { readonly message: string }).message
          : "MCP call failed";
      return yield* new ScenarioError({ message: detail });
    }
    return envelope.result;
  });

  const initialize = Effect.gen(function* () {
    sessionId = null;
    protocolVersion = null;
    yield* rpc("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "oni-scenario", version: "0.0.0" },
    });
    yield* post({ jsonrpc: "2.0", method: "notifications/initialized" });
  });

  yield* initialize;

  const invokeTool = Effect.fn("scenario.mcp.call")(function* <S extends Schema.Decoder<unknown>>(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    schema: S,
  ): Effect.fn.Return<S["Type"], ScenarioError> {
    const raw = yield* rpc("tools/call", { name: tool, arguments: args }).pipe(
      Effect.catchIf(
        (error) => error.message === "MCP HTTP 404",
        () => initialize.pipe(Effect.andThen(rpc("tools/call", { name: tool, arguments: args }))),
      ),
    );
    const result = yield* decodeMcpToolResult(raw).pipe(
      Effect.mapError(
        (cause) => new ScenarioError({ message: `Unexpected ${tool} result: ${cause}` }),
      ),
    );
    if (result.isError === true) {
      const text = result.content?.find((part) => part.text !== undefined)?.text ?? "";
      const detail = Option.match(decodeMcpFailureText(text), {
        onNone: () => text || `${tool} failed.`,
        onSome: (failure) => failure.message,
      });
      return yield* new ScenarioError({ message: detail });
    }
    return yield* Schema.decodeUnknownEffect(schema)(result.structuredContent).pipe(
      Effect.mapError(
        (cause) => new ScenarioError({ message: `Invalid ${tool} payload: ${cause}` }),
      ),
    );
  });

  return { call: invokeTool } satisfies McpClient;
});

/** Opens a scoped typed RPC client for `origin` using an already-issued Bearer token. */
const connectRpc = Effect.fn("scenario.connectRpc")(function* (origin: string, token: string) {
  const { ticket } = yield* HttpClient.execute(
    HttpClientRequest.post(`${origin}/api/auth/websocket-ticket/rpc`).pipe(
      HttpClientRequest.bearerToken(token),
    ),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
    Effect.provide(ScenarioHttpClientLayer),
  );
  // Built into the caller's scope: `Effect.provide` would close the socket once `make` returns.
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(
        Socket.layerWebSocket(
          `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
        ),
      ),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(NodeWS.layerWebSocketConstructor),
    ),
  );
  return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
});

/**
 * One API client per running server, signed in once. Each CLI call starts a process that takes
 * about 0.7 s before it does anything, so per-test state goes through the server's HTTP API. A
 * server started again on the same home, as the second server is for each test, gets a new one.
 */
const serverApis = new Map<string, Promise<ServerApi>>();

const uuid = SecureRandom.SecureRandom.pipe(
  Effect.flatMap((random) => random.uuidV4()),
  Effect.provide(NodeCrypto.layer),
);

/** State for the server on `home`, made through the app's own CLI and API: real events, not inserted rows. */
export function makeState(home: string, env: NodeJS.ProcessEnv = {}) {
  const cli = Effect.fn("scenario.cli")(function* (
    args: ReadonlyArray<string>,
    allowExit: ReadonlyArray<number> = [0],
  ) {
    const hostEnvironment = yield* HostProcess.Environment;
    return yield* run(
      yield* HostProcess.ExecutablePath,
      ["apps/server/src/bin.ts", ...args, "--base-dir", home],
      {
        cwd: APP_DIR,
        env: { PATH: hostEnvironment.PATH, HOME: hostEnvironment.HOME, ...env },
        allowExit,
      },
    );
  });

  // The server writes its origin beside its database once it listens. It also prints its pairing
  // token, which can come first, so a missing file is read again.
  const runtimeState = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* decodeRuntimeState(
      yield* fs.readFileString(path.join(home, "userdata", "server-runtime.json")),
    );
  }).pipe(
    Effect.retry({
      schedule: Schedule.spaced("50 millis"),
      times: 100,
      while: (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
    }),
  );
  // A server that is starting, or starting again, refuses requests with 503 until it serves.
  const serving = Effect.gen(function* () {
    const { origin } = yield* runtimeState;
    yield* HttpClient.get(`${origin}/.well-known/onicode/environment`).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
    );
  }).pipe(
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 120 }),
    Effect.mapError((cause) => new ScenarioError({ message: `The server never served: ${cause}` })),
    Effect.provide(FetchHttpClient.layer),
  );
  const connect = Effect.fn("scenario.connect")(function* (origin: string) {
    const issued = yield* cli(["auth", "session", "issue", "--token-only", "--label", "scenario"]);
    const token = issued.stdout.trim();
    const client = yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl: origin });
    // Older commits under `scenarios:prove` may predate `auth agent token`; fall back to CLI seeding there.
    const mcp = yield* cli([
      "auth",
      "agent",
      "token",
      "--label",
      "scenario",
      "--access",
      "full-access",
      "--json",
    ]).pipe(
      Effect.flatMap((output) => decodeAgentToken(output.stdout)),
      Effect.flatMap(({ token: mcpToken }) => makeMcpClient(origin, `Bearer ${mcpToken}`)),
      Effect.orElseSucceed((): McpClient | undefined => undefined),
    );
    return { client, headers: { authorization: `Bearer ${token}` }, origin, token, mcp };
  }, Effect.provide(ScenarioHttpClientLayer));
  const api = Effect.gen(function* () {
    const { origin, startedAt } = yield* runtimeState;
    const key = `${home}\n${origin}\n${startedAt}`;
    return yield* Effect.tryPromise({
      try: () => {
        const known = serverApis.get(key);
        if (known !== undefined) return known;
        const connecting = runPromise(connect(origin));
        serverApis.set(key, connecting);
        // A failed sign-in is not kept: the next test tries again.
        connecting.catch(() => serverApis.delete(key));
        return connecting;
      },
      catch: (cause) => new ScenarioError({ message: `Could not reach the server API: ${cause}` }),
    });
  });
  const mutate = Effect.fn("scenario.mutate")(function* (mutation: ProjectMutation) {
    const { client, headers } = yield* api;
    return yield* client.projects
      .mutate({ headers, payload: mutation })
      .pipe(
        Effect.mapError((cause) => new ScenarioError({ message: `${mutation.type}: ${cause}` })),
      );
  });
  const projects: Array<ProjectId> = [];
  const projectIdsByRoot = new Map<string, ProjectId>();

  const project = Effect.fn("scenario.project")(function* (
    title: string,
    files: Readonly<Record<string, string | Uint8Array>>,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Its own folder per test: the server and this home outlive one test.
    yield* fs.makeDirectory(path.join(home, "workspaces"), { recursive: true });
    const parent = yield* fs.makeTempDirectory({
      directory: path.join(home, "workspaces"),
      prefix: "w-",
    });
    const workspace = path.join(parent, title);
    for (const [file, content] of Object.entries({ "README.md": "", ...files })) {
      yield* fs.makeDirectory(path.dirname(path.join(workspace, file)), { recursive: true });
      yield* typeof content === "string"
        ? fs.writeFileString(path.join(workspace, file), content)
        : fs.writeFile(path.join(workspace, file), content);
    }
    const git = (args: ReadonlyArray<string>) => run("git", args, { cwd: workspace });
    const author = ["-c", "user.name=Scenario", "-c", "user.email=scenario@example.invalid"];
    yield* git(["init", "--quiet", "--initial-branch=main"]);
    // The developer's global config may sign commits with a key that prompts.
    yield* git(["config", "commit.gpgsign", "false"]);
    yield* git(["add", "--all"]);
    yield* git([...author, "commit", "--quiet", "--message", "Initial commit"]);
    const created = yield* mutate({
      type: "project.create",
      commandId: CommandId.make(yield* uuid),
      projectId: ProjectId.make(yield* uuid),
      title,
      workspaceRoot: workspace,
    });
    projects.push(created.id);
    projectIdsByRoot.set(workspace, created.id);
    return workspace;
  });

  const resolveProjectId = Effect.fn("scenario.resolveProjectId")(function* (identifier: string) {
    const known = projectIdsByRoot.get(identifier);
    if (known !== undefined) return known;
    const { client, headers } = yield* api;
    const { projects: live } = yield* client.projects
      .snapshot({ headers })
      .pipe(Effect.mapError((cause) => new ScenarioError({ message: `projects: ${cause}` })));
    const active = live.filter((entry) => entry.deletedAt === null);
    const exact = active.find(
      (entry) => entry.id === identifier || entry.workspaceRoot === identifier,
    );
    if (exact !== undefined) return exact.id;
    const containing = active
      .filter((entry) => identifier.startsWith(`${entry.workspaceRoot}/`))
      .toSorted((left, right) => right.workspaceRoot.length - left.workspaceRoot.length)[0];
    if (containing !== undefined) return containing.id;
    return yield* new ScenarioError({
      message: `No Onicode project matches '${identifier}'.`,
    });
  });

  const waitForRun = Effect.fn("scenario.waitForRun")(function* (
    rpc: RpcClient.FromGroup<typeof WsRpcGroup, RpcClientError.RpcClientError>,
    threadId: ThreadId,
    runId: RunId,
  ) {
    type WaitOutcome =
      | { readonly kind: "ended"; readonly status: OrchestrationV2RunStatus }
      | { readonly kind: "needs_input" };

    const outcome = yield* rpc["orchestration.subscribeThread"]({ threadId }).pipe(
      Stream.map((item): WaitOutcome | undefined => {
        if (item.kind === "snapshot") {
          const run = item.projection.runs.find((candidate) => candidate.id === runId);
          if (run !== undefined && TERMINAL_RUN_STATUSES.has(run.status)) {
            return { kind: "ended", status: run.status };
          }
          if (item.projection.runtimeRequests.some((request) => request.status === "pending")) {
            return { kind: "needs_input" };
          }
          return undefined;
        }
        if (item.kind !== "event") return undefined;
        const event = item.event;
        if (
          (event.type === "run.created" || event.type === "run.updated") &&
          event.payload.id === runId &&
          TERMINAL_RUN_STATUSES.has(event.payload.status)
        ) {
          return { kind: "ended", status: event.payload.status };
        }
        if (event.type === "runtime-request.updated" && event.payload.status === "pending") {
          return { kind: "needs_input" };
        }
        return undefined;
      }),
      Stream.filter((value): value is WaitOutcome => value !== undefined),
      Stream.runHead,
      Effect.mapError((cause) => new ScenarioError({ message: `subscribeThread: ${cause}` })),
    );

    if (Option.isNone(outcome)) {
      return yield* new ScenarioError({
        message: `Thread ${threadId} stream closed before run settled.`,
      });
    }
    if (outcome.value.kind === "ended" && outcome.value.status !== "completed") {
      return yield* new ScenarioError({
        message: `Thread ${threadId} stopped with status ${outcome.value.status}.`,
      });
    }
  });

  const thread = Effect.fn("scenario.thread")(function* (input: {
    readonly project: string;
    readonly title: string;
    readonly messages: ReadonlyArray<string>;
    readonly model?: string;
  }) {
    const [first = "Start", ...rest] = input.messages;
    const model = input.model ?? "multi-turn";
    // Seeding goes through a cached HTTP MCP session (`oni_thread_launch` / `oni_thread_send`)
    // for exact CLI parity (`createdBy: "agent"`, model validation, runtime mode) plus WS
    // `subscribeThread` for instant run/approval settlement without per-turn CLI spawns.
    yield* serving;
    const { origin, token, mcp } = yield* api;
    if (mcp === undefined) {
      const turn = (args: ReadonlyArray<string>) =>
        cli(["thread", ...args, "--wait", "--json"], [0, 2]);
      const replay = ["--provider", "devReplay", "--model", model];
      // A server that just started lists only a placeholder model until its first agent probe ends.
      const started = yield* turn([
        "start",
        input.project,
        first,
        "--title",
        input.title,
        ...replay,
      ]).pipe(
        Effect.retry({
          schedule: Schedule.spaced("500 millis"),
          times: 40,
          while: (error) =>
            error._tag === "ScenarioError" &&
            error.message.includes(`Model ${model} is not advertised by provider devReplay.`) &&
            model !== "default",
        }),
      );
      const { threadId } = yield* decodeLaunchedCli(started.stdout);
      for (const message of rest) yield* turn(["send", threadId, message]);
      return { threadId } satisfies OniThread;
    }
    const projectId = yield* resolveProjectId(input.project);
    const threadId = yield* Effect.scoped(
      Effect.gen(function* () {
        const rpc = yield* connectRpc(origin, token).pipe(
          Effect.mapError((cause) => new ScenarioError({ message: `rpc connect: ${cause}` })),
        );
        // Scenarios sometimes write `defaultRuntimeMode` directly to `userdata/settings.json`
        // right before calling `onicode.thread()`. Wait for the server's file watcher to apply it
        // (and for `devReplay` discovery when probing `model: "default"` on a cold server).
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const diskRuntimeMode = yield* fs
          .readFileString(path.join(home, "userdata", "settings.json"))
          .pipe(
            Effect.map((raw) =>
              Option.flatMap(decodeDiskRuntimeMode(raw), (parsed) =>
                Option.fromNullishOr(parsed.defaultRuntimeMode),
              ),
            ),
            Effect.orElseSucceed((): Option.Option<string> => Option.none()),
          );
        if (Option.isSome(diskRuntimeMode) || model === "default") {
          const config = yield* rpc["server.getConfig"]({}).pipe(
            Effect.mapError(
              (cause) => new ScenarioError({ message: `server.getConfig: ${cause}` }),
            ),
          );
          const expectedMode = Option.getOrUndefined(diskRuntimeMode);
          const needsModeSync =
            expectedMode !== undefined && config.settings.defaultRuntimeMode !== expectedMode;
          const devReplay = config.providers.find(
            (provider) => provider.instanceId === "devReplay",
          );
          const needsModelSync =
            model === "default" && devReplay !== undefined && devReplay.models.length === 0;
          if (needsModeSync || needsModelSync) {
            let modeReady = !needsModeSync;
            let modelsReady = !needsModelSync;
            yield* rpc.subscribeServerConfig({ omitKeybindings: true }).pipe(
              Stream.filter((event) => {
                if (event.type === "snapshot") {
                  if (
                    expectedMode !== undefined &&
                    event.config.settings.defaultRuntimeMode === expectedMode
                  ) {
                    modeReady = true;
                  }
                  const snapshotReplay = event.config.providers.find(
                    (provider) => provider.instanceId === "devReplay",
                  );
                  if (snapshotReplay !== undefined && snapshotReplay.models.length > 0) {
                    modelsReady = true;
                  }
                } else if (event.type === "settingsUpdated") {
                  if (
                    expectedMode !== undefined &&
                    event.payload.settings.defaultRuntimeMode === expectedMode
                  ) {
                    modeReady = true;
                  }
                } else if (event.type === "providerStatuses") {
                  const updatedReplay = event.payload.providers.find(
                    (provider) => provider.instanceId === "devReplay",
                  );
                  if (updatedReplay !== undefined && updatedReplay.models.length > 0) {
                    modelsReady = true;
                  }
                } else if (event.type === "providerStatusDeltas") {
                  const entry = event.payload.providers.find(
                    (provider) => provider.instanceId === "devReplay",
                  );
                  if (
                    entry !== undefined &&
                    "models" in entry &&
                    entry.models !== undefined &&
                    entry.models.length > 0
                  ) {
                    modelsReady = true;
                  }
                }
                return modeReady && modelsReady;
              }),
              Stream.runHead,
              Effect.timeoutOption("5 seconds"),
              Effect.mapError(
                (cause) => new ScenarioError({ message: `subscribeServerConfig: ${cause}` }),
              ),
            );
          }
        }
        const launched = yield* mcp.call(
          "oni_thread_launch",
          {
            projectId,
            title: input.title.trim() || "Start",
            message: first,
            modelSelection: { instanceId: "devReplay", model },
          },
          ThreadLaunchResult,
        );
        if (launched.runId !== null) {
          yield* waitForRun(rpc, launched.threadId, launched.runId);
        }
        for (const message of rest) {
          const sent = yield* mcp.call(
            "oni_thread_send",
            { threadId: launched.threadId, message, mode: "queue" },
            OrchestratorMcpThreadSendResult,
          );
          yield* waitForRun(rpc, launched.threadId, sent.runId);
        }
        return launched.threadId;
      }),
    );
    return { threadId } satisfies OniThread;
  });

  return {
    cli,
    trackProject: (id: string) => {
      projects.push(ProjectId.make(id));
    },
    state: {
      project: (title, files = {}) => runPromise(project(title, files)),
      thread: (input) => runPromise(thread(input)),
    } satisfies OniState,
    // The server outlives the test, so the next one must not see this one's projects, including
    // those it added through the app from inside its workspaces.
    cleanup: Effect.gen(function* () {
      if (projects.length === 0) return;
      const { client, headers } = yield* api;
      const { projects: live } = yield* client.projects
        .snapshot({ headers })
        .pipe(Effect.mapError((cause) => new ScenarioError({ message: `projects: ${cause}` })));
      const path = yield* Path.Path;
      // Folders it added live under workspaces; projects it created live under projects.
      const roots = ["workspaces", "projects"].map((root) => `${path.join(home, root)}/`);
      const added = live.flatMap((project) =>
        project.deletedAt === null && roots.some((root) => project.workspaceRoot.startsWith(root))
          ? [project.id]
          : [],
      );
      yield* Effect.forEach(
        new Set([...projects, ...added]),
        (projectId) =>
          Effect.flatMap(uuid, (commandId) =>
            mutate({
              type: "project.delete",
              commandId: CommandId.make(commandId),
              projectId,
              force: true,
            }),
          ),
        { discard: true },
      );
    }),
  };
}

/** The id every thread link starts with, asked of the server the app talks to. */
export const environmentId = (baseUrl: string) =>
  HttpClient.get(`${baseUrl}/.well-known/onicode/environment`).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(
      HttpClientResponse.schemaBodyJson(Schema.Struct({ environmentId: Schema.String })),
    ),
    Effect.map((environment) => environment.environmentId),
    Effect.provide(FetchHttpClient.layer),
  );

/** The typed RPC client of the server on `home` at `origin`, signed in through its own CLI. */
// Annotated: Onicode's WsRpcGroup is too large for the inferred type to be emitted (TS7056).
export const rpcClient: (
  home: string,
  origin: string,
) => Effect.Effect<
  RpcClient.FromGroup<typeof WsRpcGroup, RpcClientError.RpcClientError>,
  HttpClientError.HttpClientError | ScenarioError | Schema.SchemaError,
  Scope.Scope | NodeServices.NodeServices
> = Effect.fn("scenario.rpcClient")(function* (home: string, origin: string) {
  const issued = yield* makeState(home).cli(["auth", "session", "issue", "--token-only"]);
  return yield* connectRpc(origin, issued.stdout.trim());
});

/** Cleared with the rest of the desktop shell's state before the next scenario. */
const writeClientSettings = Effect.fn("scenario.writeClientSettings")(function* (json: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(`${ONICODE_HOME}/userdata`, { recursive: true });
  yield* fs.writeFileString(`${ONICODE_HOME}/userdata/client-settings.json`, `${json}\n`);
});

export const test = base.extend<{ onicode: Onicode }>({
  browser: async ({ browser }, use) => {
    if (HostProcess.Platform.defaultValue() === "darwin") {
      await use(browser);
      return;
    }
    const stack = await runPromise(readDesktopStack.pipe(Effect.option));
    await use(
      Option.isSome(stack)
        ? wrapBrowserViewportSync(browser, (size) =>
            evaluateInMain<boolean>(stack.value.inspectPort, setWindowContentSizeScript(size)),
          )
        : browser,
    );
  },
  onicode: async ({ app, browser }, use) => {
    const { state, cleanup, trackProject } = makeState(ONICODE_HOME);
    await use({
      ...state,
      trackProject,
      // The desktop app is its own server's client, so there is no pairing page to sign in on.
      open: async (target = "/", settings) => {
        // The desktop app keeps client settings in a file, read again when the window reloads.
        if (settings !== undefined) await runPromise(writeClientSettings(JSON.stringify(settings)));
        if (typeof target === "string") await app.open(target);
        else {
          const environment = await runPromise(environmentId(app.baseUrl ?? ""));
          await app.open(`/${environment}/${target.threadId}`);
        }
        // Shortcuts and native menus reach the app only once it mounts, and the reload through
        // Vite can outlast a default wait. Not an `expect`: a proof counts a failed assertion as
        // the bug. A narrow window collapses the sidebar to its toggle. Attributes, not names,
        // because a scenario may have switched the app's language.
        await browser
          .locator('[data-app-sidebar][role="navigation"], [data-sidebar="trigger"]')
          .first()
          .waitFor({ timeout: 60_000 });
      },
    });
    await runPromise(cleanup);
  },
});

/**
 * Test option for a desktop scenario: the iOS target skips it. The desktop target's platform is
 * "web", since e2e drives the window's renderer as a web page.
 */
export const WEB = { platforms: ["web"] } as const;
