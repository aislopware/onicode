import type { ThreadListStatus } from "@onicode/client-runtime/state/thread-status";

/** The card dims while its thread is busy; the title's weight follows the shared recede rule. */
export function shouldFadeThreadRow(input: {
  readonly status: ThreadListStatus;
  readonly selected: boolean;
}): boolean {
  // Connection statuses only replace these on threads with work open, so they recede alike.
  return (
    !input.selected &&
    (input.status === "preparing" ||
      input.status === "working" ||
      input.status === "waiting" ||
      input.status === "connecting" ||
      input.status === "reconnecting" ||
      input.status === "offline")
  );
}
