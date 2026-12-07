import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  memorySavedLabel,
  memoryUndoInputs,
  memoryUndoneCountAtom,
} from "@onicode/client-runtime/state/memory";
import { isAtomCommandInterrupted } from "@onicode/client-runtime/state/runtime";
import type { EnvironmentId } from "@onicode/contracts";
import type { MemorySaved } from "@onicode/shared/toolOutput";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { memoryEnvironment } from "../../state/memory";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

/** "Memory saved · Undo" beside a row whose tool call saved memory notes. */
export function MemorySavedUndo(props: {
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
  // Newest save first; a retry after a failure resumes where it stopped.
  const refs = memoryUndoInputs(props.saved);
  const [undoneCount, setUndoneCount] = useAtom(memoryUndoneCountAtom(props.itemId));
  const [undoing, setUndoing] = useState(false);
  const undone = refs.length > 0 && undoneCount >= refs.length;
  const state = undone ? "undone" : undoing ? "undoing" : "saved";
  const onPress = async () => {
    setUndoing(true);
    for (const [index, ref] of refs.entries()) {
      if (index < undoneCount) continue;
      const result = await undo({ environmentId: props.environmentId, input: ref });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          Dialog.alert(
            gt`Could not undo the memory save`,
            formatEnvironmentQueryError(result.cause, messages),
          );
        }
        break;
      }
      setUndoneCount(index + 1);
    }
    setUndoing(false);
  };
  return (
    <View className="shrink-0 flex-row items-center gap-1">
      <Text className="text-xs text-foreground-muted" numberOfLines={1}>
        {state === "undone" ? (
          <T>Undone</T>
        ) : (
          // After a partial undo, only the notes still saved.
          memorySavedLabel(props.saved.length - undoneCount, messages)
        )}
      </Text>
      {canUndo && !undone && refs.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Undo memory save`}
          accessibilityState={{ disabled: state === "undoing", busy: state === "undoing" }}
          disabled={state === "undoing"}
          hitSlop={6}
          className="h-7 justify-center rounded-md px-1.5 active:bg-subtle"
          onPress={() => void onPress()}
        >
          <Text
            className={
              state === "undoing"
                ? "font-oni-medium text-sm text-foreground-muted"
                : "font-oni-medium text-sm text-primary"
            }
          >
            <T>Undo</T>
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
