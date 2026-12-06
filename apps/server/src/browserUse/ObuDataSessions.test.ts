import { assert, describe, it } from "@effect/vitest";
import { type OniError, ThreadId } from "@onicode/contracts";
import { locatorBundle } from "@onicode/locator-engine/bundle";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import {
  type FakeObuChild,
  type FakeObuReply,
  type FakeObuRequest,
  makeFakeObu,
} from "./obuDataTestkit.ts";
import * as ObuDataSessions from "./ObuDataSessions.ts";

const threadId = ThreadId.make("thread-obu-data");
const spec: ObuDataSessions.ObuLaunchSpec = {
  command: "obu",
  args: ["data"],
  env: { OBU_SESSION: "s" },
};
const isolated: ObuDataSessions.ObuDataKey = {
  threadId,
  target: "isolated",
  port: null,
  panelSession: "",
};

const setup = (
  handle: (request: FakeObuRequest, child: FakeObuChild) => Effect.Effect<FakeObuReply>,
  options?: Parameters<typeof makeFakeObu>[1],
) =>
  Effect.gen(function* () {
    const fake = yield* makeFakeObu(handle, options);
    const context = yield* Layer.build(ObuDataSessions.layer.pipe(Layer.provide(fake.layer)));
    return { ...fake, sessions: Context.get(context, ObuDataSessions.ObuDataSessions) };
  });

/** Takes received frames until one with `method`. */
const nextFrame = (
  requests: Queue.Queue<{ readonly child: FakeObuChild; readonly request: FakeObuRequest }>,
  method: string,
): Effect.Effect<{ readonly child: FakeObuChild; readonly request: FakeObuRequest }> =>
  Queue.take(requests).pipe(
    Effect.filterOrElse(
      (frame) => frame.request.method === method,
      () => nextFrame(requests, method),
    ),
  );

const reasonOf = <A>(exit: Exit.Exit<A, OniError>) => {
  const failure = Exit.isFailure(exit)
    ? exit.cause.reasons.find((reason) => reason._tag === "Fail")
    : undefined;
  return failure?._tag === "Fail" ? failure.error.reason : undefined;
};

