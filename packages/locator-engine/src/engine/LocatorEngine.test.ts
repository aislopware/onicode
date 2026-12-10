import { type ImageRef, type OniError, oniError } from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import { TestClock } from "effect/testing";

import {
  type FullObservation,
  type LocatorExpr,
  NotToggled,
  Refusal,
  type RefusalCode,
  type RootRef,
  type Surface,
  type UiNode,
} from "../expression.ts";
import { makeObservation } from "../match.ts";
import { type ExpectPredicate, make as engine } from "./LocatorEngine.ts";
import type { PerformResult, ReadWhat, UiAction, UiDriver } from "./UiDriver.ts";

const node = (overrides: Partial<UiNode> = {}): UiNode => ({
  h: "e:1",
  role: "button",
  name: "Save",
  text: "Save",
  disabled: false,
  visible: true,
  editable: false,
  box: [0, 0, 10, 10],
  ...overrides,
});

const seen = (
  nodes: ReadonlyArray<UiNode>,
  extra: { readonly truncated?: true; readonly degraded?: string } = {},
): FullObservation => makeObservation({ total: nodes.length, nodes, ...extra });

const exprOn = (surface: Surface): LocatorExpr => ({
  surface,
  root:
    surface === "browser"
      ? { kind: "page", threadId: "thread-1", tab: "tab-1" }
      : surface === "device"
        ? { kind: "screen", threadId: "thread-1", hostId: "local", deviceId: "sim-1" }
        : { kind: "app", threadId: "thread-1", app: "Notes" },
  steps: [{ k: "role", role: "button", name: { s: "Save" } }],
});

type PerformOutcome = "ok" | RefusalCode | OniError | NotToggled;
type ReadOutcome = { readonly value: unknown } | "stale";

/**
 * A scripted driver. `observe` hands out the scripted observations in turn and then repeats the
 * last one; like a real driver it waits out `waitMs` and answers `unchanged` when the rev equals
 * `sinceRev`. Lanes are test semaphores that record who holds them.
 */
