import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/effect-service-conventions");
const wsHarness = createOxlintRuleHarness("onicode/effect-service-conventions", {
  filename: "apps/server/src/ws.ts",
});

describe("onicode/effect-service-conventions", () => {
  harness.valid(
    "allows namespace layer imports, inferred service shapes, Layer.succeed, direct Schema.is, type-only layer aliases, shadowed make, callback Schema.is, and withSpan outside ws.ts",
    `
      import * as Foo from "./Foo.ts";
      import type { layer as FooLayerType } from "./Foo.ts";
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
      export type T = typeof FooLayerType;

      const pureTop = Effect.succeed({ ok: true });
      export function buildWithShadowed(pureTop: Effect.Effect<{ ok: boolean }>) {
        return Layer.effect(MyService, pureTop);
      }

      export const filtered = (items: ReadonlyArray<unknown>) =>
        items.filter((value) => Schema.is(Schema.String)(value));

      export const traced = Effect.void.pipe(Effect.withSpan("service.op"));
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
    "rejects Layer.effect with top-level Effect.succeed variable",
    `
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";
      const make = Effect.succeed({ ok: true });
      export const layer = Layer.effect(Tag, make);
    `,
  );

  harness.invalid(
    "rejects inline Layer.effect(Tag, Effect.succeed(...))",
    `
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";
      export const layer = Layer.effect(Tag, Effect.succeed({ ok: true }));
    `,
  );

  harness.invalid(
    "rejects expression-body arrow wrapper around Schema.is",
    `
      import * as Schema from "effect/Schema";
      export const isString = (value: unknown) => Schema.is(Schema.String)(value);
    `,
  );

  harness.invalid(
    "rejects block-body arrow wrapper around Schema.is",
    `
      import * as Schema from "effect/Schema";
      export const isString = (value: unknown) => {
        return Schema.is(Schema.String)(value);
      };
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
