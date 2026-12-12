import { EnvironmentId, ThreadId } from "@onicode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import type { VisitThreadInput } from "../operations/commands.ts";
import {
  createThreadVisitTracker,
  VISIT_DISPATCH_THROTTLE_MS,
  VISIT_RETRY_THROTTLE_MS,
} from "./threadVisits.ts";

const environmentId = EnvironmentId.make("env-visits");

interface Shell {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly updatedAt: string;
  readonly lastVisitedAt?: string | null;
  readonly opens?: { readonly openedAt: number } | null;
  readonly latestRun: { readonly completedAt: string | null } | null;
  readonly wokeAt?: string | null;
}

function at(seconds: number) {
  return `2026-01-01T00:00:${String(seconds).padStart(2, "0")}.000Z`;
}

// claimThreadOpen dedupes per thread in module state, so each test opens its own thread.
function setup(threadName: string, initial: Omit<Shell, "environmentId" | "id"> | null) {
  vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
  const threadId = ThreadId.make(threadName);
  const ref = { environmentId, threadId };
  const shellAtom = Atom.make<Shell | null>(
    initial === null ? null : { environmentId, id: threadId, ...initial },
  );
  // Visits the server accepted; offline ones fail without reaching it.
  const visits: Array<VisitThreadInput> = [];
  const localVisits: Array<string> = [];
  let online = true;
  let pendingResult: Effect.Effect<void, string> | undefined;
  const attempts: Array<VisitThreadInput> = [];
  const sessionGenerationAtom = Atom.make(1);
  const viewingAtom = Atom.make(true);
  const tracker = createThreadVisitTracker({
    threadShellAtom: () => shellAtom,
    sessionGenerationAtom: () => sessionGenerationAtom,
    visit: {
      label: "test-visit",
      run: (_registry, value) =>
        Effect.suspend(() => {
          attempts.push(value.input);
          const pending = pendingResult;
          pendingResult = undefined;
          if (online) visits.push(value.input);
          if (pending) return pending;
          if (!online) return Effect.fail("disconnected");
          return Effect.void;
        }),
    },
    markLocalVisit: (_ref, visitedAt) => localVisits.push(visitedAt),
    viewingAtom,
  });
  const registry = AtomRegistry.make();
  return {
    ref,
    visits,
    localVisits,
    attempts,
    deferNextVisit: () => {
      const deferred = Deferred.makeUnsafe<void, string>();
      pendingResult = Deferred.await(deferred);
      return () => Deferred.doneUnsafe(deferred, Effect.fail("disconnected"));
    },
    reconnect: () => registry.set(sessionGenerationAtom, registry.get(sessionGenerationAtom) + 1),
    mount: () => registry.mount(tracker(ref)),
    setViewing: (value: boolean) => registry.set(viewingAtom, value),
    setOnline: (value: boolean) => {
      online = value;
    },
    update: (patch: Partial<Shell>) => {
      const current = registry.get(shellAtom);
      registry.set(shellAtom, {
        environmentId,
        id: threadId,
        updatedAt: at(0),
        latestRun: null,
        ...current,
        ...patch,
      });
    },
    [Symbol.dispose]: () => vi.useRealTimers(),
  };
}

it("records the open once, then throttles streaming visits", () => {
  using t = setup("thread-throttle", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.mount();
  expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(10), opened: true }]);

  vi.advanceTimersByTime(1_000);
  t.update({ updatedAt: at(11) });
  t.update({ updatedAt: at(12) });
  expect(t.visits).toHaveLength(1);

  vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS - 1_000);
  expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(12) }]);
});

it("sends an unseen completion without waiting for the throttle", () => {
  using t = setup("thread-completion", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.mount();
  t.update({ updatedAt: at(20), latestRun: { completedAt: at(20) } });
  expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(20) }]);
});

it("keeps a mark-unread on the open thread until new activity lands", () => {
  using t = setup("thread-unread", { updatedAt: at(10), lastVisitedAt: at(0), latestRun: null });
  t.mount();
  t.update({ lastVisitedAt: at(10) });
  t.update({ lastVisitedAt: at(5) });
  vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS);
  expect(t.visits).toHaveLength(1);

  t.update({ updatedAt: at(30) });
  expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(30) }]);
});

it("waits for the shell and records local visits for servers without tracking", () => {
  using t = setup("thread-local", null);
  t.mount();
  expect(t.visits).toEqual([]);
  t.update({ updatedAt: at(10), latestRun: null });
  t.update({ updatedAt: at(11) });
  expect(t.visits).toEqual([]);
  expect(t.localVisits).toEqual([at(10), at(11)]);
});

it("drops a pending visit when the thread is no longer viewed", () => {
  using t = setup("thread-unmount", { updatedAt: at(10), lastVisitedAt: at(0), latestRun: null });
  const unmount = t.mount();
  t.update({ updatedAt: at(11) });
  unmount();
  vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS);
  expect(t.visits).toHaveLength(1);
});

