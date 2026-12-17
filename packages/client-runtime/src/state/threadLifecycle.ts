import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  ScopedThreadRef,
  ThreadId,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type {
  PendingThreadTriage,
  PendingThreadTriages,
} from "../platform/threadTriageOutboxStore.ts";
import { isBranchPullRequestLinkedElsewhere } from "../threadPullRequests.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import { type AtomCommand, provideAtomRuntime } from "./runtime.ts";
import {
  applyPendingThreadUpdates,
  type OptimisticThreadUpdateOptions,
  type PendingThreadUpdate,
  pendingThreadIds,
  ThreadCommandQueue,
  type ThreadShellUpdate,
} from "./threadCommandQueue.ts";
import {
  applyQueuedTriages,
  pendingSyncThreadIds,
  type ThreadRowSequenceLookup,
  type ThreadSnapshotSource,
} from "./threadTriageOutbox.ts";

type Target<Input> = { readonly environmentId: EnvironmentId; readonly input: Input };

const EMPTY_PENDING: ReadonlyArray<PendingThreadUpdate> = [];
const EMPTY_QUEUED: PendingThreadTriages = [];

type Threads = OrchestrationV2ShellSnapshot["threads"];
const releasedThreads = new WeakMap<Threads, Threads>();
const releasedRows = new WeakMap<Threads[number], Threads[number]>();

/** Drops each branch pull request that another thread on the same shared checkout linked. */
function withoutBranchPullRequestsLinkedElsewhere(snapshot: OrchestrationV2ShellSnapshot) {
  const source = snapshot.threads;
  let threads = releasedThreads.get(source);
  if (threads === undefined) {
    threads = source.map((thread) => {
      const branch = thread.branchPullRequest;
      if (!branch || !isBranchPullRequestLinkedElsewhere(source, thread, branch)) return thread;
      let row = releasedRows.get(thread);
      if (!row) releasedRows.set(thread, (row = { ...thread, branchPullRequest: null }));
      return row;
    });
    if (threads.every((thread, index) => thread === source[index])) threads = source;
    releasedThreads.set(source, threads);
  }
  return threads === source ? snapshot : { ...snapshot, threads };
}

/**
 * Atoms over `ThreadCommandQueue`: its queued and pending updates shown on top of
 * `sourceSnapshotAtom`, and commands that go through it.
 */
