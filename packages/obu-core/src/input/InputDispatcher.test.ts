import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as CdpClient from "../cdp/CdpClient.ts";
import { CdpSession } from "../cdp/CdpSession.ts";
import * as Behavior from "../core/Behavior.ts";
import * as Rng from "../core/Rng.ts";
import * as SecureFs from "../core/SecureFs.ts";
import * as FakeCdp from "../testing/FakeCdp.ts";
import * as InputDispatcher from "./InputDispatcher.ts";
import {
  MODIFIER_ALT,
  MODIFIER_CONTROL,
  MODIFIER_META,
  MODIFIER_SHIFT,
  comboEvents,
  modifiersMask,
  parseKeyCombo,
  shortcutCommands,
} from "./keys.ts";
import { generateMousePath } from "./mousePath.ts";

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 12 }));
const tickClock = (times: number, stepMs = 100) =>
  TestClock.adjust(Duration.millis(stepMs)).pipe(Effect.andThen(settle), Effect.repeat({ times }));

const testBehaviorLayer = Layer.succeed(
  Behavior.Behavior,
  Behavior.Behavior.of({ profile: Behavior.generateProfile(42n) }),
);

const dispatcherLayer = InputDispatcher.layer.pipe(
  Layer.provide(Layer.mergeAll(Rng.layerSeeded(12345n), testBehaviorLayer, SecureFs.layer)),
);

describe("keys", () => {
  it("computes CDP modifier bitmasks and parses key combos", () => {
    assert.strictEqual(
      modifiersMask(["Alt", "Control", "Meta", "Shift"]),
      MODIFIER_ALT | MODIFIER_CONTROL | MODIFIER_META | MODIFIER_SHIFT,
    );

    const ctrlA = parseKeyCombo("Control+a", false);
    assert.isTrue(Result.isSuccess(ctrlA));
    if (Result.isSuccess(ctrlA)) {
      assert.strictEqual(ctrlA.success.modifiers, MODIFIER_CONTROL);
      assert.strictEqual(ctrlA.success.key.code, "KeyA");
      assert.strictEqual(ctrlA.success.key.vk, 65);
    }

    const metaEnter = parseKeyCombo("Meta+Enter", true);
    assert.isTrue(Result.isSuccess(metaEnter));
    if (Result.isSuccess(metaEnter)) {
      assert.strictEqual(metaEnter.success.modifiers, MODIFIER_META);
      assert.strictEqual(metaEnter.success.key.key, "Enter");
      assert.strictEqual(metaEnter.success.key.vk, 13);
    }

    const shiftTab = parseKeyCombo("Shift+Tab", false);
    assert.isTrue(Result.isSuccess(shiftTab));
    if (Result.isSuccess(shiftTab)) {
      assert.strictEqual(shiftTab.success.modifiers, MODIFIER_SHIFT);
      assert.strictEqual(shiftTab.success.key.code, "Tab");
      const events = comboEvents(shiftTab.success, false);
      assert.deepStrictEqual(
        events.map((event) => [event.type, event.key, event.modifiers]),
        [
          ["rawKeyDown", "Shift", MODIFIER_SHIFT],
          ["rawKeyDown", "Tab", MODIFIER_SHIFT],
          ["keyUp", "Tab", MODIFIER_SHIFT],
          ["keyUp", "Shift", 0],
        ],
      );
    }

    const plusCombo = parseKeyCombo("Control++", false);
    assert.isTrue(Result.isSuccess(plusCombo));
    if (Result.isSuccess(plusCombo)) {
      assert.strictEqual(plusCombo.success.key.key, "+");
      assert.strictEqual(plusCombo.success.modifiers, MODIFIER_CONTROL | MODIFIER_SHIFT);
    }

    const invalid = parseKeyCombo("BogusMod+a", false);
    assert.isTrue(Result.isFailure(invalid));
  });

  it("attaches Blink editing commands on macOS Meta shortcuts", () => {
    assert.deepStrictEqual(shortcutCommands(MODIFIER_META, "a", true), ["selectAll"]);
    assert.deepStrictEqual(shortcutCommands(MODIFIER_META | MODIFIER_SHIFT, "z", true), ["redo"]);
    assert.strictEqual(shortcutCommands(MODIFIER_CONTROL, "a", false), undefined);
  });
});

describe("mousePath", () => {
  it("generates curved paths that always land on the snapped endpoint", () => {
    const rng = new Rng.RngState(Rng.seedFrom(999n, 1n));
    const profile = Behavior.generateProfile(999n);
    const path = generateMousePath(rng, profile, { x: 40, y: 50 }, { x: 420.4, y: 310.6 });
    assert.isAbove(path.length, 4);
    const last = path[path.length - 1];
    assert.deepStrictEqual({ x: last?.x, y: last?.y }, { x: 420, y: 311 });
    for (const pt of path) {
      assert.isTrue(Number.isInteger(pt.x) && Number.isInteger(pt.y));
      assert.isAbove(pt.delayMs, 0);
    }
  });
});

