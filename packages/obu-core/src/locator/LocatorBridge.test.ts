import { locatorBundle } from "@onicode/locator-engine/bundle";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as CdpClient from "../cdp/CdpClient.ts";
import { CdpSession } from "../cdp/CdpSession.ts";
import { type JsonObject, stringAt } from "../cdp/json.ts";
import * as FakeCdp from "../testing/FakeCdp.ts";
import {
  LocatorBridge,
  MATCHER_MISSING_SENTINEL,
  layer as locatorBridgeLayer,
} from "./LocatorBridge.ts";

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 40 }));

interface MatcherWorldState {
  worlds: number;
  installs: number;
  installedWorlds: Set<string>;
  observedPayloads: Array<string>;
  cancelledIds: Array<string>;
  loaderId: string;
}

const setupFakeMatcherPage = (options?: {
  readonly destroyFirstObserve?: boolean;
  readonly holdObserve?: boolean;
  readonly probeReply?: () => FakeCdp.FakeCdpReply;
  readonly readAllValues?: ReadonlyArray<string | null>;
}) =>
  Effect.gen(function* () {
    const state: MatcherWorldState = {
      worlds: 0,
      installs: 0,
      installedWorlds: new Set<string>(),
      observedPayloads: [],
      cancelledIds: [],
      loaderId: "L1",
    };
    let observeCalls = 0;

    const fake = yield* FakeCdp.make((request) => {
      const params = request.params;
      switch (request.method) {
        case "Page.getFrameTree":
          return Effect.succeed(
            FakeCdp.reply({ frameTree: { frame: { id: "F1", loaderId: state.loaderId } } }),
          );
        case "Page.createIsolatedWorld": {
          state.worlds += 1;
          return Effect.succeed(FakeCdp.reply({ executionContextId: state.worlds }));
        }
        case "Runtime.evaluate":
          return Effect.succeed(
            FakeCdp.reply({ result: { objectId: `world-${String(params.contextId)}` } }),
          );
        case "DOM.describeNode":
          return Effect.succeed(FakeCdp.reply({ node: { backendNodeId: 77 } }));
        case "Runtime.callFunctionOn": {
          const objectId = stringAt(params, "objectId") ?? "";
          const decl = stringAt(params, "functionDeclaration") ?? "";

          if (objectId === "elem-1" && decl.includes('mode="inspect"')) {
            return Effect.succeed(
              FakeCdp.reply({
                result: {
                  value: {
                    ok: true,
                    inspection: {
                      tag: "input",
                      type: "checkbox",
                      value: "on",
                      checked: true,
                      required: true,
                      "aria-checked": "true",
                    },
                  },
                },
              }),
            );
          }

          if (decl.includes(locatorBundle.source.slice(0, 64))) {
            state.installs += 1;
            state.installedWorlds.add(objectId);
            return Effect.succeed(FakeCdp.reply({ result: { type: "undefined" } }));
          }

          if (decl.includes("m.cancel(")) {
            const match = /"id":"([^"]+)"/.exec(decl);
            if (match?.[1] !== undefined) state.cancelledIds.push(match[1]);
            return Effect.succeed(FakeCdp.reply({ result: { value: { cancelled: true } } }));
          }

          if (decl.includes("m.observe(")) {
            observeCalls += 1;
            if (options?.destroyFirstObserve === true && observeCalls === 1) {
              state.loaderId = "L2";
              return Effect.succeed(FakeCdp.replyError(-32000, "Execution context was destroyed."));
            }
            if (!state.installedWorlds.has(objectId)) {
              return Effect.succeed(FakeCdp.reply({ result: { value: MATCHER_MISSING_SENTINEL } }));
            }
            state.observedPayloads.push(decl);
            if (options?.holdObserve === true) {
              return Effect.succeed(FakeCdp.noReply);
            }
            const observation: JsonObject = {
              rev: "rev-2",
              total: 1,
              nodes: [
                {
                  h: "e1:1",
                  role: "button",
                  name: "Submit",
                  text: "Submit",
                  disabled: false,
                  visible: true,
                  editable: false,
                  box: [10, 20, 120, 40],
                },
              ],
            };
            return Effect.succeed(FakeCdp.reply({ result: { value: observation } }));
          }

          if (!state.installedWorlds.has(objectId)) {
            return Effect.succeed(FakeCdp.reply({ result: { value: MATCHER_MISSING_SENTINEL } }));
          }

          if (decl.includes("m.probe(")) {
            return Effect.succeed(
              options?.probeReply?.() ??
                FakeCdp.reply({
                  result: { value: { ok: true, x: 70, y: 40, box: [10, 20, 120, 40] } },
                }),
            );
          }

          if (decl.includes("m.readAll(")) {
            return Effect.succeed(
              FakeCdp.reply({
                result: { value: { values: [...(options?.readAllValues ?? ["Submit"])] } },
              }),
            );
          }

          if (decl.includes("m.read(")) {
            return Effect.succeed(FakeCdp.reply({ result: { value: { value: "Submit" } } }));
          }

          if (decl.includes("m.selectOption(")) {
            return Effect.succeed(FakeCdp.reply({ result: { value: { value: ["us", "ca"] } } }));
          }

          if (decl.includes("m.target(")) {
            return Effect.succeed(FakeCdp.reply({ result: { objectId: "elem-1" } }));
          }

          return Effect.succeed(FakeCdp.reply({ result: { value: null } }));
        }
        default:
          return Effect.succeed(FakeCdp.reply());
      }
    });

    const client = yield* CdpClient.make(fake.transport);
    const session = CdpSession.root(client).readingApart();
    return { fake, session, state };
  });

