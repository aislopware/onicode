import type { ThreadListV2Status } from "./threadListV2";

export function shouldRecedeThreadRow(input: {
  readonly status: ThreadListV2Status;
  readonly selected: boolean;
}): boolean {
  // Connection statuses only replace these on threads with work open, so they recede alike.
  return (
    !input.selected &&
    (input.status === "working" ||
      input.status === "waiting" ||
      input.status === "connecting" ||
      input.status === "reconnecting" ||
      input.status === "offline")
  );
}
