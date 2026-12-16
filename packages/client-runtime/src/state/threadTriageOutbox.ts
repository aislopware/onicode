import {
  CommandId,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type ThreadId,
} from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import {
  type PendingThreadTriage,
  type PendingThreadTriages,
  ThreadTriageOutboxStore,
} from "../platform/threadTriageOutboxStore.ts";
import { EnvironmentRpcUnavailableError, isRpcClientError } from "../rpc/client.ts";
import {
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  type EnvironmentShells,
} from "./environmentShells.ts";
import * as ThreadShellUpdates from "./threadShellUpdates.ts";

const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** Failures that say nothing about whether the server would accept the change. */
const isTransient = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (reason) =>
      Cause.isInterruptReason(reason) ||
      (Cause.isFailReason(reason) &&
        (isUnavailable(reason.error) || isRpcClientError(reason.error))),
  );

/**
 * What the user acted on: the thread's work and every triage decision with its time. A rename,
 * tag change or visit is left out, so it does not drop the queued change.
 */
function seenState(thread: OrchestrationV2ThreadShell, withOrder = true) {
  return JSON.stringify([
    thread.latestRunId,
    thread.status,
    thread.itemCount,
    thread.pendingRuntimeRequest?.id ?? null,
    thread.settledOverride,
    ...[
      thread.settledAt,
      thread.unsettledAt,
      thread.snoozedUntil,
      thread.snoozedAt,
      thread.pinnedAt,
    ].map((time) => (time == null ? null : DateTime.toEpochMillis(time))),
    ...(withOrder ? [[thread.pinOrderKey ?? null, thread.activeOrderKey ?? null]] : []),
  ]);
}

const matchesSeenState = (thread: OrchestrationV2ThreadShell, entry: PendingThreadTriage) =>
  // A change stored before order keys were compared has none, so it matches without them.
  seenState(thread) === entry.seen || seenState(thread, false) === entry.seen;

const sameEntries = (a: PendingThreadTriages, b: PendingThreadTriages) =>
  a.length === b.length && a.every((entry, index) => entry.commandId === b[index]!.commandId);

/** The queued action as seen before the server took it; the thread itself when it cannot apply. */
const applyQueuedTriage = (
  thread: OrchestrationV2ThreadShell,
  action: PendingThreadTriage["action"],
  queuedAt: DateTime.Utc,
) =>
  (action.type === "settle" ? ThreadShellUpdates.settle : ThreadShellUpdates.snooze(action))(
    thread,
    queuedAt,
    false,
  );

export type ThreadRowSequenceLookup = (
  snapshot: OrchestrationV2ShellSnapshot,
  threadId: ThreadId,
) => number | undefined;

/**
 * Snapshot source used when queued triage replay and waiting-target wakeups must see merged
 * family rows and their `rowSequence` WeakMap identities rather than only raw `EnvironmentShells`.
 */
export interface ThreadSnapshotSource {
  readonly get: (environmentId: EnvironmentId) => OrchestrationV2ShellSnapshot | null;
  readonly changes: (
    environmentId: EnvironmentId,
  ) => Stream.Stream<OrchestrationV2ShellSnapshot | null>;
  readonly rowSequence?: ThreadRowSequenceLookup;
}

/** The snapshot with the environment's queued changes; the snapshot itself when there are none. */
export function applyQueuedTriages(
  snapshot: OrchestrationV2ShellSnapshot,
  entries: PendingThreadTriages,
): OrchestrationV2ShellSnapshot {
  if (entries.length === 0) return snapshot;
  const byThread = new Map(entries.map((entry) => [entry.threadId, entry]));
  return {
    ...snapshot,
    threads: snapshot.threads.map((thread) => {
      const entry = byThread.get(thread.id);
      return entry === undefined || !matchesSeenState(thread, entry)
        ? thread
        : applyQueuedTriage(thread, entry.action, entry.queuedAt);
    }),
  };
}

export const CANCELLED_ON_DEVICE = { sequence: 0, cancelledOnDevice: true } as const;

