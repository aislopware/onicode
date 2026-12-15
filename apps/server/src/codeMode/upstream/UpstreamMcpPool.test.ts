import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type McpHttpTransport,
  type ResolvedMcpServer,
  ThreadId,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Spawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as McpClientOAuth from "../../mcp/McpClientOAuth.ts";
import * as FeatureMetrics from "../../observability/FeatureMetrics.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as HubExecControl from "../HubExecControl.ts";
import * as UpstreamMcpPolicyWatch from "./UpstreamMcpPolicyWatch.ts";
import * as UpstreamMcpPool from "./UpstreamMcpPool.ts";
import * as UpstreamMcpTypings from "./UpstreamMcpTypings.ts";

const Echo = Tool.make("echo", {
  description: "Echoes the text.",
  parameters: Schema.Struct({ text: Schema.String }),
  success: Schema.Struct({ text: Schema.String }),
});
const Wait = Tool.make("wait", { success: Schema.String });
const UpstreamToolkit = Toolkit.make(Echo, Wait);

type AnyProtocol = McpProtocol.ProtocolAdapter;

/** What one upstream server registers: two tools and one resource. */
const registrations = (gate: Deferred.Deferred<void>, entered: Deferred.Deferred<void>) =>
  Layer.mergeAll(
    // oxlint-disable-next-line onicode/no-raw-mcp-registration -- a user's own MCP server, not Onicode's /mcp
    McpServer.toolkit(UpstreamToolkit),
    // oxlint-disable-next-line onicode/no-raw-mcp-registration -- a user's own MCP server, not Onicode's /mcp
    McpServer.resource({ uri: "demo://guide", name: "guide", content: Effect.succeed("Guide") }),
  ).pipe(
    Layer.provideMerge(
      UpstreamToolkit.toLayer({
        echo: ({ text }) => Effect.succeed({ text }),
        wait: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.as("done"),
          ),
      }),
    ),
  );

interface Hit {
  readonly host: string;
  readonly method: string | undefined;
  readonly version: string | null;
  readonly authorization: string | null;
}

/**
 * HTTP upstreams by host, each an in-memory `McpServer` speaking the given versions. `status`
 * answers a request before the server sees it, as an auth proxy or an outage would.
 */
