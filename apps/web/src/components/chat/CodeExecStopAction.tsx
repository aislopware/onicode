import type { EnvironmentId, ThreadId } from "@onicode/contracts";
import { T, useGT } from "gt-react";
import { type KeyboardEvent, type MouseEvent, useState } from "react";

import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { InlineButton } from "../ui/button";

/** Ends one background script from its row; the thread and its other scripts keep running. */
export function CodeExecStopAction(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly execId: string;
}) {
  const gt = useGT();
  const stop = useOrchestrationCommand(threadEnvironment.stopCodeExec, "background script stop");
  const [stopping, setStopping] = useState(false);
  const onClick = async (event: MouseEvent) => {
    event.stopPropagation();
    setStopping(true);
    const result = await stop({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, execId: props.execId },
    });
    // On success the item ends and this control goes with it.
    if (result._tag === "Failure") setStopping(false);
  };
  return (
    <InlineButton
      aria-label={gt`Stop background script`}
      disabled={stopping}
      onClick={(event) => void onClick(event)}
      onKeyDown={(event: KeyboardEvent) => event.stopPropagation()}
    >
      <T>Stop</T>
    </InlineButton>
  );
}
