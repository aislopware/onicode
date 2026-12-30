import type { ScopedThreadRef } from "@onicode/contracts/environment";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { draftModelSelectionApplies } from "./chatThreadActions";
import { turnModelSelection } from "./turnModelSelection";

/**
 * The model and account routing a turn takes from the composer. Read it before the first await: the
 * composer follows the route. Call `releasePick` once the server has the turn, since it may run the
 * pick on another account of the pool.
 */
export function composerTurnModel(
  target: ScopedThreadRef | DraftId,
  input: Omit<Parameters<typeof turnModelSelection>[0], "draft">,
) {
  const draft = useComposerDraftStore.getState().getComposerDraft(target);
  const pick =
    draft?.activeProvider && draftModelSelectionApplies(draft, input.started)
      ? draft.modelSelectionByProvider[draft.activeProvider]
      : undefined;
  const accountRouting = pick ? draft?.accountRouting : undefined;
  return {
    turnModel: {
      ...turnModelSelection({ ...input, draft }),
      ...(accountRouting === undefined ? {} : { accountRouting }),
    },
    releasePick: () => {
      if (pick && typeof target !== "string") {
        useComposerDraftStore.getState().releaseModelSelection(target, pick);
      }
    },
  };
}
