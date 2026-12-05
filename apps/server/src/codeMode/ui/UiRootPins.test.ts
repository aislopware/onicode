import { assert, describe, it } from "@effect/vitest";
import { ExecId, type OniError, oniError } from "@onicode/contracts";
import type { RootRef, ScriptLocatorExpr } from "@onicode/locator-engine/expression";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { testExecContext, testThreadId } from "../codeModeTestkit.ts";
import * as HubExecControl from "../HubExecControl.ts";
import * as UiRootPins from "./UiRootPins.ts";

/**
 * A HubExecControl whose events the test emits. The subscriber pulls the next event only after
 * it handled the last, so `emit` returns once UiRootPins has acted on the event.
 */
const harness = Effect.gen(function* () {
  const events = yield* Queue.unbounded<HubExecControl.HubExecEvent>();
  const ready = yield* Queue.unbounded<void>();
  const hub = HubExecControl.HubExecControl.of({
    launch: () => Effect.die("unused"),
    stop: () => Effect.void,
    stopForeground: () => Effect.void,
    stopThread: () => Effect.void,
    hasForegroundExec: () => Effect.succeed(false),
    hasActiveExec: () => Effect.succeed(false),
    journal: () => Effect.undefined,
    clearJournal: () => Effect.void,
    events: Stream.fromEffectRepeat(
      Queue.offer(ready, undefined).pipe(Effect.andThen(Queue.take(events))),
    ),
  });
  const context = yield* Layer.build(
    UiRootPins.layer.pipe(Layer.provide(Layer.succeed(HubExecControl.HubExecControl, hub))),
  );
  const pins = Context.get(context, UiRootPins.UiRootPins);
  const emit = (event: HubExecControl.HubExecEvent) =>
    Queue.take(ready).pipe(
      Effect.andThen(Queue.offer(events, event)),
      Effect.andThen(Queue.take(ready)),
      Effect.andThen(Queue.offer(ready, undefined)),
    );
  return { pins, emit };
});

const pageRef = (tab: string): RootRef => ({ kind: "page", threadId: testThreadId, tab });

/** Answers the active tab at call time and counts calls. */
const activeTabResolver = Effect.gen(function* () {
  const active = yield* Ref.make("tab-a");
  const calls = yield* Ref.make(0);
  const resolveRoot: UiRootPins.ResolveRoot = () =>
    Ref.update(calls, (n) => n + 1).pipe(Effect.andThen(Ref.get(active)), Effect.map(pageRef));
  return { active, calls, resolveRoot };
});

const page = (pin: number) => ({ kind: "page", pin }) as const;