describe("LocatorBridge", () => {
  it.effect("installs the matcher bundle once on sentinel miss and caches across calls", () =>
    Effect.gen(function* () {
      const { fake, session, state } = yield* setupFakeMatcherPage();
      const bridge = yield* LocatorBridge;

      const first = yield* bridge.probe(session, "e1:1", "click");
      const second = yield* bridge.read(session, "e1:1", "textContent");
      const selected = yield* bridge.selectOption(session, "e1:2", [{ s: "us" }, { s: "ca" }]);
      const inspected = yield* bridge.inspectElement(session, "e1:1");

      assert.deepStrictEqual(first, { ok: true, x: 70, y: 40, box: [10, 20, 120, 40] });
      assert.strictEqual(second, "Submit");
      assert.deepStrictEqual(selected, ["us", "ca"]);
      assert.strictEqual(inspected.tag, "input");
      assert.strictEqual(inspected.checked, true);
      assert.strictEqual(inspected.ariaChecked, "true");
      assert.strictEqual(state.worlds, 1);
      assert.strictEqual(state.installs, 1);
      fake.assertNoRuntimeEnable();
    }).pipe(Effect.scoped, Effect.provide(locatorBridgeLayer)),
  );

  it.effect("re-installs after context destruction during observe and drops sinceRev", () =>
    Effect.gen(function* () {
      const { fake, session, state } = yield* setupFakeMatcherPage({ destroyFirstObserve: true });
      const bridge = yield* LocatorBridge;

      const running = yield* Effect.forkChild(
        bridge.observe(session, {
          expr: { steps: [{ k: "role", role: "button", name: { s: "Submit" } }] },
          waitMs: 5_000,
          sinceRev: "rev-old",
        }),
      );
      yield* settle;
      yield* TestClock.adjust("50 millis");
      const observation = yield* Fiber.join(running);

      assert.isFalse("unchanged" in observation);
      if (!("unchanged" in observation)) {
        assert.strictEqual(observation.rev, "rev-2");
        assert.strictEqual(observation.total, 1);
        assert.strictEqual(observation.nodes[0]?.name, "Submit");
      }
      assert.strictEqual(state.worlds, 2);
      assert.strictEqual(state.installs, 1);
      assert.strictEqual(state.observedPayloads.length, 1);
      assert.isFalse(state.observedPayloads[0]?.includes("rev-old"));
      fake.assertNoRuntimeEnable();
    }).pipe(Effect.scoped, Effect.provide(locatorBridgeLayer)),
  );

  it.effect("decodes refusals and cancels an in-flight observe on interrupt", () =>
    Effect.gen(function* () {
      const covered = yield* setupFakeMatcherPage({
        probeReply: () =>
          FakeCdp.reply({
            result: { value: { refusal: "COVERED", by: "div.modal", detail: "obscured" } },
          }),
      });
      const bridge = yield* LocatorBridge;
      const refusal = yield* Effect.flip(bridge.probe(covered.session, "e1:1", "click"));
      assert.strictEqual(refusal._tag, "LocatorRefusal");
      if (refusal._tag === "LocatorRefusal") {
        assert.strictEqual(refusal.code, "COVERED");
        assert.strictEqual(refusal.by, "div.modal");
      }
      covered.fake.assertNoRuntimeEnable();

      const hanging = yield* setupFakeMatcherPage({ holdObserve: true });
      const obsFiber = yield* Effect.forkChild(
        bridge.observe(hanging.session, {
          expr: { steps: [{ k: "css", selector: ".done" }] },
          waitMs: 10_000,
          id: "obs-cancel-test",
        }),
      );
      yield* settle;
      yield* Fiber.interrupt(obsFiber);
      assert.deepStrictEqual(hanging.state.cancelledIds, ["obs-cancel-test"]);
      hanging.fake.assertNoRuntimeEnable();
    }).pipe(Effect.scoped, Effect.provide(locatorBridgeLayer)),
  );

  it.effect(
    "readAll installs bundle on sentinel miss and returns >50 elements without truncation",
    () =>
      Effect.gen(function* () {
        const expected = Array.from({ length: 65 }, (_, index) => `row-${index}`);
        const { fake, session, state } = yield* setupFakeMatcherPage({ readAllValues: expected });
        const bridge = yield* LocatorBridge;

        const values = yield* bridge.readAll(
          session,
          { steps: [{ k: "css", selector: "li" }] },
          "textContent",
        );

        assert.strictEqual(values.length, 65);
        assert.deepStrictEqual(values, expected);
        assert.strictEqual(state.installs, 1);
        fake.assertNoRuntimeEnable();
      }).pipe(Effect.scoped, Effect.provide(locatorBridgeLayer)),
  );
});
