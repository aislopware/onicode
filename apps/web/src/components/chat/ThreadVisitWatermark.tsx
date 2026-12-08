import { useAtomMount } from "@effect/atom-react";
import { scopedThreadKey } from "@onicode/client-runtime/environment";
import { parseThreadKey, threadKey } from "@onicode/client-runtime/state/entities";
import { threadWokeAt } from "@onicode/client-runtime/state/thread-settled";
import { createThreadVisitTracker } from "@onicode/client-runtime/state/thread-visits";
import { type ScopedThreadRef } from "@onicode/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../../connection/catalog";
import { useThreadHtmlPreviewTheme } from "../../hooks/useHtmlRenderTheme";
import { userPresentAtom } from "../../lib/userPresence";
import { useUiStateStore } from "../../uiStateStore";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";

// A scheduled wake can take effect without a newer server update, so the
// tracker is told when one does and can clear Woke at once.
const wakeAwareVisitShell = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get) => {
    const shell = get(environmentThreadShells.threadShellAtom(ref));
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
const threadVisitTracker = createThreadVisitTracker({
  threadShellAtom: (ref) => wakeAwareVisitShell(threadKey(ref)),
  sessionGenerationAtom: environmentCatalog.sessionGenerationAtom,
  visit: threadEnvironment.visit,
  markLocalVisit: (ref, visitedAt) =>
    useUiStateStore.getState().markThreadVisited(scopedThreadKey(ref), visitedAt),
  // A thread shown to an empty room has not been seen: a result that lands then stays unread,
  // here and on a phone.
  viewingAtom: userPresentAtom,
});

// The visit watermark is the one part of the chat view that follows the
// shell's updatedAt, which ticks while a run streams. The tracker subscribes to
// it outside React, so ChatView keeps reading the quiet shell.
export function ThreadVisitWatermark(props: { readonly threadRef: ScopedThreadRef }) {
  useAtomMount(threadVisitTracker(props.threadRef));
  useThreadHtmlPreviewTheme(props.threadRef);
  return null;
}
