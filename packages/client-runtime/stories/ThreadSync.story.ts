import { ThreadId } from "@onicode/contracts";
import { describe, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Thread } = Story;
const { THREAD_ID } = Thread;
const THREAD = Thread.projection({ title: "Cached thread" });

describe("Spec: Thread Detail State, History Paging, and Deferred Turn Resolution", () => {
  it.effect(
    "retains warm thread data across remounts and aborts in-flight history loads on unmount",
    () => {
      const box = Thread.box("env-thread-warm-retention");

      return Story.make({ name: "thread-warm-retention-and-abort", hosts: [box] })(
        Thread.open(box, {
          initialItems: (input) =>
            input.afterSequence === undefined
              ? [Thread.snapshot(7, THREAD, { historyCursor: "older-1", hasMoreHistory: true })]
              : [],
          history: "deferred",
        }),

        // Advance to seq 8 and snapshot the live object reference.
        Thread.mount(box, THREAD_ID),
        Thread.acceptSub(box, { without: ["afterSequence"] }),
        Thread.push(box, Thread.titleEvent(THREAD, 8, "Retained title"), Thread.synced()),
        Thread.await(box, THREAD_ID, { status: "live", title: "Retained title" }),
        Thread.remember(box, THREAD_ID, "before-remount"),

        // Warm unmount + remount preserves object identity and resumes from cursor 8.
        Thread.unmount(box, THREAD_ID),
        Thread.awaitSubClosed(box),
        Thread.mount(box, THREAD_ID),
        Thread.expect(box, THREAD_ID, { sameProjectionAs: "before-remount" }),
        Thread.acceptSub(box, { match: { afterSequence: 8 } }),
        Thread.expectHost(box, {
          boundedRequests: 0,
          threadLoads: 1,
          subs: { opened: 2, active: 1 },
        }),
        Thread.push(box, Thread.synced()),
        Thread.await(box, THREAD_ID, { status: "live" }),

        // Start older-page load, unmount mid-flight -> HTTP request aborted cleanly.
        Thread.loadEarlier(box, THREAD_ID, { as: "older" }),
        Thread.acceptHistoryLoad(box, { as: "older" }),
        Thread.await(box, THREAD_ID, { history: { loading: true } }),
        Thread.unmount(box, THREAD_ID),
        Thread.awaitSubClosed(box),
        Thread.awaitHistoryAborted(box, "older"),
        Thread.awaitTask(box, "older"),

        // Warm return clears loading state and permits retrying the same cursor without /bounded.
        Thread.mount(box, THREAD_ID),
        Thread.acceptSub(box, { match: { afterSequence: 8 } }),
        Thread.expect(box, THREAD_ID, { history: { loading: false } }),
        Thread.loadEarlier(box, THREAD_ID, { as: "retried" }),
        Thread.acceptHistoryLoad(box, { as: "retried", cursor: "older-1" }),
        Thread.expectHost(box, { boundedRequests: 0 }),
        Thread.unmount(box, THREAD_ID),
        Thread.awaitSubClosed(box),
        Thread.awaitHistoryAborted(box, "retried"),
        Thread.awaitTask(box, "retried"),
        Thread.expectHost(box, { subs: { opened: 3, active: 0 } }),
      );
    },
  );

  it.effect(
    "opens from bounded socket snapshots without HTTP and merges older history pages",
    () => {
      const box = Thread.box("env-thread-socket-snapshot");
      const olderItem = Thread.workItem("socket-fallback-older-item", null, 1, {
        title: "Earlier command",
        input: "pwd",
        output: "/workspace",
      });

      return Story.make({ name: "thread-socket-snapshot", hosts: [box] })(
        Thread.open(box, { history: "deferred" }),
        Thread.mount(box, THREAD_ID),
        Thread.acceptSub(box, { without: ["afterSequence"] }),
        Thread.push(
          box,
          Thread.snapshot(12, THREAD, {
            historyCursor: "socket-older-1",
            hasMoreHistory: true,
            latestLocalTurnOrdinal: 4,
          }),
          Thread.synced(),
        ),
        Thread.await(box, THREAD_ID, {
          status: "live",
          history: { historyCursor: "socket-older-1" },
        }),

        Thread.loadEarlier(box, THREAD_ID, { as: "older" }),
        Thread.acceptHistoryLoad(box, { as: "older", cursor: "socket-older-1" }),
        Thread.resolveHistoryLoad(
          box,
          { snapshotSequence: 12, items: [olderItem], nextCursor: null, hasMoreHistory: false },
          "older",
        ),
        Thread.awaitTask(box, "older", { expect: "loaded" }),
        Thread.await(box, THREAD_ID, {
          visibleItems: [olderItem.id],
          history: {
            historyCursor: null,
            hasMoreHistory: false,
            loading: false,
            error: null,
            expanded: true,
            latestLocalTurnOrdinal: 4,
          },
        }),
        Thread.expectHost(box, { boundedRequests: 0 }),
        Thread.unmount(box, THREAD_ID),
        Thread.awaitSubClosed(box),
      );
    },
  );

  it.effect(
    "orders mixed replay batches around a replacement snapshot and advances the resume cursor",
    () => {
      const box = Thread.box("env-thread-replay-batch");
      const batchThreadId = ThreadId.make("thread-replay-batch");
      const batchThread = Thread.projection({ threadId: batchThreadId, title: "Cached thread" });

      return Story.make({ name: "thread-mixed-replay-batch", hosts: [box] })(
        Thread.open(box, {
          initialItems: (input) =>
            input.afterSequence === undefined ? [Thread.snapshot(7, batchThread)] : [],
        }),
        Thread.mount(box, batchThreadId),
        Thread.acceptSub(box),
        Thread.push(
          box,
          Thread.titleEvent(batchThread, 8, "Before snapshot"),
          Thread.snapshot(20, batchThread, {
            historyCursor: "older-batch",
            hasMoreHistory: true,
            latestLocalTurnOrdinal: 10,
          }),
          Thread.titleEvent(batchThread, 21, "After snapshot"),
          Thread.titleEvent(batchThread, 19, "Stale replay"),
          Thread.synced(),
        ),
        Thread.await(box, batchThreadId, {
          status: "live",
          title: "After snapshot",
          history: { historyCursor: "older-batch", latestLocalTurnOrdinal: 10 },
        }),
        Thread.unmount(box, batchThreadId),
        Thread.awaitSubClosed(box),

        Thread.mount(box, batchThreadId),
        Thread.acceptSub(box, { match: { afterSequence: 21 } }),
        Thread.expectHost(box, { boundedRequests: 0 }),
        Thread.unmount(box, batchThreadId),
        Thread.awaitSubClosed(box),
      );
    },
  );

  it.effect(
    "expands a targeted deferred run while concurrent reconcilePendingWork settles running items",
    () => {
      const box = Thread.box("env-deferred-targeted-jump");
      const runs = [1, 2, 3, 4, 5].map((index) => Thread.deferredRun(`jump-${index}`, index * 200));
      const backgroundRunning = Thread.workItem("item-bg-running", runs[0]!.runId, 1200, {
        status: "running",
      });
      const backgroundCompleted = Thread.workItem("item-bg-running", runs[0]!.runId, 1200);
      const initialProjection = Thread.projection({
        messages: runs.map((run) => run.final.message),
        turnItems: [...runs.flatMap((run) => [run.anchor, run.final.item]), backgroundRunning],
      });

      return Story.make({ name: "deferred-targeted-jump-and-reconcile", hosts: [box] })(
        Thread.open(box, {
          history: (url) => {
            const matched = runs.find((run) => run.cursor === url.searchParams.get("cursor"));
            return matched === undefined
              ? Thread.httpStatus(404, "Not found")
              : Thread.historyPage(20, [matched.expandedAnchor, matched.mid.item], {
                  messages: [matched.mid.message],
                  deferredTurn: true,
                  gate: "run1",
                });
          },
          initialItems: () => [
            Thread.snapshot(20, initialProjection, { latestLocalTurnOrdinal: 1200 }),
            Thread.synced(),
          ],
          getTurnItem: (itemId) => (itemId === backgroundRunning.id ? backgroundCompleted : null),
        }),
        Thread.openLive(box, THREAD_ID),
        Thread.acceptSub(box),
        Thread.await(box, THREAD_ID, { status: "live", sequence: 20 }),

        Thread.loadEarlier(box, THREAD_ID, {
          as: "jump1",
          throughEntryId: "msg-jump-1-mid",
          range: { detach: true, runId: runs[0]!.runId },
        }),
        Thread.awaitGate(box, "run1"),
        Thread.expect(box, THREAD_ID, { history: { loading: true } }),

        Thread.reconcilePendingWork(box, THREAD_ID),
        Thread.expect(box, THREAD_ID, {
          history: { loading: true },
          itemStatus: { [backgroundRunning.id]: "completed" },
        }),
        Thread.expectHost(box, { getTurnItemCalls: [backgroundRunning.id] }),

        Thread.releaseGate(box, "run1"),
        Thread.awaitTask(box, "jump1", { expect: "loaded" }),
        Thread.expectHost(box, {
          historyCount: 1,
          lastHistoryParams: {
            view: "work",
            cursor: "cursor-jump-1",
            throughEntryId: "item-jump-1-anchor",
          },
        }),
        Thread.expect(box, THREAD_ID, {
          history: { loading: false, error: null },
          visibleItemsPrefix: ["item-jump-1-anchor", "item-jump-1-mid", "item-jump-1-final"],
          messagesInclude: ["msg-jump-1-mid"],
          expandedItems: ["item-jump-1-anchor"],
          itemStatus: { [backgroundRunning.id]: "completed" },
          deferredItems: [
            "item-jump-2-anchor",
            "item-jump-3-anchor",
            "item-jump-4-anchor",
            "item-jump-5-anchor",
          ],
        }),
      );
    },
  );

  it.effect(
    "caps untargeted deferred-turn jumps at 2 folds, retries 503s, and stops after exhausting folds",
    () => {
      const box = Thread.box("env-deferred-untargeted-jumps");
      const runs = [2, 3, 4, 5].map((index) => Thread.deferredRun(`jump-${index}`, index * 200));
      const initialProjection = Thread.projection({
        messages: runs.map((run) => run.final.message),
        turnItems: runs.flatMap((run) => [run.anchor, run.final.item]),
      });
      let failRun3Once = true;

      return Story.make({ name: "deferred-untargeted-jumps", hosts: [box] })(
        Thread.open(box, {
          history: (url) => {
            const matched = runs.find((run) => run.cursor === url.searchParams.get("cursor"));
            if (matched === undefined) return Thread.httpStatus(404, "Not found");
            if (matched.cursor === "cursor-jump-3" && failRun3Once) {
              failRun3Once = false;
              return Thread.httpStatus(503, "Unavailable");
            }
            return Thread.historyPage(20, [matched.expandedAnchor, matched.mid.item], {
              messages: [matched.mid.message],
              deferredTurn: true,
            });
          },
          initialItems: () => [
            Thread.snapshot(20, initialProjection, { latestLocalTurnOrdinal: 1200 }),
            Thread.synced(),
          ],
        }),
        Thread.openLive(box, THREAD_ID),
        Thread.acceptSub(box),
        Thread.await(box, THREAD_ID, { status: "live", sequence: 20 }),

        // Untargeted jump without runId caps at 2 folds (jump-5, jump-4).
        Thread.loadEarlier(box, THREAD_ID, {
          throughEntryId: "msg-jump-3-mid",
          range: { detach: true },
          expect: "loaded",
        }),
        Thread.expectHost(box, { historyCursors: ["cursor-jump-5", "cursor-jump-4"] }),
        Thread.expect(box, THREAD_ID, {
          history: { loading: false },
          deferredItems: ["item-jump-2-anchor", "item-jump-3-anchor"],
        }),

        // Transient 503 fails the attempt; retry succeeds on jump-3 while leaving jump-2 deferred.
        Thread.loadEarlier(box, THREAD_ID, {
          throughEntryId: "msg-jump-3-mid",
          range: { detach: true },
          expect: "error",
        }),
        Thread.loadEarlier(box, THREAD_ID, {
          throughEntryId: "msg-jump-3-mid",
          range: { detach: true },
          expect: "loaded",
        }),
        Thread.expectHost(box, {
          historyCursors: ["cursor-jump-5", "cursor-jump-4", "cursor-jump-3", "cursor-jump-3"],
        }),
        Thread.expect(box, THREAD_ID, {
          messagesInclude: ["msg-jump-3-mid"],
          deferredItems: ["item-jump-2-anchor"],
        }),

        // Untargeted miss expands remaining jump-2 -> noop; repeat miss issues 0 extra fetches.
        Thread.loadEarlier(box, THREAD_ID, {
          throughEntryId: "msg-does-not-exist",
          range: { detach: true },
          expect: "noop",
        }),
        Thread.expectHost(box, {
          historyCursors: [
            "cursor-jump-5",
            "cursor-jump-4",
            "cursor-jump-3",
            "cursor-jump-3",
            "cursor-jump-2",
          ],
        }),
        Thread.expect(box, THREAD_ID, {
          history: { loading: false, error: null },
          deferredItems: [],
        }),
        Thread.loadEarlier(box, THREAD_ID, {
          throughEntryId: "msg-does-not-exist",
          range: { detach: true },
          expect: "noop",
        }),
        Thread.expectHost(box, { historyCount: 5 }),
      );
    },
  );

  it.effect(
    "aborts an in-flight deferred jump cleanly when a replacement WS snapshot arrives",
    () => {
      const box = Thread.box("env-deferred-replace");
      const replaceThreadId = ThreadId.make("thread-deferred-replace");
      const replaceRun = Thread.deferredRun("replace", 200, { threadId: replaceThreadId });
      const initialProjection = Thread.projection({
        threadId: replaceThreadId,
        messages: [replaceRun.final.message],
        turnItems: [replaceRun.anchor, replaceRun.final.item],
      });
      const replacementProjection = Thread.projection({
        threadId: replaceThreadId,
        messages: [replaceRun.final.message],
        turnItems: [replaceRun.final.item],
      });

      return Story.make({ name: "deferred-replace-snapshot-abort", hosts: [box] })(
        Thread.open(box, {
          history: () =>
            Thread.historyPage(20, [replaceRun.expandedAnchor, replaceRun.mid.item], {
              threadId: replaceThreadId,
              messages: [replaceRun.mid.message],
              deferredTurn: true,
              gate: "replace",
            }),
          initialItems: () => [
            Thread.snapshot(20, initialProjection, { latestLocalTurnOrdinal: 360 }),
            Thread.synced(),
          ],
        }),
        Thread.openLive(box, replaceThreadId),
        Thread.acceptSub(box),
        Thread.await(box, replaceThreadId, { status: "live", sequence: 20 }),
        Thread.loadEarlier(box, replaceThreadId, {
          as: "replaceJump",
          throughEntryId: "msg-replace-mid",
          range: { detach: true },
        }),
        Thread.awaitGate(box, "replace"),
        Thread.push(box, Thread.snapshot(25, replacementProjection)),
        Thread.await(box, replaceThreadId, { visibleItems: [replaceRun.final.item.id] }),
        Thread.releaseGate(box, "replace"),
        Thread.awaitTask(box, "replaceJump", { expect: "noop" }),
        Thread.expect(box, replaceThreadId, {
          history: { loading: false, error: null },
          visibleItems: [replaceRun.final.item.id],
        }),
      );
    },
  );
});
