import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@onicode/contracts";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { scriptStateEnvironment } from "../../state/scriptState";

/** Asks, then drops what a thread's scripts saved; the thread menu and the palette share it. */
export function clearThreadScriptState(threadRef: ScopedThreadRef): void {
  Dialog.confirm({
    title: m(msg("Clear this thread's script state?")),
    message: m(
      msg(
        "Later scripts in this thread start without the values, functions and packages earlier ones saved.",
      ),
    ),
    confirmText: m(msg({ context: "verb, clear saved script state" })`Clear`),
    destructive: true,
    onConfirm: () =>
      void runAtomCommand(appAtomRegistry, scriptStateEnvironment.clear, {
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      }).then((result) => {
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
        const failure = squashAtomCommandFailure(result);
        Dialog.alert(
          m(msg("Could not clear script state")),
          failure instanceof Error ? failure.message : undefined,
        );
      }),
  });
}
