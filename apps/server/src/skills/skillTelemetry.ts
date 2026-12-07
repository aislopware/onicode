import type { SkillSource } from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";

type SkillAttributes = FeatureMetrics.FeatureAttributes<
  typeof FeatureMetrics.skillActions.attributes
>;
type SkillAction = NonNullable<SkillAttributes["action"]>;
type SkillSourceKind = NonNullable<SkillAttributes["sourceKind"]>;
type SkillActor = NonNullable<SkillAttributes["actor"]>;

export const skillSourceKind = (source: SkillSource): SkillSourceKind => {
  switch (source._tag) {
    case "imported":
      return "imported";
    case "native":
      return "native";
    case "plugin":
      return "plugin";
    default:
      return "user";
  }
};

const failureReason = (cause: Cause.Cause<unknown>) => {
  for (const reason of cause.reasons) {
    if (
      reason._tag === "Fail" &&
      typeof reason.error === "object" &&
      reason.error !== null &&
      "_tag" in reason.error &&
      reason.error._tag === "SkillsError" &&
      "reason" in reason.error
    ) {
      return reason.error.reason as SkillAttributes["reason"];
    }
  }
  return undefined;
};

/**
 * Counts a skill operation by how it ended. A failure Onicode caused (the disk, a defect) is also
 * logged as an error; a refused or unreachable source is only counted.
 */
export const recordSkillAction =
  <A>(
    action: SkillAction,
    sourceKind?: SkillSourceKind | ((value: A) => SkillSourceKind | undefined),
    actor?: SkillActor,
  ) =>
  <E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.onExit(effect, (exit) => {
      if (Exit.isSuccess(exit)) {
        return FeatureMetrics.count(FeatureMetrics.skillActions, {
          action,
          outcome: "ok",
          actor,
          sourceKind: typeof sourceKind === "function" ? sourceKind(exit.value) : sourceKind,
        });
      }
      if (Cause.hasInterruptsOnly(exit.cause)) return Effect.void;
      const errorTag = FeatureMetrics.causeTagOf(exit.cause);
      const reason = failureReason(exit.cause);
      return Effect.all([
        FeatureMetrics.count(FeatureMetrics.skillActions, {
          action,
          outcome: "failed",
          actor,
          sourceKind: typeof sourceKind === "function" ? undefined : sourceKind,
          errorTag,
          reason,
        }),
        reason === undefined || reason === "io"
          ? Effect.logError(`${errorTag}: skills ${action} failed`, { cause: exit.cause })
          : Effect.void,
      ]);
    });

/** About what a provider lists for these skills each turn: name, description and separators. */
export const skillCatalogBytes = (
  skills: ReadonlyArray<{ readonly name: string; readonly description?: string | undefined }>,
): number =>
  skills.reduce(
    (total, skill) =>
      total +
      FeatureMetrics.utf8Bytes(skill.name) +
      FeatureMetrics.utf8Bytes(skill.description ?? "") +
      4,
    0,
  );
