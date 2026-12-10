import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";

import { makeIpcPair } from "../testing/inMemoryIpc.ts";
import { ObuWorkerError } from "./errors.ts";
import { FRAME_CAP } from "./ipcEnvelope.ts";
import { makeClientProtocol, makeLink, makeServerProtocol } from "./ipcProtocol.ts";

const TestRpcs = RpcGroup.make(
  Rpc.make("Echo", {
    payload: { text: Schema.String },
    success: Schema.String,
    error: ObuWorkerError,
  }),
  Rpc.make("Refuse", { success: Schema.String, error: ObuWorkerError }),
  Rpc.make("Big", {
    payload: { bytes: Schema.Number },
    success: Schema.String,
    error: ObuWorkerError,
  }),
  Rpc.make("Hang", { success: Schema.String, error: ObuWorkerError }),
);

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

/** A worker serving `TestRpcs` on the forward channel and a server calling it, over one pair. */
const connected = Effect.gen(function* () {
  const pair = makeIpcPair();
  const interrupted = yield* Deferred.make<void>();
  const workerLink = yield* makeLink(pair.worker);
  const serverLink = yield* makeLink(pair.server);
  const serverProtocol = yield* makeServerProtocol(workerLink, "f", { capped: new Set(["Big"]) });
  yield* RpcServer.make(TestRpcs).pipe(
    Effect.provide(
      TestRpcs.toLayer({
        Echo: ({ text }) => Effect.succeed(text),
        Refuse: () =>
          Effect.fail(
            new ObuWorkerError({
              code: "COVERED",
              message: "covered by a dialog",
              dispatched: "no",
            }),
          ),
        Big: ({ bytes }) => Effect.succeed("x".repeat(bytes)),
        Hang: () =>
          Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))),
      }),
    ),
    Effect.provideService(RpcServer.Protocol, serverProtocol),
    Effect.forkScoped,
  );
  const clientProtocol = yield* makeClientProtocol(serverLink, "f");
  const client = yield* RpcClient.make(TestRpcs).pipe(
    Effect.provideService(RpcClient.Protocol, clientProtocol),
  );
  return { pair, client, interrupted };
});

describe("IPC RPC protocol", () => {
  it.effect("carries calls, results and typed failures, and never pings", () =>
    Effect.gen(function* () {
      const { pair, client } = yield* connected;
      assert.strictEqual(yield* client.Echo({ text: "héllo" }), "héllo");
      const refused = yield* Effect.flip(client.Refuse());
      assert.strictEqual(refused._tag, "ObuWorkerError");
      if (refused._tag === "ObuWorkerError") {
        assert.strictEqual(refused.code, "COVERED");
        assert.strictEqual(refused.dispatched, "no");
      }
      const tags = [...pair.sent.server, ...pair.sent.worker].map((envelope) =>
        envelope.c === "p" ? "panel" : envelope.m._tag,
      );
      assert.notInclude(tags, "Ping");
      assert.notInclude(tags, "Pong");
      assert.include(tags, "Request");
      assert.include(tags, "Exit");
    }).pipe(Effect.scoped),
  );

  it.effect("answers an unbounded result over the frame cap with RESULT_TOO_LARGE", () =>
    Effect.gen(function* () {
      const { client } = yield* connected;
      const error = yield* Effect.flip(client.Big({ bytes: FRAME_CAP + 1024 }));
      assert.strictEqual(error._tag, "ObuWorkerError");
      if (error._tag === "ObuWorkerError") {
        assert.strictEqual(error.code, "RESULT_TOO_LARGE");
        assert.strictEqual(error.dispatched, "unknown");
      }
      assert.strictEqual((yield* client.Big({ bytes: 1024 })).length, 1024);
    }).pipe(Effect.scoped),
  );

  it.effect("interrupts the worker's handler when the server interrupts the call", () =>
    Effect.gen(function* () {
      const { client, interrupted } = yield* connected;
      const call = yield* Effect.forkChild(client.Hang());
      yield* settle;
      yield* Fiber.interrupt(call);
      yield* Deferred.await(interrupted);
    }).pipe(Effect.scoped),
  );

  it.effect("fails every pending call once the channel closes, and every later one", () =>
    Effect.gen(function* () {
      const { pair, client, interrupted } = yield* connected;
      const call = yield* Effect.forkChild(Effect.flip(client.Hang()));
      yield* settle;
      pair.close();
      const pending = yield* Fiber.join(call);
      assert.strictEqual(pending._tag, "RpcClientError");
      yield* Deferred.await(interrupted);
      const later = yield* Effect.flip(client.Echo({ text: "too late" }));
      assert.strictEqual(later._tag, "RpcClientError");
    }).pipe(Effect.scoped),
  );
});