const fakeDriver = (script: {
  readonly observations: ReadonlyArray<FullObservation>;
  readonly perform?: ReadonlyArray<PerformOutcome>;
  readonly reads?: ReadonlyArray<ReadOutcome>;
  readonly readAll?: (
    expr: LocatorExpr,
    what: "textContent",
  ) => Effect.Effect<ReadonlyArray<string | null>, OniError>;
  readonly diagnostics?: (
    root: RootRef,
  ) => Effect.Effect<Readonly<Record<string, unknown>> | undefined>;
  readonly screenshots?: ReadonlyArray<"ok" | "stale">;
  readonly nearest?: ReadonlyArray<{ readonly role: string; readonly name: string }>;
  readonly insideViewport?: (node: UiNode) => boolean;
}) => {
  const observations = [...script.observations];
  const performs = [...(script.perform ?? [])];
  const reads = [...(script.reads ?? [])];
  const screenshots = [...(script.screenshots ?? [])];
  const surfaceLane = Semaphore.makeUnsafe(1);
  const waitsLane = Semaphore.makeUnsafe(1);
  const state = {
    observeCalls: [] as Array<{ sinceRev?: string; waitMs: number; nearest?: boolean }>,
    performCalls: [] as Array<{ h: string | undefined; action: UiAction; surfaceHeld: boolean }>,
    readCalls: [] as Array<{ h: string; what: ReadWhat }>,
    readAllCalls: [] as Array<{ expr: LocatorExpr; what: "textContent" }>,
    diagnosticsCalls: [] as Array<RootRef>,
    surfaceTakes: 0,
    waitsTakes: 0,
    surfaceHeld: false,
    waitsHeld: false,
  };
  const hold = <A, E, R>(
    lane: Semaphore.Semaphore,
    flag: "surfaceHeld" | "waitsHeld",
    effect: Effect.Effect<A, E, R>,
  ) =>
    lane.withPermits(1)(
      Effect.acquireUseRelease(
        Effect.sync(() => {
          state[flag] = true;
        }),
        () => effect,
        () =>
          Effect.sync(() => {
            state[flag] = false;
          }),
      ),
    );
  const driver: UiDriver = {
    observe: (_expr, options) =>
      Effect.gen(function* () {
        state.observeCalls.push({ ...options });
        const next = observations.length > 1 ? observations.shift()! : observations[0]!;
        if (options.nearest === true)
          return { ...next, ...(script.nearest === undefined ? {} : { nearest: script.nearest }) };
        if (options.sinceRev !== undefined && options.sinceRev === next.rev) {
          yield* Effect.sleep(options.waitMs);
          return { rev: next.rev, unchanged: true as const };
        }
        return next;
      }),
    perform: (_expr, h, action) =>
      Effect.gen(function* () {
        state.performCalls.push({ h, action, surfaceHeld: state.surfaceHeld });
        const outcome = performs.length > 1 ? performs.shift()! : (performs[0] ?? "ok");
        if (outcome === "ok") return { readback: `${action} done` } satisfies PerformResult;
        if (typeof outcome !== "string") return yield* outcome;
        return yield* new Refusal({ code: outcome, dispatched: "no" });
      }),
    read: (h, what) =>
      Effect.gen(function* () {
        state.readCalls.push({ h, what });
        const outcome = reads.length > 1 ? reads.shift()! : (reads[0] ?? { value: "text" });
        if (outcome === "stale")
          return yield* new Refusal({ code: "NODE_STALE", dispatched: "no" });
        return outcome.value;
      }),
    screenshot: () =>
      Effect.gen(function* () {
        const outcome = screenshots.length > 1 ? screenshots.shift()! : (screenshots[0] ?? "ok");
        if (outcome === "stale")
          return yield* new Refusal({ code: "NODE_STALE", dispatched: "no" });
        return {
          id: "img-1",
          mimeType: "image/png",
          width: 1,
          height: 1,
          bytes: 1,
          sha256: "x",
        } satisfies ImageRef;
      }),
    withSurfaceLane: (_root, effect) => {
      state.surfaceTakes++;
      return hold(surfaceLane, "surfaceHeld", effect);
    },
    withWaitsLane: (effect) => {
      state.waitsTakes++;
      return hold(waitsLane, "waitsHeld", effect);
    },
    ...(script.readAll === undefined
      ? {}
      : {
          readAll: (expr, what) => {
            state.readAllCalls.push({ expr, what });
            return script.readAll!(expr, what);
          },
        }),
    ...(script.diagnostics === undefined
      ? {}
      : {
          diagnostics: (root) => {
            state.diagnosticsCalls.push(root);
            return script.diagnostics!(root);
          },
        }),
    ...(script.insideViewport === undefined ? {} : { insideViewport: script.insideViewport }),
  };
  return { driver, state, surfaceLane };
};

/** Runs `effect` while the TestClock moves a minute ahead, so every scripted wait elapses. */
const withClock = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    yield* TestClock.adjust("1 minute");
    return yield* Fiber.join(fiber);
  });

const errorOf = <A>(effect: Effect.Effect<A, OniError>) =>
  withClock(Effect.flip(Effect.asVoid(effect))).pipe(
    Effect.map(({ code, message, reason, data }) => ({ code, message, reason, data })),
  );