/**
 * Settle and snooze for an environment that is not connected: the change is stored on the
 * device, shown at once, and sent when the environment's shell is synchronized again.
 */
export const makeThreadTriageOutbox = Effect.fn("ThreadTriageOutbox.make")(function* <
  SendError,
  ReadError,
>(input: {
  readonly shells: EnvironmentShells["Service"];
  /** Runs the stored-entry recheck and send inside the thread's command lane so undo cannot race. */
  readonly runInLane: <A, E, R>(
    thread: ScopedThreadRef,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /** Sends the action under its command id, which the server answers only once. */
  readonly send: (entry: PendingThreadTriage) => Effect.Effect<unknown, SendError>;
  /** The host's rows for the thread's family, for a thread the shell left out as older settled. */
  readonly readFamily: (
    thread: ScopedThreadRef,
  ) => Effect.Effect<OrchestrationV2ThreadFamily, ReadError>;
  /** Merged snapshot source (including mounted families and rowSequence), when registered. */
  readonly snapshotSource?: () => ThreadSnapshotSource | undefined;
}) {
  const store = yield* ThreadTriageOutboxStore;
  const random = yield* SecureRandom.SecureRandom;
  const entries = yield* SubscriptionRef.make<PendingThreadTriages>([]);
  // Storage is shared with other tabs, so memory takes each result in the order storage gave it.
  const order = yield* Semaphore.make(1);
  const update = (change: (stored: PendingThreadTriages) => PendingThreadTriages) =>
    store.update(change).pipe(
      Effect.tap((stored) =>
        SubscriptionRef.update(entries, (current) =>
          sameEntries(current, stored) ? current : stored,
        ),
      ),
      order.withPermit,
    );
  const read = update((stored) => stored);
  const shellState = (environmentId: EnvironmentId) =>
    input.shells
      .changes(environmentId)
      .pipe(Stream.runHead, Effect.map(Option.getOrElse(() => EMPTY_SHELL_STATE)));
  const pendingFor = (thread: ScopedThreadRef) =>
    SubscriptionRef.get(entries).pipe(
      Effect.map((current) =>
        current.find(
          (entry) =>
            entry.environmentId === thread.environmentId && entry.threadId === thread.threadId,
        ),
      ),
    );
  /** Never fails: a change that stays stored is judged again on the next synchronized shell. */
  const forget = (commandId: CommandId | undefined) =>
    commandId === undefined
      ? Effect.void
      : update((stored) =>
          stored.some((entry) => entry.commandId === commandId)
            ? stored.filter((entry) => entry.commandId !== commandId)
            : stored,
        ).pipe(Effect.ignore);

  // What the current live replay read first; a change stored after that needs a new replay.
  const replayed = new Map<EnvironmentId, ReadonlySet<CommandId>>();
  const activeReplays = new Map<EnvironmentId, symbol>();
  const rerunNeeded = new Set<EnvironmentId>();
  const waitingTargetsByEnvironment = new Map<
    EnvironmentId,
    ReadonlyMap<ThreadId, { readonly minSequence: number; readonly requireRow: boolean }>
  >();
  const lookupRowSequence = (
    snapshot: OrchestrationV2ShellSnapshot,
    threadId: ThreadId,
  ): number | undefined => input.snapshotSource?.()?.rowSequence?.(snapshot, threadId);
  const snapshotSequenceForThread = (
    snapshot: OrchestrationV2ShellSnapshot | null,
    threadId: ThreadId,
  ): number | undefined =>
    snapshot === null
      ? undefined
      : (lookupRowSequence(snapshot, threadId) ?? snapshot.snapshotSequence);
  const waitingTargetsReady = (
    snapshot: OrchestrationV2ShellSnapshot | null,
    waitingTargets: ReadonlyMap<
      ThreadId,
      { readonly minSequence: number; readonly requireRow: boolean }
    >,
  ) => {
    if (snapshot === null) return false;
    for (const [threadId, { minSequence, requireRow }] of waitingTargets) {
      if (requireRow && !snapshot.threads.some((candidate) => candidate.id === threadId)) {
        continue;
      }
      if ((snapshotSequenceForThread(snapshot, threadId) ?? -Infinity) >= minSequence) {
        return true;
      }
    }
    return false;
  };
  // The live shell is the server's state: it wins over a change made against an older one.
  // Untraced: it runs on every shell status of every environment, mostly to read an empty store,
  // and a traced call captures a stack each time.
  const replay = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const token = Symbol();
    waitingTargetsByEnvironment.delete(environmentId);
    activeReplays.set(environmentId, token);
    const skipped = new Set<CommandId>();
    const skippedWaits = new Map<
      CommandId,
      { readonly threadId: ThreadId; readonly minSequence: number }
    >();
    const find = (rows: OrchestrationV2ThreadFamily | null | undefined) => (threadId: ThreadId) =>
      rows?.threads.find((candidate) => candidate.id === threadId);
    const shell = () => {
      const source = input.snapshotSource?.();
      if (source !== undefined) {
        return Effect.sync(() => source.get(environmentId));
      }
      return shellState(environmentId).pipe(
        Effect.map((state) => Option.getOrNull(state.snapshot)),
      );
    };
    yield* Effect.gen(function* () {
      while (true) {
        let retrySamePass = false;
        const waitingTargets = new Map<
          ThreadId,
          { readonly minSequence: number; readonly requireRow: boolean }
        >();
        const recordWait = (threadId: ThreadId, minSequence: number, requireRow: boolean) => {
          const existing = waitingTargets.get(threadId);
          waitingTargets.set(
            threadId,
            existing === undefined
              ? { minSequence, requireRow }
              : {
                  minSequence: Math.min(existing.minSequence, minSequence),
                  requireRow: existing.requireRow && requireRow,
                },
          );
        };
        const pending = yield* read;
        replayed.set(environmentId, new Set(pending.map((entry) => entry.commandId)));
        for (const entry of pending) {
          if (entry.environmentId !== environmentId || skipped.has(entry.commandId)) continue;
          const before = yield* shell();
          const mountedRowSequence =
            before === null ? undefined : lookupRowSequence(before, entry.threadId);
          const laggingMountedFamily =
            mountedRowSequence !== undefined &&
            entry.seenSequence !== undefined &&
            mountedRowSequence < entry.seenSequence;
          const family =
            (find(before)(entry.threadId) === undefined && before?.olderSettled !== undefined) ||
            laggingMountedFamily
              ? yield* Effect.exit(input.readFamily({ environmentId, threadId: entry.threadId }))
              : undefined;
          if (family?._tag === "Failure") {
            skipped.add(entry.commandId);
            if (laggingMountedFamily && entry.seenSequence !== undefined) {
              skippedWaits.set(entry.commandId, {
                threadId: entry.threadId,
                minSequence: entry.seenSequence,
              });
            }
            continue;
          }
          const outcome = yield* input.runInLane(
            { environmentId, threadId: entry.threadId },
            Effect.gen(function* () {
              // Read again inside the lane: undo or another tab may have cancelled or replaced it.
              const stored = yield* read;
              if (!stored.some((current) => current.commandId === entry.commandId)) {
                return "skip" as const;
              }
              const current = yield* shell();
              const currentSequence =
                current === null
                  ? 0
                  : Math.max(
                      current.snapshotSequence,
                      lookupRowSequence(current, entry.threadId) ?? 0,
                    );
              // A shell or mounted row past the host's read may have changed or removed the row.
              if (family && currentSequence > family.value.snapshotSequence) {
                return "restart" as const;
              }
              // The shell may have trimmed the row while storage was read; the host may still have it.
              if (
                !family &&
                find(current)(entry.threadId) === undefined &&
                current?.olderSettled !== undefined
              ) {
                return "restart" as const;
              }
              const source = family?.value ?? current;
              const sourceSequence = family
                ? family.value.snapshotSequence
                : snapshotSequenceForThread(current, entry.threadId);
              // Wait for a lagging snapshot before deciding either to dispatch or to discard.
              if (
                entry.seenSequence !== undefined &&
                (sourceSequence === undefined || sourceSequence < entry.seenSequence)
              ) {
                recordWait(entry.threadId, entry.seenSequence, false);
                return "skip" as const;
              }
              const thread = find(source)(entry.threadId);
              if (
                thread !== undefined &&
                matchesSeenState(thread, entry) &&
                applyQueuedTriage(thread, entry.action, yield* DateTime.now) !== thread
              ) {
                const sent = yield* Effect.exit(input.send(entry));
                if (Exit.isFailure(sent) && isTransient(sent.cause)) {
                  skipped.add(entry.commandId);
                  return "skip" as const;
                }
              }
              yield* forget(entry.commandId);
              return "done" as const;
            }),
          );
          if (outcome === "restart") {
            retrySamePass = true;
            break;
          }
        }
        if (rerunNeeded.delete(environmentId)) {
          skipped.clear();
          skippedWaits.clear();
          continue;
        }
        if (retrySamePass) continue;
        const latestShell = yield* shell();
        if (
          waitingTargets.size > 0 &&
          latestShell !== null &&
          [...waitingTargets.entries()].some(
            ([threadId, { minSequence, requireRow }]) =>
              !requireRow &&
              (snapshotSequenceForThread(latestShell, threadId) ?? -Infinity) >= minSequence,
          )
        ) {
          skipped.clear();
          skippedWaits.clear();
          continue;
        }
        const entryIds = new Set(pending.map((entry) => entry.commandId));
        for (const [commandId, wait] of skippedWaits) {
          if (entryIds.has(commandId)) recordWait(wait.threadId, wait.minSequence, true);
          else skippedWaits.delete(commandId);
        }
        if (activeReplays.get(environmentId) === token) {
          activeReplays.delete(environmentId);
        }
        if (waitingTargets.size > 0) {
          waitingTargetsByEnvironment.set(environmentId, waitingTargets);
        }
        break;
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (activeReplays.get(environmentId) === token) {
            activeReplays.delete(environmentId);
            rerunNeeded.delete(environmentId);
          }
        }),
      ),
    );
  });
  const logFailure = <E>(sync: Effect.Effect<void, E>) =>
    Stream.fromEffect(
      sync.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Queued thread changes could not sync", cause),
        ),
      ),
    );
  // Bumped to restart an environment's live replay.
  const replayRestarts = new Map<EnvironmentId, SubscriptionRef.SubscriptionRef<number>>();
  // Restarted on each shell status, which stops a replay when the shell is no longer synchronized
  // and so keeps one replay per environment. Any other status only loads what is stored.
  const syncs = yield* RcMap.make({
    lookup: Effect.fnUntraced(function* (environmentId: EnvironmentId) {
      const restarts = yield* SubscriptionRef.make(0);
      replayRestarts.set(environmentId, restarts);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          replayRestarts.delete(environmentId);
          waitingTargetsByEnvironment.delete(environmentId);
          replayed.delete(environmentId);
        }),
      );
      // Untraced: runs on every shell push and merged-snapshot update, usually with nothing waiting.
      const wakeWaiting = Effect.fnUntraced(function* (
        snapshot: OrchestrationV2ShellSnapshot | null,
        status?: EnvironmentShellState["status"],
      ) {
        const waiting = waitingTargetsByEnvironment.get(environmentId);
        if (waiting === undefined || !waitingTargetsReady(snapshot, waiting)) {
          return;
        }
        const resolvedStatus = status ?? (yield* shellState(environmentId)).status;
        if (resolvedStatus !== "live") {
          return;
        }
        waitingTargetsByEnvironment.delete(environmentId);
        if (activeReplays.has(environmentId)) {
          rerunNeeded.add(environmentId);
          return;
        }
        yield* SubscriptionRef.update(restarts, (count) => count + 1);
      });
      yield* input.shells.changes(environmentId).pipe(
        Stream.runForEach((state) =>
          wakeWaiting(
            input.snapshotSource?.()?.get(environmentId) ?? Option.getOrNull(state.snapshot),
            state.status,
          ),
        ),
        Effect.forkScoped,
      );
      const source = input.snapshotSource?.();
      if (source !== undefined) {
        yield* source.changes(environmentId).pipe(
          Stream.runForEach((snapshot) => wakeWaiting(snapshot)),
          Effect.forkScoped,
        );
      }
      return yield* input.shells.changes(environmentId).pipe(
        Stream.map((state) => state.status),
        Stream.changesWith((a, b) => a === b),
        Stream.switchMap((status) =>
          status === "live"
            ? SubscriptionRef.changes(restarts).pipe(
                Stream.switchMap(() => logFailure(replay(environmentId))),
              )
            : logFailure(
                Effect.suspend(() => {
                  waitingTargetsByEnvironment.delete(environmentId);
                  replayed.delete(environmentId);
                  return Effect.asVoid(read);
                }),
              ),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
    }),
  });
  // Another tab's change arrives only through storage; the next shell status would be too late.
  yield* Stream.runForEach(store.changes, () =>
    read.pipe(
      Effect.flatMap((stored) =>
        Effect.forEach(
          new Set(
            stored
              .filter((entry) => replayed.get(entry.environmentId)?.has(entry.commandId) === false)
              .map((entry) => entry.environmentId),
          ),
          (environmentId) => {
            if (activeReplays.has(environmentId)) {
              rerunNeeded.add(environmentId);
              return Effect.void;
            }
            const restarts = replayRestarts.get(environmentId);
            return restarts === undefined
              ? Effect.void
              : SubscriptionRef.update(restarts, (count) => count + 1);
          },
          { discard: true },
        ),
      ),
      Effect.ignore,
    ),
  ).pipe(Effect.forkScoped);

  const queue = Effect.fn("ThreadTriageOutbox.queue")(function* (
    environmentId: EnvironmentId,
    thread: OrchestrationV2ThreadShell,
    action: PendingThreadTriage["action"],
    queuedAt: DateTime.Utc,
    seenSequence: number,
  ) {
    const commandId = CommandId.make(yield* random.uuidV4());
    const stored = yield* update((current) => {
      const sameThread = (entry: PendingThreadTriage) =>
        entry.environmentId === environmentId && entry.threadId === thread.id;
      // One change per thread. A snooze cannot replace a settle, which online it keeps.
      return action.type === "snooze" && current.find(sameThread)?.action.type === "settle"
        ? current
        : [
            ...current.filter((entry) => !sameThread(entry)),
            {
              environmentId,
              threadId: thread.id,
              commandId,
              action,
              queuedAt,
              seen: seenState(thread),
              seenSequence,
            },
          ];
    });
    return stored.some((entry) => entry.commandId === commandId) ? commandId : undefined;
  });

  /** Sends `send`, or queues the action on the device when its environment is not connected. */
  const queueWhenOffline = Effect.fn("ThreadTriageOutbox.queueWhenOffline")(function* <
    A extends { readonly sequence: number },
    E,
    R,
  >(
    thread: ScopedThreadRef,
    action: PendingThreadTriage["action"],
    send: Effect.Effect<A, E, R>,
    sourceSnapshot?: OrchestrationV2ShellSnapshot | null,
  ) {
    // Read before sending: the change is judged against what the user saw when acting.
    const snapshot =
      sourceSnapshot !== undefined
        ? sourceSnapshot
        : Option.getOrNull((yield* shellState(thread.environmentId)).snapshot);
    const row = snapshot?.threads.find((candidate) => candidate.id === thread.threadId);
    const priorCommandId = (yield* pendingFor(thread))?.commandId;
    return yield* send.pipe(
      // The server now has a newer decision than the action queued before this send.
      Effect.tap(() => forget(priorCommandId)),
      Effect.catchIf(
        (error): error is E & EnvironmentRpcUnavailableError => isUnavailable(error),
        (unavailable) =>
          Effect.gen(function* () {
            const queuedAt = yield* DateTime.now;
            if (
              snapshot === null ||
              row === undefined ||
              applyQueuedTriage(row, action, queuedAt) === row
            ) {
              return yield* unavailable;
            }
            const seenSequence =
              snapshotSequenceForThread(snapshot, thread.threadId) ?? snapshot.snapshotSequence;
            const queued = yield* Effect.exit(
              queue(thread.environmentId, row, action, queuedAt, seenSequence),
            );
            if (Exit.isFailure(queued) || queued.value === undefined) return yield* unavailable;
            // If the shell turned live before this local write landed, wake its replay now.
            if (activeReplays.has(thread.environmentId)) {
              rerunNeeded.add(thread.environmentId);
            } else {
              const restarts = replayRestarts.get(thread.environmentId);
              if (
                restarts !== undefined &&
                replayed.get(thread.environmentId)?.has(queued.value) !== true
              ) {
                yield* SubscriptionRef.update(restarts, (count) => count + 1);
              }
            }
            return { sequence: snapshot.snapshotSequence };
          }),
      ),
    );
  });

  /**
   * Undo of a queued change removes it from storage first, so a replay that has not reached it
   * skips it; storage decides, so the change removed is the one stored now, also by another tab.
   * Offline that is the whole undo, reported as `cancelledOnDevice`. While the shell is
   * synchronized the environment is asked too, after any send already in its lane.
   */
  const cancelQueued = Effect.fn("ThreadTriageOutbox.cancelQueued")(function* <
    A extends { readonly sequence: number },
    E,
    R,
  >(
    thread: ScopedThreadRef,
    cancels: PendingThreadTriage["action"]["type"],
    send: Effect.Effect<A, E, R>,
  ) {
    const live = (yield* shellState(thread.environmentId)).status === "live";
    let removed = false;
    yield* update((stored) => {
      const kept = stored.filter(
        (entry) =>
          entry.environmentId !== thread.environmentId ||
          entry.threadId !== thread.threadId ||
          entry.action.type !== cancels,
      );
      removed = kept.length !== stored.length;
      return removed ? kept : stored;
    });
    if (removed && !live) return CANCELLED_ON_DEVICE;
    const priorCommandId = (yield* pendingFor(thread))?.commandId;
    return yield* send.pipe(
      Effect.tap(() => forget(priorCommandId)),
      // The connection dropped before the shell noticed, so nothing was sent.
      Effect.catchIf(
        (error): error is E & EnvironmentRpcUnavailableError => isUnavailable(error),
        (unavailable) => (removed ? Effect.succeed(CANCELLED_ON_DEVICE) : Effect.fail(unavailable)),
      ),
    );
  });

  /** The environment's queued changes, then each change; they are sent while its shell is live. */
  const queued = (environmentId: EnvironmentId) =>
    Stream.unwrap(
      Effect.as(
        RcMap.get(syncs, environmentId),
        SubscriptionRef.changes(entries).pipe(
          Stream.map((current) => current.filter((entry) => entry.environmentId === environmentId)),
          Stream.changesWith(sameEntries),
        ),
      ),
    );

  return { queueWhenOffline, cancelQueued, queued };
});

/**
 * Thread ids with a change queued on the device that still applies to `snapshot`
 * (matching `applyQueuedTriages` so stale entries do not show as pending sync).
 */
export const pendingSyncThreadIds = (
  snapshot: OrchestrationV2ShellSnapshot | null,
  entries: PendingThreadTriages,
): ReadonlySet<ThreadId> => {
  const byId =
    snapshot === null ? undefined : new Map(snapshot.threads.map((thread) => [thread.id, thread]));
  return new Set(
    entries
      .filter((entry) => {
        const thread = byId?.get(entry.threadId);
        return thread === undefined || matchesSeenState(thread, entry);
      })
      .map((entry) => entry.threadId),
  );
};