describe("InputDispatcher", () => {
  it.effect("keeps click uninterruptible so mousePressed always pairs with mouseReleased", () =>
    Effect.gen(function* () {
      const fake = yield* FakeCdp.make();
      const client = yield* CdpClient.make(fake.transport);
      const session = CdpSession.root(client);
      const dispatcher = yield* InputDispatcher.InputDispatcher;
      const mouse = InputDispatcher.makeMouseState(false);
      mouse.x = 100;
      mouse.y = 100;
      mouse.initialized = true;

      const clickFiber = yield* Effect.forkChild(
        dispatcher.click(session, mouse, 320, 240, { button: "left", modifiers: ["Shift"] }),
      );
      yield* settle;
      // Interrupt while the pointer gesture is in flight.
      const interruptFiber = yield* Effect.forkChild(Fiber.interrupt(clickFiber));
      yield* settle;
      yield* tickClock(50, 100);
      yield* Fiber.join(interruptFiber);

      const mouseEvents = fake
        .requests()
        .filter((request) => request.method === "Input.dispatchMouseEvent");
      const pressed = mouseEvents.filter((request) => request.params.type === "mousePressed");
      const released = mouseEvents.filter((request) => request.params.type === "mouseReleased");
      assert.strictEqual(pressed.length, 1);
      assert.strictEqual(released.length, 1);
      assert.strictEqual(pressed[0]?.params.modifiers, MODIFIER_SHIFT);
      assert.strictEqual(pressed[0]?.params.buttons, 1);
      assert.strictEqual(released[0]?.params.buttons, 0);
      assert.strictEqual(mouse.x, 320);
      assert.strictEqual(mouse.y, 240);
      fake.assertNoRuntimeEnable();
    }).pipe(Effect.scoped, Effect.provide(dispatcherLayer)),
  );

  it.effect("fast-paths click and hover when stealth is disabled (1 move, 0 sleeps)", () =>
    Effect.gen(function* () {
      const fake = yield* FakeCdp.make();
      const client = yield* CdpClient.make(fake.transport);
      const session = CdpSession.root(client);
      const dispatcher = yield* InputDispatcher.InputDispatcher;
      const mouse = InputDispatcher.makeMouseState(true, false);

      yield* dispatcher.click(session, mouse, 250, 180, {
        button: "left",
        bounds: { x: 200, y: 160, width: 100, height: 40 },
      });

      const types = fake
        .requests()
        .filter((request) => request.method === "Input.dispatchMouseEvent")
        .map((request) => request.params.type);
      assert.deepStrictEqual(types, ["mouseMoved", "mousePressed", "mouseReleased"]);
      assert.strictEqual(mouse.x, 250);
      assert.strictEqual(mouse.y, 180);
      fake.assertNoRuntimeEnable();
    }).pipe(Effect.scoped, Effect.provide(dispatcherLayer)),
  );

  it.effect(
    "dispatches key combos with modifiers and respects interruption between typed chars",
    () =>
      Effect.gen(function* () {
        const fake = yield* FakeCdp.make();
        const client = yield* CdpClient.make(fake.transport);
        const session = CdpSession.root(client);
        const dispatcher = yield* InputDispatcher.InputDispatcher;

        const pressFiber = yield* Effect.forkChild(
          dispatcher.pressKey(session, "Control+a", { delayMs: 20, macOs: false }),
        );
        yield* settle;
        yield* TestClock.adjust("20 millis");
        yield* Fiber.join(pressFiber);

        const comboKeys = fake
          .requests()
          .filter((request) => request.method === "Input.dispatchKeyEvent");
        assert.strictEqual(comboKeys.length, 4);
        assert.strictEqual(comboKeys[0]?.params.key, "Control");
        assert.strictEqual(comboKeys[1]?.params.key, "a");
        assert.strictEqual(comboKeys[1]?.params.modifiers, MODIFIER_CONTROL);

        const beforeTyping = fake.requests().length;
        const typingFiber = yield* Effect.forkChild(
          dispatcher.typeText(session, "abcdefghij", { delayMs: 100 }),
        );
        yield* settle;
        // Advance past char 1 hold (<=36ms) so char 1 finishes and typing sleeps (100ms) before char 2.
        yield* TestClock.adjust("40 millis");
        yield* settle;
        yield* Fiber.interrupt(typingFiber);
        const exit = yield* Fiber.await(typingFiber);
        assert.isTrue(Exit.isFailure(exit));

        const typedEvents = fake
          .requests()
          .slice(beforeTyping)
          .filter((request) => request.method === "Input.dispatchKeyEvent");
        const keyDowns = typedEvents.filter((request) => request.params.type === "keyDown");
        const keyUps = typedEvents.filter((request) => request.params.type === "keyUp");
        assert.isAbove(keyDowns.length, 0);
        assert.isBelow(keyDowns.length, 10);
        assert.strictEqual(keyDowns.length, keyUps.length);
        fake.assertNoRuntimeEnable();
      }).pipe(Effect.scoped, Effect.provide(dispatcherLayer)),
  );
});