describe("LocatorEngine.act", () => {
  it.effect("fails a match of several at once and never retries it", () =>
    Effect.gen(function* () {
      const { driver, state } = fakeDriver({
        observations: [seen([node({ h: "e:1" }), node({ h: "e:2", name: "Save all" })])],
      });
      const error = yield* errorOf(engine.act(driver, exprOn("browser"), "click", undefined));
      expect(error).toMatchObject({ code: "conflict", reason: "LOCATOR_AMBIGUOUS" });
      expect((error.data as { candidates: ReadonlyArray<unknown> }).candidates).toHaveLength(2);
      expect(state.observeCalls).toHaveLength(1);
      expect(state.performCalls).toHaveLength(0);
    }),
  );

  it.effect("retries a refusal and returns the readback of the next dispatch", () =>
    Effect.gen(function* () {
      const { driver, state } = fakeDriver({
        observations: [seen([node()])],
        perform: ["COVERED", "ok"],
      });
      const readback = yield* withClock(engine.act(driver, exprOn("browser"), "click", undefined));
      expect(readback).toBe("click done");
      expect(state.performCalls.map((call) => call.h)).toEqual(["e:1", "e:1"]);
      // After a refusal the next observe is immediate: what refused may not be in the digest.
      expect(state.observeCalls[1]?.sinceRev).toBeUndefined();
    }),
  );

  it.effect("re-observes at once after NODE_STALE", () =>
    Effect.gen(function* () {
      const first = seen([node({ h: "e:1" })]);
      const second = seen([node({ h: "e:2", text: "Save now" })]);
      const { driver, state } = fakeDriver({
        observations: [first, second],
        perform: ["NODE_STALE", "ok"],
      });
      yield* withClock(engine.act(driver, exprOn("browser"), "click", undefined));
      expect(state.observeCalls).toHaveLength(2);
      expect(state.observeCalls[1]?.sinceRev).toBeUndefined();
      expect(state.performCalls.map((call) => call.h)).toEqual(["e:1", "e:2"]);
    }),
  );

  it.effect("gives node_unstable after three NODE_STALE in a row on one rev", () =>
    Effect.gen(function* () {
      const { driver, state } = fakeDriver({
        observations: [seen([node()])],
        perform: ["NODE_STALE"],
      });
      const error = yield* errorOf(engine.act(driver, exprOn("browser"), "click", undefined));
      expect(error).toMatchObject({ code: "unavailable", reason: "node_unstable" });
      expect(state.performCalls).toHaveLength(3);
    }),
  );

  it.effect("times out NOT_ACTIONABLE naming the last reason", () =>
    Effect.gen(function* () {
      const disabled = yield* errorOf(
        engine.act(
          fakeDriver({ observations: [seen([node({ disabled: true })])] }).driver,
          exprOn("browser"),
          "click",
          undefined,
        ),
      );
      expect(disabled).toMatchObject({ code: "conflict", reason: "NOT_ACTIONABLE" });
      expect(disabled.data).toMatchObject({ why: "disabled" });

      const covered = fakeDriver({ observations: [seen([node()])], perform: ["COVERED"] });
      const coveredError = yield* errorOf(
        engine.act(covered.driver, exprOn("browser"), "click", undefined, { timeoutMs: 2_000 }),
      );
      expect(coveredError.data).toMatchObject({ why: "covered" });
      expect(covered.state.performCalls.length).toBeGreaterThan(1);
    }),
  );

  it.effect("ends LOCATOR_NOT_FOUND with the nearest candidates when nothing ever matched", () =>
    Effect.gen(function* () {
      const nearest = [{ role: "button", name: "Sav" }];
      const { driver, state } = fakeDriver({ observations: [seen([])], nearest });
      const error = yield* errorOf(engine.act(driver, exprOn("browser"), "click", undefined));
      expect(error).toMatchObject({ code: "not_found", reason: "LOCATOR_NOT_FOUND" });
      expect(error.data).toEqual({ nearest });
      expect(state.observeCalls.at(-1)).toMatchObject({ waitMs: 0, nearest: true });
      // Zero matches wait on the rev instead of spinning.
      expect(state.observeCalls[1]?.sinceRev).toBe(seen([]).rev);
    }),
  );

  it.effect("says a contentFrame() that reached a cross-origin frame is why nothing matched", () =>
    Effect.gen(function* () {
      const { driver } = fakeDriver({
        observations: [makeObservation({ total: 0, nodes: [], crossOriginFrame: true })],
      });
      const error = yield* errorOf(engine.act(driver, exprOn("browser"), "click", undefined));
      expect(error).toMatchObject({ code: "not_found", reason: "LOCATOR_NOT_FOUND" });
      expect(error.message).toContain("cross-origin frame");
      expect(error.data).toMatchObject({ hint: expect.stringContaining("obu") });
    }),
  );

  it.effect("takes the surface lane once for the whole loop, and perform takes none", () =>
    Effect.gen(function* () {
      const { driver, state } = fakeDriver({
        observations: [seen([node()])],
        perform: ["MOVING", "MOVING", "ok"],
      });
      yield* withClock(engine.act(driver, exprOn("browser"), "click", undefined));
      expect(state.surfaceTakes).toBe(1);
      expect(state.waitsTakes).toBe(0);
      expect(state.performCalls.every((call) => call.surfaceHeld)).toBe(true);
      expect(state.surfaceHeld).toBe(false);
    }),
  );

  it.effect("skips the visible and enabled checks for setInputFiles", () =>
    Effect.gen(function* () {
      const { driver, state } = fakeDriver({
        observations: [seen([node({ visible: false, disabled: true, role: "" })])],
      });
      yield* withClock(engine.act(driver, exprOn("browser"), "setInputFiles", { paths: ["/a"] }));
      expect(state.performCalls).toEqual([
        { h: "e:1", action: "setInputFiles", surfaceHeld: true },
      ]);
    }),
  );

  it.effect("reaches perform for scrollIntoView on a node that is not visible", () =>
    Effect.gen(function* () {
      const { driver, state } = fakeDriver({ observations: [seen([node({ visible: false })])] });
      yield* withClock(engine.act(driver, exprOn("desktop"), "scrollIntoView", undefined));
      expect(state.performCalls.map((call) => call.action)).toEqual(["scrollIntoView"]);
    }),
  );

  it.effect(
    "lets device scrollUntilVisible search with no match, while browser and desktop wait",
    () =>
      Effect.gen(function* () {
        const device = fakeDriver({ observations: [seen([])] });
        yield* withClock(
          engine.act(device.driver, exprOn("device"), "scrollUntilVisible", undefined),
        );
        expect(device.state.performCalls).toEqual([
          { h: undefined, action: "scrollUntilVisible", surfaceHeld: true },
        ]);

        for (const surface of ["browser", "desktop"] as const) {
          const other = fakeDriver({ observations: [seen([])] });
          const error = yield* errorOf(
            engine.act(other.driver, exprOn(surface), "scrollUntilVisible", undefined),
          );
          expect(error.reason).toBe("LOCATOR_NOT_FOUND");
          expect(other.state.performCalls).toHaveLength(0);
        }
      }),
  );

  it.effect.each([
    ["the key", "Enter"],
    ["a script's arguments", ["Return", { timeout: 1000 }]],
  ] as const)(
    "never dispatches device press Enter on a node that is not editable, given %s",
    ([, args]) =>
      Effect.gen(function* () {
        const { driver, state } = fakeDriver({ observations: [seen([node({ editable: false })])] });
        const error = yield* errorOf(engine.act(driver, exprOn("device"), "press", args));
        expect(error.data).toMatchObject({ why: "not_editable" });
        expect(state.performCalls).toHaveLength(0);
      }),
  );

  it.effect("refuses a device action outside the viewport before dispatch", () =>
    Effect.gen(function* () {
      const { driver, state } = fakeDriver({
        observations: [seen([node()])],
        insideViewport: () => false,
      });
      const error = yield* errorOf(engine.act(driver, exprOn("device"), "click", undefined));
      expect(error.data).toMatchObject({ why: "outside_viewport" });
      expect(state.performCalls).toHaveLength(0);
    }),
  );

  it.effect("fails an action the surface lacks before observing", () =>
    Effect.gen(function* () {
      const { driver, state } = fakeDriver({ observations: [seen([node()])] });
      const error = yield* errorOf(engine.act(driver, exprOn("device"), "hover", undefined));
      expect(error).toMatchObject({ code: "invalid_arguments", reason: "unsupported_action" });
      expect(state.observeCalls).toHaveLength(0);
    }),
  );

  it.effect("passes a driver error through without retrying", () =>
    Effect.gen(function* () {
      const failure = oniError("upstream_error", "boom", { data: { dispatched: "unknown" } });
      const { driver, state } = fakeDriver({ observations: [seen([node()])], perform: [failure] });
      const error = yield* errorOf(engine.act(driver, exprOn("browser"), "click", undefined));
      expect(error).toMatchObject({ code: "upstream_error", message: "boom" });
      expect(state.performCalls).toHaveLength(1);
    }),
  );

  it.effect.each(["browser", "device", "desktop"] as const)(
    "clicks a %s checkbox that does not toggle exactly once, then fails not_toggled",
    (surface) =>
      Effect.gen(function* () {
        const box = node({ role: "checkbox", name: "Remember me", checked: false });
        const { driver, state } = fakeDriver({
          observations: [seen([box])],
          perform: [new NotToggled({ dispatched: "yes" })],
        });
        const error = yield* errorOf(engine.act(driver, exprOn(surface), "check", undefined));
        expect(error).toMatchObject({ code: "conflict", reason: "NOT_ACTIONABLE" });
        expect(error.data).toMatchObject({ why: "not_toggled", dispatched: "yes" });
        expect(state.performCalls).toHaveLength(1);
      }),
  );

  it.effect.each([
    ["device", false],
    ["desktop", false],
    // obu retargets a label to its control, as Playwright does.
    ["browser", true],
  ] as const)(
    "check on a %s control that exposes no checked state clicks: %s",
    ([surface, clicks]) =>
      Effect.gen(function* () {
        const { driver, state } = fakeDriver({
          observations: [seen([node({ role: "generic", name: "Remember me" })])],
        });
        const result = engine.act(driver, exprOn(surface), "check", undefined);
        if (clicks) {
          expect(yield* result).toBe("check done");
        } else {
          const error = yield* errorOf(result);
          expect(error).toMatchObject({ code: "conflict", reason: "NOT_ACTIONABLE" });
          expect(error.data).toMatchObject({ why: "not_checkable", dispatched: "no" });
        }
        expect(state.performCalls).toHaveLength(clicks ? 1 : 0);
      }),
  );

  const framed = (steps: LocatorExpr["steps"]): LocatorExpr => ({ ...exprOn("browser"), steps });
  const IFRAME_BUTTON: LocatorExpr["steps"] = [
    { k: "css", selector: "iframe" },
    { k: "frame" },
    { k: "role", role: "button" },
  ];
  it.effect.each([
    [
      "a css step off the browser",
      { ...exprOn("device"), steps: [{ k: "css", selector: "button" }] },
      '"css" locators work in the browser only',
    ],
    [
      "getByTestId on the desktop",
      { ...exprOn("desktop"), steps: [{ k: "testId", m: { s: "save" } }] },
      "getByTestId does not work on the desktop: apps report no element identifiers there; use getByRole or getByLabel",
    ],
    [
      "contentFrame() off the browser",
      { ...exprOn("desktop"), steps: [{ k: "role", role: "button" }, { k: "frame" }] },
      "contentFrame() works in the browser only",
    ],
    [
      "contentFrame() with no query after it",
      framed([{ k: "css", selector: "iframe" }, { k: "frame" }, { k: "nth", n: 0 }]),
      "contentFrame() must be followed by a query",
    ],
    [
      "contentFrame() inside has",
      framed([
        { k: "role", role: "listitem" },
        { k: "filter", has: framed(IFRAME_BUTTON) },
      ]),
      "a frame locator is not allowed inside has, hasNot, or and and",
    ],
    [
      "contentFrame() inside or",
      framed([
        { k: "role", role: "link" },
        { k: "or", other: framed(IFRAME_BUTTON) },
      ]),
      "a frame locator is not allowed inside has, hasNot, or and and",
    ],
  ] as const)("rejects %s as bad_locator", ([, expr, why]) =>
    Effect.gen(function* () {
      const { driver, state } = fakeDriver({ observations: [seen([node()])] });
      const error = yield* errorOf(engine.act(driver, expr, "click", undefined));
      expect(error).toMatchObject({ code: "invalid_arguments", reason: "bad_locator" });
      expect(error.message).toContain(why);
      expect(state.observeCalls).toHaveLength(0);
    }),
  );

  it.effect("refuses a contentFrame() over several frames for one element, and still counts", () =>
    Effect.gen(function* () {
      const expr = framed(IFRAME_BUTTON);
      const { driver, state } = fakeDriver({
        observations: [
          makeObservation({ total: 1, nodes: [node()], ambiguousFrame: { step: 1, total: 2 } }),
        ],
      });
      const error = yield* errorOf(engine.act(driver, expr, "click", undefined));
      expect(error).toMatchObject({ code: "conflict", reason: "LOCATOR_AMBIGUOUS" });
      expect(error.message).toContain('locator("iframe") resolved to 2 elements');
      expect(state.performCalls).toHaveLength(0);
      expect(yield* engine.read(driver, expr, "count")).toBe(1);
    }),
  );
});

