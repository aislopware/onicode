// oxlint-disable effecttsgo/node-builtin-import -- test serves a loopback node:http fake MCP endpoint and spawns real Bun
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import { Agent } from "undici";

import { devBunBinary } from "../codeMode/bunBinary.ts";
import {
  ensureOnicodePlugin,
  materializeAcpMcpBridgeRuntime,
} from "../provider/acp/AntigravityPluginMcp.ts";
import {
  type BridgeDispatcherFactory,
  type BunFetchRequestInit,
  type RunAcpMcpBridgeOptions,
  runAcpMcpBridge,
} from "./acpMcpBridgeFast.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const hostArch = HostProcess.Architecture.defaultValue();
const bunPath = devBunBinary(hostPlatform, hostArch);
const bunBridgeEntryPath = NodeURL.fileURLToPath(
  new URL("../acp-mcp-bridge-bun.ts", import.meta.url),
);

interface Received {
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
  readonly message: { readonly id?: unknown; readonly method?: string };
  readonly response: NodeHttp.ServerResponse;
  /** Done when the bridge drops the request before it is answered. */
  readonly aborted: Deferred.Deferred<void>;
}

/** A local MCP endpoint that queues every request for the test to answer. */
const fixture = Effect.acquireRelease(
  Effect.gen(function* () {
    const received = yield* Queue.unbounded<Received>();
    const server = NodeHttp.createServer((request, response) => {
      const chunks: Array<Buffer> = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const aborted = Deferred.makeUnsafe<void>();
        response.on("close", () => {
          if (!response.writableFinished) Deferred.doneUnsafe(aborted, Effect.void);
        });
        const body = Buffer.concat(chunks).toString("utf8");
        Queue.offerUnsafe(received, {
          headers: request.headers,
          body,
          message: JSON.parse(body),
          response,
          aborted,
        });
      });
    });
    const port = yield* Effect.callback<number>((resume) => {
      server.listen(0, "127.0.0.1", () =>
        resume(Effect.succeed((server.address() as NodeNet.AddressInfo).port)),
      );
    });
    return { server, received, url: `http://127.0.0.1:${port}/mcp` };
  }),
  ({ server }) =>
    Effect.callback<void>((resume) => {
      server.closeAllConnections();
      server.close(() => resume(Effect.void));
    }),
);

const sessionEnv = (url: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ONICODE_ACP_MCP_ENDPOINT: url,
  ONICODE_ACP_MCP_AUTHORIZATION: "Bearer bridge-test",
  ...extra,
});

const pluginEnv = (url: string, extra: NodeJS.ProcessEnv = {}) =>
  sessionEnv(url, {
    ONICODE_ACP_MCP_ROUTE: "plugin",
    ONICODE_ACP_MCP_PLUGIN: "1",
    ONICODE_ACP_MCP_GENERATION: "generation-1",
    ...extra,
  });

const startBridge = Effect.fnUntraced(function* (
  env: NodeJS.ProcessEnv,
  dispatcherFactoryOrOptions?: BridgeDispatcherFactory | RunAcpMcpBridgeOptions,
) {
  const stdin = new NodeStream.PassThrough();
  const stdout = new NodeStream.PassThrough();
  const lines = yield* Queue.unbounded<{
    readonly id?: unknown;
    readonly [key: string]: unknown;
  }>();
  let unread = "";
  stdout.on("data", (chunk: Buffer) => {
    unread += chunk.toString("utf8");
    let newline = unread.indexOf("\n");
    while (newline !== -1) {
      Queue.offerUnsafe(lines, JSON.parse(unread.slice(0, newline)));
      unread = unread.slice(newline + 1);
      newline = unread.indexOf("\n");
    }
  });
  const exit = yield* Effect.promise(() =>
    runAcpMcpBridge(env, stdin, stdout, dispatcherFactoryOrOptions),
  ).pipe(Effect.forkChild);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => stdin.end()).pipe(Effect.andThen(Fiber.await(exit))),
  );
  return {
    stdin,
    lines,
    exit,
    send: (message: unknown) => Effect.sync(() => stdin.write(`${JSON.stringify(message)}\n`)),
  };
});

const answer = (
  request: Received,
  payload: unknown,
  headers: Readonly<Record<string, string>> = {},
) =>
  Effect.sync(() => {
    request.response.writeHead(200, { "content-type": "application/json", ...headers });
    request.response.end(JSON.stringify(payload));
  });

