// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- The tracker runs in atom subscriptions, outside an Effect runtime.
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@onicode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { parseThreadKey, threadKey } from "./entities.ts";
import { type AtomCommand, runAtomCommand } from "./runtime.ts";
import { claimThreadOpen, releaseThreadOpen } from "./threadSearch.ts";
import type { VisitThreadInput } from "../operations/commands.ts";

// During an active turn the thread's updatedAt advances several times per
// second, and every server-side visit is a full command dispatch plus a
// broadcast to all shell subscribers. Unseen completions and wakes still send at once.
export const VISIT_DISPATCH_THROTTLE_MS = 60_000;
export const VISIT_RETRY_THROTTLE_MS = 10_000;
// Urgent visits (initial open, unseen completion, unseen wake) retry at once on the first
// reconnects so opening a thread from a push notification while the socket wakes clears
// Done/Woke immediately; repeated failures still fall back to VISIT_RETRY_THROTTLE_MS.
const MAX_IMMEDIATE_URGENT_RETRIES = 2;

const IDLE_TRACKER: Atom.Atom<void> = Atom.make(undefined).pipe(
  Atom.withLabel("thread-visit-tracker:idle"),
);

interface VisitedShell {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly updatedAt: string;
  readonly lastVisitedAt?: string | null | undefined;
  readonly opens?: { readonly openedAt: number } | null | undefined;
  readonly latestRun: { readonly completedAt: string | null } | null;
  /**
   * When a wake the user is looking at took effect. Any wake newer than
   * `lastVisitedAt` bypasses the streaming throttle (and advances the watermark
   * when later than `updatedAt`) so leaving clears Woke cleanly.
   */
  readonly wokeAt?: string | null | undefined;
}

export interface ThreadVisitTrackerOptions {
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<VisitedShell | null>;
  readonly sessionGenerationAtom: (environmentId: EnvironmentId) => Atom.Atom<number>;
  readonly visit: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: VisitThreadInput },
    unknown,
    unknown
  >;
  /**
   * Servers without visit tracking leave `lastVisitedAt` undefined; a client
   * that keeps its own watermark for them records the visit here instead.
   */
  readonly markLocalVisit?: (ref: ScopedThreadRef, visitedAt: string) => void;
  /**
   * Whether the user can see the thread right now. While false, nothing is
   * recorded; the open and the watermark catch up when it turns true.
   */
  readonly viewingAtom?: Atom.Atom<boolean>;
  /**
   * True while any unconfirmed optimistic `visit` overlay is in flight for this thread
   * (including dispatches from outside this tracker such as Command Palette or sibling windows).
   */
  readonly hasUnconfirmedVisitAtom?: (ref: ScopedThreadRef) => Atom.Atom<boolean>;
}

/**
 * While mounted and `viewingAtom` holds, a tracker counts as the user viewing the thread: the first
 * moment both hold records one open (which also feeds search ranking), and every shell update
 * after that advances the visit watermark, throttled while a run streams.
 */