describe("LocatorEngine.expect", () => {
  const run = (
    observations: ReadonlyArray<FullObservation>,
    predicate: ExpectPredicate,
    not = false,
  ) => {
    const fake = fakeDriver({ observations });
    return { fake, effect: engine.expect(fake.driver, exprOn("browser"), predicate, { not }) };
  };

  it.effect("passes .not on the first observe that satisfies it", () =>
    Effect.gen(function* () {
      const { fake, effect } = run(
        [seen([node({ text: "New" })])],
        {
          kind: "toHaveText",
          m: { s: "Old" },
        },
        true,
      );
      yield* withClock(effect);
      expect(fake.state.observeCalls).toHaveLength(1);
    }),
  );

  it.effect("waits for the predicate to hold on a later rev", () =>
    Effect.gen(function* () {
      const { fake, effect } = run(
        [seen([node({ disabled: true })]), seen([node({ disabled: false })])],
        { kind: "toBeEnabled" },
      );
      yield* withClock(effect);
      expect(fake.state.observeCalls[1]?.sinceRev).toBe(seen([node({ disabled: true })]).rev);
    }),
  );

  it.effect("holds the waits lane and never the surface lane", () =>
    Effect.gen(function* () {
      const fake = fakeDriver({ observations: [seen([node()])] });
      // An action on the same surface holds its lane; the assertion must not wait for it.
      yield* fake.surfaceLane.take(1);
      yield* withClock(engine.expect(fake.driver, exprOn("browser"), { kind: "toBeVisible" }));
      expect(fake.state.waitsTakes).toBe(1);
      expect(fake.state.surfaceTakes).toBe(0);
    }),
  );

  it.effect("never lets absence pass on a truncated or degraded tree", () =>
    Effect.gen(function* () {
      const partials = [
        { extra: { truncated: true } as const, actual: "tree truncated" },
        { extra: { degraded: "ax_timeout" }, actual: "degraded: ax_timeout" },
      ];
      for (const { extra, actual } of partials) {
        const absent: Array<[ExpectPredicate, boolean]> = [
          [{ kind: "toBeHidden" }, false],
          [{ kind: "toHaveCount", n: 0 }, false],
          [{ kind: "toBeVisible" }, true],
        ];
        for (const [predicate, not] of absent) {
          const { effect } = run([seen([], extra)], predicate, not);
          const error = yield* errorOf(effect);
          expect(error).toMatchObject({ reason: "ASSERTION_FAILED", data: { actual } });
        }
        const { effect } = run([seen([node()], extra)], { kind: "toBeVisible" });
        yield* withClock(effect);
      }
    }),
  );

  it.effect("fails ASSERTION_FAILED with what it expected and saw", () =>
    Effect.gen(function* () {
      const { effect } = run([seen([node({ text: "Saving" })])], {
        kind: "toHaveText",
        m: { s: "Saved" },
      });
      const error = yield* errorOf(effect);
      expect(error).toMatchObject({
        code: "conflict",
        reason: "ASSERTION_FAILED",
        data: { expected: 'toHaveText("Saved")', actual: '"Saving"' },
      });
    }),
  );
});

