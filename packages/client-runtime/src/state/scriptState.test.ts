import { describe, expect, it } from "vite-plus/test";

import { offersScriptState, scriptStateRefreshSignal } from "./scriptState.ts";

describe("script state", () => {
  it("follows the server's support, not an older server's code-mode setting", () => {
    const settingOff = {
      environment: { capabilities: { codeMode: true } },
      settings: { codeMode: false },
    };
    expect(offersScriptState(settingOff)).toBe(true);
    expect(offersScriptState({ environment: { capabilities: {} } })).toBe(false);
    expect(offersScriptState(undefined)).toBe(false);
  });

  it("refreshes an open view when the thread's run waits, goes on or ends, not on other changes", () => {
    const shell = (status: string) => ({ title: "t", latestRun: { runId: "run-1", status } });
    const running = scriptStateRefreshSignal(shell("running"));
    const renamed = { ...shell("running"), title: "renamed" };
    expect(scriptStateRefreshSignal(renamed)).toBe(running);
    expect(scriptStateRefreshSignal(shell("waiting"))).not.toBe(running);
    expect(scriptStateRefreshSignal(shell("completed"))).not.toBe(running);
    expect(scriptStateRefreshSignal({ latestRun: { runId: "run-2", status: "running" } })).not.toBe(
      running,
    );
  });
});
