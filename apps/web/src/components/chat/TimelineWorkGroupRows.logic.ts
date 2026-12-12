import { toServerClock } from "@onicode/client-runtime/clock";
import { liveThoughtLine, liveThoughtSteps } from "@onicode/client-runtime/work-log/presentation";
import type { EnvironmentId } from "@onicode/contracts";
import { formatDuration } from "@onicode/shared/orchestrationTimingCopy";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-react";
import { m, type MessageResolver } from "~/i18n/messages";
import { workEntryDisplayIndicatesToolFailure } from "../../session-logic";
import { liveWorkEntryLabel } from "./MessagesTimeline.logic";
import type { TimelineWorkEntry } from "./timelineRowContext";
import { sliceThoughtTailSource } from "./TimelineWorkEntryRow.logic";

export function formatWorkingTimerNow(startIso: string, environmentId: EnvironmentId): string {
  const startedAtMs = Date.parse(startIso);
  if (!Number.isFinite(startedAtMs)) {
    return m(msg`${{ seconds: 0 }}s`);
  }

  const elapsedSeconds = Math.max(
    0,
    Math.floor((toServerClock(environmentId, Date.now()) - startedAtMs) / 1000),
  );
  if (elapsedSeconds < 60) {
    return m(msg`${{ seconds: elapsedSeconds }}s`);
  }

  return formatDuration(elapsedSeconds * 1_000, m);
}

export interface LiveRecentStep {
  readonly key: string;
  readonly kind: "thought" | "tool";
  readonly text: string;
  readonly active: boolean;
  readonly failed: boolean;
}

export interface LiveRecentStepsWindow {
  readonly steps: ReadonlyArray<LiveRecentStep>;
  readonly hiddenCount: number;
}

const DEFAULT_MAX_LIVE_STEPS = 3;
// Keeps global beat indices & hidden counts exact across full Antigravity traces while
// still bounding work on pathologically huge reasoning logs.
const MAX_LIVE_THOUGHT_SCAN_CHARS = 128_000;

/**
 * Builds the rolling window of the most recent live progress steps (prior tools +
 * thought beats from streaming reasoning) so long-thinking models (like Antigravity / Neon)
 * stay visibly alive with stable monotonic step keys for FLIP glide-up motion.
 */
export function deriveLiveRecentSteps(input: {
  readonly groupedEntries: ReadonlyArray<TimelineWorkEntry>;
  readonly activeEntry: TimelineWorkEntry;
  readonly active: boolean;
  readonly workspaceRoot: string | undefined;
  readonly resolve: MessageResolver;
  readonly windowsHost: boolean | undefined;
  readonly maxVisible?: number;
}): LiveRecentStepsWindow {
  const maxVisible = Math.max(1, input.maxVisible ?? DEFAULT_MAX_LIVE_STEPS);
  const items: LiveRecentStep[] = [];
  let hiddenFromThoughtTail = 0;

  for (let index = 0; index < input.groupedEntries.length; index += 1) {
    const entry = input.groupedEntries[index]!;
    const isCurrentEntry = entry === input.activeEntry || entry.id === input.activeEntry.id;

    if (entry.itemType === "reasoning") {
      const raw = entry.detail ?? "";
      if (!raw.trim()) continue;
      if (isCurrentEntry) {
        const source = raw.length > MAX_LIVE_THOUGHT_SCAN_CHARS ? sliceThoughtTailSource(raw) : raw;
        const extracted = liveThoughtSteps(source, maxVisible);
        hiddenFromThoughtTail += extracted.hiddenCount;
        for (let stepIdx = 0; stepIdx < extracted.steps.length; stepIdx += 1) {
          const text = extracted.steps[stepIdx]!;
          const isLastBeat = stepIdx === extracted.steps.length - 1;
          const globalIndex = extracted.startIndex + stepIdx;
          items.push({
            key: `${entry.id}:thought:${globalIndex}`,
            kind: "thought",
            text,
            active: isLastBeat && input.active,
            failed: false,
          });
        }
      } else {
        // Earlier settled reasoning entries may have been preview-compacted on the wire;
        // surface only their opening beat so we never split a mid-word ellipsis tail.
        const summary = liveThoughtLine(raw);
        if (summary) {
          items.push({
            key: `${entry.id}:thought-summary`,
            kind: "thought",
            text: summary,
            active: false,
            failed: false,
          });
        }
      }
      continue;
    }

    // Active tool entries already appear as the header row; avoid duplicating them below.
    if (isCurrentEntry) continue;

    const failed = workEntryDisplayIndicatesToolFailure(entry);
    const label = liveWorkEntryLabel(
      entry,
      input.workspaceRoot,
      false,
      input.resolve,
      input.windowsHost,
    );
    if (!label.trim()) continue;
    items.push({
      key: entry.id,
      kind: "tool",
      text: label,
      active: false,
      failed,
    });
  }

  const visible = items.slice(-maxVisible);
  const hiddenCount = hiddenFromThoughtTail + Math.max(0, items.length - visible.length);
  return { steps: visible, hiddenCount };
}

function itemDurationMs(entry: TimelineWorkEntry): number | null {
  const item = entry.projectedItem?.item ?? entry.structuredPayload;
  if (!item || !item.startedAt || !item.completedAt) return null;
  const startMs = DateTime.toEpochMillis(item.startedAt);
  const endMs = DateTime.toEpochMillis(item.completedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  return endMs - startMs;
}

/** Total thinking duration in ms across reasoning entries, or null when under 1s / unknown. */
export function computeReasoningDurationMs(
  entries: ReadonlyArray<TimelineWorkEntry>,
): number | null {
  let total = 0;
  let found = false;
  for (const entry of entries) {
    if (entry.itemType !== "reasoning") continue;
    const ms = itemDurationMs(entry);
    if (ms !== null) {
      total += ms;
      found = true;
    }
  }
  return found && total >= 1_000 ? total : null;
}

export function formatThoughtDurationLabel(
  durationMs: number,
  resolve: MessageResolver = m,
): string {
  const duration = formatDuration(durationMs, resolve);
  return resolve(msg`Thought for ${{ duration }}`);
}
