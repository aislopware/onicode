import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/no-mobile-hour-cycle-with-date-style");

describe("onicode/no-mobile-hour-cycle-with-date-style", () => {
  harness.valid(
    "allows explicit fields with hourCycleOption",
    `
      new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", ...hourCycleOption(pref) });
    `,
  );

  harness.invalid(
    "rejects timeStyle with hourCycle",
    `
      new Intl.DateTimeFormat(locale, { timeStyle: "short", hourCycle: "h23" });
    `,
  );

  harness.invalid(
    "rejects dateStyle with spread hourCycleOption",
    `
      new Intl.DateTimeFormat(locale, { dateStyle: "medium", ...hourCycleOption(pref) });
    `,
  );

  harness.invalid(
    "rejects dateStyle with namespaced DateTime.hourCycleOption",
    `
      new Intl.DateTimeFormat(locale, { dateStyle: "medium", ...DateTime.hourCycleOption(pref) });
    `,
  );

  harness.invalid(
    "rejects timeStyle with conditional spread hourCycleOption",
    `
      new Intl.DateTimeFormat(locale, { timeStyle: "short", ...(cond ? hourCycleOption(pref) : {}) });
    `,
  );
});