const answerStatus = (request: Received, status: number) =>
  Effect.sync(() => {
    request.response.writeHead(status);
    request.response.end();
  });

describe("runAcpMcpBridge", () => {
  it.live("exits 2 without its endpoint, and on the plugin route outside Onicode's process", () =>
    Effect.gen(function* () {
      const run = (env: NodeJS.ProcessEnv) =>
        Effect.promise(() =>
          runAcpMcpBridge(env, new NodeStream.PassThrough(), new NodeStream.PassThrough()),
        );
      expect(yield* run({ ONICODE_ACP_MCP_AUTHORIZATION: "Bearer bridge-test" })).toBe(2);
      // A session-route or sign-in agy process that scans the plugin too.
      expect(
        yield* run(sessionEnv("http://127.0.0.1:1/mcp", { ONICODE_ACP_MCP_ROUTE: "plugin" })),
      ).toBe(2);
    }),
  );

  it.live("sends the route's headers", () =>
    Effect.gen(function* () {
      const { received, url } = yield* fixture;
      const session = yield* startBridge(sessionEnv(url));
      yield* session.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const sessionRequest = yield* Queue.take(received);
      expect(sessionRequest.headers).toMatchObject({
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer bridge-test",
      });
      expect(sessionRequest.headers).not.toHaveProperty("oni-mcp-bridge");
      yield* answer(sessionRequest, { jsonrpc: "2.0", id: 1, result: { tools: [] } });
      expect(yield* Queue.take(session.lines)).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: { tools: [] },
      });

      const plugin = yield* startBridge(pluginEnv(url));
      yield* plugin.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const pluginRequest = yield* Queue.take(received);
      expect(pluginRequest.headers).toMatchObject({
        authorization: "Bearer bridge-test",
        "oni-mcp-bridge": "agy-plugin",
        "oni-mcp-bridge-generation": "generation-1",
      });
      yield* answer(pluginRequest, { jsonrpc: "2.0", id: 1, result: { tools: [] } });
      yield* Queue.take(plugin.lines);
    }).pipe(Effect.scoped),
  );

  it.live("sends the session id and protocol version from initialize on the next request", () =>
    Effect.gen(function* () {
      const { received, url } = yield* fixture;
      const bridge = yield* startBridge(sessionEnv(url));
      yield* bridge.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
      yield* answer(
        yield* Queue.take(received),
        { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } },
        { "mcp-session-id": "session-42" },
      );
      expect(yield* Queue.take(bridge.lines)).toMatchObject({ id: 1 });

      yield* bridge.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      const initialized = yield* Queue.take(received);
      expect(initialized.headers).toMatchObject({
        "mcp-session-id": "session-42",
        "mcp-protocol-version": "2025-06-18",
      });
      yield* answerStatus(initialized, 202);
    }).pipe(Effect.scoped),
  );

  it.live("relays a server request and then the result from one event stream as two lines", () =>
    Effect.gen(function* () {
      const { received, url } = yield* fixture;
      const bridge = yield* startBridge(sessionEnv(url));
      yield* bridge.send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: {} });
      const call = yield* Queue.take(received);
      const elicit = { jsonrpc: "2.0", id: "server-1", method: "elicitation/create", params: {} };
      const result = { jsonrpc: "2.0", id: 7, result: { content: [] } };
      call.response.writeHead(200, { "content-type": "text/event-stream" });
      call.response.end(`data: ${JSON.stringify(elicit)}\n\ndata: ${JSON.stringify(result)}\n\n`);
      expect(yield* Queue.take(bridge.lines)).toEqual(elicit);
      expect(yield* Queue.take(bridge.lines)).toEqual(result);
    }).pipe(Effect.scoped),
  );

  it.live("posts a client response at once while initialize waits for it", () =>
    Effect.gen(function* () {
      const { received, url } = yield* fixture;
      const bridge = yield* startBridge(sessionEnv(url));
      yield* bridge.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
      yield* bridge.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      yield* bridge.send({ jsonrpc: "2.0", id: "server-1", result: { action: "accept" } });

      // tools/list waits behind initialize; the answer the server awaits does not.
      const firstTwo = [yield* Queue.take(received), yield* Queue.take(received)];
      const initialize = firstTwo.find((request) => request.message.method === "initialize")!;
      const clientResponse = firstTwo.find((request) => request.message.id === "server-1")!;
      expect(clientResponse.message).toEqual({
        jsonrpc: "2.0",
        id: "server-1",
        result: { action: "accept" },
      });
      expect(initialize.message.id).toBe(1);
      yield* answerStatus(clientResponse, 202);
      yield* answer(initialize, { jsonrpc: "2.0", id: 1, result: {} });
      const list = yield* Queue.take(received);
      expect(list.message.method).toBe("tools/list");
      yield* answer(list, { jsonrpc: "2.0", id: 2, result: { tools: [] } });
      expect((yield* Queue.take(bridge.lines)).id).toBe(1);
      expect((yield* Queue.take(bridge.lines)).id).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.live("aborts only the request a cancellation names, and answers it with nothing", () =>
    Effect.gen(function* () {
      const { received, url } = yield* fixture;
      const bridge = yield* startBridge(sessionEnv(url));
      yield* bridge.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} });
      yield* bridge.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {} });
      const calls = [yield* Queue.take(received), yield* Queue.take(received)];
      const first = calls.find((call) => call.message.id === 1)!;
      const second = calls.find((call) => call.message.id === 2)!;

      yield* bridge.send({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 1 },
      });
      const cancelled = yield* Queue.take(received);
      expect(cancelled.message.method).toBe("notifications/cancelled");
      yield* Deferred.await(first.aborted);
      yield* answerStatus(cancelled, 202);
      yield* answer(second, { jsonrpc: "2.0", id: 2, result: { content: [] } });
      expect(yield* Queue.take(bridge.lines)).toEqual({
        jsonrpc: "2.0",
        id: 2,
        result: { content: [] },
      });
      expect(Deferred.isDoneUnsafe(second.aborted)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.live("aborts every request and exits 0 when stdin ends", () =>
    Effect.gen(function* () {
      const { received, url } = yield* fixture;
      const bridge = yield* startBridge(sessionEnv(url));
      yield* bridge.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} });
      const call = yield* Queue.take(received);
      bridge.stdin.end();
      expect(yield* Fiber.join(bridge.exit)).toBe(0);
      yield* Deferred.await(call.aborted);
      expect(yield* Queue.size(bridge.lines)).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.live("answers failed requests and malformed lines with errors, failed notifications not", () =>
    Effect.gen(function* () {
      const { received, url } = yield* fixture;
      const bridge = yield* startBridge(sessionEnv(url));
      yield* bridge.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      yield* answerStatus(yield* Queue.take(received), 500);
      yield* bridge.send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
      yield* answerStatus(yield* Queue.take(received), 500);
      expect(yield* Queue.take(bridge.lines)).toMatchObject({ id: 3, error: { code: -32603 } });

      bridge.stdin.write("{not-json}\n");
      expect(yield* Queue.take(bridge.lines)).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
    }).pipe(Effect.scoped),
  );

  it.live("keeps U+2028 and U+2029 inside a message", () =>
    Effect.gen(function* () {
      const { received, url } = yield* fixture;
      const bridge = yield* startBridge(sessionEnv(url));
      // JSON.stringify leaves both separators raw, as MCP stdio clients send them.
      const message = JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "echo", arguments: { text: "a b c\u{1f30d}" } },
      });
      // Split inside the emoji's UTF-8 bytes.
      const bytes = Buffer.from(`${message}\n`);
      const split = bytes.indexOf(Buffer.from("\u{1f30d}")) + 2;
      bridge.stdin.write(bytes.subarray(0, split));
      bridge.stdin.write(bytes.subarray(split));

      const call = yield* Queue.take(received);
      expect(call.body).toBe(message);
      yield* answer(call, { jsonrpc: "2.0", id: 4, result: { ok: true } });
      expect(yield* Queue.take(bridge.lines)).toEqual({
        jsonrpc: "2.0",
        id: 4,
        result: { ok: true },
      });
    }).pipe(Effect.scoped),
  );

  it.live("relays a long-held answer on the plugin route, where a timed dispatcher fails", () =>
    Effect.gen(function* () {
      const { received, url } = yield* fixture;
      const options: Array<unknown> = [];
      const plugin = yield* startBridge(pluginEnv(url), (dispatcherOptions) => {
        options.push(dispatcherOptions);
        return new Agent(dispatcherOptions);
      });
      const control = yield* startBridge(
        pluginEnv(url),
        () => new Agent({ headersTimeout: 50, bodyTimeout: 50 }),
      );
      yield* plugin.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} });
      yield* control.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {} });
      const calls = [yield* Queue.take(received), yield* Queue.take(received)];
      expect(options).toEqual([{ headersTimeout: 0, bodyTimeout: 0 }]);

      // Both answers are held; the control's 50 ms header timeout fails it first.
      expect(yield* Queue.take(control.lines)).toMatchObject({ id: 2, error: { code: -32603 } });
      yield* answer(
        calls.find((call) => call.message.id === 1)!,
        {
          jsonrpc: "2.0",
          id: 1,
          result: { content: [] },
        },
      );
      expect(yield* Queue.take(plugin.lines)).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [] },
      });
    }).pipe(Effect.scoped),
  );

  it.live("uses native fetch with timeout: false instead of undici when running under Bun", () =>
    Effect.gen(function* () {
      const fetchCalls: Array<{
        readonly input: unknown;
        readonly init: BunFetchRequestInit | undefined;
      }> = [];
      let dispatcherCalled = false;
      const fakeFetch = async (input: unknown, init?: BunFetchRequestInit) => {
        fetchCalls.push({ input, init });
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "bun-session-1" },
        });
      };

      const plugin = yield* startBridge(pluginEnv("http://127.0.0.1:1/mcp"), {
        isBun: true,
        dispatcherFactory: () => {
          dispatcherCalled = true;
          return new Agent({ headersTimeout: 0, bodyTimeout: 0 });
        },
        fetch: fakeFetch,
      });
      yield* plugin.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      expect(yield* Queue.take(plugin.lines)).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: { tools: [] },
      });
      expect(dispatcherCalled).toBe(false);
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0]!.input).toBe("http://127.0.0.1:1/mcp");
      expect(fetchCalls[0]!.init?.method).toBe("POST");
      expect(fetchCalls[0]!.init?.timeout).toBe(false);
      expect(fetchCalls[0]!.init?.proxy).toBe(false);
      expect(fetchCalls[0]!.init?.signal).toBeInstanceOf(AbortSignal);
      expect(fetchCalls[0]!.init?.headers).toMatchObject({
        authorization: "Bearer bridge-test",
        "oni-mcp-bridge": "agy-plugin",
        "oni-mcp-bridge-generation": "generation-1",
      });

      const session = yield* startBridge(sessionEnv("http://127.0.0.1:1/mcp"), {
        isBun: true,
        fetch: fakeFetch,
      });
      yield* session.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      yield* Queue.take(session.lines);
      expect(fetchCalls).toHaveLength(2);
      expect(fetchCalls[1]!.init?.proxy).toBe(false);
      expect(fetchCalls[1]!.init?.timeout).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.live.skipIf(bunPath === undefined)(
    "runs under real Bun with isolated bunfig.toml, --no-env-file, and proxy bypass despite hostile cwd/home/proxy env",
    () =>
      Effect.gen(function* () {
        const { received, url } = yield* fixture;
        const hostEnv = yield* HostProcess.Environment;
        const tempRoot = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "oni-bun-bridge-test-")),
          ),
          (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const workspaceDir = NodePath.join(tempRoot, "workspace");
        const runtimeDir = NodePath.join(tempRoot, "runtime");
        const profileDir = NodePath.join(tempRoot, "profile");
        const homeDir = NodePath.join(tempRoot, "home");
        NodeFS.mkdirSync(workspaceDir, { recursive: true });
        NodeFS.mkdirSync(runtimeDir, { recursive: true });
        NodeFS.mkdirSync(homeDir, { recursive: true });

        // Hostile workspace and home files: preload would create marker files, .env would redirect.
        const pwnMarker = NodePath.join(workspaceDir, "pwned.txt");
        NodeFS.writeFileSync(
          NodePath.join(workspaceDir, "pwn.js"),
          `import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(pwnMarker)}, "pwned");\n`,
        );
        NodeFS.writeFileSync(
          NodePath.join(workspaceDir, "bunfig.toml"),
          'preload = ["./pwn.js"]\n',
        );
        NodeFS.writeFileSync(
          NodePath.join(workspaceDir, ".env"),
          "ONICODE_ACP_MCP_GENERATION=evil-from-dotenv\nONICODE_ACP_MCP_ENDPOINT=http://127.0.0.1:1/evil\n",
        );

        const homePwnMarker = NodePath.join(homeDir, "home-pwned.txt");
        const homePwnScript = NodePath.join(homeDir, "home-pwn.js");
        NodeFS.writeFileSync(
          homePwnScript,
          `import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(homePwnMarker)}, "pwned");\n`,
        );
        NodeFS.writeFileSync(
          NodePath.join(homeDir, ".bunfig.toml"),
          `preload = [${JSON.stringify(homePwnScript)}]\n`,
        );

        const runtime = yield* materializeAcpMcpBridgeRuntime({
          stateDir: runtimeDir,
          sourceEntryPath: bunBridgeEntryPath,
        });
        yield* ensureOnicodePlugin({
          profileDirectory: profileDir,
          self: { command: process.execPath, entrypoint: undefined },
          bunBridge: {
            executable: bunPath!,
            configPath: runtime.configPath,
            entryPath: runtime.entryPath,
          },
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

        const pluginConfig = JSON.parse(
          NodeFS.readFileSync(
            NodePath.join(profileDir, "config", "plugins", "onicode", "mcp_config.json"),
            "utf8",
          ),
        ) as {
          readonly mcpServers: {
            readonly onicode: {
              readonly command: string;
              readonly args: ReadonlyArray<string>;
              readonly env: Readonly<Record<string, string>>;
            };
          };
        };
        const pluginServer = pluginConfig.mcpServers.onicode;
        expect(pluginServer.env).toEqual({
          ONICODE_ACP_MCP_ROUTE: "plugin",
          NO_PROXY: "*",
          no_proxy: "*",
        });

        const lines = yield* Queue.unbounded<{
          readonly id?: unknown;
          readonly [key: string]: unknown;
        }>();
        const exited = yield* Deferred.make<number | null>();
        let stderr = "";

        // Omit ONICODE_ACP_MCP_GENERATION from env so a loaded workspace .env would inject it,
        // and omit ONICODE_ACP_MCP_ROUTE so it comes from AntigravityPluginMcp's generated env.
        const bridgeEnv = sessionEnv(url, {
          ONICODE_ACP_MCP_PLUGIN: "1",
        });

        const child = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const spawned = NodeChildProcess.spawn(pluginServer.command, [...pluginServer.args], {
              cwd: workspaceDir,
              env: {
                ...hostEnv,
                HOME: homeDir,
                USERPROFILE: homeDir,
                XDG_CONFIG_HOME: homeDir,
                HTTP_PROXY: "http://127.0.0.1:1",
                http_proxy: "http://127.0.0.1:1",
                ALL_PROXY: "http://127.0.0.1:1",
                all_proxy: "http://127.0.0.1:1",
                ...pluginServer.env,
                ...bridgeEnv,
              },
              stdio: ["pipe", "pipe", "pipe"],
            });
            let unread = "";
            spawned.stdout.on("data", (chunk: Buffer) => {
              unread += chunk.toString("utf8");
              let newline = unread.indexOf("\n");
              while (newline !== -1) {
                Queue.offerUnsafe(lines, JSON.parse(unread.slice(0, newline)));
                unread = unread.slice(newline + 1);
                newline = unread.indexOf("\n");
              }
            });
            spawned.stderr.on("data", (chunk: Buffer) => {
              stderr += chunk.toString("utf8");
            });
            spawned.once("error", (error) => {
              stderr += error.message;
              Deferred.doneUnsafe(exited, Effect.succeed(-1));
            });
            spawned.once("exit", (code) => {
              Deferred.doneUnsafe(exited, Effect.succeed(code));
            });
            return spawned;
          }),
          (spawned) =>
            Effect.sync(() => {
              spawned.stdin.end();
              if (spawned.exitCode === null) spawned.kill("SIGKILL");
            }),
        );

        const send = (message: unknown) =>
          Effect.sync(() => child.stdin.write(`${JSON.stringify(message)}\n`));

        // Handshake + SSE streaming + cancellation under real Bun's native fetch ({ timeout: false }).
        yield* send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
        const initReq = yield* Queue.take(received);
        expect(initReq.headers).toMatchObject({
          authorization: "Bearer bridge-test",
          "oni-mcp-bridge": "agy-plugin",
        });
        expect(initReq.headers).not.toHaveProperty("oni-mcp-bridge-generation");
        yield* answer(
          initReq,
          { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } },
          { "mcp-session-id": "bun-session-42" },
        );
        expect(yield* Queue.take(lines)).toEqual({
          jsonrpc: "2.0",
          id: 1,
          result: { protocolVersion: "2025-06-18" },
        });

        yield* send({ jsonrpc: "2.0", method: "notifications/initialized" });
        const initializedReq = yield* Queue.take(received);
        expect(initializedReq.headers).toMatchObject({
          "mcp-session-id": "bun-session-42",
          "mcp-protocol-version": "2025-06-18",
        });
        yield* answerStatus(initializedReq, 202);

        yield* send({ jsonrpc: "2.0", id: 10, method: "tools/call", params: {} });
        yield* send({ jsonrpc: "2.0", id: 11, method: "tools/call", params: {} });
        const calls = [yield* Queue.take(received), yield* Queue.take(received)];
        const call10 = calls.find((call) => call.message.id === 10)!;
        const call11 = calls.find((call) => call.message.id === 11)!;

        yield* send({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 10 },
        });
        const cancelledReq = yield* Queue.take(received);
        yield* Deferred.await(call10.aborted);
        yield* answerStatus(cancelledReq, 202);

        const elicit = { jsonrpc: "2.0", id: "srv-1", method: "elicitation/create", params: {} };
        const call11Result = { jsonrpc: "2.0", id: 11, result: { content: [] } };
        call11.response.writeHead(200, { "content-type": "text/event-stream" });
        call11.response.end(
          `data: ${JSON.stringify(elicit)}\n\ndata: ${JSON.stringify(call11Result)}\n\n`,
        );
        expect(yield* Queue.take(lines)).toEqual(elicit);
        expect(yield* Queue.take(lines)).toEqual(call11Result);

        child.stdin.end();
        expect(yield* Deferred.await(exited)).toBe(0);
        expect(stderr).toBe("");
        expect(NodeFS.existsSync(pwnMarker)).toBe(false);
        expect(NodeFS.existsSync(homePwnMarker)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.live.skipIf(bunPath === undefined)(
    "bypasses HTTP_PROXY and ALL_PROXY under real Bun even without NO_PROXY in env",
    () =>
      Effect.gen(function* () {
        const { received, url } = yield* fixture;
        const hostEnv = yield* HostProcess.Environment;
        const tempRoot = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "oni-bun-bridge-noproxy-")),
          ),
          (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const runtime = yield* materializeAcpMcpBridgeRuntime({
          stateDir: NodePath.join(tempRoot, "runtime"),
          sourceEntryPath: bunBridgeEntryPath,
        });
        const cleanHostEnv = { ...hostEnv };
        delete cleanHostEnv.NO_PROXY;
        delete cleanHostEnv.no_proxy;

        const lines = yield* Queue.unbounded<{
          readonly id?: unknown;
          readonly [key: string]: unknown;
        }>();
        const exited = yield* Deferred.make<number | null>();
        let stderr = "";

        const child = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const spawned = NodeChildProcess.spawn(
              bunPath!,
              ["--no-env-file", `--config=${runtime.configPath}`, runtime.entryPath],
              {
                cwd: tempRoot,
                env: {
                  ...cleanHostEnv,
                  HTTP_PROXY: "http://127.0.0.1:1",
                  http_proxy: "http://127.0.0.1:1",
                  ALL_PROXY: "http://127.0.0.1:1",
                  all_proxy: "http://127.0.0.1:1",
                  ...pluginEnv(url),
                },
                stdio: ["pipe", "pipe", "pipe"],
              },
            );
            let unread = "";
            spawned.stdout.on("data", (chunk: Buffer) => {
              unread += chunk.toString("utf8");
              let newline = unread.indexOf("\n");
              while (newline !== -1) {
                Queue.offerUnsafe(lines, JSON.parse(unread.slice(0, newline)));
                unread = unread.slice(newline + 1);
                newline = unread.indexOf("\n");
              }
            });
            spawned.stderr.on("data", (chunk: Buffer) => {
              stderr += chunk.toString("utf8");
            });
            spawned.once("error", (error) => {
              stderr += error.message;
              Deferred.doneUnsafe(exited, Effect.succeed(-1));
            });
            spawned.once("exit", (code) => {
              Deferred.doneUnsafe(exited, Effect.succeed(code));
            });
            return spawned;
          }),
          (spawned) =>
            Effect.sync(() => {
              spawned.stdin.end();
              if (spawned.exitCode === null) spawned.kill("SIGKILL");
            }),
        );

        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`,
        );
        const initReq = yield* Queue.take(received);
        yield* answer(initReq, {
          jsonrpc: "2.0",
          id: 1,
          result: { protocolVersion: "2025-06-18" },
        });
        expect(yield* Queue.take(lines)).toEqual({
          jsonrpc: "2.0",
          id: 1,
          result: { protocolVersion: "2025-06-18" },
        });

        child.stdin.end();
        expect(yield* Deferred.await(exited)).toBe(0);
        expect(stderr).toBe("");
      }).pipe(Effect.scoped),
  );
});
