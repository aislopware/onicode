import { useAtomMount } from "@effect/atom-react";
import { scopedThreadKey } from "@onicode/client-runtime/environment";
import { parseThreadKey, threadKey } from "@onicode/client-runtime/state/entities";
import {
  deriveLatestThreadRun,
  deriveThreadRuntime,
} from "@onicode/client-runtime/state/thread-execution";
import { threadWokeAt } from "@onicode/client-runtime/state/thread-settled";
import { createThreadVisitTracker } from "@onicode/client-runtime/state/thread-visits";
import { type ScopedThreadRef } from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../../connection/catalog";
import { useThreadHtmlPreviewTheme } from "../../hooks/useHtmlRenderTheme";
import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { userPresentAtom } from "../../lib/userPresence";
import { useUiStateStore } from "../../uiStateStore";
import { environmentShell } from "../../state/shell";
import { threadOpens } from "../../state/threadOpens";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";

// A thread pop-out is viewed through its own window, so each window has its own tracker.
const threadVisitTrackers = new WeakMap<Window, ReturnType<typeof createThreadVisitTracker>>();
// A scheduled wake can take effect without a newer server update, so the
// tracker is told when one does and can clear Woke at once.
const wakeAwareVisitShell = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get) => {
    const listedShell = get(environmentThreadShells.threadShellAtom(ref));
    const detail = listedShell === null ? get(environmentThreadDetails.threadAtom(ref)) : null;
    const shell =
      listedShell ??
      (detail === null
        ? null
        : (() => {
            const { projection } = detail;
            const { thread } = projection;
            const latestRun = deriveLatestThreadRun(projection);
            const runtime = deriveThreadRuntime(projection);
            const pendingRequest =
              projection.runtimeRequests.find((request) => request.status === "pending") ?? null;
            const envSnapshot = Option.getOrNull(
              get(environmentShell.stateValueAtom(ref.environmentId)).snapshot,
            );
            const legacyServer =
              envSnapshot !== null &&
              envSnapshot.threads.length > 0 &&
              envSnapshot.threads.every((item) => item.lastVisitedAt === undefined);
            return {
              environmentId: ref.environmentId,
              id: thread.id,
              updatedAt: DateTime.formatIso(thread.updatedAt),
              ...(legacyServer
                ? {}
                : {
                    lastVisitedAt:
                      thread.lastVisitedAt === null
                        ? null
                        : DateTime.formatIso(thread.lastVisitedAt),
                  }),
              opens: thread.opens ?? null,
              latestRun,
              runtime,
              snoozedUntil:
                thread.snoozedUntil == null ? null : DateTime.formatIso(thread.snoozedUntil),
              snoozedAt: thread.snoozedAt == null ? null : DateTime.formatIso(thread.snoozedAt),
              hasPendingApprovals:
                pendingRequest !== null &&
                pendingRequest.kind !== "user_input" &&
                pendingRequest.kind !== "auth_refresh",
              hasPendingUserInput: pendingRequest?.kind === "user_input",
              pendingUserInputAt:
                pendingRequest?.kind === "user_input"
                  ? DateTime.formatIso(pendingRequest.createdAt)
                  : null,
            };
          })());
    if (shell === null) return null;
    const nowMs = Date.now();
    const wokeAt = threadWokeAt(shell, { now: new Date(nowMs).toISOString() });
    const wakeAtMs = shell.snoozedUntil == null ? NaN : Date.parse(shell.snoozedUntil);
    if (wokeAt === null && wakeAtMs > nowMs) {
      const timer = setTimeout(
        () => get.refreshSelf(),
        Math.min(wakeAtMs - nowMs + 50, 2_147_483_647),
      );
      get.addFinalizer(() => clearTimeout(timer));
    }
    return { ...shell, wokeAt };
  }).pipe(Atom.withLabel(`web-thread-visit-shell:${key}`));
});
function threadVisitTrackerFor(view: Window) {
  const existing = threadVisitTrackers.get(view);
  if (existing) return existing;
  const isViewed = () => {
    const activity = getDocumentActivity(view);
    return activity.visible && activity.focused;
  };
  // The main window requires recent user input so an unattended host leaves results unread.
  const viewingAtom =
    typeof window !== "undefined" && view === window
      ? userPresentAtom
      : Atom.make((get) => {
          get.addFinalizer(subscribeDocumentActivity(() => get.setSelf(isViewed()), view));
          return isViewed();
        }).pipe(Atom.withLabel("document-viewed"));
  const tracker = createThreadVisitTracker({
    threadOpens,
    threadShellAtom: (ref) => wakeAwareVisitShell(threadKey(ref)),
    sessionGenerationAtom: environmentCatalog.sessionGenerationAtom,
    visit: threadEnvironment.visit,
    hasUnconfirmedVisitAtom: threadEnvironment.hasUnconfirmedVisitAtom,
    markLocalVisit: (ref, visitedAt) =>
      useUiStateStore.getState().markThreadVisited(scopedThreadKey(ref), visitedAt),
    viewingAtom,
  });
  threadVisitTrackers.set(view, tracker);
  return tracker;
}

// The visit watermark is the one part of the chat view that follows the
// shell's updatedAt, which ticks while a run streams. The tracker subscribes to
// it outside React, so ChatView keeps reading the quiet shell.
export function ThreadVisitWatermark(props: { readonly threadRef: ScopedThreadRef }) {
  useAtomMount(threadVisitTrackerFor(useOwnerWindow())(props.threadRef));
  useThreadHtmlPreviewTheme(props.threadRef);
  return null;
}