describe("LocatorEngine.read", () => {
  it.effect("retries one NODE_STALE, then gives node_unstable", () =>
    Effect.gen(function* () {
      const once = fakeDriver({
        observations: [seen([node({ h: "e:1" })]), seen([node({ h: "e:2" })])],
        reads: ["stale", { value: "Save" }],
      });
      expect(yield* engine.read(once.driver, exprOn("browser"), "textContent")).toBe("Save");
      expect(once.state.readCalls.map((call) => call.h)).toEqual(["e:1", "e:2"]);

      const twice = fakeDriver({ observations: [seen([node()])], reads: ["stale"] });
      const error = yield* errorOf(engine.read(twice.driver, exprOn("browser"), "textContent"));
      expect(error).toMatchObject({ code: "unavailable", reason: "node_unstable" });
    }),
  );

  it.effect("reads a display-only node from the observation, and never acts on it", () =>
    Effect.gen(function* () {
      const { h: _h, ...shown } = node({ role: "", name: "Total: 42", text: "Total: 42" });
      const label = fakeDriver({
        observations: [seen([shown])],
        reads: [{ value: "Save" }],
      });
      const desktop = exprOn("desktop");
      expect(yield* engine.read(label.driver, desktop, "textContent")).toBe("Total: 42");
      expect(yield* engine.read(label.driver, desktop, "innerText")).toBe("Total: 42");
      expect(yield* engine.read(label.driver, desktop, "boundingBox")).toEqual({
        x: 0,
        y: 0,
        width: 10,
        height: 10,
      });
      expect(label.state.readCalls).toEqual([]);
      const mixed = fakeDriver({
        observations: [seen([node({ h: "e:1" }), shown])],
        reads: [{ value: "Save" }],
      });
      expect(yield* engine.read(mixed.driver, desktop, "allTextContents")).toEqual([
        "Save",
        "Total: 42",
      ]);
      const error = yield* errorOf(engine.act(label.driver, desktop, "click", undefined));
      expect(error.data).toMatchObject({ why: "not_addressable" });
    }),
  );

  it.effect("answers isVisible false on zero matches and counts without strictness", () =>
    Effect.gen(function* () {
      const empty = fakeDriver({ observations: [seen([])] });
      expect(yield* engine.read(empty.driver, exprOn("browser"), "isVisible")).toBe(false);
      const many = fakeDriver({ observations: [seen([node({ h: "e:1" }), node({ h: "e:2" })])] });
      expect(yield* engine.read(many.driver, exprOn("browser"), "count")).toBe(2);
      expect(yield* engine.read(many.driver, exprOn("browser"), "all")).toEqual({ count: 2 });
      const error = yield* errorOf(engine.read(many.driver, exprOn("browser"), "isVisible"));
      expect(error.reason).toBe("LOCATOR_AMBIGUOUS");
    }),
  );

  it.effect("retries a stale screenshot target once", () =>
    Effect.gen(function* () {
      const fake = fakeDriver({ observations: [seen([node()])], screenshots: ["stale", "ok"] });
      expect((yield* engine.screenshot(fake.driver, exprOn("browser"))).id).toBe("img-1");
    }),
  );

  it.effect("uses driver.readAll in one call for allTextContents and falls back when absent", () =>
    Effect.gen(function* () {
      const expr = exprOn("browser");
      const fast = fakeDriver({
        observations: [seen([node({ h: "e:1" }), node({ h: "e:2" })])],
        readAll: () => Effect.succeed(["First", "Second"]),
      });
      expect(yield* engine.read(fast.driver, expr, "allTextContents")).toEqual(["First", "Second"]);
      expect(fast.state.readAllCalls).toEqual([{ expr, what: "textContent" }]);
      expect(fast.state.observeCalls).toHaveLength(0);
      expect(fast.state.readCalls).toHaveLength(0);

      const fallback = fakeDriver({
        observations: [seen([node({ h: "e:1" }), node({ h: "e:2" })])],
        reads: [{ value: "First" }, { value: "Second" }],
      });
      expect(yield* engine.read(fallback.driver, expr, "allTextContents")).toEqual([
        "First",
        "Second",
      ]);
      expect(fallback.state.observeCalls).toHaveLength(1);
      expect(fallback.state.readCalls).toEqual([
        { h: "e:1", what: "textContent" },
        { h: "e:2", what: "textContent" },
      ]);
    }),
  );
});

