import { describe, expect, it } from "@effect/vitest";

import { isOpWithheld, isWithheldForCodeMode } from "./McpToolExposure.ts";

const CODE_MODE = new Set(["orchestration", "code-mode"]);

describe("code mode withholding", () => {
  it.each([
    ["oni_thread_organize", true],
    ["pull_request_create", true],
    // Direct-only: its op cannot run inside a script.
    ["send_to_user", false],
    // Uncovered groups until their surface ops ship.
    ["preview_open", false],
    ["device_open", false],
    ["run_code", false],
  ])("%s withheld from a code-mode thread: %s", (tool, withheld) => {
    expect(isWithheldForCodeMode(CODE_MODE, tool)).toBe(withheld);
    expect(isWithheldForCodeMode(new Set(["orchestration"]), tool)).toBe(false);
  });

  it("never withholds an op for being covered; only the thread's own rules do", () => {
    expect(isOpWithheld(CODE_MODE, { server: "onicode", tool: "oni_thread_organize" })).toBe(false);
    expect(
      isOpWithheld(new Set(["code-mode", "preview", "preview-driver"]), {
        server: "onicode",
        tool: "preview_snapshot",
      }),
    ).toBe(true);
  });
});
