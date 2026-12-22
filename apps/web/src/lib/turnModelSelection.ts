import type { ModelSelection } from "@onicode/contracts";

import type { ComposerThreadDraftState } from "../composerDraftStore";

/**
 * What a turn on a started thread says about the model: nothing without a pick. The server may have
 * moved the thread to another account since this window last read it, and naming the old one would
 * move it back.
 */
export function turnModelSelection(input: {
  readonly started: boolean;
  readonly draft: Pick<ComposerThreadDraftState, "modelSelectionExplicit"> | null | undefined;
  readonly thread: ModelSelection;
  readonly shown: ModelSelection;
}): { readonly modelSelection?: ModelSelection } {
  const { started, draft, thread, shown } = input;
  const picked =
    !started ||
    draft?.modelSelectionExplicit === true ||
    shown.instanceId !== thread.instanceId ||
    shown.model !== thread.model;
  return picked ? { modelSelection: shown } : {};
}
