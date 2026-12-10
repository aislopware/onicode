import {
  CommandId,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { Atom, type AtomRegistry } from "effect/reactivity";

import {
  type PendingThreadTriage,
  type PendingThreadTriages,
  ThreadTriageOutboxStore,
} from "../platform/threadTriageOutboxStore.ts";
import { EnvironmentRpcUnavailableError, isRpcClientError } from "../rpc/client.ts";
import type { EnvironmentShellStatus, ShellCommandReceipt } from "./shell.ts";
import { type AtomCommand, provideAtomRuntime } from "./runtime.ts";

type Target<I> = { readonly environmentId: EnvironmentId; readonly input: I };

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

/**
 * Settle and snooze for an environment that is not connected: the change is stored on the
 * device, shown at once, and sent when the environment's shell is synchronized again.
 */
export function createThreadTriageOutbox<R, E, SendError, RE>(input: {
  readonly runtime: Atom.AtomRuntime<SecureRandom.SecureRandom | R, E>;
  readonly sourceSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly shellStatusAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellStatus>;
  /** Returns the thread itself when the action cannot apply to it. */
  readonly apply: (
    thread: OrchestrationV2ThreadShell,
    action: PendingThreadTriage["action"],
    queuedAt: DateTime.Utc,
  ) => OrchestrationV2ThreadShell;
  /** Sends the action under its command id, which the server answers only once. */
  readonly send: (
    registry: AtomRegistry.AtomRegistry,
    entry: PendingThreadTriage,
  ) => Effect.Effect<unknown, SendError>;
  readonly readFamily: AtomCommand<Target<{ threadId: ThreadId }>, OrchestrationV2ThreadFamily, RE>;
  /** Snapshot sequence of a row merged from a family read, when higher/separate from the shell. */
  readonly rowSequence?: (
    snapshot: OrchestrationV2ShellSnapshot,
    threadId: ThreadId,
  ) => number | undefined;
}) {
  const entriesAtom = Atom.make<PendingThreadTriages>([]).pipe(Atom.keepAlive);
  // Storage is shared with other tabs, so memory takes each result in the order storage gave it.
  const order = Semaphore.makeUnsafe(1);
  // Untraced, like `replay`: both run on every shell status of every environment, mostly to read
  // an empty store, and a traced call captures a stack each time.
  const update = Effect.fnUntraced(function* (
    registry: AtomRegistry.AtomRegistry,
    change: (stored: PendingThreadTriages) => PendingThreadTriages,
  ) {
    const store = yield* ThreadTriageOutboxStore;
    return yield* store.update(change).pipe(
      Effect.tap((entries) =>
        Effect.sync(() => {
          if (!sameEntries(registry.get(entriesAtom), entries)) {
            registry.set(entriesAtom, entries);
          }
        }),
      ),
      order.withPermit,
    );
  });
  const read = (registry: AtomRegistry.AtomRegistry) => update(registry, (stored) => stored);

  const pendingFor = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) =>
    registry
      .get(entriesAtom)
      .find((entry) => entry.environmentId === environmentId && entry.threadId === threadId);
  /** Never fails: a change that stays stored is judged again on the next synchronized shell. */
  const forget = (registry: AtomRegistry.AtomRegistry, commandId: CommandId | undefined) =>
    commandId === undefined
      ? Effect.void
      : update(registry, (stored) =>
          stored.some((entry) => entry.commandId === commandId)
            ? stored.filter((entry) => entry.commandId !== commandId)
            : stored,
        ).pipe(provideAtomRuntime(registry, input.runtime), Effect.ignore);

  // What the current live replay read first; a change stored after that needs a new replay.
  const replayed = new Map<EnvironmentId, ReadonlySet<CommandId>>();
  const activeReplays = new Map<EnvironmentId, symbol>();
  const rerunNeeded = new Set<EnvironmentId>();
  const waitingUnsubscribe = new Map<EnvironmentId, () => void>();
  const clearWaiting = (environmentId: EnvironmentId) => {
    waitingUnsubscribe.get(environmentId)?.();
    waitingUnsubscribe.delete(environmentId);
  };
  const snapshotSequenceForThread = (
    snapshot: OrchestrationV2ShellSnapshot | null,
    threadId: ThreadId,
  ): number | undefined =>
    snapshot === null
      ? undefined
      : (input.rowSequence?.(snapshot, threadId) ?? snapshot.snapshotSequence);
  const waitForSnapshotSequence = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    waitingTargets: ReadonlyMap<
      ThreadId,
      { readonly minSequence: number; readonly requireRow: boolean }
    >,
  ) => {
    clearWaiting(environmentId);
    const snapshotAtom = input.sourceSnapshotAtom(environmentId);
    const ready = (snapshot: OrchestrationV2ShellSnapshot | null) => {
      if (snapshot === null) return false;
      for (const [threadId, { minSequence, requireRow }] of waitingTargets) {
        if (requireRow && !snapshot.threads.some((candidate) => candidate.id === threadId)) {
          continue;
        }
        if ((snapshotSequenceForThread(snapshot, threadId) ?? -Infinity) >= minSequence)
          return true;
      }
      return false;
    };
    const unsubscribe = registry.subscribe(snapshotAtom, (snapshot) => {
      if (!ready(snapshot)) return;
      clearWaiting(environmentId);
      if (registry.get(input.shellStatusAtom(environmentId)) !== "live") return;
      if (activeReplays.has(environmentId)) {
        rerunNeeded.add(environmentId);
      } else {
        registry.refresh(syncAtom(environmentId));
      }
    });
    waitingUnsubscribe.set(environmentId, unsubscribe);
  };
  // The live shell is the server's state: it wins over a change made against an older one.
  const replay = Effect.fnUntraced(function* (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) {
    const token = Symbol();
    clearWaiting(environmentId);
    activeReplays.set(environmentId, token);
    const skipped = new Set<CommandId>();
    const skippedWaits = new Map<
      CommandId,
      { readonly threadId: ThreadId; readonly minSequence: number }
    >();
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
        const entries = yield* read(registry);
        replayed.set(environmentId, new Set(entries.map((entry) => entry.commandId)));
        for (const entry of entries) {
          if (entry.environmentId !== environmentId || skipped.has(entry.commandId)) continue;
          const find = (rows: OrchestrationV2ThreadFamily | null) =>
            rows?.threads.find((candidate) => candidate.id === entry.threadId);
          const shell = () => registry.get(input.sourceSnapshotAtom(environmentId));
          const initialShell = shell();
          const mountedRowSequence =
            initialShell === null ? undefined : input.rowSequence?.(initialShell, entry.threadId);
          const laggingMountedFamily =
            mountedRowSequence !== undefined &&
            entry.seenSequence !== undefined &&
            mountedRowSequence < entry.seenSequence;
          const target = { environmentId, input: { threadId: entry.threadId } };
          const family =
            (find(initialShell) === undefined && initialShell?.olderSettled !== undefined) ||
            laggingMountedFamily
              ? yield* Effect.exit(input.readFamily.run(registry, target))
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
          // Read again: this or another tab may have cancelled or replaced it while an earlier
          // change was being sent.
          const stored = yield* read(registry);
          if (!stored.some((current) => current.commandId === entry.commandId)) continue;
          const shellSnapshot = shell();
          const currentSequence =
            shellSnapshot === null
              ? 0
              : Math.max(
                  shellSnapshot.snapshotSequence,
                  input.rowSequence?.(shellSnapshot, entry.threadId) ?? 0,
                );
          // A shell or mounted row past the host's read may have changed or removed the row.
          if (family && currentSequence > family.value.snapshotSequence) {
            retrySamePass = true;
            break;
          }
          // The shell may have trimmed the row while storage was read; the host may still have it.
          if (
            !family &&
            find(shellSnapshot) === undefined &&
            shellSnapshot?.olderSettled !== undefined
          ) {
            retrySamePass = true;
            break;
          }
          const source = family?.value ?? shellSnapshot;
          const sourceSequence = family
            ? family.value.snapshotSequence
            : snapshotSequenceForThread(shellSnapshot, entry.threadId);
          // Wait for a lagging snapshot before deciding either to dispatch or to discard.
          if (
            entry.seenSequence !== undefined &&
            (sourceSequence === undefined || sourceSequence < entry.seenSequence)
          ) {
            recordWait(entry.threadId, entry.seenSequence, false);
            continue;
          }
          const thread = find(source);
          if (
            thread !== undefined &&
            matchesSeenState(thread, entry) &&
            input.apply(thread, entry.action, DateTime.nowUnsafe()) !== thread
          ) {
            const sent = yield* Effect.exit(input.send(registry, entry));
            if (Exit.isFailure(sent) && isTransient(sent.cause)) {
              skipped.add(entry.commandId);
              continue;
            }
          }
          yield* forget(registry, entry.commandId);
        }
        if (rerunNeeded.delete(environmentId)) {
          skipped.clear();
          skippedWaits.clear();
          continue;
        }
        if (retrySamePass) continue;
        const latestShell = registry.get(input.sourceSnapshotAtom(environmentId));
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
        const entryIds = new Set(entries.map((entry) => entry.commandId));
        for (const [commandId, wait] of skippedWaits) {
          if (entryIds.has(commandId)) recordWait(wait.threadId, wait.minSequence, true);
          else skippedWaits.delete(commandId);
        }
        if (activeReplays.get(environmentId) === token) {
          activeReplays.delete(environmentId);
        }
        if (waitingTargets.size > 0) {
          waitForSnapshotSequence(registry, environmentId, waitingTargets);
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
  // Rebuilt on each shell status, which stops a replay when the shell is no longer synchronized
  // and so keeps one replay per environment. Any other status only loads what is stored.
  const syncAtom = Atom.family((environmentId: EnvironmentId) =>
    input.runtime.atom((get) => {
      get.addFinalizer(() => {
        clearWaiting(environmentId);
        replayed.delete(environmentId);
      });
      if (get(input.shellStatusAtom(environmentId)) === "live") {
        replayed.set(environmentId, new Set());
        return replay(get.registry, environmentId);
      }
      return Effect.asVoid(read(get.registry));
    }),
  );
  // Another tab's change arrives only through storage; the next shell status would be too late.
  const storeChangesAtom = input.runtime.atom((get) =>
    Effect.gen(function* () {
      const store = yield* ThreadTriageOutboxStore;
      yield* Stream.runForEach(store.changes, () =>
        read(get.registry).pipe(
          Effect.map((entries) => {
            const toRefresh = new Set<EnvironmentId>();
            for (const { environmentId, commandId } of entries) {
              const seen = replayed.get(environmentId);
              if (seen && !seen.has(commandId)) {
                if (activeReplays.has(environmentId)) {
                  rerunNeeded.add(environmentId);
                } else {
                  toRefresh.add(environmentId);
                }
              }
            }
            for (const environmentId of toRefresh) {
              get.registry.refresh(syncAtom(environmentId));
            }
          }),
          Effect.ignore,
        ),
      );
    }),
  );
  const environmentEntriesAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      get.mount(syncAtom(environmentId));
      get.mount(storeChangesAtom);
      return get(entriesAtom).filter((entry) => entry.environmentId === environmentId);
    }),
  );

  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const snapshot = get(input.sourceSnapshotAtom(environmentId));
      const entries = get(environmentEntriesAtom(environmentId));
      if (snapshot === null || entries.length === 0) return snapshot;
      const byThread = new Map(entries.map((entry) => [entry.threadId, entry]));
      return {
        ...snapshot,
        threads: snapshot.threads.map((thread) => {
          const entry = byThread.get(thread.id);
          return entry === undefined || !matchesSeenState(thread, entry)
            ? thread
            : input.apply(thread, entry.action, entry.queuedAt);
        }),
      };
    }),
  );

  const pendingSyncAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlySet<ThreadId> => {
      const snapshot = get(input.sourceSnapshotAtom(environmentId));
      const threads =
        snapshot === null
          ? undefined
          : new Map(snapshot.threads.map((thread) => [thread.id, thread]));
      return new Set(
        get(environmentEntriesAtom(environmentId))
          .filter((entry) => {
            const thread = threads?.get(entry.threadId);
            return thread === undefined || matchesSeenState(thread, entry);
          })
          .map((entry) => entry.threadId),
      );
    }),
  );

  const queue = Effect.fn("ThreadTriageOutbox.queue")(function* (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    thread: OrchestrationV2ThreadShell,
    action: PendingThreadTriage["action"],
    queuedAt: DateTime.Utc,
    seenSequence: number,
  ) {
    const random = yield* SecureRandom.SecureRandom;
    const commandId = CommandId.make(yield* random.uuidV4());
    const stored = yield* update(registry, (current) => {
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
    return stored.some((entry) => entry.commandId === commandId);
  });

  /** Queues the action on the device when its environment is not connected. */
  function queueWhenOffline<I extends { readonly threadId: ThreadId }, CE>(
    command: AtomCommand<Target<I>, ShellCommandReceipt, CE>,
    toAction: (input: I) => PendingThreadTriage["action"],
  ): typeof command {
    return {
      label: command.label,
      run: (registry, target) =>
        Effect.suspend(() => {
          const { environmentId } = target;
          const { threadId } = target.input;
          // Read before sending: the change is judged against what the user saw when acting.
          const snapshot = registry.get(input.sourceSnapshotAtom(environmentId));
          const thread = snapshot?.threads.find((candidate) => candidate.id === threadId);
          return command.run(registry, target).pipe(
            // The server now has a newer decision than the queued one.
            Effect.tap(() =>
              forget(registry, pendingFor(registry, environmentId, threadId)?.commandId),
            ),
            Effect.catchIf(isUnavailable, (unavailable) => {
              const action = toAction(target.input);
              const queuedAt = DateTime.nowUnsafe();
              if (
                snapshot == null ||
                thread === undefined ||
                input.apply(thread, action, queuedAt) === thread
              ) {
                return Effect.fail(unavailable);
              }
              return queue(
                registry,
                environmentId,
                thread,
                action,
                queuedAt,
                snapshotSequenceForThread(snapshot, threadId) ?? snapshot.snapshotSequence,
              ).pipe(
                provideAtomRuntime(registry, input.runtime),
                Effect.exit,
                Effect.flatMap((queued) =>
                  Exit.isSuccess(queued) && queued.value
                    ? Effect.succeed({
                        value: { sequence: snapshot.snapshotSequence },
                        dispatched: undefined,
                      })
                    : Effect.fail(unavailable),
                ),
              );
            }),
          );
        }),
    };
  }

  /**
   * Undo of a queued change removes it from storage first, so a replay that has not reached it
   * skips it; storage decides, so the change removed is the one stored now, also by another tab.
   * Offline that is the whole undo, reported as `cancelledOnDevice`. While the shell is
   * synchronized the environment is asked too, after any send already in its lane.
   */
  function cancelQueued<I extends { readonly threadId: ThreadId }, CE>(
    command: AtomCommand<Target<I>, { readonly sequence: number }, CE>,
    cancels: PendingThreadTriage["action"]["type"],
  ) {
    const cancelled = { sequence: 0, cancelledOnDevice: true } as const;
    return {
      label: command.label,
      run: (registry: AtomRegistry.AtomRegistry, target: Target<I>) =>
        Effect.suspend(() => {
          const { environmentId } = target;
          const { threadId } = target.input;
          const live = registry.get(input.shellStatusAtom(environmentId)) === "live";
          let removed = false;
          const remove = update(registry, (stored) => {
            const kept = stored.filter(
              (entry) =>
                entry.environmentId !== environmentId ||
                entry.threadId !== threadId ||
                entry.action.type !== cancels,
            );
            removed = kept.length !== stored.length;
            return removed ? kept : stored;
          }).pipe(provideAtomRuntime(registry, input.runtime));
          const sent = command.run(registry, target).pipe(
            Effect.tap(() =>
              forget(registry, pendingFor(registry, environmentId, threadId)?.commandId),
            ),
            // The connection dropped before the shell noticed, so nothing was sent.
            Effect.catchIf(isUnavailable, (unavailable) =>
              removed ? Effect.succeed(cancelled) : Effect.fail(unavailable),
            ),
          );
          return remove.pipe(
            Effect.flatMap(() => (removed && !live ? Effect.succeed(cancelled) : sent)),
          );
        }),
    };
  }

  return { snapshotAtom, pendingSyncAtom, queueWhenOffline, cancelQueued };
}
