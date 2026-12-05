import { describe, expect, it } from "@effect/vitest";
import {
  ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS,
  oniAcpPromptWithInstructions,
} from "@onicode/provider-core/server/orchestrationInstructions";
import { CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS } from "@onicode/provider-core/server/runtimeInstructions";

import { CODE_MODE_COVERED_TOOLS, CODE_MODE_OP_CATALOGUE } from "../codeMode/codeModeCatalogue.ts";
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

  it("leaves code-mode instructions naming only ops and the tools a code-mode thread lists", () => {
    const withheld = [...CODE_MODE_COVERED_TOOLS].filter((tool) =>
      isWithheldForCodeMode(CODE_MODE, tool),
    );
    const ops = CODE_MODE_OP_CATALOGUE.map((op) => op.op);
    const texts = {
      orchestration: ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS,
      pullRequestLinking: CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS,
      acpPrompt: oniAcpPromptWithInstructions({
        prompt: "Delegate a review.",
        state: {
          interactionMode: "default",
          hasOniMcp: true,
          hasDeviceTools: true,
          codeMode: true,
        },
      }),
    };
    for (const [name, text] of Object.entries(texts)) {
      // Only the rule that maps a direct name met elsewhere to its op names one.
      expect(
        withheld.filter((tool) => new RegExp(`\\b${tool}\\b`).test(text)),
        name,
      ).toEqual(name === "pullRequestLinking" ? [] : ["task_status"]);
      for (const [named] of text.matchAll(/\boni\.[\w.]*[\w*]/g)) {
        const known = named.endsWith(".*")
          ? named === "oni.*" || ops.some((op) => op.startsWith(named.slice(0, -1)))
          : ops.includes(named);
        expect(known, `${name}: ${named}`).toBe(true);
      }
    }
  });
});
