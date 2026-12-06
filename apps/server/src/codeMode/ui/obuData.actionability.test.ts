import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { NIGHTLY_OBU_BIN_ENV, runActionabilityScenarios } from "./obuDataActionabilityTestkit.ts";

const obuBin = process.env[NIGHTLY_OBU_BIN_ENV] ?? "";

// Nightly only (spec-ui §5): nightly-quality.yml downloads the pinned obu and sets the variable.
describe.runIf(obuBin !== "")("obu data actionability against a real obu", () => {
  it.live("ends each of r5's 19 scenarios in its expected outcome class", () =>
    Effect.gen(function* () {
      const outcomes = yield* runActionabilityScenarios(obuBin);
      expect(outcomes).toHaveLength(19);
      expect(outcomes.map(({ name, outcome }) => ({ name, outcome }))).toEqual(
        outcomes.map(({ name, expected }) => ({ name, outcome: expected })),
      );
    }).pipe(Effect.scoped),
  );
});
