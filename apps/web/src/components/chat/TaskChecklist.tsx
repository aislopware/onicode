import type { OrchestrationV2PlanStep } from "@onicode/contracts";
import {
  resolveTaskStepDisplayState,
  type TaskStepDisplayState,
} from "@onicode/client-runtime/state/task-list";
import { formatDuration } from "@onicode/shared/orchestrationTimingCopy";
import { msg, useMessages, type Msg } from "gt-react";
import { CheckIcon, CircleDotIcon, CircleIcon, CircleSlashIcon, CircleXIcon } from "~/icons";

import { cn } from "../../lib/utils";
import { ScrollArea } from "../ui/scroll-area";

const STEP_STATUS_LABEL = {
  pending: msg({ context: "task step that has not started" })`Pending`,
  running: msg("Running"),
  completed: msg("Completed"),
  skipped: msg({ context: "task step that was skipped" })`Skipped`,
  failed: msg({ context: "task step that failed" })`Failed`,
} satisfies Record<TaskStepDisplayState, string | Msg>;

const STEP_ICON_CLASS = {
  completed: "text-success",
  running: "text-primary",
  pending: "text-muted-foreground/50",
  skipped: "text-muted-foreground/65",
  failed: "text-destructive",
} satisfies Record<TaskStepDisplayState, string>;

const STEP_TEXT_CLASS = {
  completed: "text-muted-foreground",
  running: "text-foreground",
  pending: "text-secondary-label",
  skipped: "text-muted-foreground/75",
  failed: "text-destructive",
} satisfies Record<TaskStepDisplayState, string>;

function TaskStepGlyph({ state }: { readonly state: TaskStepDisplayState }) {
  switch (state) {
    case "completed":
      return <CheckIcon />;
    case "running":
      return <CircleDotIcon />;
    case "skipped":
      return <CircleSlashIcon />;
    case "failed":
      return <CircleXIcon />;
    case "pending":
      return <CircleIcon />;
  }
}

export function TaskChecklistRow({
  step,
  variant = "details",
  dataTaskListItem,
}: {
  readonly step: OrchestrationV2PlanStep;
  readonly variant?: "details" | "inline";
  readonly dataTaskListItem?: true | undefined;
}) {
  const m = useMessages();
  const state = resolveTaskStepDisplayState(step);
  const isInline = variant === "inline";

  return (
    <li
      data-thread-details-task-list={dataTaskListItem}
      data-task-step-state={state}
      className={cn(
        "flex min-w-0 items-start gap-2",
        isInline ? "rounded-md px-2 py-1" : "px-2.5 py-1",
        isInline && state === "running" && "bg-accent/45",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "flex shrink-0 items-center [&>svg]:size-3.5",
          isInline ? "h-4.5" : "h-4",
          STEP_ICON_CLASS[state],
        )}
      >
        <TaskStepGlyph state={state} />
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 wrap-anywhere",
          isInline ? "text-xs/4.5" : "leading-4",
          STEP_TEXT_CLASS[state],
        )}
      >
        <span className="sr-only">{m(STEP_STATUS_LABEL[state])}: </span>
        {step.text}
      </span>
      {step.durationMs !== undefined ? (
        <span
          className={cn(
            "shrink-0 tabular-nums text-muted-foreground/70",
            isInline ? "text-2xs/4.5" : "text-3xs/4",
          )}
        >
          {formatDuration(step.durationMs, m)}
        </span>
      ) : null}
    </li>
  );
}

const INLINE_SCROLL_THRESHOLD = 8;

export function TaskChecklist({
  steps,
  explanation,
}: {
  readonly steps: ReadonlyArray<OrchestrationV2PlanStep>;
  readonly explanation?: string | undefined;
}) {
  const list = (
    <ul className="flex flex-col gap-0.5 p-1.5">
      {explanation?.trim() ? (
        <li className="px-2 pt-0.5 pb-1 text-2xs leading-relaxed text-muted-foreground">
          {explanation.trim()}
        </li>
      ) : null}
      {steps.map((step) => (
        <TaskChecklistRow key={step.id} step={step} variant="inline" />
      ))}
    </ul>
  );

  return (
    <div
      data-task-checklist=""
      className="rounded-lg border border-border/60 bg-muted/20 select-text"
    >
      {steps.length > INLINE_SCROLL_THRESHOLD ? (
        <ScrollArea scrollFade className="max-h-72" focusRing={false}>
          {list}
        </ScrollArea>
      ) : (
        list
      )}
    </div>
  );
}
