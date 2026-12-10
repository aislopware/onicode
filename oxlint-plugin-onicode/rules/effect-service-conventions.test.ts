import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/effect-service-conventions");
const wsHarness = createOxlintRuleHarness("onicode/effect-service-conventions", {
  filename: "apps/server/src/ws.ts",
});

describe("onicode/effect-service-conventions", () => {
  harness.valid(
    "allows namespace layer imports, inferred service shapes, Layer.succeed, and direct Schema.is",
    `
      import * as Foo from "./Foo.ts";
      import * as Context from "effect/Context";
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";
      import * as Schema from "effect/Schema";

      const make = Effect.gen(function* () {
        return { run: () => Effect.void };
      });
      export class MyService extends Context.Service<MyService, Effect.Success<typeof make>>()("MyService") {}
      export const layer = Layer.effect(MyService, make);
      export const pureLayer = Layer.succeed(MyService, { run: () => Effect.void });
      export const isStr = Schema.is(Schema.String);
      export const dep = Foo.layer;
    `,
  );

  harness.invalid(
    "rejects import { layer as ... }",
    `
      import { layer as fooLayer } from "./Foo.ts";
      export const x = fooLayer;
    `,
  );

  harness.invalid(
    "rejects Layer.effect with Effect.succeed",
    `
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";
      const make = Effect.succeed({ ok: true });
      export const layer = Layer.effect(Tag, make);
    `,
  );

  harness.invalid(
    "rejects arrow wrapper around Schema.is",
    `
      import * as Schema from "effect/Schema";
      export const isString = (value: unknown) => Schema.is(Schema.String)(value);
    `,
  );

  wsHarness.invalid(
    "rejects Effect.withSpan in ws.ts",
    `
      import * as Effect from "effect/Effect";
      export const handler = Effect.void.pipe(Effect.withSpan("ws.foo"));
    `,
  );
});
