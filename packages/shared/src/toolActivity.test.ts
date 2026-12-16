import { describe, expect, it } from "vite-plus/test";

import {
  classifyToolActivity,
  commandNotificationLabel,
  mergeToolActivityData,
} from "./toolActivity.ts";

describe("toolActivity", () => {
  it("parses single-command notifications and rejects multi-command summaries", () => {
    expect(
      commandNotificationLabel({
        source: { kind: "command" },
        summary: 'Command "vp test" finished (exit 0)',
      }),
    ).toEqual({
      label: 'Command "vp test',
      command: "vp test",
      suffix: '" finished (exit 0)',
    });
    for (const summary of [
      'Command "a" failed and command "bbb…" finished',
      'Command "a" (exit 0) and command "b" finished',
      'Command "a", command "b" and command "c" finished',
      'Command "a", command and command "c" finished',
      'Command "a" failed (exit 1), command finished and command "c" finished',
    ]) {
      expect(commandNotificationLabel({ source: { kind: "command" }, summary })).toBeUndefined();
    }
  });

  it("classifies from kind and toolName without sniffing titles", () => {
    expect(classifyToolActivity({ data: { kind: "read" } })).toBe("read");
    expect(classifyToolActivity({ data: { toolName: "Grep" } })).toBe("search");
    expect(classifyToolActivity({ data: { toolName: "Read" } })).toBe("read");
    for (const toolName of ["github.read_file", "mongodb.find", "mcp__github__read_file"]) {
      expect(classifyToolActivity({ data: { toolName } })).toBe("other");
    }
    expect(classifyToolActivity({ title: "Find", data: {} })).toBe("other");
  });

  it("keeps the previous rawInput when a later update is empty and replaces it otherwise", () => {
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: {}, kind: "read" }),
    ).toEqual({
      rawInput: { path: "src/a.ts" },
      kind: "read",
    });
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: { startLine: 4 } }),
    ).toEqual({ rawInput: { startLine: 4 } });
  });
});
