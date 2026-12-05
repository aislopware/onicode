import {
  isAtomCommandInterrupted,
  runAtomCommand,
  settlePromise,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import { thrownErrorMessage } from "@onicode/client-runtime/errors";
import type { ScopedThreadRef } from "@onicode/contracts";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";
import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { scriptStateEnvironment } from "../../state/scriptState";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Asks, then drops what the thread's scripts saved. Thread details and the thread menu share it. */
export async function clearThreadScriptState(threadRef: ScopedThreadRef): Promise<void> {
  const api = readLocalApi();
  if (!api) return;
  const confirmed = await settlePromise(() =>
    api.dialogs.confirm(
      [
        m(msg("Clear this thread's script state?")),
        m(
          msg(
            "Later scripts in this thread start without the values, functions and packages earlier ones saved.",
          ),
        ),
      ].join("\n"),
      { variant: "destructive" },
    ),
  );
  if (confirmed._tag === "Failure" || !confirmed.value) return;
  const result = await runAtomCommand(appAtomRegistry, scriptStateEnvironment.clear, {
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId },
  });
  if (result._tag === "Success") {
    toastManager.add({ type: "success", title: m(msg("Script state cleared")) });
  } else if (!isAtomCommandInterrupted(result)) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not clear script state")),
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      }),
    );
  }
}