const makeHttpUpstreams = Effect.fnUntraced(function* (
  servers: Record<string, ReadonlyArray<AnyProtocol>>,
  gate: Deferred.Deferred<void>,
  entered: Deferred.Deferred<void>,
) {
  const handlers = new Map<string, (request: Request) => Promise<Response>>();
  for (const [host, protocols] of Object.entries(servers)) {
    const web = HttpRouter.toWebHandler(
      registrations(gate, entered).pipe(
        Layer.provideMerge(
          McpServer.layerHttp({
            name: host,
            version: "1.0.0",
            path: "/mcp",
            protocols: protocols as [AnyProtocol, ...Array<AnyProtocol>],
          }),
        ),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
    handlers.set(host, web.handler);
  }
  const hits: Array<Hit> = [];
  const state = {
    status: undefined as ((request: Request) => number | undefined) | undefined,
    /** Requests never get an answer, as from a server that stopped responding. */
    hang: false,
  };
  let markReached = () => {};
  const reached = new Promise<void>((resolve) => {
    markReached = resolve;
  });
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = request.method === "POST" ? await request.clone().text() : "";
    const message = body === "" ? undefined : (JSON.parse(body) as { method?: string });
    hits.push({
      host: url.host,
      method: message?.method,
      version: request.headers.get("mcp-protocol-version"),
      authorization: request.headers.get("authorization"),
    });
    if (state.hang) {
      markReached();
      return new Promise<Response>(() => {});
    }
    const refused = state.status?.(request);
    if (refused !== undefined) return new Response(null, { status: refused });
    const handler = handlers.get(url.host);
    return handler === undefined ? new Response(null, { status: 502 }) : handler(request);
  };
  return { hits, state, reached, fetch: Object.assign(fetch, { preconnect() {} }) };
});

/** Spawns each stdio server as an in-memory `McpServer` that ends with its connection's scope. */
const makeStdioSpawner = (
  gate: Deferred.Deferred<void>,
  entered: Deferred.Deferred<void>,
  protocols: ReadonlyArray<AnyProtocol>,
) => {
  const spawned: Array<{ readonly command: string; readonly cwd: string | undefined }> = [];
  const spawnedOptions: Array<{
    readonly env: Record<string, unknown> | undefined;
    readonly extendEnv: boolean | undefined;
  }> = [];
  const killed: Array<string> = [];
  /** While set, a spawn (or a process's end) waits for `release` after it signals `arrived`. */
  const hold: { current?: Hold | undefined } = {};
  const killHold: { current?: Hold | undefined } = {};
  /** While set, the next spawned process signals it when its client finishes the handshake. */
  const handshake: { current?: Deferred.Deferred<void> | undefined } = {};
  const waitOn = (held: Hold | undefined) =>
    held === undefined
      ? Effect.void
      : Deferred.succeed(held.arrived, undefined).pipe(
          Effect.andThen(Deferred.await(held.release)),
        );
  const spawner = Spawner.make((command) =>
    Effect.gen(function* () {
      const standard = command as {
        readonly command: string;
        readonly options: {
          readonly cwd?: string;
          readonly env?: Record<string, unknown>;
          readonly extendEnv?: boolean;
        };
      };
      const shook = handshake.current;
      yield* waitOn(hold.current);
      spawned.push({ command: standard.command, cwd: standard.options.cwd });
      spawnedOptions.push({
        env: standard.options.env,
        extendEnv: standard.options.extendEnv,
      });
      const toServer = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const toClient = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exit = yield* Deferred.make<Spawner.ExitCode>();
      const encoder = new TextEncoder();
      yield* Layer.launch(
        McpServer.layerStdio({
          name: standard.command,
          version: "1.0.0",
          protocols: protocols as [AnyProtocol, ...Array<AnyProtocol>],
          registrations: registrations(gate, entered),
        }).pipe(
          Layer.provide(
            Stdio.layerTest({
              stdin: Stream.fromQueue(toServer),
              stdout: () =>
                Sink.forEach((chunk: string | Uint8Array) =>
                  Queue.offer(toClient, typeof chunk === "string" ? encoder.encode(chunk) : chunk),
                ),
            }),
          ),
        ),
      ).pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() =>
        waitOn(killHold.current).pipe(
          Effect.andThen(Effect.sync(() => killed.push(standard.command))),
        ),
      );
      return Spawner.makeHandle({
        pid: Spawner.ProcessId(spawned.length),
        // Closing stdin ends the process, as a real server does when its input closes.
        stdin: Sink.forEach((bytes: Uint8Array) =>
          Queue.offer(toServer, bytes).pipe(
            Effect.andThen(
              shook !== undefined &&
                new TextDecoder().decode(bytes).includes('"notifications/initialized"')
                ? Deferred.succeed(shook, undefined)
                : Effect.void,
            ),
          ),
        ).pipe(Sink.ensuring(Deferred.succeed(exit, Spawner.ExitCode(0)))),
        stdout: Stream.fromQueue(toClient),
        stderr: Stream.empty,
        all: Stream.empty,
        exitCode: Deferred.await(exit),
        exitStatus: Effect.map(Deferred.await(exit), (code) => ({ _tag: "Exited" as const, code })),
        isRunning: Effect.succeed(true),
        kill: () => Deferred.succeed(exit, Spawner.ExitCode(0)).pipe(Effect.asVoid),
        unref: Effect.succeed(Effect.void),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { spawner, spawned, spawnedOptions, killed, hold, killHold, handshake };
};

interface Hold {
  readonly arrived: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
}

const makeHold = Effect.gen(function* () {
  return {
    arrived: yield* Deferred.make<void>(),
    release: yield* Deferred.make<void>(),
  } satisfies Hold;
});

/** Onicode's sign-in as a scripted token sequence; `refused` is the token the server turned away. */
const tokenOAuth = (next: (refused: string | undefined) => string | undefined) =>
  Layer.mock(McpClientOAuth.McpClientOAuth)({
    accessToken: (_server, refused) => Effect.succeed(next(refused)),
  });

const setup = Effect.fnUntraced(function* (options: {
  readonly http?: Record<string, ReadonlyArray<AnyProtocol>>;
  readonly stdioProtocols?: ReadonlyArray<AnyProtocol>;
  readonly oauth?: (refused: string | undefined) => string | undefined;
  /** Whether a thread has an exec running; without it the pool runs without code mode's execs. */
  readonly activeExec?: (threadId: ThreadId) => boolean;
}) {
  const gate = yield* Deferred.make<void>();
  const entered = yield* Deferred.make<void>();
  const upstreams = yield* makeHttpUpstreams(options.http ?? {}, gate, entered);
  const stdio = makeStdioSpawner(
    gate,
    entered,
    options.stdioProtocols ?? [McpProtocol.v2025_11_25],
  );
  const context = yield* Layer.build(
    UpstreamMcpPool.layer.pipe(
      Layer.provideMerge(UpstreamMcpTypings.layer),
      Layer.provide(tokenOAuth(options.oauth ?? (() => undefined))),
      // The fake upstreams answer in place of the network.
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, upstreams.fetch)),
      Layer.provide(Layer.succeed(Spawner.ChildProcessSpawner, stdio.spawner)),
      Layer.provide(
        options.activeExec === undefined
          ? Layer.empty
          : Layer.mock(HubExecControl.HubExecControl)({
              hasActiveExec: (threadId) => Effect.sync(() => options.activeExec!(threadId)),
            }),
      ),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "oni-upstream-pool-test-" }),
      ),
      Layer.provideMerge(NodeServices.layer),
    ),
  );
  return {
    pool: Context.get(context, UpstreamMcpPool.UpstreamMcpPool),
    typings: Context.get(context, UpstreamMcpTypings.UpstreamMcpTypings),
    fs: Context.get(context, FileSystem.FileSystem),
    path: Context.get(context, Path.Path),
    gate,
    entered,
    ...upstreams,
    ...stdio,
  };
});

