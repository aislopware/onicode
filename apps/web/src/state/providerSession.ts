import {
  createDraftActivityReporter,
  createPrewarmThreadReporter,
  createProviderSessionEnvironmentAtoms,
} from "@onicode/client-runtime/state/provider-session";
import { runAtomCommand } from "@onicode/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

export const providerSessionEnvironment =
  createProviderSessionEnvironmentAtoms(connectionAtomRuntime);

/** Tells the thread's provider that the user is typing its next prompt. Carries no text. */
export const reportDraftActivity = createDraftActivityReporter((ref) => {
  void runAtomCommand(
    appAtomRegistry,
    providerSessionEnvironment.draftActivity,
    { environmentId: ref.environmentId, input: { threadId: ref.threadId } },
    { reportFailure: false },
  );
});

/** Hints the server to prewarm an existing released Claude thread on composer focus or typing. */
export const reportPrewarmThread = createPrewarmThreadReporter((ref) => {
  void runAtomCommand(
    appAtomRegistry,
    providerSessionEnvironment.prewarmThread,
    { environmentId: ref.environmentId, input: { threadId: ref.threadId } },
    { reportFailure: false },
  );
});
