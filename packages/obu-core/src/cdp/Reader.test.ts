import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as FakeCdp from "../testing/FakeCdp.ts";
import * as CdpClient from "./CdpClient.ts";
import { CdpSession } from "./CdpSession.ts";
import { CdpClosed, CdpError, CdpTimeout } from "./errors.ts";
import { type JsonObject, at, stringAt } from "./json.ts";
import { anchorGone, asFunction, neverCompiled, translatable } from "./Reader.ts";

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 10 }));

interface World {
  /** How the page answers the reader-world call itself. */
  readonly call?: (params: JsonObject, calls: number) => FakeCdp.FakeCdpReply;
  readonly frameTree?: () => FakeCdp.FakeCdpReply;
  readonly makeDelayMs?: number;
}

/** A page whose isolated worlds are counted; a call answers with the object it ran on. */
const page = (world: World = {}) =>
  Effect.gen(function* () {
    let worlds = 0;
    let calls = 0;
    const fake = yield* FakeCdp.make((request) => {
      const params = request.params;
      switch (request.method) {
        case "Page.getFrameTree":
          return Effect.succeed(
            world.frameTree?.() ??
              FakeCdp.reply({ frameTree: { frame: { id: "F", loaderId: "L" } } }),
          );
        case "Page.createIsolatedWorld": {
          worlds += 1;
          const made = FakeCdp.reply({ executionContextId: worlds });
          return world.makeDelayMs === undefined
            ? Effect.succeed(made)
            : Effect.as(Effect.sleep(Duration.millis(world.makeDelayMs)), made);
        }
        case "Runtime.evaluate":
          return Effect.succeed(
            params.contextId === undefined
              ? FakeCdp.reply({ result: { value: "page" } })
              : FakeCdp.reply({ result: { objectId: `global-${String(params.contextId)}` } }),
          );
        case "Runtime.callFunctionOn": {
          const probe = String(params.functionDeclaration).startsWith("function(){return !!(");
          if (probe) return Effect.succeed(FakeCdp.reply({ result: { value: false } }));
          calls += 1;
          return Effect.succeed(
            world.call?.(params, calls) ??
              FakeCdp.reply({ result: { value: params.objectId ?? null } }),
          );
        }
        default:
          return Effect.succeed(FakeCdp.reply());
      }
    });
    const client = yield* CdpClient.make(fake.transport);
    return { fake, session: CdpSession.root(client).readingApart(), worlds: () => worlds };
  });

describe("reader world helpers", () => {
  it("moves only plain evaluations to the reader world", () => {
    assert.strictEqual(
      translatable({ expression: "1", returnByValue: true, awaitPromise: true }),
      "1",
    );
    for (const specific of [
      { expression: "1", contextId: 4 },
      { expression: "1", includeCommandLineAPI: true },
      { expression: "1", replMode: true },
      { returnByValue: true },
    ]) {
      assert.strictEqual(translatable(specific), undefined, JSON.stringify(specific));
    }
  });

  it("wraps an expression in a body that cannot swallow its own end", () => {
    const wrapped = asFunction(" (()=>1)(); \n", 7);
    assert.include(wrapped, ".add(7);");
    assert.isTrue(wrapped.endsWith("return (\n(()=>1)()\n);}"), wrapped);
    assert.isTrue(asFunction("document.title // the title", 1).endsWith("// the title\n);}"));
  });

  it("reads only a frameless SyntaxError as a body that never compiled", () => {
    const reply = (description: string) => ({
      exceptionDetails: { exception: { className: "SyntaxError", description } },
    });
    assert.isTrue(neverCompiled(reply("SyntaxError: Unexpected identifier 'statements'")));
    assert.isFalse(
      neverCompiled(
        reply(
          "SyntaxError: Unexpected end of JSON input\n    at JSON.parse (<anonymous>)\n    at <anonymous>:3:6",
        ),
      ),
    );
    assert.isFalse(neverCompiled({ result: { value: 1 } }));
    assert.isFalse(
      neverCompiled({
        exceptionDetails: { exception: { className: "TypeError", description: "TypeError: x" } },
      }),
    );
  });

  it("retries only a missing anchor", () => {
    const gone = (message: string) => new CdpError({ code: -32000, cdpMessage: message });
    assert.isTrue(anchorGone(gone("Cannot find context with specified id")));
    assert.isTrue(anchorGone(gone("Could not find object with given id")));
    assert.isFalse(anchorGone(gone("Execution context was destroyed.")));
    assert.isFalse(anchorGone(new CdpTimeout({ timeoutMs: 1000 })));
    assert.isFalse(anchorGone(new CdpClosed()));
  });
});

