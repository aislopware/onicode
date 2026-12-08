// @effect-diagnostics nodeBuiltinImport:off - A separate Node process stands in for another server.
import { assert, it } from "@effect/vitest";
import { machineLockFile } from "./providerMaintenanceCommandCoordinator.ts";

it("servers started with different temp directories share one update lock", () => {
  const previous = process.env.TMPDIR;
  try {
    process.env.TMPDIR = "/tmp";
    const fromServiceManager = machineLockFile("test:shared");
    process.env.TMPDIR = "/var/folders/xy/T";
    assert.strictEqual(machineLockFile("test:shared"), fromServiceManager);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
});
