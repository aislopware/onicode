// `test` for desktop scenarios: e2e's web test, driving the dev desktop window, plus `onicode`,
// which seeds state and opens the app. `oni-mobile.ts` is the same for the iOS app.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { test as base } from "@e2e-dev/web";
import {
  CommandId,
  EnvironmentHttpApi,
  MessageId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type OrchestrationV2RunStatus,
  type ProjectMutation,
  ProjectId,
  ProviderInstanceId,
  type ThreadId,
  TrimmedNonEmptyString,
  WsRpcGroup,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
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
import {
  FetchHttpClient,
  HttpClient,
  type HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { RpcClient, type RpcClientError, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

import { APP_DIR, ONICODE_HOME } from "../e2e.config.ts";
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
  readonly open: (target?: string | OniThread) => Promise<void>;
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

const decodeRuntimeState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ origin: Schema.String, startedAt: Schema.String })),
);

type ServerApi = {
  readonly client: HttpApiClient.ForApi<typeof EnvironmentHttpApi>;
  readonly headers: { readonly authorization: string };
  readonly origin: string;
  readonly token: string;
};

/** Opens a scoped typed RPC client for `origin` using an already-issued Bearer token. */
const connectRpc = Effect.fn("scenario.connectRpc")(function* (origin: string, token: string) {
  const { ticket } = yield* HttpClient.execute(
    HttpClientRequest.post(`${origin}/api/auth/websocket-ticket`).pipe(
      HttpClientRequest.bearerToken(token),
    ),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
    Effect.provide(FetchHttpClient.layer),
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
    return { client, headers: { authorization: `Bearer ${token}` }, origin, token };
  }, Effect.provide(FetchHttpClient.layer));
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

  const waitForMessageRun = Effect.fn("scenario.waitForMessageRun")(function* (
    rpc: RpcClient.FromGroup<typeof WsRpcGroup, RpcClientError.RpcClientError>,
    threadId: ThreadId,
    messageId: MessageId,
  ) {
    let trackedRunId: string | undefined;
    type WaitOutcome =
      | { readonly kind: "ended"; readonly status: OrchestrationV2RunStatus }
      | { readonly kind: "needs_input" };

    const outcome = yield* rpc["orchestration.subscribeThread"]({ threadId }).pipe(
      Stream.map((item): WaitOutcome | undefined => {
        if (item.kind === "snapshot") {
          const run = item.projection.runs.find(
            (candidate) =>
              candidate.userMessageId === messageId ||
              (trackedRunId !== undefined && candidate.id === trackedRunId),
          );
          if (run !== undefined) {
            trackedRunId = run.id;
            if (TERMINAL_RUN_STATUSES.has(run.status)) {
              return { kind: "ended", status: run.status };
            }
          }
          if (item.projection.runtimeRequests.some((request) => request.status === "pending")) {
            return { kind: "needs_input" };
          }
          return undefined;
        }
        if (item.kind !== "event") return undefined;
        const event = item.event;
        if (event.type === "run.created" && event.payload.userMessageId === messageId) {
          trackedRunId = event.payload.id;
          if (TERMINAL_RUN_STATUSES.has(event.payload.status)) {
            return { kind: "ended", status: event.payload.status };
          }
        } else if (
          event.type === "run.updated" &&
          (event.payload.userMessageId === messageId ||
            (trackedRunId !== undefined && event.payload.id === trackedRunId))
        ) {
          trackedRunId = event.payload.id;
          if (TERMINAL_RUN_STATUSES.has(event.payload.status)) {
            return { kind: "ended", status: event.payload.status };
          }
        } else if (event.type === "runtime-request.updated" && event.payload.status === "pending") {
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
    // Seeding goes through the server's WS RPC with the cached Bearer token instead of spawning a
    // cold `bin.ts` CLI process per turn, matching the CLI's model check and waiting semantics.
    yield* serving;
    const { origin, token } = yield* api;
    const projectId = yield* resolveProjectId(input.project);
    const threadId = yield* Effect.scoped(
      Effect.gen(function* () {
        const rpc = yield* connectRpc(origin, token).pipe(
          Effect.mapError((cause) => new ScenarioError({ message: `rpc connect: ${cause}` })),
        );
        const config = yield* rpc["server.getConfig"]({}).pipe(
          Effect.mapError((cause) => new ScenarioError({ message: `server.getConfig: ${cause}` })),
        );
        let devReplayModels: ReadonlyArray<{ readonly slug: string }> | undefined =
          config.providers.find((provider) => provider.instanceId === "devReplay")?.models;
        if (devReplayModels !== undefined && devReplayModels.length === 0 && model === "default") {
          const discovered = yield* rpc.subscribeServerConfig({ omitKeybindings: true }).pipe(
            Stream.map((event): ReadonlyArray<{ readonly slug: string }> | undefined => {
              if (event.type === "snapshot") {
                return event.config.providers.find(
                  (provider) => provider.instanceId === "devReplay",
                )?.models;
              }
              if (event.type === "providerStatuses") {
                return event.payload.providers.find(
                  (provider) => provider.instanceId === "devReplay",
                )?.models;
              }
              if (event.type === "providerStatusDeltas") {
                const entry = event.payload.providers.find(
                  (provider) => provider.instanceId === "devReplay",
                );
                return entry !== undefined && "models" in entry ? entry.models : undefined;
              }
              return undefined;
            }),
            Stream.filter(
              (models): models is ReadonlyArray<{ readonly slug: string }> =>
                models !== undefined && models.length > 0,
            ),
            Stream.runHead,
            Effect.timeoutOption("5 seconds"),
            Effect.mapError(
              (cause) => new ScenarioError({ message: `subscribeServerConfig: ${cause}` }),
            ),
          );
          if (Option.isSome(discovered) && Option.isSome(discovered.value)) {
            devReplayModels = discovered.value.value;
          }
        }
        // Match OrchestratorMcpService.requireAdvertisedModel: an unprobed provider (`models: []`)
        // does not reject a requested model while background discovery is still running.
        if (
          devReplayModels !== undefined &&
          devReplayModels.length > 0 &&
          !devReplayModels.some((entry) => entry.slug === model)
        ) {
          return yield* new ScenarioError({
            message: `Model ${model} is not advertised by provider devReplay.`,
          });
        }
        const firstMessageId = MessageId.make(yield* uuid);
        const title = TrimmedNonEmptyString.make(input.title.trim() || "Start");
        const launched = yield* rpc["orchestration.launchThread"]({
          commandId: CommandId.make(yield* uuid),
          creationSource: "mcp",
          projectId,
          title,
          generateTitle: false,
          modelSelection: {
            instanceId: ProviderInstanceId.make("devReplay"),
            model,
          },
          runtimeMode: config.settings.defaultRuntimeMode,
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          initialMessage: {
            messageId: firstMessageId,
            text: first,
            attachments: [],
          },
        }).pipe(
          Effect.mapError((cause) => new ScenarioError({ message: `launchThread: ${cause}` })),
        );
        yield* waitForMessageRun(rpc, launched.threadId, firstMessageId);
        for (const message of rest) {
          const messageId = MessageId.make(yield* uuid);
          yield* rpc["orchestration.dispatchCommand"]({
            type: "message.dispatch",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make(yield* uuid),
            threadId: launched.threadId,
            messageId,
            text: message,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          }).pipe(
            Effect.mapError(
              (cause) => new ScenarioError({ message: `message.dispatch: ${cause}` }),
            ),
          );
          yield* waitForMessageRun(rpc, launched.threadId, messageId);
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

export const test = base.extend<{ onicode: Onicode }>({
  onicode: async ({ app, browser }, use) => {
    const { state, cleanup, trackProject } = makeState(ONICODE_HOME);
    await use({
      ...state,
      trackProject,
      // The desktop app is its own server's client, so there is no pairing page to sign in on.
      open: async (target = "/") => {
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
