import type { OrchestrationV2PlanStep } from "@onicode/contracts";
import {
  resolveTaskStepDisplayState,
  type TaskStepDisplayState,
} from "@onicode/client-runtime/state/task-list";
import { formatDuration } from "@onicode/shared/orchestrationTimingCopy";
import { msg, useMessages, type Msg } from "gt-react-native";
import { ScrollView, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

const STEP_STATUS_LABEL = {
  pending: msg({ context: "task step that has not started" })`Pending`,
  running: msg("Running"),
  completed: msg("Completed"),
  skipped: msg({ context: "task step that was skipped" })`Skipped`,
  failed: msg({ context: "task step that failed" })`Failed`,
} satisfies Record<TaskStepDisplayState, string | Msg>;

const STEP_SYMBOL: Record<
  TaskStepDisplayState,
  { readonly name: AppSymbolName; readonly tint: string }
> = {
  pending: { name: "circle", tint: "accent-icon-subtle" },
  running: { name: "circle.inset.filled", tint: "accent-primary-text" },
  completed: { name: "checkmark", tint: "accent-adaptive-emerald-600-400" },
  skipped: { name: "minus", tint: "accent-icon-subtle" },
  failed: { name: "xmark.circle", tint: "accent-danger-foreground" },
};

const STEP_TEXT_CLASS: Record<TaskStepDisplayState, string> = {
  pending: "text-foreground-muted",
  running: "text-foreground",
  completed: "text-foreground-muted",
  skipped: "text-foreground-tertiary",
  failed: "text-danger-foreground",
};

export function TaskChecklistRows(props: {
  readonly steps: ReadonlyArray<OrchestrationV2PlanStep>;
  readonly explanation?: string | undefined;
  readonly variant: "pinned" | "inline";
}) {
  const m = useMessages();
  const isInline = props.variant === "inline";
  return (
    <View className={isInline ? "gap-1 p-1.5" : "gap-1.5 px-4 pb-2.5"}>
      {props.explanation?.trim() ? (
        <Text
          className={cn(
            "text-xs leading-[18px] text-foreground-muted",
            isInline ? "px-2 pt-0.5 pb-1" : "pb-0.5",
          )}
        >
          {props.explanation.trim()}
        </Text>
      ) : null}
      {props.steps.map((step) => {
        const state = resolveTaskStepDisplayState(step);
        const symbol = STEP_SYMBOL[state];
        return (
          <View
            key={step.id}
            accessible
            accessibilityLabel={`${m(STEP_STATUS_LABEL[state])}: ${step.text}`}
            className={cn(
              "flex-row items-start gap-2",
              isInline && "rounded-lg px-2 py-1",
              isInline && state === "running" && "bg-surface-hover",
            )}
          >
            <View className="h-[19px] items-center justify-center">
              <SymbolView name={symbol.name} size={13} tintColorClassName={symbol.tint} />
            </View>
            <Text
              className={cn("min-w-0 flex-1 text-[13px] leading-[19px]", STEP_TEXT_CLASS[state])}
            >
              {step.text}
            </Text>
            {step.durationMs !== undefined ? (
              <Text className="text-xs leading-[19px] text-foreground-tertiary tabular-nums">
                {formatDuration(step.durationMs, m)}
              </Text>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

export function TaskChecklistCard(props: {
  readonly steps: ReadonlyArray<OrchestrationV2PlanStep>;
  readonly explanation?: string | undefined;
}) {
  const list = (
    <TaskChecklistRows steps={props.steps} explanation={props.explanation} variant="inline" />
  );
  return (
    <View className="overflow-hidden rounded-xl border border-border-subtle bg-surface">
      {props.steps.length > 8 ? (
        <ScrollView className="max-h-64" nestedScrollEnabled directionalLockEnabled>
          {list}
        </ScrollView>
      ) : (
        list
      )}
    </View>
  );
}
