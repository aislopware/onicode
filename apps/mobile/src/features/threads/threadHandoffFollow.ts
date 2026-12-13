import {
  canFollowDepartedThread,
  type EnvironmentCatalogState,
} from "@onicode/client-runtime/state/connections";
import type { EnvironmentThreadShell } from "@onicode/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@onicode/contracts";

export type ThreadHandoffFollowAction =
  | { readonly kind: "none" }
  | {
      readonly kind: "replace";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    }
  | {
      readonly kind: "connect";
      readonly environmentId: EnvironmentId;
    };

/**
 * Decides whether a focused mobile thread screen should follow a departed handoff.
 * Waits until the environment catalog has hydrated so a cached shell never auto-pairs
 * a machine the user switched off.
 */
export function resolveThreadHandoffFollowAction(input: {
  readonly handoff: EnvironmentThreadShell["handoff"];
  readonly catalog: EnvironmentCatalogState;
  readonly focused: boolean;
  readonly connectedThere: boolean;
  readonly alreadyTried: boolean;
}): ThreadHandoffFollowAction {
  const { handoff, catalog, focused, connectedThere, alreadyTried } = input;
  if (handoff?.state !== "departed" || !focused) return { kind: "none" };
  if (!canFollowDepartedThread(catalog, handoff.environmentId)) return { kind: "none" };
  if (connectedThere) {
    return {
      kind: "replace",
      environmentId: handoff.environmentId,
      threadId: handoff.threadId,
    };
  }
  return alreadyTried
    ? { kind: "none" }
    : { kind: "connect", environmentId: handoff.environmentId };
}