it("claims the open only once the thread is seen", () => {
  using t = setup("thread-unseen-mount", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.setViewing(false);
  const unmount = t.mount();
  unmount();
  vi.runOnlyPendingTimers();
  t.setViewing(true);
  t.mount();
  expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(10), opened: true }]);
});

it("retries a failed visit when the same shell returns after reconnect", async () => {
  using t = setup("thread-retry-failed", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.setOnline(false);
  t.mount();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.visits).toEqual([]);

  t.setOnline(true);
  t.reconnect();
  await vi.advanceTimersByTimeAsync(VISIT_DISPATCH_THROTTLE_MS);
  expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(10), opened: true }]);
});

it("retries rejected opens only once per connection generation", async () => {
  using t = setup("thread-rejection-throttle", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.setOnline(false);
  t.mount();
  await vi.advanceTimersByTimeAsync(0);
  for (let second = 1; second < 10; second++) {
    await vi.advanceTimersByTimeAsync(1_000);
    t.update({});
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(t.attempts).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(t.attempts).toHaveLength(1);
  t.reconnect();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.attempts).toHaveLength(2);
  t.update({ updatedAt: at(20), latestRun: { completedAt: at(20) } });
  await vi.advanceTimersByTimeAsync(3 * VISIT_DISPATCH_THROTTLE_MS);
  expect(t.attempts).toHaveLength(2);
});
it("coalesces streaming updates to at least 60s while clearing unseen completions immediately", () => {
  expect(VISIT_DISPATCH_THROTTLE_MS).toBeGreaterThanOrEqual(60_000);
  using t = setup("thread-coalesce-60s", {
    updatedAt: at(1),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.mount();
  expect(t.visits).toHaveLength(1);

  for (const seconds of [10, 20, 30, 40, 50]) {
    vi.advanceTimersByTime(10_000);
    t.update({ updatedAt: at(seconds) });
  }
  expect(t.visits).toHaveLength(1);

  vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS - 50_000);
  expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(50) }]);

  // An unseen completion still clears immediately right after a throttled visit.
  vi.advanceTimersByTime(2_000);
  t.update({ updatedAt: at(52), latestRun: { completedAt: at(52) } });
  expect(t.visits.slice(2)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(52) }]);
});

it("retries a failed non-open visit after the 10s retry cooldown without waiting for the 60s streaming throttle", async () => {
  using t = setup("thread-retry-non-open-bypass", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.mount();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(10), opened: true }]);

  // Fail a non-open streaming visit once the initial throttle window elapses.
  await vi.advanceTimersByTimeAsync(VISIT_DISPATCH_THROTTLE_MS);
  t.setOnline(false);
  t.update({ updatedAt: at(20) });
  await vi.advanceTimersByTimeAsync(0);
  expect(t.attempts).toHaveLength(2);
  expect(t.visits).toHaveLength(1);

  // Reconnect 2s later: must hold until the 10s retry cooldown, then dispatch without waiting 60s.
  await vi.advanceTimersByTimeAsync(2_000);
  t.setOnline(true);
  t.reconnect();
  await vi.advanceTimersByTimeAsync(VISIT_RETRY_THROTTLE_MS - 2_001);
  expect(t.visits).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(1);
  expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(20) }]);

  // A subsequent failure that reconnects after the 10s cooldown (still <60s) retries immediately.
  await vi.advanceTimersByTimeAsync(VISIT_DISPATCH_THROTTLE_MS);
  t.setOnline(false);
  t.update({ updatedAt: at(30) });
  await vi.advanceTimersByTimeAsync(0);
  expect(t.visits).toHaveLength(2);

  await vi.advanceTimersByTimeAsync(VISIT_RETRY_THROTTLE_MS + 5_000);
  t.setOnline(true);
  t.reconnect();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.visits.slice(2)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(30) }]);

  // Healthy streaming updates after recovery still wait the full 60s streaming throttle.
  await vi.advanceTimersByTimeAsync(VISIT_RETRY_THROTTLE_MS);
  t.update({ updatedAt: at(40) });
  await vi.advanceTimersByTimeAsync(0);
  expect(t.visits).toHaveLength(3);

  await vi.advanceTimersByTimeAsync(VISIT_DISPATCH_THROTTLE_MS - VISIT_RETRY_THROTTLE_MS);
  expect(t.visits.slice(3)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(40) }]);
});

