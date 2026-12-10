import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as FakeCdp from "../testing/FakeCdp.ts";
import * as CdpClient from "./CdpClient.ts";
import { CdpSession, type SessionSubscription } from "./CdpSession.ts";
import { Lagged } from "./EventBus.ts";
import { at } from "./json.ts";

/** Lets forked fibers reach their first wait before the clock moves or the browser closes. */
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 10 }));

const methodsOf = Effect.fnUntraced(function* (subscription: SessionSubscription, count: number) {
  const seen: Array<string> = [];
  for (let index = 0; index < count; index += 1) {
    const event = yield* subscription.recv;
    if (event !== Lagged) seen.push(event.method);
  }
  return seen;
});

const connect = (handler?: FakeCdp.FakeCdpHandler) =>
  Effect.gen(function* () {
    const fake = yield* FakeCdp.make(handler);
    const client = yield* CdpClient.make(fake.transport);
    return { fake, client };
  });

describe("CdpClient", () => {
  it.effect("matches replies to their commands and keeps the session id", () =>
    Effect.gen(function* () {
      const { fake, client } = yield* connect((request) =>
        Effect.succeed(FakeCdp.reply({ echo: request.method })),
      );
      const [a, b] = yield* Effect.all(
        [client.send("Page.enable"), client.send("DOM.enable", { depth: 1 }, { sessionId: "S1" })],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(a.echo, "Page.enable");
      assert.strictEqual(b.echo, "DOM.enable");
      const sent = fake.requests();
      assert.deepStrictEqual(
        sent.map((request) => [request.method, request.sessionId]),
        [
          ["Page.enable", undefined],
          ["DOM.enable", "S1"],
        ],
      );
      assert.notStrictEqual(sent[0]?.id, sent[1]?.id);
      assert.strictEqual(client.stats().pending, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("fails with the protocol error and keeps its data out of the message", () =>
    Effect.gen(function* () {
      const { client } = yield* connect(() =>
        Effect.succeed(FakeCdp.replyError(-32000, "No node", { code: "PANEL_CONTROL" })),
      );
      const error = yield* Effect.flip(client.send("DOM.describeNode"));
      assert.strictEqual(error._tag, "CdpError");
      assert.strictEqual(error.message, "CDP error (-32000) No node");
      if (error._tag === "CdpError") assert.deepStrictEqual(error.data, { code: "PANEL_CONTROL" });
    }).pipe(Effect.scoped),
  );

  it.effect("times out an unanswered command and releases its slot", () =>
    Effect.gen(function* () {
      const { client } = yield* connect(() => Effect.succeed(FakeCdp.noReply));
      const pending = yield* Effect.forkChild(
        Effect.flip(client.send("Page.reload", {}, { timeoutMs: 1_000 })),
      );
      yield* settle;
      yield* TestClock.adjust("1 second");
      const error = yield* Fiber.join(pending);
      assert.strictEqual(error._tag, "CdpTimeout");
      assert.include(error.message, "timed out after 1s - degraded:true");
      assert.strictEqual(client.stats().pending, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("fails pending commands, waiters and subscribers at once when the browser goes", () =>
    Effect.gen(function* () {
      const { fake, client } = yield* connect(() => Effect.succeed(FakeCdp.noReply));
      const subscription = yield* client.subscribe;
      const waiting = yield* client.waitFor("Page.loadEventFired", 60_000);
      const command = yield* Effect.forkChild(
        Effect.flip(client.send("Page.navigate", { url: "https://a.test" })),
      );
      const waiter = yield* Effect.forkChild(Effect.flip(waiting));
      yield* settle;
      fake.close();
      assert.strictEqual((yield* Fiber.join(command))._tag, "CdpClosed");
      assert.strictEqual((yield* Fiber.join(waiter))._tag, "CdpClosed");
      assert.strictEqual((yield* Effect.flip(subscription.recv))._tag, "CdpClosed");
      assert.isTrue(client.isClosed());
      yield* client.closed;
      const late = yield* Effect.flip(client.send("Page.enable"));
      assert.strictEqual(late._tag, "CdpClosed");
      assert.strictEqual(fake.requests().length, 1, "a closed client sends nothing");
    }).pipe(Effect.scoped),
  );

  it.effect("sees an event the command triggers before its reply", () =>
    Effect.gen(function* () {
      let fake: FakeCdp.FakeCdp | undefined;
      const connected = yield* connect((request) =>
        Effect.sync(() => {
          if (request.method === "Page.navigate")
            fake?.emit("Page.frameNavigated", { frame: { id: "F" } });
          return FakeCdp.reply({ frameId: "F" });
        }),
      );
      fake = connected.fake;
      const navigated = yield* connected.client.waitFor("Page.frameNavigated", 5_000);
      yield* connected.client.send("Page.navigate", { url: "https://a.test" });
      const event = yield* navigated;
      assert.strictEqual(at(event.params, "frame", "id"), "F");
    }).pipe(Effect.scoped),
  );

  it.effect("shrinks oversized events, passes small ones and drops events nobody listens to", () =>
    Effect.gen(function* () {
      const { fake, client } = yield* connect();
      const big = "A".repeat(100 * 1024);
      fake.emit("Target.detachedFromTarget", { sessionId: "gone" });
      assert.isTrue(
        client.isSessionDetached("gone"),
        "detaches are recorded even with no subscriber",
      );
      fake.emit("Network.webSocketFrameReceived", {
        requestId: "early",
        response: { payloadData: big },
      });
      assert.strictEqual(client.stats().shrunk, 0, "nothing is measured without a subscriber");

      const subscription = yield* client.subscribe;
      const frame = {
        method: "Network.webSocketFrameReceived",
        params: { requestId: "r1", response: { payloadData: big } },
      };
      fake.emitRaw(frame, JSON.stringify(frame));
      fake.emit("Page.javascriptDialogOpening", { type: "alert", message: "hi" });
      const shrunk = yield* subscription.recv;
      assert.notStrictEqual(shrunk, Lagged);
      if (shrunk !== Lagged) {
        assert.strictEqual(shrunk.params.requestId, "r1");
        assert.isBelow(JSON.stringify(shrunk.params).length, 16 * 1024 + 1);
      }
      const small = yield* subscription.recv;
      if (small !== Lagged) assert.strictEqual(small.params.message, "hi");
      assert.strictEqual(client.stats().shrunk, 1);
    }).pipe(Effect.scoped),
  );
});

describe("CdpSession", () => {
  it.effect("filters events to the session and ends a child on its detach", () =>
    Effect.gen(function* () {
      const { fake, client } = yield* connect();
      const root = yield* CdpSession.root(client).subscribe;
      const child = yield* CdpSession.child(client, "sess-a").subscribe;
      const all = yield* CdpSession.root(client).subscribeAll;

      fake.emit("Target.detachedFromTarget", { sessionId: "sess-other", targetId: "t-other" });
      fake.emit("Page.loadEventFired", { ts: 1 }, "sess-a");
      fake.emit("Page.domContentEventFired", { ts: 2 });
      fake.emit("Target.detachedFromTarget", { sessionId: "sess-a", targetId: "t-a" });
      fake.emit("Page.loadEventFired", { ts: 3 }, "sess-a");

      assert.deepStrictEqual(yield* methodsOf(root, 3), [
        "Target.detachedFromTarget",
        "Page.domContentEventFired",
        "Target.detachedFromTarget",
      ]);
      const childEvent = yield* child.recv;
      assert.isTrue(childEvent !== Lagged && childEvent.method === "Page.loadEventFired");
      assert.strictEqual((yield* Effect.flip(child.recv))._tag, "CdpClosed");
      assert.strictEqual((yield* Effect.flip(child.recv))._tag, "CdpClosed", "stays closed");
      const everything = yield* all.recv;
      assert.isTrue(everything !== Lagged && everything.method === "Target.detachedFromTarget");

      assert.isTrue(CdpSession.child(client, "sess-a").isClosed());
      const late = yield* CdpSession.child(client, "sess-a").subscribe;
      assert.strictEqual(
        (yield* Effect.flip(late.recv))._tag,
        "CdpClosed",
        "a detached session ends at once",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("runs a read again when its document is replaced under it", () =>
    Effect.gen(function* () {
      let calls = 0;
      const { client } = yield* connect((request) =>
        Effect.sync(() => {
          if (request.method !== "Runtime.evaluate") return FakeCdp.reply();
          calls += 1;
          return calls === 1
            ? FakeCdp.replyError(-32000, "Inspected target navigated or closed")
            : FakeCdp.reply({ result: { value: "recovered" } });
        }),
      );
      const read = yield* Effect.forkChild(
        CdpSession.root(client).evalIsolated("'ok'", { returnByValue: true, awaitPromise: false }),
      );
      yield* settle;
      yield* TestClock.adjust("150 millis");
      const reply = yield* Fiber.join(read);
      assert.strictEqual(at(reply, "result", "value"), "recovered");
      assert.strictEqual(calls, 2);
    }).pipe(Effect.scoped),
  );

  it.effect("asks the browser for an incognito context's cookies", () =>
    Effect.gen(function* () {
      const page = yield* connect();
      const browser = yield* connect((request) =>
        Effect.succeed(
          FakeCdp.reply({ cookies: [], context: request.params.browserContextId ?? null }),
        ),
      );
      const session = CdpSession.root(page.client).withCookieContext(browser.client, "CTX");
      const store = yield* session.cookieStore();
      assert.strictEqual(store.context, "CTX");
      assert.deepStrictEqual(page.fake.methods(), []);
    }).pipe(Effect.scoped),
  );
});
