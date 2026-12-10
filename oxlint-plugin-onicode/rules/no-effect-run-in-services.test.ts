import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/no-effect-run-in-services");

describe("onicode/no-effect-run-in-services", () => {
  harness.valid(
    "allows returning Effects, Effect.forkDetach, and context-preserving runForkWith",
    `
      import * as Effect from "effect/Effect";
      export const run = () => Effect.forkDetach(Effect.void);
      export const scoped = Effect.runForkWith(services);
    `,
  );

  harness.invalid(
    "rejects direct Effect.runPromise",
    `
      import * as Effect from "effect/Effect";
      export const run = () => Effect.runPromise(Effect.void);
    `,
  );

  harness.invalid(
    "rejects piped Effect.runPromise",
    `
      import * as Effect from "effect/Effect";
      export const run = () => Effect.void.pipe(Effect.runPromise);
    `,
  );

  harness.invalid(
    "rejects Effect.runSyncExit and Effect.runCallback",
    `
      import * as Effect from "effect/Effect";
      export const a = () => Effect.runSyncExit(Effect.void);
      export const b = () => Effect.runCallback(Effect.void);
    `,
  );

  harness.invalid(
    "rejects ManagedRuntime.make",
    `
      import * as ManagedRuntime from "effect/ManagedRuntime";
      export const rt = ManagedRuntime.make(layer);
    `,
  );
});
