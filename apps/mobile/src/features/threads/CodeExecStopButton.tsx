import type { EnvironmentId, ThreadId } from "@onicode/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { Button } from "../../components/ui/Button";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

/** Ends one background script from its row; the thread and its other scripts keep running. */
export function CodeExecStopButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly execId: string;
}) {
  const gt = useGT();
  const stop = useAtomCommand(threadEnvironment.stopCodeExec, "background script stop");
  const [stopping, setStopping] = useState(false);
  const onPress = async () => {
    setStopping(true);
    const result = await stop({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, execId: props.execId },
    });
    // On success the item ends and this control goes with it.
    if (result._tag === "Failure") setStopping(false);
  };
  return (
    <Button
      label={gt`Stop`}
      accessibilityLabel={gt`Stop background script`}
      tone="text"
      size="compact"
      loading={stopping}
      onPress={() => void onPress()}
    />
  );
}
