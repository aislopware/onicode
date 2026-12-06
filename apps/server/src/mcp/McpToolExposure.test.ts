import { assert, describe, expect, it } from "@effect/vitest";
import {
  ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS,
  oniAcpPromptWithInstructions,
} from "@onicode/provider-core/server/orchestrationInstructions";
import { CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS } from "@onicode/provider-core/server/runtimeInstructions";

import { CODE_MODE_COVERED_TOOLS, CODE_MODE_OP_CATALOGUE } from "../codeMode/codeModeCatalogue.ts";
import * as Effect from "effect/Effect";

import { isOpWithheld, isWithheld, isWithheldForCodeMode, make } from "./McpToolExposure.ts";

const CODE_MODE = new Set(["orchestration", "code-mode"]);

describe("code mode withholding", () => {
  it.each([
    ["oni_thread_organize", true],
    ["pull_request_create", true],
    // Direct-only: its op cannot run inside a script.
    ["send_to_user", false],
    // Covered by device.* ops since 3.3.
    ["device_list", true],
    ["device_open", true],
    ["device_screenshot", true],
    ["device_close", true],
    // Covered by oni.preview.* ops since 3.2.
    ["preview_open", true],
    ["preview_recording_stop", true],
    ["run_code", false],
  ])("%s withheld from a code-mode thread: %s", (tool, withheld) => {
    expect(isWithheldForCodeMode(CODE_MODE, tool)).toBe(withheld);
    expect(isWithheldForCodeMode(new Set(["orchestration"]), tool)).toBe(false);
  });

  it("lists run_code to a tier-2 client that defers Onicode's tools", () => {
    const exposure = make(
      () => [],
      () => Effect.void,
    );
    for (const mode of ["deferred", "deferred-proxy"] as const) {
      expect(exposure.isListed("session-1", "run_code", mode), mode).toBe(true);
      expect(exposure.isListed("session-1", "tool_search", mode), mode).toBe(true);
    }
  });

  it("never withholds an op for being covered; only the thread's own rules do", () => {
    expect(
      isOpWithheld(CODE_MODE, {
        op: "oni.threads.organize",
        server: "onicode",
        tool: "oni_thread_organize",
      }),
    ).toBe(false);
    expect(
      isOpWithheld(new Set(["code-mode", "preview", "preview-driver"]), {
        op: "oni.preview.snapshot",
        server: "onicode",
        tool: "preview_snapshot",
      }),
    ).toBe(true);
  });

  it("leaves code-mode instructions naming only ops and the tools a code-mode thread lists", () => {
    // Covered, not only withheld: a group still listed beside its ops is named by its ops.
    const directOnly = new Set(
      CODE_MODE_OP_CATALOGUE.filter((op) => op.directOnly).map((op) => op.tool),
    );
    // Built-in ops have no direct tool; their `tool` is the op's own dotted name.
    const covered = [...CODE_MODE_COVERED_TOOLS].filter(
      (tool) => !tool.includes(".") && !directOnly.has(tool),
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
        covered.filter((tool) => new RegExp(`\\b${tool}\\b`).test(text)),
        name,
      ).toEqual(name === "pullRequestLinking" ? [] : ["task_status"]);
      for (const [, prefix] of text.matchAll(/\b([a-z]+_)\*/g)) {
        expect(
          covered.some((tool) => tool.startsWith(prefix!)),
          `${name}: ${prefix}*`,
        ).toBe(false);
      }
      for (const [named] of text.matchAll(/\b(?:oni|browser)\.[\w.]*[\w*]/g)) {
        const known = named.endsWith(".*")
          ? named === "oni.*" || ops.some((op) => op.startsWith(named.slice(0, -1)))
          : ops.includes(named);
        expect(known, `${name}: ${named}`).toBe(true);
      }
    }
  });
});

describe("isOpWithheld", () => {
  it("withholds UI ops without their capability and the driven page ops under preview-driver", () => {
    const table: ReadonlyArray<
      readonly [capabilities: ReadonlyArray<string>, server: string, op: string, withheld: boolean]
    > = [
      [["code-mode"], "browser", "browser.locator.click", true],
      [["code-mode", "browser-use"], "browser", "browser.locator.click", false],
      [["code-mode", "browser-use"], "browser", "browser.obu.see", false],
      [["code-mode"], "onicode", "device.launch", true],
      [["code-mode", "device"], "onicode", "device.launch", false],
      [["code-mode", "device"], "onicode", "device.locator.click", false],
      ...["computer.locator.click", "computer.expect.toBeVisible", "computer.app.launch"].flatMap(
        (op) =>
          [
            [["code-mode"], "computer", op, true],
            [["code-mode", "computer"], "computer", op, false],
          ] as const,
      ),
      [["code-mode"], "computer", "computer.tools.click", true],
      [["code-mode", "computer"], "computer", "computer.tools.click", false],
      [["preview-driver", "browser-use"], "onicode", "preview_act", true],
      [["preview-driver"], "onicode", "preview_screenshot", false],
      [[], "onicode", "preview_act", false],
    ];
    for (const [capabilities, server, op, withheld] of table) {
      assert.strictEqual(
        isOpWithheld(new Set(capabilities), { op, server, tool: op }),
        withheld,
        `${server} ${op} with ${capabilities.join(",")}`,
      );
    }
  });

  it("keeps a device op whose direct tool code mode withholds", () => {
    const capabilities = new Set(["code-mode", "device"]);
    const open = CODE_MODE_OP_CATALOGUE.find((op) => op.op === "device.open");
    assert.strictEqual(open?.tool, "device_open");
    assert.isTrue(isWithheld(capabilities, "device_open"));
    assert.isFalse(isOpWithheld(capabilities, open!));
  });
});

describe("code mode op catalogue", () => {
  it("covers every direct device tool by a device.* op, with no oni.device.* left", () => {
    for (const tool of ["device_list", "device_open", "device_screenshot", "device_close"]) {
      assert.isTrue(
        CODE_MODE_OP_CATALOGUE.some((op) => op.op.startsWith("device.") && op.tool === tool),
        tool,
      );
      assert.isTrue(CODE_MODE_COVERED_TOOLS.has(tool), tool);
    }
    assert.isFalse(CODE_MODE_OP_CATALOGUE.some((op) => op.op.startsWith("oni.device.")));
  });

  it("names desktop ops by their computer root, never desktop. (canon 37)", () => {
    assert.isFalse(CODE_MODE_OP_CATALOGUE.some((op) => op.op.startsWith("desktop.")));
    assert.isTrue(CODE_MODE_OP_CATALOGUE.some((op) => op.op === "computer.locator.click"));
  });
});