const thread = ThreadId.make("thread:pool");
const other = ThreadId.make("thread:pool-other");

const http = (
  name: string,
  host: string,
  headers: McpHttpTransport["headers"] = [],
): ResolvedMcpServer => ({
  name: name as ResolvedMcpServer["name"],
  transport: { type: "http", url: `http://${host}/mcp`, headers },
});
const stdioServer = (name: string): ResolvedMcpServer => ({
  name: name as ResolvedMcpServer["name"],
  transport: { type: "stdio", command: name, args: [], env: [] },
});

/** Feature metrics as `name attribute=value ...` lines, without durations' values. */
const recordedMetrics = () => {
  const lines: Array<string> = [];
  const line = (name: string, attributes: Record<string, string | boolean>) =>
    [name, ...Object.entries(attributes).map(([key, value]) => `${key}=${value}`)].join(" ");
  const sink: FeatureMetrics.SentryMetricsApi = {
    count: (name, _value, { attributes }) => lines.push(line(name, attributes)),
    distribution: (name, _value, { attributes }) => lines.push(line(name, attributes)),
  };
  return { lines, sink };
};

const initializations = (hits: ReadonlyArray<Hit>, host: string) =>
  hits.filter(
    (hit) => hit.host === host && (hit.method === "initialize" || hit.method === "server/discover"),
  ).length;

it.effect("lists, calls and reads through the newest version a server speaks", () => {
  const metrics = recordedMetrics();
  return Effect.gen(function* () {
    const { pool, typings, hits, fs, path } = yield* setup({
      http: { "linear.localhost": [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25] },
    });
    yield* pool.prime(thread, [http("linear", "linear.localhost")], "/work");
    assert.deepEqual(yield* pool.serversForThread(thread), ["linear"]);

    const tools = yield* pool.tools(thread, "linear");
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["echo", "wait"],
    );
    assert.isTrue(hits.every((hit) => hit.version === "2026-07-28"));
    assert.isTrue(pool.listed(thread).get("linear")?.resources);

    const result = yield* pool.call({
      threadId: thread,
      server: "linear",
      tool: "echo",
      args: { text: "hi" },
    });
    assert.deepEqual(result.structuredContent, { text: "hi" });
    const resources = yield* pool.listResources(thread, "linear");
    assert.deepEqual(
      resources.map((resource) => resource.uri),
      ["demo://guide"],
    );
    const read = yield* pool.readResource(thread, "linear", "demo://guide");
    assert.deepEqual(
      read.contents.map((content) => ("text" in content ? content.text : undefined)),
      ["Guide"],
    );
    // One connection served every request.
    assert.equal(initializations(hits, "linear.localhost"), 1);

    const [status] = yield* pool.statusForThread(thread);
    assert.deepEqual(status, {
      name: "linear",
      status: "connected",
      transport: "http",
      tools: [{ name: "echo", description: "Echoes the text." }, { name: "wait" }],
      usedThroughCodeMode: true,
    });
    // Another thread on the same config is served the shared listing, and shows it connected.
    yield* pool.prime(other, [http("linear", "linear.localhost")], "/work");
    yield* pool.tools(other, "linear");
    assert.equal((yield* pool.statusForThread(other))[0]?.status, "connected");
    yield* pool.forgetThread(other);
    const file = path.join(typings.dir(thread), "mcp-linear.d.ts");
    assert.include(
      yield* fs.readFileString(file),
      "readonly echo: McpTool<{\n      readonly text: string;\n    },",
    );
    yield* pool.forgetThread(thread);
    assert.isFalse(yield* fs.exists(typings.dir(thread)));

    // A server nobody answers for fails to connect; neither server's name is recorded.
    yield* pool.prime(other, [http("down", "down.localhost")], "/work");
    yield* pool.tools(other, "down").pipe(Effect.flip);
    assert.deepEqual(metrics.lines, [
      "mcp_upstream.connect transport=http outcome=ok",
      "mcp_upstream.call transport=http outcome=ok",
      "mcp_upstream.call.duration transport=http outcome=ok",
      // The second thread's prime warms its own session.
      "mcp_upstream.connect transport=http outcome=ok",
      "mcp_upstream.connect transport=http outcome=failed errorTag=HttpError",
    ]);
    yield* pool.forgetThread(other);
  }).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink), Effect.scoped);
});

it.effect("falls back to an older version and remembers it for the next connection", () =>
  Effect.gen(function* () {
    const { pool, hits } = yield* setup({ http: { "old.localhost": [McpProtocol.v2025_06_18] } });
    yield* pool.prime(thread, [http("old", "old.localhost")], "/work");
    yield* pool.tools(thread, "old");
    assert.deepEqual(
      [...new Set(hits.map((hit) => hit.version))],
      ["2026-07-28", "2025-11-25", "2025-06-18"],
    );
    hits.length = 0;
    yield* pool.serverChanged("old");
    yield* pool.tools(thread, "old");
    assert.isTrue(hits.length > 0);
    assert.isTrue(hits.every((hit) => hit.version === "2025-06-18"));
    yield* pool.forgetThread(thread);
  }).pipe(Effect.scoped),
);

