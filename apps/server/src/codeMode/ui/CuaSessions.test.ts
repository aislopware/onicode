import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ExecId, ThreadId } from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { ComputerService, type DaemonEndpoint } from "../../computer/ComputerService.ts";
import { HubExecControl } from "../HubExecControl.ts";
import * as CuaSessions from "./CuaSessions.ts";

// A cua-driver stand-in: `mcp --embedded --socket <config>` serves the tools its JSON config names.
// `echo` answers its process id, socket and arguments; `hang` never answers; `die` exits;
// `die_once` exits only while its marker file exists; `reconnect_*` and `forward_*` reply with
// cua-driver 0.76+'s embedded-proxy JSON-RPC -32603 errors without exiting.
const FAKE_DRIVER = String.raw`
const fs = require("node:fs");
const config = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf("--socket") + 1], "utf8"));
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim() !== "") handle(JSON.parse(line));
  }
});
const handle = (message) => {
  if (message.method === "initialize")
    return send({ id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-cua", version: "0" } } });
  if (message.method === "tools/list")
    return send({ id: message.id, result: { tools: config.tools.map((name) => ({ name, inputSchema: { type: "object" } })) } });
  if (message.method !== "tools/call") return;
  const { name, arguments: args } = message.params;
  if (name === "hang") return;
  if (name === "die") process.exit(1);
  if (name === "die_once" && fs.existsSync(config.marker)) { fs.rmSync(config.marker); process.exit(1); }
  if (name === "reconnect_fail")
    return send({ id: message.id, error: { code: -32603, message: "reconnecting to daemon: no Cua Driver daemon listening on " + config.socket } });
  if (name === "reconnect_once" && fs.existsSync(config.marker)) {
    fs.rmSync(config.marker);
    return send({ id: message.id, error: { code: -32603, message: "reconnecting to daemon: no Cua Driver daemon listening on " + config.socket } });
  }
  if (name === "forward_closed_fail")
    return send({ id: message.id, error: { code: -32603, message: "daemon transport error forwarding \x60" + name + "\x60: daemon closed connection without response" } });
  if (name === "forward_closed_once" && fs.existsSync(config.marker)) {
    fs.rmSync(config.marker);
    return send({ id: message.id, error: { code: -32603, message: "daemon transport error forwarding \x60" + name + "\x60: daemon closed connection without response" } });
  }
  if (name === "forward_timeout")
    return send({ id: message.id, error: { code: -32603, message: "daemon transport error forwarding \x60" + name + "\x60: timed out after 150s waiting for daemon response" } });
  if (name === "internal_error")
    return send({ id: message.id, error: { code: -32603, message: "unexpected internal error (not reconnecting to daemon: prefix)" } });
  const structuredContent = { pid: process.pid, socket: config.socket, args };
  send({ id: message.id, result: { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent } });
};
`;

const Echo = Schema.Struct({
  pid: Schema.Number,
  socket: Schema.String,
  args: Schema.Record(Schema.String, Schema.Unknown),
});
const decodeEcho = Schema.decodeUnknownEffect(Echo);

const harness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-cua-sessions-" });
  const executable = path.join(dir, "cua-driver");
  yield* fs.writeFileString(executable, `#!${process.execPath}\n${FAKE_DRIVER}`);
  yield* fs.chmod(executable, 0o755);
  const marker = path.join(dir, "die-once");
  const socketFor = Effect.fn("test.socketFor")(function* (
    generation: number,
    tools: ReadonlyArray<string>,
  ) {
    const socket = path.join(dir, `d${generation}.json`);
    yield* fs.writeFileString(socket, JSON.stringify({ socket: `d${generation}`, tools, marker }));
    return socket;
  });
  const tools = [
    "echo",
    "hang",
    "die",
    "die_once",
    "reconnect_once",
    "reconnect_fail",
    "forward_closed_once",
    "forward_closed_fail",
    "forward_timeout",
    "internal_error",
  ];
  const daemon: { current: DaemonEndpoint } = {
    current: {
      executable,
      endpoint: yield* socketFor(1, tools),
      generation: 1,
      permissionMode: "standard",
      permissions: null,
    },
  };
  const changes = yield* PubSub.unbounded<number>();
  /** Restarts the daemon on a new socket and reports the generation that ended. */
  const restart = Effect.fn("test.restart")(function* (nextTools = tools) {
    const ended = daemon.current.generation;
    daemon.current = {
      ...daemon.current,
      generation: ended + 1,
      endpoint: yield* socketFor(ended + 1, nextTools),
    };
    yield* PubSub.publish(changes, ended);
  });
  const layer = CuaSessions.layer.pipe(
    Layer.provide(
      Layer.mock(ComputerService)({
        daemonEndpoint: Effect.sync(() => daemon.current),
        changes: Stream.fromPubSub(changes),
      }),
    ),
    Layer.provide(Layer.mock(HubExecControl)({ events: Stream.never })),
  );
  return { daemon, restart, layer, marker, socketFor };
});

