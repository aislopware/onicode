// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";

import { type TriageContextInput, TRIAGE_PLAYBOOK } from "./triagePrompt.ts";

it("stays byte-identical to .github/triage/PLAYBOOK.md", () => {
  // Older releases fetch the repository playbook.
  const canonicalPath = NodePath.join(
    import.meta.dirname,
    "../../../../.github/triage/PLAYBOOK.md",
  );
  assert.equal(TRIAGE_PLAYBOOK, NodeFS.readFileSync(canonicalPath, "utf8"));
});

const contextInput = {
  generatedAt: "2026-09-24T00:00:00.000Z",
  os: "linux x64 (7.2.0)",
  nodeVersion: "v26.8.2",
  paths: {
    stateDir: "/home/u/.onicode/userdata",
    dbPath: "/home/u/.onicode/userdata/state.sqlite",
    settingsPath: "/home/u/.onicode/userdata/settings.json",
    logsDir: "/home/u/.onicode/userdata/logs",
    serviceLogPath: "/home/u/.onicode/userdata/logs/boot-service.log",
    desktopBackendLogGlob: "/home/u/.onicode/userdata/logs/server-child*.log*",
    serverTracePath: "/home/u/.onicode/userdata/logs/server.trace.ndjson",
    providerEventLogPath: "/home/u/.onicode/userdata/logs/provider/events.log",
    terminalLogsDir: "/home/u/.onicode/userdata/logs/terminals",
    providerStatusCacheDir: "/home/u/.onicode/caches",
    secretsDir: "/home/u/.onicode/userdata/secrets",
    sourceCacheDir: "/home/u/.onicode/source",
  },
} satisfies Omit<TriageContextInput, "entry" | "server">;
