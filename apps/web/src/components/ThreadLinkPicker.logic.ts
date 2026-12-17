import type { EnvironmentId, OrchestrationV2ThreadShell } from "@onicode/contracts";

import { normalizeSearchText } from "~/lib/utils";

export function threadLinkMatcher(query: string, locale?: string) {
  const localQuery = query.trim().toLocaleLowerCase(locale);
  if (localQuery === "") return () => true;
  const foldedQuery = normalizeSearchText(query);
  return (text: string) =>
    text.toLocaleLowerCase(locale).includes(localQuery) ||
    // A query of combining marks alone folds to nothing, which every text includes.
    (foldedQuery !== "" && normalizeSearchText(text).includes(foldedQuery));
}

/**
 * The threads a pull request or an issue can be linked to: the environment's unarchived ones
 * matching `matches`, newest first. Side chats are left out, as linked-thread answers leave them
 * out. The link is stored on `environmentId`, so a thread on another environment is never a
 * candidate.
 */
export function threadLinkCandidates<
  Thread extends {
    readonly environmentId: EnvironmentId;
    readonly archivedAt: string | null;
    readonly updatedAt: string;
    readonly lineage?: Pick<OrchestrationV2ThreadShell["lineage"], "sideChat">;
  },
>(threads: readonly Thread[], environmentId: EnvironmentId, matches: (thread: Thread) => boolean) {
  const isActiveMatch = (thread: Thread) =>
    thread.archivedAt === null && thread.lineage?.sideChat !== true && matches(thread);
  const candidates = threads
    .filter((thread) => thread.environmentId === environmentId && isActiveMatch(thread))
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return {
    candidates,
    matchesElsewhere:
      candidates.length === 0 &&
      threads.some((thread) => thread.environmentId !== environmentId && isActiveMatch(thread)),
  };
}
