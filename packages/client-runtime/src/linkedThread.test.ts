// oxlint-disable-next-line effecttsgo/node-builtin-import -- The probe fixture uses a Node macrotask boundary.
import * as NodeTimersPromises from "node:timers/promises";
import {
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  type PeerLinkClientPairingResult,
  RunId,
  TurnItemId,
} from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { ConnectionBlockedError } from "./connection/model.ts";
import { ConnectionPersistenceError } from "./platform/persistence.ts";

import {
  connectLinkedEnvironment,
  followLinkedThread,
  LINKED_THREAD_RETRY_MS,
  type LinkedPairingOutcome,
  linkedPairingOutcome,
  type LinkedThreadView,
} from "./linkedThread.ts";
import { v2Now, v2Projection } from "./state/orchestrationV2TestFixtures.ts";

const snapshot = (
  snapshotSequence: number,
  historyCursor: string | null = null,
): OrchestrationV2ThreadStreamItem => ({
  kind: "snapshot",
  snapshotSequence,
  projection: v2Projection,
  historyCursor,
  hasMoreHistory: historyCursor !== null,
});

const retitled = (sequence: number, title: string): OrchestrationV2ThreadStreamItem => ({
  kind: "event",
  sequence,
  event: {
    id: EventId.make(`event:${sequence}`),
    type: "thread.metadata-updated",
    threadId: v2Projection.thread.id,
    occurredAt: v2Now,
    payload: { ...v2Projection.thread, title },
  },
});

const failure = (reason: string, certificate?: string) => ({
  _tag: "PeerLinkThreadReadError",
  reason,
  ...(certificate === undefined ? {} : { certificate }),
});
const titleOf = (view: LinkedThreadView) => view.thread.projection?.thread.title ?? null;

it.effect("keeps what it read while a linked environment is out of reach, and asks it again", () =>
  Effect.gen(function* () {
    const attempts = [
      Stream.make(snapshot(1), retitled(2, "Renamed")).pipe(
        Stream.concat(Stream.fail(failure("unreachable"))),
      ),
      Stream.make(snapshot(5)).pipe(
        Stream.concat(Stream.fail(failure("unreachable", "DEPTH_ZERO_SELF_SIGNED_CERT"))),
      ),
    ];
    let opened = 0;
    const views = yield* Queue.unbounded<LinkedThreadView>();
    const following = yield* followLinkedThread({
      items: () => Stream.suspend(() => attempts[opened++]!),
      historyPage: () => Effect.die("unused"),
    }).pipe(
      Stream.runForEach((view) => Queue.offer(views, view)),
      Effect.flip,
      Effect.forkChild,
    );

    expect(titleOf(yield* Queue.take(views))).toBe(v2Projection.thread.title);
    expect(titleOf(yield* Queue.take(views))).toBe("Renamed");
    // Out of reach: the thread stays as read, with the reason beside it.
    const waiting = yield* Queue.take(views);
    expect([titleOf(waiting), waiting.error]).toEqual(["Renamed", failure("unreachable")]);
    expect(opened).toBe(1);

    yield* TestClock.adjust(LINKED_THREAD_RETRY_MS);
    // It answers again: its snapshot replaces the thread and clears the reason.
    const back = yield* Queue.take(views);
    expect([titleOf(back), back.error, back.thread.sequence]).toEqual([
      v2Projection.thread.title,
      null,
      5,
    ]);
    // A certificate this machine rejected stays rejected, so the stream ends with it.
    expect(yield* Fiber.join(following)).toEqual(
      failure("unreachable", "DEPTH_ZERO_SELF_SIGNED_CERT"),
    );
    expect(opened).toBe(2);
  }),
);

it.effect("loads the turns before a snapshot's window once per request", () =>
  Effect.gen(function* () {
    const asked: string[] = [];
    const page: OrchestrationV2ThreadHistoryPage = {
      snapshotSequence: 1,
      items: [],
      nextCursor: null,
      hasMoreHistory: false,
    };
    const views = yield* Queue.unbounded<LinkedThreadView>();
    yield* followLinkedThread({
      items: () => Stream.make(snapshot(1, "cursor-1")).pipe(Stream.concat(Stream.never)),
      historyPage: (cursor) =>
        Effect.sync(() => {
          asked.push(cursor);
          return page;
        }),
    }).pipe(
      Stream.runForEach((view) => Queue.offer(views, view)),
      Effect.forkScoped,
    );

    const shown = yield* Queue.take(views);
    expect(shown.thread.historyCursor).toBe("cursor-1");
    shown.loadEarlier();
    // A second tap while the page loads asks for nothing more.
    shown.loadEarlier();
    expect((yield* Queue.take(views)).history).toEqual({ loading: true, failed: false });
    const loaded = yield* Queue.take(views);
    expect([loaded.history.loading, loaded.thread.historyCursor]).toEqual([false, null]);
    // Nothing is left to load.
    loaded.loadEarlier();
    expect(asked).toEqual(["cursor-1"]);
  }).pipe(Effect.scoped),
);

