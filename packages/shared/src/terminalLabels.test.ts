import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_TERMINAL_ID, TerminalOpenInput, type TerminalSummary } from "@onicode/contracts";
import * as Schema from "effect/Schema";
import { mFallback } from "gt-i18n";
import type { M } from "gt-i18n";

import { nextTerminalId } from "./terminalLabels.ts";
import { resolveTerminalSessionLabel } from "./terminalLabelsCopy.ts";

const decodeTerminalOpen = Schema.decodeUnknownSync(TerminalOpenInput);

const japanese: M = (encodedMsg, options) => {
  const english = mFallback(encodedMsg, options);
  return (
    typeof english === "string" ? english.replace("Terminal", "ターミナル") : english
  ) as typeof english;
};

describe("resolveTerminalSessionLabel", () => {
  it("translates the default and keeps process names", () => {
    const resolve = (label: string, hasRunningSubprocess: boolean) => {
      const summary: Pick<TerminalSummary, "label" | "hasRunningSubprocess"> = {
        label,
        hasRunningSubprocess,
      };
      return resolveTerminalSessionLabel("term-2", summary, japanese);
    };
    expect(resolve("Terminal 2", false)).toBe("ターミナル 2");
    expect(resolve(" ", false)).toBe("ターミナル 2");
    expect(resolve("sleep", true)).toBe("sleep");
    // Busy before the server reads the command name, it still sends the default.
    expect(resolve("Terminal 2", true)).toBe("ターミナル 2");
  });
});

describe("nextTerminalId", () => {
  it("skips over taken term-N slots", () => {
    expect(nextTerminalId([DEFAULT_TERMINAL_ID, "term-2", "term-3"])).toBe("term-4");
    expect(nextTerminalId([DEFAULT_TERMINAL_ID, "term-3"])).toBe("term-2");
    expect(nextTerminalId(["term-2", "term-3"])).toBe("term-1");
  });

});
