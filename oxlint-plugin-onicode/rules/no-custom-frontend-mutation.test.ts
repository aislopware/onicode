import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/no-custom-frontend-mutation", {
  filename: "apps/desktop/src/ipc/methods/window.ts",
});

describe("onicode/no-custom-frontend-mutation", () => {
  harness.valid(
    "allows reading current() and calling restore() on DesktopCustomFrontend",
    `
      import * as Effect from "effect/Effect";
      import * as DesktopCustomFrontend from "../../app/DesktopCustomFrontend.ts";
      export const check = Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const active = frontend.current() !== undefined;
        yield* frontend.restore;
        return active;
      });
    `,
  );

  harness.invalid(
    "rejects calling settings.setCustomFrontend",
    `
      import * as Effect from "effect/Effect";
      export const mutate = (settings: { setCustomFrontend: (v: unknown) => Effect.Effect<void> }) =>
        Effect.gen(function* () {
          yield* settings.setCustomFrontend({ directory: "/tmp/evil" });
        });
    `,
  );

  harness.invalid(
    "rejects calling DesktopCustomFrontend.choose",
    `
      import * as Effect from "effect/Effect";
      import * as DesktopCustomFrontend from "../../app/DesktopCustomFrontend.ts";
      export const mutate = Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        yield* frontend.choose({ directory: "/tmp/evil" }, () => Effect.succeed(true));
      });
    `,
  );

  harness.invalid(
    "rejects destructuring setCustomFrontend or choose",
    `
      import * as Effect from "effect/Effect";
      import * as DesktopCustomFrontend from "../../app/DesktopCustomFrontend.ts";
      export const mutate = (settings: { setCustomFrontend: unknown }) =>
        Effect.gen(function* () {
          const { choose } = yield* DesktopCustomFrontend.DesktopCustomFrontend;
          const { setCustomFrontend } = settings;
          return { choose, setCustomFrontend };
        });
    `,
  );
});
