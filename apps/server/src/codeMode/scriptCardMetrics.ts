import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";

type ScriptCardOutcome = "approved" | "approved_session" | "declined" | "expired" | "cancelled";

/** Counts a script approval card as shown; returns when, for {@link scriptCardAnswered}. */
export const scriptCardAsked = (provider: FeatureMetrics.ProviderKind) =>
  FeatureMetrics.count(FeatureMetrics.codeModeApprovals, {
    provider,
    kind: "script",
    outcome: "asked",
  }).pipe(Effect.andThen(Clock.currentTimeMillis));

export const scriptCardAnswered = Effect.fnUntraced(function* (
  provider: FeatureMetrics.ProviderKind,
  askedAt: number,
  outcome: ScriptCardOutcome,
) {
  const attributes = { provider, kind: "script", outcome } as const;
  yield* FeatureMetrics.count(FeatureMetrics.codeModeApprovals, attributes);
  yield* FeatureMetrics.sample(
    FeatureMetrics.codeModeApprovalWait,
    (yield* Clock.currentTimeMillis) - askedAt,
    attributes,
  );
});
