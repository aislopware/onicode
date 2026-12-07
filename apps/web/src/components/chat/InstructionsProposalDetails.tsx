import type { InstructionsProposalCard } from "@onicode/contracts";
import { T } from "gt-react";

import { cn } from "~/lib/utils";
import { DiffStatLabel } from "./DiffStatLabel";

const patchLineClassName = (line: string) =>
  line.startsWith("@@")
    ? "text-muted-foreground"
    : line.startsWith("+")
      ? "text-diff-addition-foreground"
      : line.startsWith("-")
        ? "text-diff-deletion-foreground"
        : "text-foreground";

/** An agent's proposed instructions as a diff, under its question. */
export function InstructionsProposalDetails({ card }: { card: InstructionsProposalCard }) {
  const lines = (card.patch.endsWith("\n") ? card.patch.slice(0, -1) : card.patch).split("\n");
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-approval-detail="instructions">
      {card.reason ? (
        <p className="text-muted-foreground select-text wrap-anywhere">{card.reason}</p>
      ) : null}
      <DiffStatLabel
        additions={card.addedLines}
        deletions={card.removedLines}
        layout="inline"
        className="self-start"
      />
      <pre className="max-h-80 max-w-full overflow-y-auto rounded-md bg-muted/50 px-2 py-1.5 font-mono text-xs whitespace-pre-wrap select-text wrap-anywhere">
        <code>
          {lines.map((line, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- a patch's lines never reorder and may repeat
            <span key={index} className={cn("block", patchLineClassName(line))}>
              {line === "" ? " " : line}
            </span>
          ))}
        </code>
      </pre>
      {card.patchTruncated ? (
        <p className="text-muted-foreground">
          <T>The change is too long to show in full. Approving saves all of it.</T>
        </p>
      ) : null}
    </div>
  );
}
