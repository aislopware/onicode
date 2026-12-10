import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  memorySavedLabel,
  memoryUndoInputs,
  memoryUndoneCountAtom,
} from "@onicode/client-runtime/state/memory";
import { isAtomCommandInterrupted } from "@onicode/client-runtime/state/runtime";
import { MemoryScopeId, type EnvironmentId } from "@onicode/contracts";
import type { MemorySaved } from "@onicode/shared/toolOutput";
import { useNavigation } from "@react-navigation/native";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { memoryEnvironment } from "../../state/memory";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { openSettings } from "../settings/settings-navigation";

const decodeMemoryScopeId = Schema.decodeUnknownOption(MemoryScopeId);

/** "Memory saved · Undo" beside a row whose tool call saved memory notes. */
export function MemorySavedUndo(props: {
  readonly environmentId: EnvironmentId;
  readonly itemId: string;
  readonly saved: ReadonlyArray<MemorySaved>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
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
  const remainingRefs = refs.slice(undoneCount);
  const remainingSavedCount = refs.length > 0 ? remainingRefs.length : props.saved.length;
  const remainingGlobalCount = (refs.length > 0 ? remainingRefs : props.saved).filter(
    (entry) => entry.scope === "global",
  ).length;
  const savedLabel = memorySavedLabel(remainingSavedCount, messages, remainingGlobalCount);
  const targetRef = remainingRefs[0] ?? refs[0];
  const uniqueScopes = [
    ...new Set(
      remainingRefs
        .map((ref) => Option.getOrUndefined(decodeMemoryScopeId(ref.scope)))
        .filter((scope): scope is MemoryScopeId => scope !== undefined),
    ),
  ];
  const singleScope = uniqueScopes.length === 1 ? uniqueScopes[0] : undefined;
  const canOpenSettings =
    remainingRefs.length > 0 && (uniqueScopes.length > 0 || targetRef !== undefined);
  const openSaved = () => {
    if (!canOpenSettings) return;
    if (singleScope !== undefined && remainingRefs.length === 1 && targetRef !== undefined) {
      openSettings(navigation, "SettingsMemoryNote", {
        environmentId: props.environmentId,
        scope: singleScope,
        name: targetRef.name,
      });
    } else if (singleScope !== undefined) {
      openSettings(navigation, "SettingsMemoryScope", {
        environmentId: props.environmentId,
        scope: singleScope,
      });
    } else {
      openSettings(navigation, "SettingsMemory", { environmentId: props.environmentId });
    }
  };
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
      {state === "undone" || !canOpenSettings ? (
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {state === "undone" ? (
            <T>Undone</T>
          ) : (
            // After a partial undo, only the notes still saved.
            savedLabel
          )}
        </Text>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Open saved memory in Settings`}
          hitSlop={6}
          className="h-7 justify-center rounded-md px-1 active:bg-subtle"
          onPress={openSaved}
        >
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {savedLabel}
          </Text>
        </Pressable>
      )}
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