it.effect("preserves older loaded messages across a same-sequence linked snapshot refresh", () =>
  Effect.gen(function* () {
    const olderMessage: OrchestrationV2ConversationMessage = {
      id: MessageId.make("msg-older"),
      threadId: v2Projection.thread.id,
      runId: RunId.make("run-older"),
      nodeId: null,
      role: "assistant",
      text: "Earlier reply",
      streaming: false,
      attachments: [],
      createdBy: "agent",
      creationSource: "provider",
      createdAt: v2Now,
      updatedAt: v2Now,
    };
    const page: OrchestrationV2ThreadHistoryPage = {
      snapshotSequence: 1,
      items: [],
      messages: [olderMessage],
      nextCursor: null,
      hasMoreHistory: false,
    };
    const items = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
    const views = yield* Queue.unbounded<LinkedThreadView>();
    yield* followLinkedThread({
      items: () => Stream.fromQueue(items),
      historyPage: () => Effect.succeed(page),
    }).pipe(
      Stream.runForEach((view) => Queue.offer(views, view)),
      Effect.forkScoped,
    );

    yield* Queue.offer(items, snapshot(1, "cursor-1"));
    const first = yield* Queue.take(views);
    first.loadEarlier();
    yield* Queue.take(views); // loading: true
    const loaded = yield* Queue.take(views);
    expect(loaded.thread.projection?.messages.some((m) => m.id === olderMessage.id)).toBe(true);

    // Same-sequence snapshot refresh merges previously loaded history including messages.
    yield* Queue.offer(items, snapshot(1, "cursor-1"));
    const refreshed = yield* Queue.take(views);
    expect(refreshed.thread.projection?.messages.some((m) => m.id === olderMessage.id)).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect(
  "resubscribes on unappliable text deltas and drops acceptTextDeltas after repeated mismatches",
  () =>
    Effect.gen(function* () {
      const messageId = MessageId.make("msg-stream");
      const itemId = TurnItemId.make("item-stream");
      const runId = RunId.make("run-stream");
      const later = DateTime.makeUnsafe("2026-06-20T00:00:01.000Z");
      const snap = (
        snapshotSequence: number,
        text: string,
        streaming = true,
      ): OrchestrationV2ThreadStreamItem => {
        const message: OrchestrationV2ConversationMessage = {
          id: messageId,
          threadId: v2Projection.thread.id,
          runId,
          nodeId: null,
          role: "assistant",
          text,
          streaming,
          attachments: [],
          createdBy: "agent",
          creationSource: "provider",
          createdAt: v2Now,
          updatedAt: v2Now,
        };
        const item: OrchestrationV2TurnItem = {
          id: itemId,
          type: "assistant_message",
          threadId: v2Projection.thread.id,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: streaming ? "running" : "completed",
          title: null,
          startedAt: v2Now,
          completedAt: streaming ? null : later,
          updatedAt: v2Now,
          messageId,
          text,
          streaming,
        };
        return {
          kind: "snapshot",
          snapshotSequence,
          projection: {
            ...v2Projection,
            messages: [message],
            turnItems: [item],
            visibleTurnItems: [
              {
                position: 0,
                visibility: "local",
                sourceThreadId: v2Projection.thread.id,
                sourceItemId: itemId,
                item,
              },
            ],
          },
        };
      };
      const delta = (
        sequence: number,
        offset: number,
        chunk: string,
      ): OrchestrationV2ThreadStreamItem => ({
        kind: "text-delta",
        sequence,
        target: "message",
        id: messageId,
        mirrorItemId: itemId,
        offset,
        chunk,
        occurredAt: later,
      });

      const subs = yield* Queue.unbounded<{
        readonly acceptTextDeltas: boolean;
        readonly items: Queue.Queue<OrchestrationV2ThreadStreamItem>;
        readonly closed: Deferred.Deferred<void>;
      }>();
      const views = yield* Queue.unbounded<LinkedThreadView>();
      yield* followLinkedThread({
        items: ({ acceptTextDeltas }) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const items = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
              const closed = yield* Deferred.make<void>();
              yield* Queue.offer(subs, { acceptTextDeltas, items, closed });
              return Stream.fromQueue(items).pipe(
                Stream.ensuring(Deferred.succeed(closed, undefined)),
              );
            }),
          ),
        historyPage: () => Effect.die("unused"),
      }).pipe(
        Stream.runForEach((view) => Queue.offer(views, view)),
        Effect.forkScoped,
      );

      const first = yield* Queue.take(subs);
      expect(first.acceptTextDeltas).toBe(true);
      yield* Queue.offerAll(first.items, [snap(10, "Hel"), delta(11, 3, "lo")]);
      expect((yield* Queue.take(views)).thread.projection?.messages[0]?.text).toBe("Hel");
      expect((yield* Queue.take(views)).thread.projection?.messages[0]?.text).toBe("Hello");

      // Mismatch #1: closes stale stream, drops trailing items, resubscribes with deltas.
      yield* Queue.offerAll(first.items, [delta(12, 99, "CORRUPT"), retitled(13, "Stale")]);
      const second = yield* Queue.take(subs);
      yield* Deferred.await(first.closed);
      expect(second.acceptTextDeltas).toBe(true);
      yield* Queue.offer(second.items, snap(15, "Hello recovered!"));
      const recovered = yield* Queue.take(views);
      expect(recovered.thread.projection?.messages[0]?.text).toBe("Hello recovered!");
      expect(titleOf(recovered)).toBe(v2Projection.thread.title);

      // Mismatch #2: stops asking for text deltas after 2 resyncs; #3 backs off 250 ms.
      yield* Queue.offer(second.items, delta(16, 99, "CORRUPT"));
      const third = yield* Queue.take(subs);
      yield* Deferred.await(second.closed);
      expect(third.acceptTextDeltas).toBe(false);
      yield* Queue.offerAll(third.items, [snap(17, "Still streaming"), delta(18, 99, "CORRUPT")]);
      yield* Queue.take(views);
      yield* Deferred.await(third.closed);
      yield* TestClock.adjust("249 millis");
      expect(Option.isNone(yield* Queue.poll(subs))).toBe(true);
      yield* TestClock.adjust("1 millis");
      const fourth = yield* Queue.take(subs);
      expect(fourth.acceptTextDeltas).toBe(false);
      yield* Queue.offer(fourth.items, snap(20, "Hello fallback!", false));
      expect((yield* Queue.take(views)).thread.projection?.messages[0]?.text).toBe(
        "Hello fallback!",
      );
    }).pipe(Effect.scoped),
);