it("bypasses throttling for unvisited wakes even when wokeAt equals updatedAt, and re-throttles once visited", () => {
  // Repro: new question wakes a snoozed thread with wokeAt === updatedAt; leaving after 20s must still clear Woke.
  {
    using t = setup("thread-wake-equal-updated", {
      updatedAt: at(10),
      lastVisitedAt: at(10),
      latestRun: null,
    });
    const unmount = t.mount();
    expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(10), opened: true }]);

    vi.advanceTimersByTime(5_000);
    t.update({ updatedAt: at(15), wokeAt: at(15) });
    vi.advanceTimersByTime(20_000);
    unmount();

    expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(15) }]);
  }

  // Subsequent streaming updates after the wake is visited must remain throttled to 60s.
  {
    using t = setup("thread-wake-rethrottle", {
      updatedAt: at(10),
      lastVisitedAt: at(10),
      latestRun: null,
    });
    t.mount();
    vi.advanceTimersByTime(5_000);
    t.update({ updatedAt: at(15), wokeAt: at(15) });
    expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(15) }]);

    // Streaming before the wake visit's echo stays throttled.
    t.update({ updatedAt: at(16), wokeAt: at(15) });
    expect(t.visits).toHaveLength(2);

    t.update({ lastVisitedAt: at(15) });
    vi.advanceTimersByTime(10_000);
    t.update({ updatedAt: at(25), wokeAt: at(15) });
    expect(t.visits).toHaveLength(2);

    vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS - 10_000);
    expect(t.visits.slice(2)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(25) }]);
  }

  // Edge cases: null lastVisitedAt and wokeAt < updatedAt both bypass throttling; scheduled wake > updatedAt advances to wokeAt.
  {
    using t = setup("thread-wake-null-visited", {
      updatedAt: at(10),
      lastVisitedAt: null,
      latestRun: null,
    });
    t.mount();
    vi.advanceTimersByTime(5_000);
    t.update({ updatedAt: at(15), wokeAt: at(15) });
    expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(15) }]);

    vi.advanceTimersByTime(5_000);
    t.update({ updatedAt: at(20), wokeAt: at(18), lastVisitedAt: at(15) });
    expect(t.visits.slice(2)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(20) }]);

    vi.advanceTimersByTime(5_000);
    t.update({ updatedAt: at(20), wokeAt: at(25), lastVisitedAt: at(20) });
    expect(t.visits.slice(3)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(25) }]);
  }

  // Legacy servers (lastVisitedAt === undefined) still record local visits with max(updatedAt, wokeAt).
  {
    using t = setup("thread-wake-local", {
      updatedAt: at(10),
      latestRun: null,
    });
    t.mount();
    t.update({ updatedAt: at(15), wokeAt: at(15) });
    t.update({ updatedAt: at(15), wokeAt: at(20) });
    expect(t.visits).toEqual([]);
    expect(t.localVisits).toEqual([at(10), at(15), at(20)]);
  }
});

it("retries an urgent notification-open visit immediately on reconnect without waiting 10s", async () => {
  using t = setup("thread-notification-wake-reconnect", {
    updatedAt: at(10),
    lastVisitedAt: null,
    latestRun: { completedAt: at(10) },
  });
  // Simulates tapping a Done notification on iOS while the pre-background socket is dead/offline.
  t.setOnline(false);
  const unmount = t.mount();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.attempts).toHaveLength(1);
  expect(t.visits).toEqual([]);

  // Fresh WebSocket connects 200ms later: urgent open/completion must send at once, before Back.
  await vi.advanceTimersByTimeAsync(200);
  t.setOnline(true);
  t.reconnect();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(10), opened: true }]);

  // Backing out 2s later (well under the 10s retry cooldown) leaves the visit delivered.
  await vi.advanceTimersByTimeAsync(2_000);
  unmount();
  expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(10), opened: true }]);
});

it("caps immediate urgent retries on flapping reconnects before falling back to the 10s cooldown", async () => {
  using t = setup("thread-urgent-flap-cap", {
    updatedAt: at(10),
    lastVisitedAt: null,
    latestRun: { completedAt: at(10) },
  });
  t.setOnline(false);
  t.mount();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.attempts).toHaveLength(1);

  // First two reconnects retry immediately (covers dead-socket replacement + a transient blip).
  await vi.advanceTimersByTimeAsync(200);
  t.reconnect();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.attempts).toHaveLength(2);

  await vi.advanceTimersByTimeAsync(200);
  t.reconnect();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.attempts).toHaveLength(3);

  // Third consecutive failure across sessions falls back to VISIT_RETRY_THROTTLE_MS.
  await vi.advanceTimersByTimeAsync(200);
  t.setOnline(true);
  t.reconnect();
  await vi.advanceTimersByTimeAsync(VISIT_RETRY_THROTTLE_MS - 201);
  expect(t.visits).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(10), opened: true }]);
});

it("advances visitedAt to latestRun.completedAt when completedAt is newer than updatedAt", () => {
  using t = setup("thread-completed-ahead-of-updated", {
    updatedAt: at(10),
    lastVisitedAt: at(5),
    latestRun: { completedAt: at(12) },
  });
  t.mount();
  expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(12), opened: true }]);
});