it.effect(
  "sends Onicode's token, refreshes it once on a 401, and reports a final 401 as sign-in",
  () => {
    const metrics = recordedMetrics();
    return Effect.gen(function* () {
      const { pool, hits, state } = yield* setup({
        http: { "auth.localhost": [McpProtocol.v2025_11_25] },
        oauth: (refused) =>
          refused === undefined ? "stale" : refused === "stale" ? "fresh" : undefined,
      });
      state.status = (request) =>
        request.headers.get("authorization") === "Bearer fresh" ? undefined : 401;
      yield* pool.prime(
        thread,
        [
          http("auth", "auth.localhost", [
            { name: "Authorization", value: "Bearer configured", sensitive: true },
          ]),
        ],
        "/work",
      );
      yield* pool.tools(thread, "auth");
      assert.deepEqual(
        [...new Set(hits.map((hit) => hit.authorization))],
        ["Bearer stale", "Bearer fresh"],
      );

      state.status = () => 401;
      const failure = yield* pool.tools(thread, "auth", { refresh: true }).pipe(Effect.flip);
      assert.equal(failure.reason._tag, "HttpError");
      const [status] = yield* pool.statusForThread(thread);
      assert.equal(status?.status, "needs-auth");
      // The list from before keeps serving op lookups.
      assert.deepEqual(
        pool
          .listed(thread)
          .get("auth")
          ?.tools.map((tool) => tool.name),
        ["echo", "wait"],
      );
      const refused = yield* pool
        .call({ threadId: thread, server: "auth", tool: "echo", args: { text: "hi" } })
        .pipe(Effect.flip);
      assert.equal(refused.reason._tag, "HttpError");
      assert.includeMembers(metrics.lines, [
        "mcp_upstream.call transport=http outcome=needs_sign_in",
      ]);
      yield* pool.forgetThread(thread);
    }).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink), Effect.scoped);
  },
);

it.effect(
  "a configured Authorization header reaches a plain-http LAN server; Onicode's token does not",
  () =>
    Effect.gen(function* () {
      const { pool, hits } = yield* setup({
        http: { "ha.lan:8123": [McpProtocol.v2025_11_25] },
        oauth: () => "onicode-token",
      });
      yield* pool.prime(
        thread,
        [
          http("ha", "ha.lan:8123", [
            { name: "Authorization", value: "Bearer long-lived", sensitive: true },
          ]),
          http("open", "ha.lan:8123"),
        ],
        "/work",
      );
      const tools = yield* pool.tools(thread, "ha");
      assert.deepEqual(
        tools.map((tool) => tool.name),
        ["echo", "wait"],
      );
      yield* pool.tools(thread, "open");
      assert.deepEqual(
        [...new Set(hits.map((hit) => hit.authorization))],
        ["Bearer long-lived", null],
      );
      yield* pool.forgetThread(thread);
    }).pipe(Effect.scoped),
);

it.effect("keeps a stale list usable, re-lists after the TTL and closes idle connections", () =>
  Effect.gen(function* () {
    const { pool, hits, state } = yield* setup({
      http: { "idle.localhost": [McpProtocol.v2025_11_25] },
    });
    yield* pool.prime(thread, [http("idle", "idle.localhost")], "/work");
    yield* pool.tools(thread, "idle");
    yield* pool.tools(thread, "idle");
    assert.equal(hits.filter((hit) => hit.method === "tools/list").length, 1);
    hits.length = 0;

    yield* TestClock.adjust(UpstreamMcpPool.IDLE_CLOSE);
    state.status = () => 503;
    const failure = yield* pool.tools(thread, "idle").pipe(Effect.flip);
    assert.equal(failure.reason._tag, "HttpError");
    assert.deepEqual(
      pool
        .listed(thread)
        .get("idle")
        ?.tools.map((tool) => tool.name),
      ["echo", "wait"],
    );

    state.status = undefined;
    yield* pool.tools(thread, "idle");
    // The connection closed when idle: the refused attempt and the re-list each opened one, on
    // the remembered version.
    assert.equal(initializations(hits, "idle.localhost"), 2);
    assert.isTrue(hits.every((hit) => hit.version === "2025-11-25"));
    yield* pool.forgetThread(thread);
  }).pipe(Effect.scoped),
);

