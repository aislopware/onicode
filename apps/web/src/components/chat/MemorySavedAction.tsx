import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  memorySavedLabel,
  memoryUndoInputs,
  memoryUndoneCountAtom,
} from "@onicode/client-runtime/state/memory";
import { isAtomCommandInterrupted } from "@onicode/client-runtime/state/runtime";
import type { EnvironmentId } from "@onicode/contracts";
import type { MemorySaved } from "@onicode/shared/toolOutput";
import { T, useGT, useMessages } from "gt-react";
import { type KeyboardEvent, type MouseEvent, useState } from "react";

import { memoryEnvironment } from "../../state/memory";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { InlineButton } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** "Memory saved · Undo" on a row whose tool call saved memory notes. */
export function MemorySavedAction(props: {
  readonly environmentId: EnvironmentId;
  readonly itemId: string;
  readonly saved: ReadonlyArray<MemorySaved>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canUndo = useAtomValue(memoryEnvironment.undo.permissionAtom(props.environmentId));
  const undo = useAtomCommand(memoryEnvironment.undo, {
    label: "memory undo",
    reportFailure: false,
  });
  const refs = memoryUndoInputs(props.saved);
  const [undoneCount, setUndoneCount] = useAtom(memoryUndoneCountAtom(props.itemId));
  const [undoing, setUndoing] = useState(false);
  const undone = refs.length > 0 && undoneCount >= refs.length;
  // A retry after a failure resumes where it stopped.
  const onClick = async (event: MouseEvent) => {
    event.stopPropagation();
    setUndoing(true);
    for (const [index, ref] of refs.entries()) {
      if (index < undoneCount) continue;
      const result = await undo({ environmentId: props.environmentId, input: ref });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Could not undo the memory save`,
              description: formatEnvironmentQueryError(result.cause, messages),
            }),
          );
        }
        break;
      }
      setUndoneCount(index + 1);
    }
    setUndoing(false);
  };
  return (
    <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
      {undone ? (
        <T>Undone</T>
      ) : (
        // After a partial undo, only the notes still saved.
        memorySavedLabel(props.saved.length - undoneCount, messages)
      )}
      {canUndo && !undone && refs.length > 0 ? (
        <InlineButton
          aria-label={gt`Undo memory save`}
          disabled={undoing}
          onClick={(event) => void onClick(event)}
          onKeyDown={(event: KeyboardEvent) => event.stopPropagation()}
        >
          <T>Undo</T>
        </InlineButton>
      ) : null}
    </span>
  );
}
