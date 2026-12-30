import { EnvironmentId, RunId } from "@onicode/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { resolveThreadListStatus } from "./threadStatus.ts";

describe("resolveThreadListStatus for a failed run", () => {
  const status = (overrides: Partial<typeof v2ThreadShell>) =>
    resolveThreadListStatus(
      presentThreadShell(EnvironmentId.make("env"), {
        ...v2ThreadShell,
        status: "failed",
        latestRunId: RunId.make("run-1"),
        lastErrorClass: "usage_limit",
        ...overrides,
      }),
    );
  const future = "2999-01-01T00:00:00.000Z";

  it("reads as work until the server settles it", () => {
    expect(status({ runRecovery: { state: "pending", until: future } })).toBe("working");
    expect(status({})).toBe("limited");
  });

  it("reads as limited while it waits for a reset", () => {
    expect(status({ runRecovery: { state: "waiting", until: future } })).toBe("limited");
  });

  it("does not hide a failure nobody settled", () => {
    const until = "2020-01-01T00:00:00.000Z";
    expect(
      status({ lastErrorClass: "transport_error", runRecovery: { state: "pending", until } }),
    ).toBe("failed");
  });
});