it.effect(
  "a new prime, a policy or a thread change closes only connections whose config moved",
  () =>
    Effect.gen(function* () {
      const { pool, hits } = yield* setup({
        http: {
          "a.localhost": [McpProtocol.v2026_07_28],
          "b.localhost": [McpProtocol.v2026_07_28],
          "c.localhost": [McpProtocol.v2026_07_28],
        },
      });
      let current: ReadonlyArray<ResolvedMcpServer> = [
        http("a", "a.localhost"),
        http("b", "b.localhost"),
      ];
      yield* pool.prime(thread, current, "/work", { current: Effect.sync(() => current) });
      yield* pool.tools(thread, "a");
      yield* pool.tools(thread, "b");
      assert.equal(initializations(hits, "a.localhost"), 1);

      // A settings change that moves nothing keeps every connection.
      yield* pool.policyChanged;
      yield* pool.call({ threadId: thread, server: "a", tool: "echo", args: { text: "x" } });
      assert.equal(initializations(hits, "a.localhost"), 1);

      // `b` moves to another address; `a` stays.
      current = [http("a", "a.localhost"), http("b", "c.localhost")];
      yield* pool.policyChanged;
      yield* pool.call({ threadId: thread, server: "b", tool: "echo", args: { text: "x" } });
      yield* pool.call({ threadId: thread, server: "a", tool: "echo", args: { text: "x" } });
      assert.equal(initializations(hits, "a.localhost"), 1);
      assert.equal(initializations(hits, "c.localhost"), 1);

      // The thread switching `a` off re-reads only this thread; an unknown thread reports so.
      current = [http("b", "c.localhost")];
      assert.isTrue(yield* pool.threadChanged(thread));
      assert.deepEqual(yield* pool.serversForThread(thread), ["b"]);
      assert.isFalse(yield* pool.threadChanged(ThreadId.make("thread:never-primed")));
      current = [http("a", "a.localhost"), http("b", "c.localhost")];
      yield* pool.threadChanged(thread);

      // A prime without `a` drops it from the thread.
      yield* pool.prime(thread, [http("b", "c.localhost")], "/work");
      assert.deepEqual(yield* pool.serversForThread(thread), ["b"]);
      const refused = yield* pool.tools(thread, "a").pipe(Effect.flip);
      assert.equal(refused.reason._tag, "TransportError");
      assert.isUndefined(yield* pool.signInTarget(thread, "a"));
      assert.equal((yield* pool.signInTarget(thread, "b"))?.name, "b");
      yield* pool.forgetThread(thread);
    }).pipe(Effect.scoped),
);

it.effect("starts stdio servers in the thread's worktree and keeps at most 16 running", () =>
  Effect.gen(function* () {
    const { pool, spawned, killed, killHold } = yield* setup({});
    const servers = Array.from({ length: UpstreamMcpPool.MAX_STDIO_PROCESSES }, (_, index) =>
      stdioServer(`s${index}`),
    );
    yield* pool.prime(thread, servers, "/work/tree");
    for (const server of servers) yield* pool.tools(thread, server.name);
    // The prime's listing of a 17th waits on the oldest process's end; a resource read meanwhile
    // joins that start instead of starting its own.
    const ending = yield* makeHold;
    killHold.current = ending;
    yield* pool.prime(thread, [...servers, stdioServer("late")], "/work/tree");
    yield* Deferred.await(ending.arrived);
    // Runs until it waits, so it is in `acquire` before the end is released.
    const reading = yield* pool
      .readResource(thread, "late", "demo://guide")
      .pipe(Effect.forkChild({ startImmediately: true }));
    killHold.current = undefined;
    yield* Deferred.succeed(ending.release, undefined);
    yield* Fiber.join(reading);
    yield* pool.tools(thread, "late");
    assert.isTrue(spawned.every((spawn) => spawn.cwd === "/work/tree"));
    assert.equal(spawned.length, UpstreamMcpPool.MAX_STDIO_PROCESSES + 1);
    // The least recently used one made room for the 17th.
    assert.deepEqual(killed, ["s0"]);

    // The same server in another worktree is another process.
    yield* pool.prime(other, [stdioServer("s1")], "/work/other");
    yield* pool.tools(other, "s1");
    assert.deepEqual(spawned.at(-1), { command: "s1", cwd: "/work/other" });
    yield* pool.forgetThread(thread);
    yield* pool.forgetThread(other);
  }).pipe(Effect.scoped),
);

it.effect("a prime of more stdio servers than the cap starts the first 16", () =>
  Effect.gen(function* () {
    const { pool, spawned } = yield* setup({});
    const servers = Array.from({ length: UpstreamMcpPool.MAX_STDIO_PROCESSES + 1 }, (_, index) =>
      stdioServer(`s${index}`),
    );
    yield* pool.prime(thread, servers, "/work");
    for (const server of servers.slice(0, -1)) yield* pool.tools(thread, server.name);
    assert.equal(spawned.length, UpstreamMcpPool.MAX_STDIO_PROCESSES);
    yield* pool.forgetThread(thread);
  }).pipe(Effect.scoped),
);

it.effect("a connection whose caller gave up while it opened still closes when idle", () =>
  Effect.gen(function* () {
    const { pool, spawned, hold, handshake } = yield* setup({});
    yield* pool.prime(thread, [stdioServer("solo")], "/work");
    yield* pool.tools(thread, "solo");
    yield* TestClock.adjust(UpstreamMcpPool.IDLE_CLOSE);

    const starting = yield* makeHold;
    const shook = yield* Deferred.make<void>();
    hold.current = starting;
    handshake.current = shook;
    const reading = yield* pool.readResource(thread, "solo", "demo://guide").pipe(Effect.forkChild);
    yield* Deferred.await(starting.arrived);
    yield* Fiber.interrupt(reading);
    hold.current = undefined;
    handshake.current = undefined;
    yield* Deferred.succeed(starting.release, undefined);
    // Moving the clock before the handshake ends would fail the start on its deadline instead.
    yield* Deferred.await(shook);
    yield* TestClock.adjust(UpstreamMcpPool.IDLE_CLOSE);

    // Closed when idle: the next read starts a third process.
    yield* pool.readResource(thread, "solo", "demo://guide");
    assert.equal(spawned.length, 3);
    yield* pool.forgetThread(thread);
  }).pipe(Effect.scoped),
);

