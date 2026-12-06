// @effect-diagnostics nodeBuiltinImport:off globalJsonInEffect:off
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import { Agent } from "undici";

import { type BridgeDispatcherFactory, runAcpMcpBridge } from "./acpMcpBridgeFast.ts";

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
  dispatcherFactory?: BridgeDispatcherFactory,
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
    runAcpMcpBridge(env, stdin, stdout, dispatcherFactory),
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
      const session = yield* startBridge(
        sessionEnv(url, { ONICODE_ACP_MCP_TOOL_EXPOSURE: "deferred-proxy" }),
      );
      yield* session.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const sessionRequest = yield* Queue.take(received);
      expect(sessionRequest.headers).toMatchObject({
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer bridge-test",
        "oni-tool-exposure": "deferred-proxy",
      });
      expect(sessionRequest.headers).not.toHaveProperty("oni-mcp-bridge");
      yield* answer(sessionRequest, { jsonrpc: "2.0", id: 1, result: { tools: [] } });
      expect(yield* Queue.take(session.lines)).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: { tools: [] },
      });

      const plugin = yield* startBridge(
        pluginEnv(url, { ONICODE_ACP_MCP_TOOL_EXPOSURE: "deferred-proxy" }),
      );
      yield* plugin.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const pluginRequest = yield* Queue.take(received);
      expect(pluginRequest.headers).toMatchObject({
        authorization: "Bearer bridge-test",
        "oni-mcp-bridge": "agy-plugin",
        "oni-mcp-bridge-generation": "generation-1",
      });
      expect(pluginRequest.headers).not.toHaveProperty("oni-tool-exposure");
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
});