describe("reader world", () => {
  it.effect("shares one world among concurrent first calls", () =>
    Effect.gen(function* () {
      const { fake, session, worlds } = yield* page({ makeDelayMs: 30 });
      const call = session.evaluateStrict("1", {
        awaitPromise: false,
        returnByValue: true,
        timeoutMs: 5_000,
      });
      const running = yield* Effect.forkChild(
        Effect.all([call, call, call], { concurrency: "unbounded" }),
      );
      yield* settle;
      yield* TestClock.adjust("30 millis");
      const replies = yield* Fiber.join(running);
      assert.strictEqual(worlds(), 1);
      const ranOn = replies.map((reply) => stringAt(reply, "result", "value"));
      assert.deepStrictEqual(ranOn, ["global-1", "global-1", "global-1"]);
      fake.assertNoRuntimeEnable();
    }).pipe(Effect.scoped),
  );

  it.effect("sends a statement list to the page's world when it never compiled and never ran", () =>
    Effect.gen(function* () {
      const { fake, session } = yield* page({
        call: () =>
          FakeCdp.reply({
            exceptionDetails: {
              exception: {
                className: "SyntaxError",
                description: "SyntaxError: Unexpected token 'let'",
              },
            },
          }),
      });
      const params = { expression: "let x = 1; x", returnByValue: true };
      const reply = yield* session.send("Runtime.evaluate", params);
      assert.strictEqual(at(reply, "result", "value"), "page");
      const last = fake.requests().at(-1);
      assert.strictEqual(last?.method, "Runtime.evaluate");
      assert.deepStrictEqual(last?.params, params);
      fake.assertNoRuntimeEnable();
    }).pipe(Effect.scoped),
  );

  it.effect("makes a fresh world when the remembered one's document is gone", () =>
    Effect.gen(function* () {
      const { session, worlds } = yield* page({
        call: (params, calls) =>
          calls === 1
            ? FakeCdp.replyError(-32000, "Could not find object with given id")
            : FakeCdp.reply({ result: { value: params.objectId ?? null } }),
      });
      const reply = yield* session.send("Runtime.evaluate", { expression: "document.title" });
      assert.strictEqual(at(reply, "result", "value"), "global-2");
      assert.strictEqual(worlds(), 2);
    }).pipe(Effect.scoped),
  );

  it.effect("stops asking for a world on a target without the Page domain", () =>
    Effect.gen(function* () {
      const { fake, session } = yield* page({
        frameTree: () => FakeCdp.replyError(-32601, "'Page.getFrameTree' wasn't found"),
      });
      assert.strictEqual(
        at(yield* session.send("Runtime.evaluate", { expression: "1" }), "result", "value"),
        "page",
      );
      assert.isFalse(session.readsApart());
      yield* session.send("Runtime.evaluate", { expression: "2" });
      assert.strictEqual(
        fake.methods().filter((method) => method === "Page.getFrameTree").length,
        1,
      );
      const refused = yield* Effect.flip(
        session.evaluateStrict("1", { awaitPromise: false, returnByValue: true, timeoutMs: 1_000 }),
      );
      assert.strictEqual(refused._tag, "ReaderError");
    }).pipe(Effect.scoped),
  );

  it.effect("returns a destroyed document to a strict caller and forgets the world", () =>
    Effect.gen(function* () {
      const { session, worlds } = yield* page({
        call: (params, calls) =>
          calls === 1
            ? FakeCdp.replyError(-32000, "Execution context was destroyed.")
            : FakeCdp.reply({ result: { value: params.objectId ?? null } }),
      });
      const options = { awaitPromise: false, returnByValue: true, timeoutMs: 5_000 };
      const failed = yield* Effect.flip(session.evaluateStrict("1", options));
      assert.include(failed.message, "Execution context was destroyed");
      const again = yield* session.evaluateStrict("1", options);
      assert.strictEqual(at(again, "result", "value"), "global-2");
      assert.strictEqual(worlds(), 2);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a strict read on a session that reads in the page's world", () =>
    Effect.gen(function* () {
      const { session } = yield* page();
      const refused = yield* Effect.flip(
        session
          .mainWorld()
          .evaluateStrict("1", { awaitPromise: false, returnByValue: true, timeoutMs: 1_000 }),
      );
      assert.strictEqual(
        refused.message,
        "reader world unavailable: this target cannot run the page matcher apart from the page",
      );
    }).pipe(Effect.scoped),
  );
});