it("retries a failed unseen wake visit immediately when the socket reconnects", async () => {
  using t = setup("thread-wake-reconnect", {
    updatedAt: at(10),
    lastVisitedAt: at(10),
    latestRun: null,
  });
  t.mount();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.visits).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(1_000);
  t.setOnline(false);
  t.update({ updatedAt: at(15), wokeAt: at(15) });
  await vi.advanceTimersByTimeAsync(0);
  expect(t.attempts).toHaveLength(2);
  expect(t.visits).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(300);
  t.setOnline(true);
  t.reconnect();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(15) }]);
});

it("does not treat an optimistic in-flight lastVisitedAt echo as server confirmation on failure", async () => {
  vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
  try {
    const threadId = ThreadId.make("thread-optimistic-rollback");
    const ref = { environmentId, threadId };
    let serverLastVisitedAt: string | null = null;
    const baseShell = {
      environmentId,
      id: threadId,
      updatedAt: at(10),
      lastVisitedAt: serverLastVisitedAt as string | null,
      latestRun: { completedAt: at(10) },
    };
    const shellAtom = Atom.make<Shell | null>(baseShell);
    const sessionGenerationAtom = Atom.make(1);
    const visits: Array<VisitThreadInput> = [];
    let online = false;
    const tracker = createThreadVisitTracker({
      threadShellAtom: () => shellAtom,
      sessionGenerationAtom: () => sessionGenerationAtom,
      visit: {
        label: "optimistic-visit",
        run: (registry, value) =>
          Effect.suspend(() => {
            // Mirror optimistic.wrap: apply synchronously, then roll back via onExit if failed.
            registry.set(shellAtom, { ...baseShell, lastVisitedAt: value.input.visitedAt });
            const op: Effect.Effect<void, string> = online
              ? Effect.sync(() => {
                  serverLastVisitedAt = value.input.visitedAt;
                  visits.push(value.input);
                })
              : Effect.fail("disconnected");
            return op.pipe(
              Effect.onExit((exit) =>
                Effect.sync(() => {
                  if (exit._tag === "Failure") {
                    registry.set(shellAtom, { ...baseShell, lastVisitedAt: serverLastVisitedAt });
                  }
                }),
              ),
            );
          }),
      },
    });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(tracker(ref));
    await vi.advanceTimersByTimeAsync(0);
    expect(visits).toEqual([]);
    expect(registry.get(shellAtom)?.lastVisitedAt).toBeNull();

    await vi.advanceTimersByTimeAsync(200);
    online = true;
    registry.set(sessionGenerationAtom, 2);
    await vi.advanceTimersByTimeAsync(0);
    expect(visits).toEqual([{ threadId, visitedAt: at(10), opened: true }]);
    expect(registry.get(shellAtom)?.lastVisitedAt).toBe(at(10));
    unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("recovers when an external optimistic visit (e.g. Command Palette) fails and rolls back", async () => {
  vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
  try {
    const threadId = ThreadId.make("thread-external-optimistic-rollback");
    const ref = { environmentId, threadId };
    // Simulate Command Palette already claiming the open and writing an unconfirmed optimistic lastVisitedAt.
    const { claimThreadOpen } = await import("./threadSearch.ts");
    claimThreadOpen(environmentId, threadId, Date.UTC(2026, 0, 1));
    const unconfirmedVisitAtom = Atom.make(true);
    const shellAtom = Atom.make<Shell | null>({
      environmentId,
      id: threadId,
      updatedAt: at(10),
      lastVisitedAt: at(10),
      latestRun: { completedAt: at(10) },
    });
    const sessionGenerationAtom = Atom.make(1);
    const visits: Array<VisitThreadInput> = [];
    const tracker = createThreadVisitTracker({
      threadShellAtom: () => shellAtom,
      sessionGenerationAtom: () => sessionGenerationAtom,
      hasUnconfirmedVisitAtom: () => unconfirmedVisitAtom,
      visit: {
        label: "tracker-visit",
        run: (_registry, value) =>
          Effect.sync(() => {
            visits.push(value.input);
          }),
      },
    });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(tracker(ref));
    // While the palette's optimistic visit is in flight, tracker does not duplicate-dispatch.
    expect(visits).toEqual([]);

    // Palette's RPC fails: optimistic overlay rolls back and unconfirmedVisitAtom clears.
    registry.set(shellAtom, {
      environmentId,
      id: threadId,
      updatedAt: at(10),
      lastVisitedAt: null,
      latestRun: { completedAt: at(10) },
    });
    registry.set(unconfirmedVisitAtom, false);
    await vi.advanceTimersByTimeAsync(0);
    expect(visits).toEqual([{ threadId, visitedAt: at(10) }]);
    unmount();
  } finally {
    vi.useRealTimers();
  }
});