describe("ObuDataSessions", () => {
  it.effect("starts with hello and matcher.load, then matches replies to their requests", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sessions, requests, children } = yield* setup(() => Effect.succeed("pending"));
        const client = yield* sessions.acquire(isolated, spec);
        assert.deepStrictEqual(
          children[0]?.received.map((frame) => frame.method),
          ["hello", "matcher.load"],
        );
        assert.deepStrictEqual(children[0]?.received[1]?.params, {
          source: locatorBundle.source,
          sha256: locatorBundle.sha256,
        });
        const first = yield* Effect.forkChild(client.call("read", { h: "a" }));
        const second = yield* Effect.forkChild(client.call("read", { h: "b" }));
        const one = yield* nextFrame(requests, "read");
        const two = yield* nextFrame(requests, "read");
        // Answered out of order.
        yield* two.child.reply(two.request.id ?? -1, { result: { value: "B" } });
        yield* one.child.reply(one.request.id ?? -1, { result: { value: "A" } });
        assert.deepStrictEqual(yield* Fiber.join(first), { value: "A" });
        assert.deepStrictEqual(yield* Fiber.join(second), { value: "B" });
      }),
    ),
  );

  it.effect(
    "sends $/cancelRequest when a call is interrupted; a CANCELLED answer is an interrupt",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { sessions, requests } = yield* setup(() => Effect.succeed("pending"));
          const client = yield* sessions.acquire(isolated, spec);
          const waiting = yield* Effect.forkChild(client.call("observe", { waitMs: 8000 }));
          const sent = yield* nextFrame(requests, "observe");
          yield* Fiber.interrupt(waiting);
          const cancel = yield* nextFrame(requests, "$/cancelRequest");
          assert.deepStrictEqual(cancel.request.params, { id: sent.request.id });
          assert.isUndefined(cancel.request.id);
          const cancelled = {
            error: {
              code: -32000,
              message: "observe was cancelled",
              data: { code: "CANCELLED", dispatched: "no" },
            },
          };
          yield* cancel.child.reply(sent.request.id ?? -1, cancelled);
          const next = yield* Effect.forkChild(
            Effect.exit(client.call("observe", { waitMs: 8000 })),
          );
          const again = yield* nextFrame(requests, "observe");
          yield* again.child.reply(again.request.id ?? -1, cancelled);
          const exit = yield* Fiber.join(next);
          assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
        }),
      ),
  );

  it.effect(
    "fails pending calls BROWSER_CLOSED when obu exits, and respawns on the next acquire",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { sessions, requests, children } = yield* setup(() => Effect.succeed("pending"));
          const pending = yield* Effect.scoped(
            Effect.gen(function* () {
              const client = yield* sessions.acquire(isolated, spec);
              const call = yield* Effect.forkChild(
                Effect.exit(client.call("navigate", { kind: "reload" })),
              );
              const frame = yield* nextFrame(requests, "navigate");
              yield* frame.child.exit;
              return yield* Fiber.join(call);
            }),
          );
          assert.isTrue(Exit.isFailure(pending));
          if (Exit.isFailure(pending)) {
            const failure = pending.cause.reasons.find((reason) => reason._tag === "Fail");
            assert.strictEqual(
              failure?._tag === "Fail" ? failure.error.code : undefined,
              "BROWSER_CLOSED",
            );
          }
          yield* sessions.acquire(isolated, spec);
          assert.strictEqual(children.length, 2);
        }),
      ),
  );

  it.effect("gives obu_too_old for a missing data mode or another protocol", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cases: ReadonlyArray<FakeObuReply> = [
          { error: { code: -32601, message: "Method not found" } },
          { result: { protocol: 2 } },
          "exit",
        ];
        for (const hello of cases) {
          const { sessions } = yield* setup(() => Effect.succeed("pending"), {
            handshake: (request) => (request.method === "hello" ? hello : undefined),
          });
          const exit = yield* Effect.exit(Effect.scoped(sessions.acquire(isolated, spec)));
          assert.strictEqual(reasonOf(exit), "obu_too_old");
        }
      }),
    ),
  );

  it.effect(
    "closes the old child before a new target, port or panel session gets its first call",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { sessions, children } = yield* setup(() => Effect.succeed({ result: {} }));
          const keys: ReadonlyArray<ObuDataSessions.ObuDataKey> = [
            isolated,
            { threadId, target: "personal", port: 9222, panelSession: "" },
            { threadId, target: "personal", port: 9333, panelSession: "" },
            { threadId, target: "panel", port: null, panelSession: "session-1" },
            { threadId, target: "panel", port: null, panelSession: "session-2" },
          ];
          for (const [index, key] of keys.entries()) {
            yield* Effect.scoped(
              Effect.gen(function* () {
                const client = yield* sessions.acquire(key, spec);
                if (index > 0) assert.isTrue(yield* Deferred.isDone(children[index - 1]!.exited));
                yield* client.call("tabs.list", {});
              }),
            );
          }
          assert.strictEqual(children.length, keys.length);
          // The same key reuses its child.
          yield* Effect.scoped(sessions.acquire(keys.at(-1)!, spec));
          assert.strictEqual(children.length, keys.length);
        }),
      ),
  );

  it.effect("a second key or a release while a child starts waits for it, then replaces it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sessions, children } = yield* setup(() => Effect.succeed({ result: {} }));
        const personal: ObuDataSessions.ObuDataKey = {
          threadId,
          target: "personal",
          port: 9222,
          panelSession: "",
        };
        const acquired = (key: ObuDataSessions.ObuDataKey) =>
          Effect.exit(Effect.scoped(sessions.acquire(key, spec)));
        const [first, second] = yield* Effect.all([acquired(isolated), acquired(personal)], {
          concurrency: "unbounded",
        });
        const [third] = yield* Effect.all([acquired(isolated), sessions.release(threadId)], {
          concurrency: "unbounded",
        });
        assert.deepStrictEqual(
          [first, second, third].map((exit) => exit._tag),
          ["Success", "Success", "Success"],
        );
        assert.strictEqual(children.length, 3);
        for (const child of children) assert.isTrue(yield* Deferred.isDone(child.exited));
      }),
    ),
  );

  it.effect("release ends the thread's child", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sessions, children } = yield* setup(() => Effect.succeed({ result: {} }));
        yield* Effect.scoped(sessions.acquire(isolated, spec));
        yield* sessions.release(threadId);
        assert.isTrue(yield* Deferred.isDone(children[0]!.exited));
      }),
    ),
  );
});
