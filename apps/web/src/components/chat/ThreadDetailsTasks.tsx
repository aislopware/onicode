import { ChevronDownIcon } from "~/icons";
import { useGT } from "gt-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import {
  resolveTaskStepDisplayState,
  type TaskListPlan,
} from "@onicode/client-runtime/state/task-list";
import { Button } from "../ui/button";
import { TaskChecklistRow } from "./TaskChecklist";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

/** The agent's latest task list; collapsed, or in a short card, it keeps only the current step. */
export function ThreadDetailsTasks({
  plan,
  compact,
}: {
  readonly plan: TaskListPlan;
  readonly compact: boolean;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const done = plan.steps.filter((step) => step.status === "completed").length;
  const hasFailure = plan.steps.some((step) => resolveTaskStepDisplayState(step) === "failed");
  const current =
    plan.steps.find((step) => step.status === "running") ??
    plan.steps.find((step) => step.status === "pending");
  // Expanded rows are marked except this one, so the card's density counts the collapsed row,
  // which for a finished list is "All done" at the same height.
  const shownCollapsed = current ?? plan.steps.at(-1);
  const count = (
    <span
      className={cn(
        "text-2xs font-medium tabular-nums",
        hasFailure
          ? "text-destructive"
          : done === plan.steps.length
            ? "text-success-foreground"
            : "text-muted-foreground",
      )}
    >
      {done}/{plan.steps.length}
    </span>
  );

  if (compact) {
    return (
      <ThreadDetailsSection
        headingId="thread-details-tasks-heading"
        title={gt`Tasks`}
        showHeading={false}
        data-thread-details-compact-rows
      >
        <div className="flex h-6 min-w-0 items-center gap-2 px-2.5 text-xs">
          <span className="shrink-0 text-muted-foreground">{gt`Tasks`}</span>
          <span className="min-w-0 flex-1 truncate text-foreground/80">
            {current?.text ?? gt`All done`}
          </span>
          {count}
        </div>
      </ThreadDetailsSection>
    );
  }

  return (
    <ThreadDetailsSection
      headingId="thread-details-tasks-heading"
      title={gt`Tasks`}
      actions={
        <Button
          variant="ghost-muted"
          size="micro"
          aria-expanded={expanded}
          aria-label={
            expanded
              ? gt`Collapse tasks, ${{ done }} of ${{ total: plan.steps.length }} completed`
              : gt`Expand tasks, ${{ done }} of ${{ total: plan.steps.length }} completed`
          }
          onClick={() => setExpanded((value) => !value)}
        >
          {count}
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3 shrink-0 transition-transform", !expanded && "-rotate-90")}
          />
        </Button>
      }
    >
      <ul className="flex flex-col text-xs">
        {!expanded && !current ? (
          <li className="px-2.5 py-1 text-muted-foreground/60">{gt`All done`}</li>
        ) : null}
        {(expanded ? plan.steps : current ? [current] : []).map((step) => (
          <TaskChecklistRow
            key={step.id}
            step={step}
            variant="details"
            dataTaskListItem={(expanded && step !== shownCollapsed) || undefined}
          />
        ))}
      </ul>
    </ThreadDetailsSection>
  );
}
