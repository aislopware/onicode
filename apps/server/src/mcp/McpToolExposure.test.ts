import { assert, describe, expect, it } from "@effect/vitest";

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

describe("isOpWithheld", () => {
  it("withholds browser ops without browser-use and the driven page ops under preview-driver", () => {
    const table: ReadonlyArray<
      readonly [
        capabilities: ReadonlyArray<string>,
        server: string,
        tool: string,
        withheld: boolean,
      ]
    > = [
      [["code-mode"], "browser", "browser.locator.click", true],
      [["code-mode", "browser-use"], "browser", "browser.locator.click", false],
      [["code-mode", "browser-use"], "browser", "browser.obu.see", false],
      [["preview-driver", "browser-use"], "onicode", "preview_act", true],
      [["preview-driver"], "onicode", "preview_screenshot", false],
      [[], "onicode", "preview_act", false],
    ];
    for (const [capabilities, server, tool, withheld] of table) {
      assert.strictEqual(
        isOpWithheld(new Set(capabilities), { server, tool }),
        withheld,
        `${server} ${tool} with ${capabilities.join(",")}`,
      );
    }
  });
});