it.effect("a thread whose session ended stays only while one of its execs runs", () =>
  Effect.gen(function* () {
    let running = true;
    const { pool, typings, fs } = yield* setup({
      http: { "kept.localhost": [McpProtocol.v2025_11_25] },
      activeExec: (threadId) => threadId === thread && running,
    });
    const kept = [http("kept", "kept.localhost")];
    yield* pool.prime(thread, kept, "/work", { session: "credential-1" });
    yield* pool.tools(thread, "kept");
    // A replacement session primed it under its own credential; the old one's end leaves it.
    yield* pool.prime(thread, kept, "/work", { session: "credential-2" });
    yield* pool.sessionEnded(thread, "credential-1");
    // An exec ending while its session lasts leaves it too.
    yield* pool.execEnded(thread);
    assert.deepEqual(yield* pool.serversForThread(thread), ["kept"]);
    // The session ends while a background exec runs: the exec keeps the connections.
    yield* pool.sessionEnded(thread, "credential-2");
    yield* pool.call({ threadId: thread, server: "kept", tool: "echo", args: { text: "x" } });
    running = false;
    yield* pool.execEnded(thread);
    assert.deepEqual(yield* pool.serversForThread(thread), []);
    assert.isFalse(yield* fs.exists(typings.dir(thread)));

    // A thread with no exec goes with its session, whichever credential ends it.
    yield* pool.prime(other, kept, "/work", { session: "credential-3" });
    yield* pool.sessionEnded(other);
    assert.deepEqual(yield* pool.serversForThread(other), []);
    // A later prime brings it back.
    yield* pool.prime(other, kept, "/work", { session: "credential-4" });
    assert.deepEqual(yield* pool.serversForThread(other), ["kept"]);
    yield* pool.forgetThread(other);
  }).pipe(Effect.scoped),
);

it.effect("threads on one config share a listing that is still in flight", () =>
  Effect.gen(function* () {
    const { pool, spawned, hold } = yield* setup({});
    const starting = yield* makeHold;
    hold.current = starting;
    yield* pool.prime(thread, [stdioServer("shared")], "/work");
    yield* Deferred.await(starting.arrived);
    yield* pool.prime(other, [stdioServer("shared")], "/work");
    // Runs until it waits, so it asks while the first listing is still starting its server.
    const joining = yield* pool
      .tools(other, "shared")
      .pipe(Effect.forkChild({ startImmediately: true }));
    hold.current = undefined;
    yield* Deferred.succeed(starting.release, undefined);
    yield* Fiber.join(joining);
    yield* pool.tools(thread, "shared");
    assert.equal(spawned.length, 1);
    assert.equal((yield* pool.statusForThread(other))[0]?.status, "connected");
    yield* pool.forgetThread(thread);
    yield* pool.forgetThread(other);
  }).pipe(Effect.scoped),
);

it.effect("a thread that joined a listing lists again when the listing's thread leaves", () =>
  Effect.gen(function* () {
    const { pool, spawned, hold } = yield* setup({});
    const starting = yield* makeHold;
    hold.current = starting;
    yield* pool.prime(thread, [stdioServer("shared")], "/work");
    yield* Deferred.await(starting.arrived);
    yield* pool.prime(other, [stdioServer("shared")], "/work");
    const joining = yield* pool
      .tools(other, "shared")
      .pipe(Effect.forkChild({ startImmediately: true }));
    hold.current = undefined;
    yield* pool.forgetThread(thread);
    yield* Deferred.succeed(starting.release, undefined);
    yield* Fiber.join(joining);
    assert.equal(spawned.length, 2);
    assert.equal((yield* pool.statusForThread(other))[0]?.status, "connected");
    yield* pool.forgetThread(other);
  }).pipe(Effect.scoped),
);

it.effect("a forgotten thread's listings go with it", () =>
  Effect.gen(function* () {
    const { pool, hits } = yield* setup({ http: { "gone.localhost": [McpProtocol.v2025_11_25] } });
    yield* pool.prime(thread, [http("gone", "gone.localhost")], "/work/gone");
    yield* pool.tools(thread, "gone");
    yield* pool.forgetThread(thread);
    yield* pool.prime(thread, [http("gone", "gone.localhost")], "/work/gone");
    yield* pool.tools(thread, "gone");
    assert.equal(hits.filter((hit) => hit.method === "tools/list").length, 2);
    yield* pool.forgetThread(thread);
  }).pipe(Effect.scoped),
);

it.effect("falls back across stdio versions starting from 2025-11-25", () =>
  Effect.gen(function* () {
    const { pool, spawned } = yield* setup({ stdioProtocols: [McpProtocol.v2026_07_28] });
    yield* pool.prime(thread, [stdioServer("modern")], "/work");
    yield* pool.tools(thread, "modern");
    // 2025-11-25, 2025-06-18 and 2025-03-26 were refused before 2026-07-28 answered.
    assert.equal(spawned.length, 4);
    yield* pool.forgetThread(thread);
  }).pipe(Effect.scoped),
);