export function createOptimisticThreadLifecycle<R, E>(
  runtime: Atom.AtomRuntime<ThreadCommandQueue | R, E>,
  sourceSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>,
  rowSequence?: ThreadRowSequenceLookup,
) {
  const sourceForRegistry = (registry: AtomRegistry.AtomRegistry): ThreadSnapshotSource => ({
    get: (environmentId) => registry.get(sourceSnapshotAtom(environmentId)),
    changes: (environmentId) => AtomRegistry.toStream(registry, sourceSnapshotAtom(environmentId)),
    ...(rowSequence !== undefined ? { rowSequence } : {}),
  });
  let currentSource: ThreadSnapshotSource | undefined;
  const streamAtom = <A>(
    stream: (queue: ThreadCommandQueue["Service"]) => Stream.Stream<A>,
    empty: A,
  ) => {
    const base = runtime.atom(
      Stream.unwrap(
        Effect.map(ThreadCommandQueue, (queue) => {
          if (currentSource !== undefined) queue.registerSnapshotSource(currentSource);
          return stream(queue);
        }),
      ),
      { initialValue: empty },
    );
    return Atom.make((get) => {
      currentSource = sourceForRegistry(get.registry);
      return AsyncResult.getOrElse(get(base), () => empty);
    });
  };
  const pendingAtom = Atom.family((environmentId: EnvironmentId) =>
    streamAtom((queue) => queue.pending(environmentId), EMPTY_PENDING),
  );
  // Reading it keeps the device's queued changes syncing while the environment is live.
  const queuedAtom = Atom.family((environmentId: EnvironmentId) =>
    streamAtom((queue) => queue.queued(environmentId), EMPTY_QUEUED),
  );

  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const snapshot = get(sourceSnapshotAtom(environmentId));
      if (snapshot === null) return snapshot;
      return withoutBranchPullRequestsLinkedElsewhere(
        applyPendingThreadUpdates(
          applyQueuedTriages(snapshot, get(queuedAtom(environmentId))),
          get(pendingAtom(environmentId)),
        ),
      );
    }),
  );

  // Until the durable snapshot catches up, an older pending update can still replace what shows.
  const pendingThreadIdsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlySet<ThreadId> =>
      pendingThreadIds(get(sourceSnapshotAtom(environmentId)), get(pendingAtom(environmentId))),
    ),
  );

  const unconfirmedByKindAndThread = Atom.family((compositeKey: string) => {
    const separator = compositeKey.indexOf("\0");
    const kind = compositeKey.slice(0, separator);
    const ref = parseThreadKey(compositeKey.slice(separator + 1));
    return Atom.make((get): boolean =>
      get(pendingAtom(ref.environmentId)).some(
        (update) =>
          update.threadId === ref.threadId && update.kind === kind && update.sequence === undefined,
      ),
    );
  });

  const hasUnconfirmedUpdateAtom =
    (kind: string) =>
    (ref: ScopedThreadRef): Atom.Atom<boolean> =>
      unconfirmedByKindAndThread(`${kind}\0${threadKey(ref)}`);

  /** Threads with a change kept on the device until the environment is reachable. */
  const pendingSyncAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      pendingSyncThreadIds(get(sourceSnapshotAtom(environmentId)), get(queuedAtom(environmentId))),
    ),
  );

  const through = <Input extends { readonly threadId: ThreadId }, A, CE, B, BE>(
    command: AtomCommand<Target<Input>, A, CE>,
    run: (
      queue: ThreadCommandQueue["Service"],
      target: Target<Input>,
      sent: Effect.Effect<A, CE>,
      registry: Parameters<AtomCommand<Target<Input>, A, CE>["run"]>[0],
    ) => Effect.Effect<B, BE>,
  ): AtomCommand<Target<Input>, B, BE | E> => ({
    label: command.label,
    run: (registry, target) =>
      ThreadCommandQueue.use((queue) => {
        currentSource = sourceForRegistry(registry);
        queue.registerSnapshotSource(currentSource);
        return run(queue, target, command.run(registry, target), registry);
      }).pipe(provideAtomRuntime(registry, runtime)),
  });
  const threadOf = (target: Target<{ readonly threadId: ThreadId }>) => ({
    environmentId: target.environmentId,
    threadId: target.input.threadId,
  });

  const wrap = <
    Input extends { readonly threadId: ThreadId },
    A extends { readonly sequence: number },
    CE,
  >(
    command: AtomCommand<Target<Input>, A, CE>,
    update: (input: Input) => ThreadShellUpdate,
    options?: OptimisticThreadUpdateOptions,
  ) =>
    through(command, (queue, target, sent) =>
      queue.optimistic(threadOf(target), update(target.input), sent, options),
    );

  const queueWhenOffline = <
    Input extends { readonly threadId: ThreadId },
    A extends { readonly sequence: number },
    CE,
  >(
    command: AtomCommand<Target<Input>, A, CE>,
    toAction: (input: Input) => PendingThreadTriage["action"],
  ) =>
    through(command, (queue, target, sent, registry) =>
      queue.queueWhenOffline(
        threadOf(target),
        toAction(target.input),
        sent,
        registry.get(sourceSnapshotAtom(target.environmentId)),
      ),
    );

  const cancelQueued = <
    Input extends { readonly threadId: ThreadId },
    A extends { readonly sequence: number },
    CE,
  >(
    command: AtomCommand<Target<Input>, A, CE>,
    cancels: PendingThreadTriage["action"]["type"],
  ) =>
    through(command, (queue, target, sent) => queue.cancelQueued(threadOf(target), cancels, sent));

  return {
    snapshotAtom,
    pendingThreadIdsAtom,
    hasUnconfirmedUpdateAtom,
    pendingSyncAtom,
    wrap,
    queueWhenOffline,
    cancelQueued,
  };
}
