import { describe, expect, it } from "vite-plus/test";

import { descendantProcesses, parsePsProcessTable, unchangedProcesses } from "./report.ts";

describe("process cleanup", () => {
  const table = parsePsProcessTable(
    [
      "  100     1 Mon Nov 24 10:00:00 2026",
      "  200   100 Mon Nov 24 10:00:01 2026",
      "  300   200 Mon Nov 24 10:00:02 2026",
      "  400     1 Mon Nov 24 10:00:03 2026",
      "",
    ].join("\n"),
  );

  it("lists a process's whole tree", () => {
    expect(descendantProcesses(table, 100).map(({ pid }) => pid)).toEqual([200, 300]);
  });

  it("kills only descendants still running as themselves", () => {
    const later = parsePsProcessTable(
      // 200 kept running after its parent exited; 300 exited and its PID went to a new process.
      ["  200     1 Mon Nov 24 10:00:01 2026", "  300   400 Mon Nov 24 10:05:00 2026"].join("\n"),
    );
    expect(unchangedProcesses(descendantProcesses(table, 100), later)).toEqual([200]);
  });
});
