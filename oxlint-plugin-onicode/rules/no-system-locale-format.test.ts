import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("onicode/no-system-locale-format");

describe("onicode/no-system-locale-format", () => {
  rule.valid(
    "allows formatting with a locale",
    `
      declare const locale: string | undefined;
      export const count = (1234).toLocaleString(locale);
      export const day = new Date().toLocaleDateString(locale, { month: "short" });
      export const time = new Date().toLocaleTimeString("en-US", { hour: "numeric" });
      export const number = new Intl.NumberFormat(locale).format(1234);
      export const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
      export const relative = new Intl.RelativeTimeFormat([locale ?? "en"]);
      export const list = new Intl.ListFormat(locale);
      export const plural = new Intl.PluralRules(locale);
    `,
  );

  rule.valid(
    "allows reading the system zone and locale",
    `
      export const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
      export const tag = Intl.DateTimeFormat().resolvedOptions().locale;
    `,
  );

  rule.valid(
    "allows Intl APIs that format nothing",
    `
      export const collator = new Intl.Collator(undefined, { numeric: true });
      export const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    `,
  );

  rule.invalid(
    "reports toLocaleString without a locale",
    `export const n = (1234).toLocaleString();`,
  );

  rule.invalid(
    "reports toLocaleDateString with an undefined locale",
    `export const d = new Date().toLocaleDateString(undefined, { month: "short" });`,
  );

  rule.invalid(
    "reports toLocaleTimeString with an empty locale list",
    `export const t = new Date().toLocaleTimeString([], { hour: "numeric" });`,
  );

  rule.invalid(
    "reports a NumberFormat without a locale",
    `export const f = new Intl.NumberFormat();`,
  );

  rule.invalid(
    "reports a DateTimeFormat with an undefined locale",
    `export const f = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });`,
  );

  rule.invalid(
    "reports a RelativeTimeFormat with an empty locale list",
    `export const f = new Intl.RelativeTimeFormat([]);`,
  );

  rule.invalid("reports a ListFormat without a locale", `export const f = new Intl.ListFormat();`);

  rule.invalid(
    "reports a PluralRules with an undefined locale",
    `export const f = new Intl.PluralRules(undefined);`,
  );

  rule.invalid(
    "reports a formatter called without new",
    `export const n = Intl.NumberFormat().format(1234);`,
  );
});
