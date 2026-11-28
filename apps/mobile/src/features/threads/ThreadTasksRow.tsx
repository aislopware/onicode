import type { OrchestrationV2PlanStep, ScopedThreadRef } from "@onicode/contracts";
import { findLatestTaskList } from "@onicode/client-runtime/state/task-list";
import { formatDuration } from "@onicode/shared/orchestrationTimingCopy";
import { msg, useGT, useMessages } from "gt-react-native";
import { useMemo, useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useQuietThreadStructure } from "../../state/use-thread-detail";

const STATUS_LABEL = {
  pending: msg("Pending"),
  running: msg("Running"),
  completed: msg("Completed"),
} satisfies Record<OrchestrationV2PlanStep["status"], ReturnType<typeof msg>>;

const STATUS_SYMBOL = {
  pending: { name: "circle", tint: "accent-icon-subtle" },
  running: { name: "circle.inset.filled", tint: "accent-primary-text" },
  completed: { name: "checkmark", tint: "accent-adaptive-emerald-600-400" },
} as const satisfies Record<OrchestrationV2PlanStep["status"], { name: string; tint: string }>;

/** The agent's latest task list, as in desktop's Thread details; collapsed to the current step. */
export function ThreadTasksRow(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const structure = useQuietThreadStructure(props.threadRef);
  const plan = useMemo(() => findLatestTaskList(structure?.projection ?? null), [structure]);
  const [expanded, setExpanded] = useState(false);
  if (plan === null) return null;
  const total = plan.steps.length;
  const done = plan.steps.filter((step) => step.status === "completed").length;
  const current =
    plan.steps.find((step) => step.status === "running") ??
    plan.steps.find((step) => step.status === "pending");
  return (
    <View className={Platform.OS === "android" ? "bg-thread-canvas" : "bg-screen"}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={
          expanded
            ? gt("Collapse tasks, {done} of {total} completed", { done, total })
            : gt("Expand tasks, {done} of {total} completed", { done, total })
        }
        className="flex-row items-center gap-2 py-2 pr-4 pl-4 active:opacity-70"
        onPress={() => setExpanded((value) => !value)}
      >
        <SymbolView
          name="checkmark.circle"
          size={12}
          tintColorClassName="accent-foreground-muted"
        />
        <Text className="text-xs text-foreground-muted">{gt("Tasks")}</Text>
        <Text className="min-w-0 flex-1 text-xs text-foreground" numberOfLines={1}>
          {expanded ? "" : (current?.text ?? gt("All done"))}
        </Text>
        <Text
          className={cn(
            "text-xs font-medium tabular-nums",
            done === total ? "text-adaptive-emerald-600-400" : "text-foreground-muted",
          )}
        >
          {done}/{total}
        </Text>
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={12}
          tintColorClassName="accent-icon-subtle"
        />
      </Pressable>
      {expanded ? (
        <ScrollView className="max-h-48" nestedScrollEnabled>
          <View className="gap-1 pr-4 pb-2 pl-4">
            {plan.steps.map((step) => (
              <View
                key={step.id}
                accessible
                accessibilityLabel={`${m(STATUS_LABEL[step.status])}: ${step.text}`}
                className="flex-row items-start gap-2"
              >
                <View className="h-4 justify-center">
                  <SymbolView
                    name={STATUS_SYMBOL[step.status].name}
                    size={12}
                    tintColorClassName={STATUS_SYMBOL[step.status].tint}
                  />
                </View>
                <Text
                  className={cn(
                    "min-w-0 flex-1 text-xs",
                    step.status === "completed"
                      ? "text-foreground-tertiary"
                      : step.status === "running"
                        ? "text-foreground"
                        : "text-foreground-muted",
                  )}
                >
                  {step.text}
                </Text>
                {step.durationMs !== undefined ? (
                  <Text className="text-xs text-foreground-tertiary tabular-nums">
                    {formatDuration(step.durationMs, m)}
                  </Text>
                ) : null}
              </View>
            ))}
          </View>
        </ScrollView>
      ) : null}
    </View>
  );
}
