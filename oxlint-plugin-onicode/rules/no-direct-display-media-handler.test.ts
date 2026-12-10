import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/no-direct-display-media-handler");

describe("onicode/no-direct-display-media-handler", () => {
  harness.valid(
    "allows claiming display media through displayMediaClaims",
    `
      claimDisplayMediaSource(session, sourceId);
    `,
  );

  harness.invalid(
    "rejects direct setDisplayMediaRequestHandler call",
    `
      session.setDisplayMediaRequestHandler((_req, cb) => cb({}));
    `,
  );

  harness.invalid(
    "rejects bracketed setDisplayMediaRequestHandler call",
    `
      session["setDisplayMediaRequestHandler"]((_req, cb) => cb({}));
    `,
  );
});
