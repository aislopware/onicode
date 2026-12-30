import type { ModelSelection } from "@onicode/contracts/modelSelection";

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
  /** The thread's pool replaces its account, so what the composer fell back to does not count. */
  readonly serverPicksAccount?: boolean | undefined;
}): { readonly modelSelection?: ModelSelection } {
  const { started, draft, thread, shown } = input;
  const picked =
    !started ||
    draft?.modelSelectionExplicit === true ||
    (input.serverPicksAccount !== true &&
      (shown.instanceId !== thread.instanceId ||
        shown.model !== thread.model ||
        // The model no longer offers a stored option, so the composer shows another value for it.
        (thread.options ?? []).some((stored) =>
          shown.options?.some((option) => option.id === stored.id && option.value !== stored.value),
        )));
  return picked ? { modelSelection: shown } : {};
}
