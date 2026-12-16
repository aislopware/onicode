import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as FeatureFlags from "./FeatureFlags.ts";

it.effect("resolves ONICODE_FEATURE_FLAGS lists", () =>
  Effect.gen(function* () {
    const cases: ReadonlyArray<
      readonly [string | undefined, Partial<FeatureFlags.FeatureFlagValues>]
    > = [
      [undefined, {}],
      [" typo_flag ", {}],
      ["github_app_client_id=Iv23=x", { githubAppClientId: Option.some("Iv23=x") }],
      [" typo_flag , github_app_client_id=Iv23=x ", { githubAppClientId: Option.some("Iv23=x") }],
    ];
    for (const [list, expected] of cases) {
      assert.deepStrictEqual(yield* FeatureFlags.resolve(list), {
        githubAppClientId: Option.none(),
        ...expected,
      });
    }
  }),
);