const thread = ThreadId.make("thread-a");
const exec = ExecId.make("exec-1");

const call = (input: Partial<CuaSessions.CuaCall> = {}) =>
  Effect.gen(function* () {
    const sessions = yield* CuaSessions.CuaSessions;
    return yield* sessions.call({
      threadId: thread,
      execId: exec,
      access: "read",
      tool: "echo",
      args: {},
      ...input,
    });
  });

const echo = (input: Partial<CuaSessions.CuaCall> = {}) =>
  call(input).pipe(
    Effect.flatMap((result) => decodeEcho(result.structuredContent)),
    Effect.orDie,
  );

const withSessions = <A, E>(
  body: (
    h: Effect.Success<typeof harness>,
  ) => Effect.Effect<A, E, CuaSessions.CuaSessions | FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const h = yield* harness;
    return yield* body(h).pipe(Effect.provide(h.layer));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

describe("CuaSessions", () => {
  it.effect("calls the running daemon in one cua session per thread", () =>
    withSessions(() =>
      Effect.gen(function* () {
        const first = yield* echo({ args: { pid: 7 } });
        const again = yield* echo();
        const other = yield* echo({ threadId: ThreadId.make("thread-b") });
        expect(first.socket).toBe("d1");
        expect(first.args).toEqual({
          pid: 7,
          session: expect.stringMatching(/^oni-[0-9a-f]{16}$/),
        });
        expect(again).toEqual({ ...first, args: { session: first.args["session"] } });
        expect(other.args["session"]).not.toBe(first.args["session"]);
        expect(other.pid).not.toBe(first.pid);
      }),
    ),
  );

  it.effect("closes a client once the change stream names its generation", () =>
    withSessions((h) =>
      Effect.gen(function* () {
        const before = yield* echo();
        yield* h.restart();
        const after = yield* echo({ execId: ExecId.make("exec-2") });
        expect(after.socket).toBe("d2");
        expect(after.pid).not.toBe(before.pid);
      }),
    ),
  );

  it.effect(
    "fails a later write of the same exec after a restart until it reads again, per exec",
    () =>
      withSessions((h) =>
        Effect.gen(function* () {
          const background = ExecId.make("exec-2");
          yield* echo();
          yield* echo({ execId: background });
          yield* h.restart();
          // The thread's other exec reading the new daemon does not re-arm this one.
          expect((yield* echo({ execId: background })).socket).toBe("d2");
          const error = yield* call({ access: "write" }).pipe(Effect.flip);
          expect(error).toMatchObject({
            code: "unavailable",
            reason: "driver_restarted",
            data: { dispatched: "no" },
          });
          // Retrying the refused write does not get it through either.
          expect(yield* call({ access: "write" }).pipe(Effect.flip)).toMatchObject({
            reason: "driver_restarted",
          });
          expect((yield* echo()).socket).toBe("d2");
          expect((yield* echo({ access: "write" })).socket).toBe("d2");
          expect((yield* echo({ access: "write", execId: ExecId.make("exec-3") })).socket).toBe(
            "d2",
          );
        }),
      ),
  );

  it.effect("fails driver_tool_missing for a tool the live driver does not list", () =>
    withSessions((h) =>
      Effect.gen(function* () {
        yield* h.restart(["echo"]);
        const error = yield* call({ tool: "hang" }).pipe(Effect.flip);
        expect(error).toMatchObject({
          code: "unavailable",
          reason: "driver_tool_missing",
          tool: "hang",
        });
      }),
    ),
  );

  it.effect("retries a read once on a lost connection and fails a write that may have landed", () =>
    withSessions((h) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const before = yield* echo();
        yield* fs.writeFileString(h.marker, "");
        const retried = yield* call({ tool: "die_once" });
        expect(retried.isError).toBeUndefined();
        expect((yield* echo()).pid).not.toBe(before.pid);
        const error = yield* call({ tool: "die", access: "write" }).pipe(Effect.flip);
        expect(error).toMatchObject({
          code: "unavailable",
          reason: "driver_restarted",
          data: { dispatched: "unknown" },
        });
      }),
    ),
  );

  it.effect(
    "treats embedded proxy -32603 reconnect and in-flight transport loss as connection loss while keeping timeouts as upstream_error",
    () =>
      withSessions((h) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const first = yield* echo();

          // Pre-forward reconnect failure: read retries once; write reports dispatched: "no" and invalidates client.
          yield* fs.writeFileString(h.marker, "");
          expect((yield* call({ tool: "reconnect_once" })).isError).toBeUndefined();
          const afterReadReconnect = yield* echo();
          expect(afterReadReconnect.pid).not.toBe(first.pid);
          expect(
            yield* call({ tool: "reconnect_fail", access: "write" }).pipe(Effect.flip),
          ).toMatchObject({
            code: "unavailable",
            reason: "driver_restarted",
            data: { dispatched: "no" },
          });
          const afterWriteReconnect = yield* echo();
          expect(afterWriteReconnect.pid).not.toBe(afterReadReconnect.pid);

          // In-flight daemon transport loss: read retries once; write reports dispatched: "unknown" and invalidates client.
          yield* fs.writeFileString(h.marker, "");
          expect((yield* call({ tool: "forward_closed_once" })).isError).toBeUndefined();
          const afterReadForward = yield* echo();
          expect(afterReadForward.pid).not.toBe(afterWriteReconnect.pid);
          expect(
            yield* call({ tool: "forward_closed_fail", access: "write" }).pipe(Effect.flip),
          ).toMatchObject({
            code: "unavailable",
            reason: "driver_restarted",
            data: { dispatched: "unknown" },
          });
          const afterWriteForward = yield* echo();
          expect(afterWriteForward.pid).not.toBe(afterReadForward.pid);

          // Non-restart -32603 errors (daemon timeout and generic errors) stay upstream_error and keep the live client.
          expect(yield* call({ tool: "forward_timeout" }).pipe(Effect.flip)).toMatchObject({
            code: "upstream_error",
            tool: "forward_timeout",
          });
          expect((yield* echo()).pid).toBe(afterWriteForward.pid);
          expect(yield* call({ tool: "internal_error" }).pipe(Effect.flip)).toMatchObject({
            code: "upstream_error",
            tool: "internal_error",
          });
          expect((yield* echo()).pid).toBe(afterWriteForward.pid);
        }),
      ),
  );

  it.effect("refuses before cua when macOS Accessibility or Screen Recording is off", () =>
    withSessions((h) =>
      Effect.gen(function* () {
        h.daemon.current = {
          ...h.daemon.current,
          permissions: { accessibility: false, screenRecording: true },
        };
        const error = yield* call().pipe(Effect.flip);
        expect(error).toMatchObject({
          code: "permission_denied",
          reason: "host_authorization",
          hint: expect.stringContaining("Settings → Devices → Computer"),
        });
      }),
    ),
  );

  it.effect("closes an idle client after 5 minutes, and on close", () =>
    withSessions(() =>
      Effect.gen(function* () {
        const sessions = yield* CuaSessions.CuaSessions;
        const first = yield* echo();
        yield* TestClock.adjust("4 minutes");
        expect((yield* echo()).pid).toBe(first.pid);
        yield* TestClock.adjust("5 minutes");
        const second = yield* echo();
        expect(second.pid).not.toBe(first.pid);
        yield* sessions.close(thread);
        expect((yield* echo()).pid).not.toBe(second.pid);
      }),
    ),
  );

  it.effect("keeps the client when an in-flight call is interrupted", () =>
    withSessions(() =>
      Effect.gen(function* () {
        const first = yield* echo();
        const fiber = yield* call({ tool: "hang" }).pipe(Effect.forkChild);
        yield* Fiber.interrupt(fiber);
        expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
        expect((yield* echo()).pid).toBe(first.pid);
      }),
    ),
  );
});
