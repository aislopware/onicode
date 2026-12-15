import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import { describe } from "@effect/vitest";

import { FxOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/FxAdapterV2.testkit.ts";
import { itRunsReplayFixtures, runReplayFixture } from "../testkit/ProviderReplayFixtures.ts";

describe("fx replay fixtures", () => {
  // Recorded on fx 0.0.13 in Supervised (`ask`) when Full access fell back to Supervised.
  // Pin the recorded runtime mode so historical fx 0.0.13 transcripts continue replaying verbatim.
  itRunsReplayFixtures("fx", (input) =>
    runReplayFixture({
      ...input,
      buildInput: () => {
        const fixtureInput = input.buildInput();
        return {
          ...fixtureInput,
          runtimeMode: fixtureInput.runtimeMode ?? "approval-required",
        };
      },
      harness: FxOrchestratorReplayHarness,
    }).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
  );
});