it.effect(
  "a call that is in flight keeps its connection until it finishes, and is counted though its thread left",
  () => {
    const metrics = recordedMetrics();
    return Effect.gen(function* () {
      const { pool, gate, entered, killed } = yield* setup({});
      yield* pool.prime(thread, [stdioServer("slow")], "/work");
      yield* pool.tools(thread, "slow");
      const call = yield* pool
        .call({ threadId: thread, server: "slow", tool: "wait", args: {} })
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* pool.serverChanged("slow");
      assert.deepEqual(killed, []);
      yield* pool.forgetThread(thread);
      yield* Deferred.succeed(gate, undefined);
      const result = yield* Fiber.join(call);
      assert.deepEqual(result.content, [{ type: "text", text: "done" }]);
      assert.deepEqual(killed, ["slow"]);
      assert.include(metrics.lines, "mcp_upstream.call transport=stdio outcome=ok");
    }).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink), Effect.scoped);
  },
);

it.effect("shuts down while a listing still waits for its server to connect", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const { pool, state, reached } = yield* setup({
      http: { "hang.localhost": [McpProtocol.v2025_11_25] },
    }).pipe(Scope.provide(scope));
    state.hang = true;
    yield* pool.prime(thread, [http("hang", "hang.localhost")], "/work");
    const listing = yield* pool.tools(thread, "hang").pipe(Effect.forkChild);
    yield* Effect.promise(() => reached);
    yield* Scope.close(scope, Exit.void);
    const exit = yield* Fiber.await(listing);
    assert.isTrue(Exit.isFailure(exit));
  }),
);

it.effect("only a change to MCP servers re-reads code mode's servers", () =>
  Effect.gen(function* () {
    const changes = yield* Queue.unbounded<typeof DEFAULT_SERVER_SETTINGS>();
    const reread = yield* Queue.unbounded<void>();
    const withServer = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: {
        docs: {
          enabled: true,
          transport: { type: "http" as const, url: "https://docs.example.test/mcp", headers: [] },
        },
      },
    };
    yield* Layer.build(
      UpstreamMcpPolicyWatch.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
              subscribeChanges: Effect.succeed(Stream.fromQueue(changes)),
            }),
            Layer.mock(UpstreamMcpPool.UpstreamMcpPool)({
              listed: () => new Map(),
              policyChanged: Queue.offer(reread, undefined).pipe(Effect.asVoid),
            }),
          ),
        ),
      ),
    );
    yield* Queue.offerAll(changes, [
      { ...DEFAULT_SERVER_SETTINGS, fastWorktreeCheckout: true },
      withServer,
      { ...withServer, fastWorktreeCheckout: true },
      // The old Labs switch no longer matters.
      { ...withServer, fastWorktreeCheckout: true, codeMode: false },
      DEFAULT_SERVER_SETTINGS,
    ]);
    yield* Queue.take(reread);
    yield* Queue.take(reread);
    // Changes are handled in order, so the last one is in by now and nothing else is.
    assert.strictEqual(yield* Queue.size(reread), 0);
  }).pipe(Effect.scoped),
);

it.effect("negative-caches 401 needs-auth per fingerprint until serverChanged or refresh", () =>
  Effect.gen(function* () {
    const { pool, hits, state } = yield* setup({
      http: { "auth-cache.localhost": [McpProtocol.v2025_11_25] },
    });
    state.status = () => 401;
    const server = http("auth-cache", "auth-cache.localhost");
    const t1 = ThreadId.make("thread-auth-cache-1");
    const t2 = ThreadId.make("thread-auth-cache-2");
    yield* pool.prime(t1, [server], "/work");
    yield* pool.tools(t1, "auth-cache").pipe(Effect.flip);
    const afterFirst = hits.length;
    assert.isAbove(afterFirst, 0);

    // Second thread on the same server reuses the cached 401 without hitting HTTP again.
    yield* pool.prime(t2, [server], "/work");
    const second = yield* pool.tools(t2, "auth-cache").pipe(Effect.flip);
    assert.equal(second.reason._tag, "HttpError");
    assert.strictEqual(hits.length, afterFirst);
    assert.equal((yield* pool.statusForThread(t2))[0]?.status, "needs-auth");

    // After sign-in (`serverChanged`), the negative cache clears and listing succeeds.
    state.status = () => undefined;
    yield* pool.serverChanged("auth-cache");
    const tools = yield* pool.tools(t2, "auth-cache");
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["echo", "wait"],
    );
    yield* pool.forgetThread(t1);
    yield* pool.forgetThread(t2);
  }).pipe(Effect.scoped),
);

