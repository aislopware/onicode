import type { PlanId, ScopedThreadRef } from "@onicode/contracts";
import {
  findLatestTaskList,
  isTaskListLive,
  resolveTaskStepDisplayState,
  type TaskListPlan,
} from "@onicode/client-runtime/state/task-list";
import type { TaskListSource } from "@onicode/shared/orchestrationV2TaskList";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useMemo, useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import { TaskChecklistRows } from "./TaskChecklist";
import { ThreadDisclosureChevron } from "./thread-work-log";

/**
 * Returns the task list plan shown in the pinned composer bar, or null when no list exists
 * or all steps are completed and the reporting run has settled (letting the inline transcript
 * checklist take over without duplication).
 */
export function resolvePinnedTaskList(projection: TaskListSource | null): TaskListPlan | null {
  const plan = findLatestTaskList(projection);
  if (plan === null) return null;
  const done = plan.steps.filter((step) => step.status === "completed").length;
  if (done === plan.steps.length && !isTaskListLive(projection, plan)) {
    return null;
  }
  return plan;
}

export function usePinnedTaskPlanId(threadRef: ScopedThreadRef | null): PlanId | null {
  const structure = useQuietThreadStructure(threadRef);
  return useMemo(
    () => resolvePinnedTaskList(structure?.projection ?? null)?.id ?? null,
    [structure],
  );
}

/** The agent's latest active task list, pinned above the composer; auto-hides once settled. */
export function ThreadTasksRow(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const structure = useQuietThreadStructure(props.threadRef);
  const plan = useMemo(() => resolvePinnedTaskList(structure?.projection ?? null), [structure]);
  const [expanded, setExpanded] = useState(false);
  if (plan === null) return null;
  const total = plan.steps.length;
  const done = plan.steps.filter((step) => step.status === "completed").length;
  const hasFailure = plan.steps.some((step) => resolveTaskStepDisplayState(step) === "failed");
  const current =
    plan.steps.find((step) => step.status === "running") ??
    plan.steps.find((step) => step.status === "pending");
  return (
    <View
      className={cn(
        "border-border-subtle",
        Platform.OS === "android" ? "bg-thread-canvas" : "bg-surface",
      )}
      style={{ borderTopWidth: StyleSheet.hairlineWidth }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={
          expanded
            ? gt`Collapse tasks, ${{ done }} of ${{ total }} completed`
            : gt`Expand tasks, ${{ done }} of ${{ total }} completed`
        }
        className="min-h-[44px] flex-row items-center gap-2 px-4 py-2 active:opacity-70"
        onPress={() => {
          void Haptics.selectionAsync();
          setExpanded((value) => !value);
        }}
      >
        <SymbolView
          name="checkmark.circle"
          size={14}
          tintColorClassName="accent-foreground-muted"
        />
        <Text className="text-[13px] font-oni-medium text-foreground-muted">{gt`Tasks`}</Text>
        <Text
          className={cn(
            "min-w-0 flex-1 text-[13px]",
            current?.status === "running" ? "text-foreground" : "text-foreground-muted",
          )}
          numberOfLines={1}
        >
          {expanded ? "" : (current?.text ?? gt`All done`)}
        </Text>
        <Text
          className={cn(
            "text-xs font-oni-medium tabular-nums",
            hasFailure
              ? "text-danger-foreground"
              : done === total
                ? "text-adaptive-emerald-600-400"
                : "text-foreground-muted",
          )}
        >
          {done}/{total}
        </Text>
        <ThreadDisclosureChevron
          expanded={expanded}
          collapsedDirection="down"
          size={11}
          tintColorClassName="accent-icon-subtle"
        />
      </Pressable>
      {expanded ? (
        <ScrollView className="max-h-52" nestedScrollEnabled directionalLockEnabled>
          <TaskChecklistRows steps={plan.steps} explanation={plan.explanation} variant="pinned" />
        </ScrollView>
      ) : null}
    </View>
  );
}
