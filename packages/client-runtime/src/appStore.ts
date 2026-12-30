/* oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- plain callbacks both mobile clients run outside an Effect runtime */
import * as Schema from "effect/Schema";

// When the mobile clients ask for a rating. Store releases are offered by the mobile app's own check.

const DAY_MS = 24 * 60 * 60 * 1000;

export const ReviewPromptHistory = Schema.Struct({
  startedAt: Schema.Number,
  /** Ids of finished runs read on this device, kept only until there are enough to ask. */
  finishedRunIds: Schema.Array(Schema.String),
  askedAt: Schema.NullOr(Schema.Number),
});
export type ReviewPromptHistory = typeof ReviewPromptHistory.Type;

const REVIEW_AFTER_DAYS = 7;
const REVIEW_AFTER_FINISHED_RUNS = 10;
const REVIEW_AGAIN_AFTER_DAYS = 120;
/** Lets the list settle after the thread closes. */
const REVIEW_DELAY_MS = 1_000;

function isReviewDue(history: ReviewPromptHistory, now: number): boolean {
  return (
    history.finishedRunIds.length >= REVIEW_AFTER_FINISHED_RUNS &&
    now - history.startedAt >= REVIEW_AFTER_DAYS * DAY_MS &&
    (history.askedAt === null || now - history.askedAt >= REVIEW_AGAIN_AFTER_DAYS * DAY_MS)
  );
}

/**
 * Asks for a rating when the user returns to the thread list from a run that finished well. The
 * stores decide whether their sheet appears and do not say, so an ask counts either way.
 */
export function createReviewPrompt(options: {
  /** Undefined until the device's preferences load; null before the first counted run. */
  readonly load: () => ReviewPromptHistory | null | undefined;
  readonly save: (history: ReviewPromptHistory) => void;
  readonly requestReview: () => Promise<void>;
}) {
  let endedWell = false;
  return {
    /** The thread on screen; called again as its latest run changes. */
    threadShown: (latestRun: { readonly runId: string; readonly status: string } | null): void => {
      endedWell = latestRun?.status === "completed";
      const saved = options.load();
      if (latestRun?.status !== "completed" || saved === undefined) return;
      const history = saved ?? { startedAt: Date.now(), finishedRunIds: [], askedAt: null };
      const { finishedRunIds } = history;
      if (
        finishedRunIds.length >= REVIEW_AFTER_FINISHED_RUNS ||
        finishedRunIds.includes(latestRun.runId)
      ) {
        return;
      }
      options.save({ ...history, finishedRunIds: [...finishedRunIds, latestRun.runId] });
    },
    /** Returns a cancel for when the list is covered again before the ask. */
    threadListShown: (): (() => void) | undefined => {
      const history = options.load();
      if (!endedWell || !history) return;
      endedWell = false;
      if (!isReviewDue(history, Date.now())) return;
      const timer = setTimeout(() => {
        options.save({ ...history, askedAt: Date.now() });
        options.requestReview().catch(() => undefined);
      }, REVIEW_DELAY_MS);
      return () => clearTimeout(timer);
    },
  };
}