export function createThreadVisitTracker(options: ThreadVisitTrackerOptions) {
  const family = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      const registry = get.registry;
      let openClaimed = false;
      let openPending = false;
      // Dedupe per watermark: the shell updates again before the command's echo
      // lands. It also keeps a mark-unread on the open thread sticky, since the
      // rewind leaves updatedAt untouched.
      let lastDispatchedUpdatedAt: string | null = null;
      let lastAcceptedUpdatedAt: string | null = null;
      let retryPending = false;
      let consecutiveRetryFailures = 0;
      let inFlightDispatches = 0;
      let pendingOpenConfirmation: {
        readonly openedAtBefore: number | null;
        readonly alreadySeenBefore: boolean;
      } | null = null;
      const sessionGenerationAtom = options.sessionGenerationAtom(ref.environmentId);
      const unconfirmedVisitAtom = options.hasUnconfirmedVisitAtom?.(ref);
      let lastDispatchGeneration = 0;
      const isOptimisticVisitInFlight = () =>
        inFlightDispatches > 0 ||
        (unconfirmedVisitAtom !== undefined && registry.get(unconfirmedVisitAtom));
      let active = true;
      let lastDispatchAt = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clearTimer = () => {
        if (timer === undefined) return;
        clearTimeout(timer);
        timer = undefined;
      };
      get.addFinalizer(() => {
        active = false;
        clearTimer();
        releaseThreadOpen(ref.environmentId, ref.threadId);
      });

      const accept = (visitedAt: string) => {
        const visitedAtMs = Date.parse(visitedAt);
        if (Number.isNaN(visitedAtMs)) return;
        if (lastAcceptedUpdatedAt === null || visitedAtMs > Date.parse(lastAcceptedUpdatedAt))
          lastAcceptedUpdatedAt = visitedAt;
      };

      const openAdvanced = (currentShell: VisitedShell | null, openedAtBefore: number | null) => {
        const currentOpenedAt = currentShell?.opens?.openedAt ?? null;
        return (
          currentOpenedAt !== null && (openedAtBefore === null || currentOpenedAt > openedAtBefore)
        );
      };

      // A lost-ack open followed by a mark-unread looks like another device's open of an
      // older shell; only the server's rewind to 1ms before the latest completion tells them apart.
      const markedUnread = (currentShell: VisitedShell | null) => {
        const completedAt = currentShell?.latestRun?.completedAt;
        const lastVisitedAt = currentShell?.lastVisitedAt;
        return (
          completedAt != null &&
          lastVisitedAt != null &&
          Date.parse(lastVisitedAt) === Date.parse(completedAt) - 1
        );
      };

      const openConfirmedByShell = (
        currentShell: VisitedShell | null,
        baseline: {
          readonly openedAtBefore: number | null;
          readonly alreadySeenBefore: boolean;
        },
        targetVisitedAtMs: number,
      ) =>
        openAdvanced(currentShell, baseline.openedAtBefore) ||
        (!baseline.alreadySeenBefore &&
          lastAcceptedUpdatedAt !== null &&
          Date.parse(lastAcceptedUpdatedAt) >= targetVisitedAtMs);

      const dispatch = (
        shell: VisitedShell,
        visitedAt: string,
        opened: boolean,
        requestVisitedAt = visitedAt,
      ) => {
        clearTimer();
        retryPending = false;
        if (opened) pendingOpenConfirmation = null;
        const visitedAtMs = Date.parse(visitedAt);
        const alreadySeenBefore =
          !Number.isNaN(visitedAtMs) &&
          ((lastAcceptedUpdatedAt !== null && Date.parse(lastAcceptedUpdatedAt) >= visitedAtMs) ||
            (shell.lastVisitedAt != null && Date.parse(shell.lastVisitedAt) >= visitedAtMs));
        const openedAtBefore = shell.opens?.openedAt ?? null;
        lastDispatchedUpdatedAt = visitedAt;
        lastDispatchAt = Date.now();
        lastDispatchGeneration = registry.get(sessionGenerationAtom);
        inFlightDispatches += 1;
        void runAtomCommand(
          registry,
          options.visit,
          {
            environmentId: shell.environmentId,
            input: {
              threadId: shell.id,
              visitedAt: requestVisitedAt,
              ...(opened ? { opened: true } : {}),
            },
          },
          // A background sync; a server that cannot take it answers with a defect.
          { reportFailure: false, reportDefect: false },
        ).then((result) => {
          inFlightDispatches = Math.max(0, inFlightDispatches - 1);
          if (!active) return;
          if (!AsyncResult.isFailure(result)) {
            consecutiveRetryFailures = 0;
            accept(requestVisitedAt);
            return;
          }
          const currentShell = registry.get(options.threadShellAtom(ref));
          // Optimistic visit overlays have already rolled back on failure, so any watermark
          // still on the shell when nothing else is in flight came from the server (lost ack or peer).
          if (!isOptimisticVisitInFlight() && currentShell?.lastVisitedAt) {
            accept(currentShell.lastVisitedAt);
          }
          const baseline = { openedAtBefore, alreadySeenBefore };
          const openConfirmed =
            !opened || openConfirmedByShell(currentShell, baseline, visitedAtMs);
          const watermarkConfirmed =
            lastAcceptedUpdatedAt !== null && Date.parse(lastAcceptedUpdatedAt) >= visitedAtMs;
          // Keep acceptance across a subsequent mark-unread, even if the ack was lost.
          if (openConfirmed && watermarkConfirmed) {
            consecutiveRetryFailures = 0;
            return;
          }
          if (opened && openAdvanced(currentShell, openedAtBefore) && markedUnread(currentShell)) {
            consecutiveRetryFailures = 0;
            return;
          }
          if (lastDispatchedUpdatedAt !== visitedAt) return;
          if (opened && !openConfirmed) {
            openPending = true;
            pendingOpenConfirmation = baseline;
          }
          retryPending = true;
          consecutiveRetryFailures += 1;
          onShell(currentShell);
        });
      };

      const onShell = (shell: VisitedShell | null) => {
        clearTimer();
        if (options.viewingAtom && !registry.get(options.viewingAtom)) return;
        // Seeing the thread is the open, whether or not its shell has arrived;
        // the shell only decides when the server hears about it. Recorded even
        // when the server cannot take opens, so recents follow it. A palette
        // pick already sent the open with its query.
        if (!openClaimed) {
          openClaimed = true;
          openPending = claimThreadOpen(ref.environmentId, ref.threadId, Date.now());
        }
        if (shell === null) return;

        const shellUpdatedAtMs = Date.parse(shell.updatedAt);
        if (Number.isNaN(shellUpdatedAtMs)) return;
        const wokeAtMs = shell.wokeAt ? Date.parse(shell.wokeAt) : NaN;
        const completedAtMs = shell.latestRun?.completedAt
          ? Date.parse(shell.latestRun.completedAt)
          : NaN;
        let visitedAt = shell.updatedAt;
        let updatedAtMs = shellUpdatedAtMs;
        if (!Number.isNaN(wokeAtMs) && wokeAtMs > updatedAtMs && shell.wokeAt) {
          visitedAt = shell.wokeAt;
          updatedAtMs = wokeAtMs;
        }
        if (
          !Number.isNaN(completedAtMs) &&
          completedAtMs > updatedAtMs &&
          shell.latestRun?.completedAt
        ) {
          visitedAt = shell.latestRun.completedAt;
          updatedAtMs = completedAtMs;
        }
        if (shell.lastVisitedAt === undefined) {
          options.markLocalVisit?.(ref, visitedAt);
          return;
        }
        const optimisticVisitInFlight = isOptimisticVisitInFlight();
        // Ignore optimistic watermarks echoed while any visit is unconfirmed in flight so a failed RPC still retries.
        if (!optimisticVisitInFlight && shell.lastVisitedAt) accept(shell.lastVisitedAt);
        if (
          openPending &&
          pendingOpenConfirmation !== null &&
          openAdvanced(shell, pendingOpenConfirmation.openedAtBefore)
        ) {
          openPending = false;
          pendingOpenConfirmation = null;
          if (markedUnread(shell)) {
            retryPending = false;
            consecutiveRetryFailures = 0;
          }
        }
        if (
          retryPending &&
          lastAcceptedUpdatedAt !== null &&
          lastDispatchedUpdatedAt !== null &&
          Date.parse(lastAcceptedUpdatedAt) >= Date.parse(lastDispatchedUpdatedAt)
        ) {
          const dispatchedAtMs = Date.parse(lastDispatchedUpdatedAt);
          if (
            !openPending ||
            (pendingOpenConfirmation !== null &&
              openConfirmedByShell(shell, pendingOpenConfirmation, dispatchedAtMs))
          ) {
            openPending = false;
            pendingOpenConfirmation = null;
            retryPending = false;
            consecutiveRetryFailures = 0;
          }
        }
        // A rejected visit waits for a new session, even if streaming changes the shell.
        if (retryPending && registry.get(sessionGenerationAtom) === lastDispatchGeneration) return;
        const lastVisitedAtMs = shell.lastVisitedAt ? Date.parse(shell.lastVisitedAt) : NaN;
        const hasUnseenCompletion =
          !Number.isNaN(completedAtMs) &&
          (Number.isNaN(lastVisitedAtMs) || completedAtMs > lastVisitedAtMs);
        // A sent or accepted wake visit covers the wake before its echo lands,
        // so streaming in that window stays throttled.
        const wakeSeenAtMs = Math.max(
          Number.isNaN(lastVisitedAtMs) ? -Infinity : lastVisitedAtMs,
          lastAcceptedUpdatedAt === null ? -Infinity : Date.parse(lastAcceptedUpdatedAt),
          !retryPending && lastDispatchedUpdatedAt !== null
            ? Date.parse(lastDispatchedUpdatedAt)
            : -Infinity,
        );
        const hasUnseenWake = !Number.isNaN(wokeAtMs) && wokeAtMs > wakeSeenAtMs;
        const elapsed = Date.now() - lastDispatchAt;
        const immediateUrgentRetry =
          retryPending &&
          consecutiveRetryFailures <= MAX_IMMEDIATE_URGENT_RETRIES &&
          (openPending || hasUnseenCompletion || hasUnseenWake);
        if (retryPending && !immediateUrgentRetry && elapsed < VISIT_RETRY_THROTTLE_MS) {
          timer = setTimeout(
            () => onShell(registry.get(options.threadShellAtom(ref))),
            VISIT_RETRY_THROTTLE_MS - elapsed,
          );
          return;
        }
        // The open rides on the first visit the server hears, however late
        // the shell arrives, so it still counts toward search ranking.
        if (openPending) {
          openPending = false;
          pendingOpenConfirmation = null;
          const acceptedWatermark =
            lastAcceptedUpdatedAt !== null && Date.parse(lastAcceptedUpdatedAt) >= updatedAtMs
              ? lastAcceptedUpdatedAt
              : null;
          // Retry an open without replaying an accepted watermark over a subsequent mark-unread.
          dispatch(
            shell,
            acceptedWatermark ?? visitedAt,
            true,
            acceptedWatermark !== null && shell.lastVisitedAt != null
              ? shell.lastVisitedAt
              : visitedAt,
          );
          return;
        }
        if (!Number.isNaN(lastVisitedAtMs) && lastVisitedAtMs >= updatedAtMs) {
          // Only record as seen once no unconfirmed optimistic visit could roll this watermark back.
          if (
            !optimisticVisitInFlight &&
            (lastDispatchedUpdatedAt === null || Date.parse(lastDispatchedUpdatedAt) < updatedAtMs)
          ) {
            lastDispatchedUpdatedAt = visitedAt;
          }
          return;
        }
        if (
          !retryPending &&
          lastDispatchedUpdatedAt !== null &&
          Date.parse(lastDispatchedUpdatedAt) >= updatedAtMs
        )
          return;

        if (
          retryPending ||
          hasUnseenCompletion ||
          hasUnseenWake ||
          elapsed >= VISIT_DISPATCH_THROTTLE_MS
        ) {
          dispatch(shell, visitedAt, false);
          return;
        }
        timer = setTimeout(
          () => dispatch(shell, visitedAt, false),
          VISIT_DISPATCH_THROTTLE_MS - elapsed,
        );
      };

      // `subscribe`, not `get`: a rebuild would reset the open and throttle
      // state on every streaming tick. Mount session & viewing atoms before the
      // immediate shell check so initial dispatch records the live generation.
      get.subscribe(sessionGenerationAtom, () =>
        onShell(registry.get(options.threadShellAtom(ref))),
      );
      lastDispatchGeneration = registry.get(sessionGenerationAtom);
      if (options.viewingAtom)
        get.subscribe(options.viewingAtom, () =>
          onShell(registry.get(options.threadShellAtom(ref))),
        );
      if (unconfirmedVisitAtom)
        get.subscribe(unconfirmedVisitAtom, () =>
          onShell(registry.get(options.threadShellAtom(ref))),
        );
      get.subscribe(options.threadShellAtom(ref), onShell, { immediate: true });
    }).pipe(Atom.withLabel(`thread-visit-tracker:${key}`));
  });
  return (ref: ScopedThreadRef | null) => (ref === null ? IDLE_TRACKER : family(threadKey(ref)));
}
