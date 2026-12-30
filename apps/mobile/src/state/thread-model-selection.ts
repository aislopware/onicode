import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import { AuthOrchestrationOperateScope } from "@onicode/contracts/auth";
import type { EnvironmentId, ThreadId } from "@onicode/contracts/baseSchemas";
import type { ModelSelection } from "@onicode/contracts/modelSelection";
import type { ThreadAccountRouting } from "@onicode/contracts/providerPool";

import { planThreadModelPick } from "../lib/accountRoute";
import { scopedThreadKey } from "../lib/scopedEntities";
import * as Dialog from "../components/ui/Dialog";
import { type M, msg } from "gt-react-native";
import { appAtomRegistry } from "./atom-registry";
import { activeComposerDraftKey, getQueuedRunEdit, isQueuedRunEditSaving } from "./queued-run-edit";
import { readEnvironmentScope } from "./session";
import { environmentThreadShells, threadEnvironment } from "./threads";
import {
  getComposerDraftSnapshot,
  releaseComposerDraftModelSelection,
  updateComposerDraftSettings,
} from "./use-composer-drafts";

/** Sets an existing thread's pick on the thread, so any next turn runs on it. */
export function selectThreadModel(
  ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly draftKey?: string;
  },
  value: ModelSelection,
  m: M,
  accountRouting?: ThreadAccountRouting | null,
): void {
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  // Its own object, so an older reply for an equal pick cannot release this one.
  const modelSelection = { ...value };
  const draftKey = activeComposerDraftKey(
    threadKey,
    ref.draftKey ?? threadKey,
    getQueuedRunEdit(threadKey),
  );
  if (draftKey !== threadKey) {
    // A queued message keeps only a model; its account follows the thread.
    if (!isQueuedRunEditSaving(threadKey)) {
      updateComposerDraftSettings(draftKey, { modelSelection, accountRouting: undefined });
    }
    return;
  }
  const thread = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  const { keepInDraft, save } = planThreadModelPick({
    thread,
    hasDraftPick: getComposerDraftSnapshot(threadKey).modelSelection !== undefined,
    modelSelection,
    accountRouting,
  });
  if (keepInDraft) {
    updateComposerDraftSettings(draftKey, {
      modelSelection,
      ...(accountRouting === undefined ? {} : { accountRouting }),
    });
  }
  if (save === null || !readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)) {
    return;
  }
  void runAtomCommand(
    appAtomRegistry,
    threadEnvironment.setModelSelection,
    {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, ...save },
    },
    { label: "change model", reportFailure: true, reportDefect: true },
  ).then((result) => {
    // Released on the reply, so a later change from another client shows.
    if (result._tag === "Success") {
      releaseComposerDraftModelSelection(threadKey, modelSelection);
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        m(msg("Could not apply model selection")),
        m(
          msg`This model pick was not saved. ${{ detail: errorDisplayMessage(error, m) ?? m(msg("Try again.")) }}`,
        ),
      );
    }
  });
}