describe("UiRootPins", () => {
  it.effect("resolves a pin once and reuses it after the active tab changes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { pins } = yield* harness;
        const { active, calls, resolveRoot } = yield* activeTabResolver;
        const ctx = testExecContext("1");
        assert.deepStrictEqual(yield* pins.resolve(ctx, page(1), resolveRoot), pageRef("tab-a"));
        yield* Ref.set(active, "tab-b");
        assert.deepStrictEqual(yield* pins.resolve(ctx, page(1), resolveRoot), pageRef("tab-a"));
        assert.deepStrictEqual(yield* pins.resolve(ctx, page(2), resolveRoot), pageRef("tab-b"));
        assert.strictEqual(yield* Ref.get(calls), 2);
      }),
    ),
  );

  it.effect("resolves once for two racing first ops", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { pins } = yield* harness;
        const gate = yield* Deferred.make<void>();
        const calls = yield* Ref.make(0);
        const resolveRoot: UiRootPins.ResolveRoot = () =>
          Ref.update(calls, (n) => n + 1).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.as(pageRef("tab-a")),
          );
        const ctx = testExecContext("1");
        const first = yield* Effect.forkChild(pins.resolve(ctx, page(1), resolveRoot));
        const second = yield* Effect.forkChild(pins.resolve(ctx, page(1), resolveRoot));
        yield* Deferred.succeed(gate, undefined);
        assert.deepStrictEqual(yield* Fiber.join(first), pageRef("tab-a"));
        assert.deepStrictEqual(yield* Fiber.join(second), pageRef("tab-a"));
        assert.strictEqual(yield* Ref.get(calls), 1);
      }),
    ),
  );

  it.effect("retries a failed resolution on the next op", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { pins } = yield* harness;
        const failures = yield* Ref.make(1);
        const resolveRoot: UiRootPins.ResolveRoot = () =>
          Ref.getAndUpdate(failures, (n) => n - 1).pipe(
            Effect.flatMap((left) =>
              left > 0
                ? Effect.fail<OniError>(
                    oniError("not_found", "No active tab.", { reason: "tab_not_found" }),
                  )
                : Effect.succeed(pageRef("tab-a")),
            ),
          );
        const ctx = testExecContext("1");
        const failed = yield* Effect.exit(pins.resolve(ctx, page(1), resolveRoot));
        assert.isTrue(Exit.isFailure(failed));
        assert.deepStrictEqual(yield* pins.resolve(ctx, page(1), resolveRoot), pageRef("tab-a"));
      }),
    ),
  );

  it.effect("drops an exec's pins on ExecEnded and pins nothing for it afterwards", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { pins, emit } = yield* harness;
        const { calls, resolveRoot } = yield* activeTabResolver;
        const ctx = testExecContext("1");
        yield* pins.resolve(ctx, page(1), resolveRoot);
        yield* emit({
          _tag: "ExecEnded",
          threadId: ctx.threadId,
          execId: ctx.execId,
          cause: "completed",
        });
        yield* pins.resolve(ctx, page(1), resolveRoot);
        yield* pins.resolve(ctx, page(1), resolveRoot);
        assert.strictEqual(yield* Ref.get(calls), 3);
      }),
    ),
  );

  it.effect("leaves nothing pinned when a resolve finishes after ExecEnded", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { pins, emit } = yield* harness;
        const gate = yield* Deferred.make<void>();
        const calls = yield* Ref.make(0);
        const resolveRoot: UiRootPins.ResolveRoot = () =>
          Ref.update(calls, (n) => n + 1).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.as(pageRef("tab-a")),
          );
        const ctx = testExecContext("1");
        const late = yield* Effect.forkChild(pins.resolve(ctx, page(1), resolveRoot));
        yield* emit({
          _tag: "ExecEnded",
          threadId: ctx.threadId,
          execId: ctx.execId,
          cause: "stop",
        });
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(late);
        yield* pins.resolve(ctx, page(1), resolveRoot);
        assert.strictEqual(yield* Ref.get(calls), 2);
      }),
    ),
  );

  it.effect("forgets a thread's ended execs on ThreadEnded", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { pins, emit } = yield* harness;
        const { calls, resolveRoot } = yield* activeTabResolver;
        const ctx = testExecContext("1");
        yield* emit({
          _tag: "ExecEnded",
          threadId: ctx.threadId,
          execId: ctx.execId,
          cause: "archive",
        });
        yield* emit({ _tag: "ThreadEnded", threadId: ctx.threadId, cause: "archive" });
        yield* pins.resolve(ctx, page(1), resolveRoot);
        yield* pins.resolve(ctx, page(1), resolveRoot);
        // Pinned again: the ended set no longer names the exec.
        assert.strictEqual(yield* Ref.get(calls), 1);
      }),
    ),
  );

  it.effect("keeps execs apart", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { pins } = yield* harness;
        const { active, resolveRoot } = yield* activeTabResolver;
        const one = testExecContext("1");
        const two = testExecContext("1", { execId: ExecId.make("exec-other") });
        yield* pins.resolve(one, page(1), resolveRoot);
        yield* Ref.set(active, "tab-b");
        assert.deepStrictEqual(yield* pins.resolve(two, page(1), resolveRoot), pageRef("tab-b"));
      }),
    ),
  );
});

describe("UiRootPins.resolveLocator", () => {
  const locator = (pin: number, tab?: string): ScriptLocatorExpr => ({
    surface: "browser",
    root: tab === undefined ? { kind: "page", pin } : { kind: "page", pin, tab },
    steps: [{ k: "role", role: "row" }],
  });

  const resolveWith = (expr: ScriptLocatorExpr) =>
    Effect.gen(function* () {
      const { pins } = yield* harness;
      const resolveRoot: UiRootPins.ResolveRoot = (root) =>
        Effect.succeed(pageRef((root.kind === "page" ? root.tab : undefined) ?? "tab-a"));
      return yield* UiRootPins.resolveLocator(testExecContext("1"), expr, resolveRoot).pipe(
        Effect.provideService(UiRootPins.UiRootPins, pins),
        Effect.exit,
      );
    });

  it.effect("passes a nested has whose own pin resolves to the same tab", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const exit = yield* resolveWith({
          ...locator(1),
          steps: [
            { k: "role", role: "row" },
            { k: "filter", has: { ...locator(2), steps: [{ k: "text", m: { s: "Save" } }] } },
          ],
        });
        assert.isTrue(Exit.isSuccess(exit));
        if (Exit.isSuccess(exit)) {
          const filter = exit.value.steps[1];
          assert.deepStrictEqual(
            filter?.k === "filter" ? filter.has?.root : undefined,
            pageRef("tab-a"),
          );
        }
      }),
    ),
  );

  it.effect("fails bad_locator for a nested has on another tab or surface", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const inner of [locator(2, "tab-b"), { ...locator(1), surface: "device" as const }]) {
          const exit = yield* resolveWith({
            ...locator(1),
            steps: [
              { k: "role", role: "row" },
              { k: "or", other: inner },
            ],
          });
          assert.isTrue(Exit.isFailure(exit));
          const error = Exit.isFailure(exit)
            ? exit.cause.reasons.find((reason) => reason._tag === "Fail")
            : undefined;
          assert.strictEqual(
            error?._tag === "Fail" ? (error.error as OniError).reason : undefined,
            "bad_locator",
          );
        }
      }),
    ),
  );
});
