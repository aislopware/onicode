import { oniError, type ExecId, type OniError, type ThreadId } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as RcMap from "effect/RcMap";
import * as Stream from "effect/Stream";
import * as McpClient from "effect/ai/McpClient";
import type * as McpClientError from "effect/ai/McpClientError";
import * as McpProtocol from "effect/ai/McpProtocol";
import type * as McpSchema from "effect/ai/McpSchema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import packageJson from "../../../package.json" with { type: "json" };
import { ComputerService, driverSpawnEnvironment } from "../../computer/ComputerService.ts";
import { HubExecControl } from "../HubExecControl.ts";
import type { CuaAccess } from "./cuaTable.ts";

export interface CuaCall {
  readonly threadId: ThreadId;
  /** Restarts are judged per exec: the exec's earlier reads and tokens belong to the old daemon. */
  readonly execId: ExecId;
  readonly access: CuaAccess;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export class CuaSessions extends Context.Service<
  CuaSessions,
  {
    /**
     * Calls one cua tool in the thread's own cua session. Tool-reported errors come back as
     * results (`isError`); the caller maps cua's codes.
     */
    readonly call: (input: CuaCall) => Effect.Effect<McpSchema.CallToolResult, OniError>;
    /** Closes the thread's client, as on archive or delete. */
    readonly close: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("onicode/codeMode/ui/CuaSessions") {}

const IDLE_TIME_TO_LIVE = "5 minutes";

interface Entry {
  readonly client: McpClient.McpClient;
  readonly generation: number;
  readonly tools: ReadonlyMap<string, McpSchema.Tool>;
}

const restarted = (detail: string, data?: unknown) =>
  oniError("unavailable", `cua-driver restarted ${detail}.`, {
    reason: "driver_restarted",
    hint: "observe again before acting",
    ...(data === undefined ? {} : { data }),
  });

// cua-driver 0.76+ keeps the embedded MCP proxy's stdio open after control-socket EOF and
// reports a lost daemon as JSON-RPC -32603: pre-forward ("reconnecting to daemon: ...") or
// mid-call ("daemon transport error forwarding `<tool>`: ..."). Timeouts mean the daemon may
// still be running the request, so they stay upstream_error rather than invalidating the client.
const isPreForwardReconnect = (error: McpClientError.McpClientError) =>
  error.reason._tag === "ProtocolError" &&
  error.reason.code === -32603 &&
  (error.reason.description?.startsWith("reconnecting to daemon:") ?? false);

const isTransportForwardLoss = (error: McpClientError.McpClientError) =>
  error.reason._tag === "ProtocolError" &&
  error.reason.code === -32603 &&
  (error.reason.description?.startsWith("daemon transport error forwarding ") ?? false) &&
  !error.reason.description!.includes("timed out after ");

const isConnectionLoss = (error: McpClientError.McpClientError) =>
  error.reason._tag === "ClosedError" ||
  error.reason._tag === "TransportError" ||
  isPreForwardReconnect(error) ||
  isTransportForwardLoss(error);

const make = Effect.gen(function* () {
  const computer = yield* ComputerService;
  const execs = yield* HubExecControl;
  const digest = yield* Digest.Digest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const generations = new Map<ThreadId, number>();
  const labels = new Map<ThreadId, string>();

  // The cua session holds the thread's cursor, element tokens and grants.
  const sessionLabel = Effect.fn("CuaSessions.sessionLabel")(function* (threadId: ThreadId) {
    const known = labels.get(threadId);
    if (known !== undefined) return known;
    const hash = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(threadId))
      .pipe(Effect.map(Hex.encode), Effect.orDie);
    const label = `oni-${hash.slice(0, 16)}`;
    labels.set(threadId, label);
    return label;
  });
  /** The daemon generation each live exec last read from. */
  const seen = new Map<ExecId, { readonly threadId: ThreadId; readonly generation: number }>();
  yield* execs.events.pipe(
    Stream.runForEach((event) =>
      Effect.sync(() => {
        if (event._tag === "ExecEnded") seen.delete(event.execId);
      }),
    ),
    Effect.forkScoped,
  );

  const endpoint = computer.daemonEndpoint.pipe(
    Effect.mapError((error) => oniError("unavailable", error.message)),
  );

  const open = Effect.fn("CuaSessions.open")(
    function* (threadId: ThreadId) {
      const daemon = yield* endpoint;
      const transport = yield* McpClient.stdio({
        command: ChildProcess.make(
          daemon.executable,
          ["mcp", "--embedded", "--socket", daemon.endpoint],
          // Without extendEnv the driver would start with no PATH or HOME.
          { env: yield* driverSpawnEnvironment(), extendEnv: true },
        ),
        protocol: McpProtocol.v2025_06_18,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      const client = yield* McpClient.make({
        name: "onicode-code-mode",
        version: packageJson.version,
      }).pipe(Effect.provideService(McpClient.Transport, transport));
      const tools = yield* client.listTools();
      generations.set(threadId, daemon.generation);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (generations.get(threadId) === daemon.generation) generations.delete(threadId);
        }),
      );
      return {
        client,
        generation: daemon.generation,
        tools: new Map(tools.map((tool) => [tool.name, tool])),
      } satisfies Entry;
    },
    Effect.catchTags({
      McpClientError: (error) =>
        Effect.fail(oniError("unavailable", `Could not connect to cua-driver: ${error.message}`)),
    }),
  );

  const clients = yield* RcMap.make({ lookup: open, idleTimeToLive: IDLE_TIME_TO_LIVE });

  const closeThrough = Effect.fn("CuaSessions.closeThrough")(function* (ended: number) {
    for (const [threadId, generation] of Array.from(generations))
      if (generation <= ended) yield* RcMap.invalidate(clients, threadId);
  });
  yield* computer.changes.pipe(Stream.runForEach(closeThrough), Effect.forkScoped);

  const attempt = Effect.fn("CuaSessions.attempt")(function* (input: CuaCall, generation: number) {
    let entry = yield* RcMap.get(clients, input.threadId);
    if (entry.generation < generation) {
      yield* RcMap.invalidate(clients, input.threadId);
      entry = yield* RcMap.get(clients, input.threadId);
    }
    const tool = entry.tools.get(input.tool);
    if (tool === undefined)
      return yield* oniError("unavailable", `cua-driver does not offer ${input.tool}.`, {
        reason: "driver_tool_missing",
        tool: input.tool,
      });
    return yield* entry.client
      .callTool({
        tool,
        arguments: { ...input.args, session: yield* sessionLabel(input.threadId) },
      })
      .pipe(
        Effect.tapError((error) =>
          isConnectionLoss(error) ? RcMap.invalidate(clients, input.threadId) : Effect.void,
        ),
      );
  }, Effect.scoped);

  const upstream = (input: CuaCall, error: McpClientError.McpClientError) =>
    oniError("upstream_error", error.message, { tool: input.tool });

  // A lost connection is a restart the daemon has not reported yet: a read retries once on a
  // fresh client, a write may have landed and fails.
  const recover = Effect.fn("CuaSessions.recover")(function* (
    input: CuaCall,
    generation: number,
    error: McpClientError.McpClientError,
  ) {
    if (!isConnectionLoss(error)) return yield* upstream(input, error);
    if (input.access === "write")
      return yield* restarted("during the call", {
        dispatched: isPreForwardReconnect(error) ? "no" : "unknown",
      });
    return yield* attempt(input, generation).pipe(
      Effect.catchTags({
        McpClientError: (again) =>
          Effect.fail(
            isConnectionLoss(again) ? restarted("during the call") : upstream(input, again),
          ),
      }),
    );
  });

  const call = Effect.fn("CuaSessions.call")(function* (input: CuaCall) {
    const daemon = yield* endpoint;
    if (
      daemon.permissions !== null &&
      (!daemon.permissions.accessibility || !daemon.permissions.screenRecording)
    )
      return yield* oniError(
        "permission_denied",
        "cua-driver needs Accessibility and Screen Recording permission on this Mac.",
        {
          reason: "host_authorization",
          // The daemon keeps the grants it started with; that settings page starts a new one.
          hint: "grant them in System Settings → Privacy & Security, then open Onicode's Settings → Devices → Computer so the driver picks them up",
        },
      );
    // A refused write leaves the exec on the old generation: only a read re-arms it.
    const previous = seen.get(input.execId);
    if (
      input.access === "write" &&
      previous !== undefined &&
      previous.generation < daemon.generation
    )
      return yield* restarted("since this script's last call", { dispatched: "no" });
    seen.set(input.execId, { threadId: input.threadId, generation: daemon.generation });
    return yield* attempt(input, daemon.generation).pipe(
      Effect.catchTags({ McpClientError: (error) => recover(input, daemon.generation, error) }),
    );
  });

  const close = Effect.fn("CuaSessions.close")(function* (threadId: ThreadId) {
    for (const [execId, entry] of seen) if (entry.threadId === threadId) seen.delete(execId);
    labels.delete(threadId);
    yield* RcMap.invalidate(clients, threadId);
  });

  return CuaSessions.of({ call, close });
});

export const layer = Layer.effect(CuaSessions, make);