describe("LocatorEngine failure diagnostics", () => {
  it.effect(
    "attaches driver diagnostics on LOCATOR_NOT_FOUND, NOT_ACTIONABLE, and ASSERTION_FAILED",
    () =>
      Effect.gen(function* () {
        const expr = exprOn("browser");
        const diag = { url: "https://example.test", activeTag: "body" };

        const missing = fakeDriver({
          observations: [seen([])],
          nearest: [{ role: "button", name: "Sav" }],
          diagnostics: () => Effect.succeed(diag),
        });
        const notFoundError = yield* errorOf(engine.act(missing.driver, expr, "click", undefined));
        expect(notFoundError).toMatchObject({
          code: "not_found",
          reason: "LOCATOR_NOT_FOUND",
          data: { nearest: [{ role: "button", name: "Sav" }], diagnostics: diag },
        });
        expect(missing.state.diagnosticsCalls).toEqual([expr.root]);

        const blocked = fakeDriver({
          observations: [seen([node({ disabled: true })])],
          diagnostics: () => Effect.succeed(diag),
        });
        const actionableError = yield* errorOf(
          engine.act(blocked.driver, expr, "click", undefined),
        );
        expect(actionableError).toMatchObject({
          code: "conflict",
          reason: "NOT_ACTIONABLE",
          data: { why: "disabled", diagnostics: diag },
        });
        expect(blocked.state.diagnosticsCalls).toEqual([expr.root]);

        const assertion = fakeDriver({
          observations: [seen([node({ text: "Saving" })])],
          diagnostics: () => Effect.succeed(diag),
        });
        const assertError = yield* errorOf(
          engine.expect(assertion.driver, expr, { kind: "toHaveText", m: { s: "Saved" } }),
        );
        expect(assertError).toMatchObject({
          code: "conflict",
          reason: "ASSERTION_FAILED",
          data: { expected: 'toHaveText("Saved")', actual: '"Saving"', diagnostics: diag },
        });
        expect(assertion.state.diagnosticsCalls).toEqual([expr.root]);
      }),
  );

  it.effect("never masks the original error when diagnostics is absent, slow, or defects", () =>
    Effect.gen(function* () {
      const expr = exprOn("browser");

      const absent = fakeDriver({ observations: [seen([])] });
      const absentError = yield* errorOf(engine.act(absent.driver, expr, "click", undefined));
      expect(absentError).toMatchObject({
        code: "not_found",
        reason: "LOCATOR_NOT_FOUND",
        data: { nearest: [] },
      });
      expect("diagnostics" in (absentError.data as Record<string, unknown>)).toBe(false);

      const slow = fakeDriver({
        observations: [seen([])],
        diagnostics: () => Effect.never,
      });
      const slowError = yield* errorOf(engine.act(slow.driver, expr, "click", undefined));
      expect(slowError).toMatchObject({
        code: "not_found",
        reason: "LOCATOR_NOT_FOUND",
        data: { nearest: [] },
      });
      expect(slow.state.diagnosticsCalls).toEqual([expr.root]);

      const broken = fakeDriver({
        observations: [seen([node({ text: "Saving" })])],
        diagnostics: () => Effect.die(new Error("diag boom")),
      });
      const brokenError = yield* errorOf(
        engine.expect(broken.driver, expr, { kind: "toHaveText", m: { s: "Saved" } }),
      );
      expect(brokenError).toMatchObject({
        code: "conflict",
        reason: "ASSERTION_FAILED",
        data: { expected: 'toHaveText("Saved")', actual: '"Saving"' },
      });
      expect(broken.state.diagnosticsCalls).toEqual([expr.root]);

      const ambiguous = fakeDriver({
        observations: [seen([node({ h: "e:1" }), node({ h: "e:2" })])],
        diagnostics: () => Effect.succeed({ ignored: true }),
      });
      const ambiguousError = yield* errorOf(engine.act(ambiguous.driver, expr, "click", undefined));
      expect(ambiguousError).toMatchObject({ code: "conflict", reason: "LOCATOR_AMBIGUOUS" });
      expect(ambiguous.state.diagnosticsCalls).toHaveLength(0);
    }),
  );
});