describe("connectLinkedEnvironment", () => {
  const lan = "http://192.168.1.20:3773";
  const tailnet = "https://vm.tail.ts.net";
  const target = {
    environmentId: EnvironmentId.make("environment-vm"),
    label: "VM",
    urls: [lan, tailnet],
  };
  const credential: PeerLinkClientPairingResult = {
    type: "credential",
    ...target,
    credential: "ONE-TIME",
    expiresAt: DateTime.makeUnsafe(0),
  };
  const unsupported: PeerLinkClientPairingResult = {
    type: "unsupported",
    reason: "link_access",
    ...target,
  };
  const connect = (
    pairing: PeerLinkClientPairingResult | null,
    reachable: ReadonlyArray<string> | ((host: string) => Promise<boolean>),
    paired: LinkedPairingOutcome | ((host: string) => LinkedPairingOutcome) = "paired",
  ) => {
    const pairs: Array<{ host: string; pairingCode: string }> = [];
    let requests = 0;
    return connectLinkedEnvironment({
      label: "vm (saved name)",
      requestPairing: async () =>
        pairing?.type === "credential" && requests++ > 0
          ? { ...pairing, credential: `${pairing.credential}-${requests}` }
          : pairing,
      reaches:
        typeof reachable === "function" ? reachable : async (host) => reachable.includes(host),
      pair: async (input) => {
        pairs.push(input);
        return typeof paired === "function" ? paired(input.host) : paired;
      },
      signIn: async () => false,
    }).then((outcome) => ({ outcome, pairs }));
  };

  it("reads a failed save as a code already spent, any other failure as refused", () => {
    const failed = (error: unknown) => ({ _tag: "Failure" as const, cause: Cause.fail(error) });
    expect(linkedPairingOutcome({ _tag: "Success" })).toBe("paired");
    expect(
      linkedPairingOutcome(
        failed(
          new ConnectionPersistenceError({ operation: "register-connection", message: "denied" }),
        ),
      ),
    ).toBe("unsaved");
    expect(
      linkedPairingOutcome(
        failed(new ConnectionBlockedError({ reason: "authentication", detail: "refused" })),
      ),
    ).toBe("refused");
    expect(linkedPairingOutcome({ _tag: "Failure", cause: Cause.interrupt() })).toBe("refused");
  });

  it("redeems the pairing at the first address this device reaches", async () => {
    expect(await connect(credential, [tailnet])).toEqual({
      outcome: { type: "connected" },
      pairs: [{ host: tailnet, pairingCode: "ONE-TIME" }],
    });
    expect((await connect(credential, [tailnet, lan])).pairs[0]?.host).toBe(lan);
    // A proxy that answers as the machine but refuses the code; the next address gets a fresh one.
    expect(
      await connect(credential, [lan, tailnet], (host) =>
        host === tailnet ? "paired" : "refused",
      ),
    ).toEqual({
      outcome: { type: "connected" },
      pairs: [
        { host: lan, pairingCode: "ONE-TIME" },
        { host: tailnet, pairingCode: "ONE-TIME-2" },
      ],
    });
    expect(await connect(credential, [lan, tailnet], "refused")).toEqual({
      outcome: { type: "manual", label: "VM", host: lan },
      pairs: [
        { host: lan, pairingCode: "ONE-TIME" },
        { host: tailnet, pairingCode: "ONE-TIME-2" },
      ],
    });
    // Saving failed on this device after the code was redeemed; no second session elsewhere.
    expect(await connect(credential, [lan, tailnet], "unsaved")).toEqual({
      outcome: { type: "manual", label: "VM", host: lan },
      pairs: [{ host: lan, pairingCode: "ONE-TIME" }],
    });
  });

  it("says the machine is out of reach, and spends nothing, when no address answers", async () => {
    expect(await connect(credential, [])).toEqual({
      outcome: { type: "unreachable", label: "VM" },
      pairs: [],
    });
  });

  it("leaves pairing to the user when the link cannot do it, with an address filled in", async () => {
    const manual = (host: string | null) => ({
      outcome: { type: "manual", label: "VM", host },
      pairs: [],
    });
    expect(await connect(unsupported, [tailnet])).toEqual(manual(tailnet));
    // An address the user can correct beats an empty field.
    expect(await connect(unsupported, [])).toEqual(manual(lan));
    expect(await connect({ ...unsupported, urls: [] }, [])).toEqual(manual(null));
    // The linking environment never answered, so only the client's own name is known.
    expect((await connect(null, [lan])).outcome).toEqual({
      type: "manual",
      label: "vm (saved name)",
      host: null,
    });
    // The one-time pairing was refused where it was redeemed.
    expect((await connect(credential, [lan], "refused")).outcome).toEqual({
      type: "manual",
      label: "VM",
      host: lan,
    });
  });

  it("signs in over the tailnet where the link cannot pair this device", async () => {
    const signIns: Array<string> = [];
    const tailnetIpv4 = "http://100.101.1.2:3773";
    const silentLan = Promise.withResolvers<boolean>();
    const connecting = connectLinkedEnvironment({
      label: "vm (saved name)",
      requestPairing: async () => ({
        type: "unsupported",
        reason: "link_access",
        ...target,
        urls: [lan, tailnetIpv4, tailnet],
      }),
      // A LAN address that never answers, as away from home, must not hold up the tailnet.
      reaches: (host) => (host === lan ? silentLan.promise : Promise.resolve(true)),
      pair: async () => "paired",
      signIn: async (host) => {
        signIns.push(host);
        return host === tailnet;
      },
    });
    try {
      // oxlint-disable-next-line onicode/no-real-time-wait-in-tests -- Let the runnable probe continuations finish while the LAN probe stays pending.
      const pending = NodeTimersPromises.setImmediate("still waiting for the LAN address");
      // Only tailnet addresses can sign a device in.
      expect(await Promise.race([connecting, pending])).toEqual({ type: "connected" });
      expect(signIns).toEqual([tailnetIpv4, tailnet]);
    } finally {
      silentLan.resolve(false);
    }
  });
});
