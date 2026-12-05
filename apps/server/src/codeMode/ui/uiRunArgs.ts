import type { ExpectPredicate, WaitOptions } from "@onicode/locator-engine/engine";

import { type TextMatchInput, toTextMatch } from "./browserSurface.ts";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The engine wait of a locator op: the `timeout` of its options argument, wherever it sits. */
export const timeoutOf = (args: ReadonlyArray<unknown>): WaitOptions => {
  for (const arg of args)
    if (isRecord(arg) && typeof arg["timeout"] === "number") return { timeoutMs: arg["timeout"] };
  return {};
};

/** An `expect` op's matcher and arguments as the engine's predicate. */
export const predicateOf = (matcher: ExpectPredicate["kind"], args: ReadonlyArray<unknown>) => {
  const [first] = args;
  switch (matcher) {
    case "toBeChecked": {
      const checked = isRecord(first) ? first["checked"] : undefined;
      return typeof checked === "boolean"
        ? ({ kind: matcher, checked } satisfies ExpectPredicate)
        : ({ kind: matcher } satisfies ExpectPredicate);
    }
    case "toHaveText":
    case "toContainText":
    case "toHaveValue":
      return { kind: matcher, m: toTextMatch(first as TextMatchInput) } satisfies ExpectPredicate;
    case "toHaveCount":
      return { kind: matcher, n: first as number } satisfies ExpectPredicate;
    default:
      return { kind: matcher } satisfies ExpectPredicate;
  }
};