it.effect("strips Linux AppImage runtime env before spawning stdio MCP servers", () =>
  Effect.gen(function* () {
    const appDir = "/tmp/.mount_Onicod-XXXX";
    const hostEnv: NodeJS.ProcessEnv = {
      APPIMAGE: "/home/ada/Onicode.AppImage",
      APPDIR: appDir,
      ARGV0: "/home/ada/Onicode.AppImage",
      OWD: "/home/ada",
      PATH: `${appDir}/usr/bin:/usr/local/bin:/usr/bin`,
      LD_LIBRARY_PATH: `${appDir}/usr/lib:/opt/system/lib`,
      XDG_DATA_DIRS: `${appDir}/usr/share:/usr/share`,
      GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`,
      HOME: "/home/ada",
    };
    const { pool, spawned, spawnedOptions } = yield* setup({});
    const server: ResolvedMcpServer = {
      name: "scrubbed-stdio" as ResolvedMcpServer["name"],
      transport: {
        type: "stdio",
        command: "scrubbed-stdio",
        args: [],
        env: [{ name: "CUSTOM_TOKEN", value: "from-server-config", sensitive: true }],
      },
    };
    yield* pool.prime(thread, [server], "/work");
    const tools = yield* pool
      .tools(thread, "scrubbed-stdio")
      .pipe(Effect.provideService(HostProcess.Environment, hostEnv));
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["echo", "wait"],
    );
    assert.strictEqual(spawned.length, 1);
    const spawn = spawnedOptions[0]!;
    assert.strictEqual(spawn.extendEnv, true);
    assert.isDefined(spawn.env);
    assert.isTrue(Object.hasOwn(spawn.env!, "APPIMAGE"));
    assert.strictEqual(spawn.env!.APPIMAGE, undefined);
    assert.isTrue(Object.hasOwn(spawn.env!, "APPDIR"));
    assert.strictEqual(spawn.env!.APPDIR, undefined);
    assert.isTrue(Object.hasOwn(spawn.env!, "ARGV0"));
    assert.strictEqual(spawn.env!.ARGV0, undefined);
    assert.isTrue(Object.hasOwn(spawn.env!, "OWD"));
    assert.strictEqual(spawn.env!.OWD, undefined);
    assert.isTrue(Object.hasOwn(spawn.env!, "GSETTINGS_SCHEMA_DIR"));
    assert.strictEqual(spawn.env!.GSETTINGS_SCHEMA_DIR, undefined);
    assert.strictEqual(spawn.env!.PATH, "/usr/local/bin:/usr/bin");
    assert.strictEqual(spawn.env!.LD_LIBRARY_PATH, "/opt/system/lib");
    assert.strictEqual(spawn.env!.XDG_DATA_DIRS, "/usr/share");
    assert.strictEqual(spawn.env!.CUSTOM_TOKEN, "from-server-config");
    yield* pool.forgetThread(thread);
  }).pipe(Effect.scoped),
);

it.effect("retains negotiated protocol version across thread churn until serverChanged", () =>
  Effect.gen(function* () {
    const { pool, hits } = yield* setup({
      http: { "legacy.localhost": [McpProtocol.v2025_03_26] },
    });
    const server = http("legacy", "legacy.localhost");
    yield* pool.prime(thread, [server], "/work");
    yield* pool.tools(thread, "legacy");
    const firstInits = hits.filter((hit) => hit.method === "initialize").length;
    assert.isAbove(firstInits, 1);

    // Forgetting the only thread prunes listings but keeps the remembered protocol version.
    yield* pool.forgetThread(thread);
    hits.length = 0;

    yield* pool.prime(thread, [server], "/work");
    yield* pool.tools(thread, "legacy");
    assert.strictEqual(hits.filter((hit) => hit.method === "initialize").length, 1);

    // serverChanged clears the remembered version so a reconfigured/upgraded server re-negotiates.
    hits.length = 0;
    yield* pool.serverChanged("legacy");
    yield* pool.tools(thread, "legacy", { refresh: true });
    assert.isAbove(hits.filter((hit) => hit.method === "initialize").length, 1);
    yield* pool.forgetThread(thread);
  }).pipe(Effect.scoped),
);

it.effect(
  "backs off repeated non-401 listing failures exponentially and allows refresh bypass",
  () =>
    Effect.gen(function* () {
      const { pool, hits, state } = yield* setup({
        http: { "flaky.localhost": [McpProtocol.v2025_11_25] },
      });
      state.status = () => 503;
      yield* pool.prime(thread, [http("flaky", "flaky.localhost")], "/work");
      // 1st failure allows immediate retry; 2nd consecutive failure starts 2s backoff.
      yield* pool.tools(thread, "flaky").pipe(Effect.flip);
      yield* pool.tools(thread, "flaky").pipe(Effect.flip);
      const hitsAfterTwo = hits.length;

      // Within 2s backoff, repeated calls fail fast without hitting the network.
      yield* pool.tools(thread, "flaky").pipe(Effect.flip);
      assert.strictEqual(hits.length, hitsAfterTwo);

      // Explicit refresh bypasses backoff and succeeds once healthy.
      state.status = undefined;
      const tools = yield* pool.tools(thread, "flaky", { refresh: true });
      assert.deepEqual(
        tools.map((t) => t.name),
        ["echo", "wait"],
      );
      yield* pool.forgetThread(thread);
    }).pipe(Effect.scoped),
);
