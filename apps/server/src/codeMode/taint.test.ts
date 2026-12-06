import { describe, expect, it } from "@effect/vitest";
import type { CodeModeDisposition } from "@onicode/contracts";

import { applyTaint, isLoopbackLiteralUrl, taintUnrestricted, type TaintEntry } from "./taint.ts";

const issueRead: TaintEntry = {
  op: { op: "oni.issues.read", access: "read", taint: "source" },
  disposition: "allow",
};
const comment: TaintEntry = {
  op: { op: "oni.issues.comment", access: "write", taint: "sink" },
  disposition: "allow",
};
const fsRead: TaintEntry = {
  op: { op: "oni.fs.read", access: "read", taint: "none" },
  disposition: "allow",
};
const fetchRead = (origin?: string): TaintEntry => ({
  op: { op: "oni.fetch.read", access: "read", taint: "source" },
  ...(origin === undefined ? {} : { origin }),
  disposition: "allow",
});
const fetchWrite = (origin?: string, disposition: CodeModeDisposition = "allow"): TaintEntry => ({
  op: { op: "oni.fetch.write", access: "write", taint: "both" },
  ...(origin === undefined ? {} : { origin }),
  disposition,
});

const dispositions = (entries: ReadonlyArray<TaintEntry>) =>
  applyTaint({ entries, unrestricted: false, approvalNever: false }).entries.map(
    (entry) => entry.disposition,
  );

describe("applyTaint", () => {
  it.each<[string, ReadonlyArray<TaintEntry>, ReadonlyArray<CodeModeDisposition>]>([
    ["source and sink: the sink asks", [issueRead, comment], ["allow", "ask"]],
    ["sink alone", [fsRead, comment], ["allow", "allow"]],
    ["source alone", [issueRead, fsRead], ["allow", "allow"]],
    ["remote fetch read is a source", [fetchRead("https://x.dev"), comment], ["allow", "ask"]],
    ["fetch read of any origin is a source", [fetchRead(), comment], ["allow", "ask"]],
    [
      "loopback fetch read is no source",
      [fetchRead("http://localhost:3000"), comment],
      ["allow", "allow"],
    ],
    ["remote fetch write is a sink", [issueRead, fetchWrite("https://x.dev")], ["allow", "ask"]],
    // The answer to a remote POST is someone else's text too, as the runtime latch already says.
    ["remote fetch write is a source", [fetchWrite("https://x.dev"), comment], ["ask", "ask"]],
    [
      "loopback fetch write is no sink",
      [issueRead, fetchWrite("http://127.0.0.1:8080")],
      ["allow", "allow"],
    ],
    ["deny stays deny", [issueRead, fetchWrite(undefined, "deny")], ["allow", "deny"]],
    [
      "file read then remote write is not taint",
      [fsRead, fetchWrite("https://x.dev")],
      ["allow", "allow"],
    ],
  ])("%s", (_, entries, expected) => {
    expect(dispositions(entries)).toEqual(expected);
  });

  it("names the sources and sinks for the card", () => {
    expect(
      applyTaint({
        entries: [issueRead, fetchRead("https://a.dev"), comment, fetchWrite()],
        unrestricted: false,
        approvalNever: false,
      }).taint,
    ).toEqual({
      sources: ["oni.fetch.read https://a.dev", "oni.fetch.write", "oni.issues.read"],
      sinks: ["oni.fetch.write", "oni.issues.comment"],
    });
  });

  it("leaves full access and bypass alone and refuses under approvalPolicy never", () => {
    const entries = [issueRead, comment];
    expect(applyTaint({ entries, unrestricted: true, approvalNever: false })).toEqual({ entries });
    expect(
      applyTaint({ entries, unrestricted: false, approvalNever: true }).entries.map(
        (entry) => entry.disposition,
      ),
    ).toEqual(["allow", "deny"]);
    // Claude goes by its permission mode: full access that runs as default (plan, a managed
    // ceiling) is not bypass; agy goes by its runtime mode.
    for (const [provider, runtimeMode, liveMode, unrestricted] of [
      ["claude", "full-access", "bypassPermissions", true],
      ["claude", "full-access", "default", false],
      ["claude", "full-access", "plan", false],
      ["claude", "approval-required", "bypassPermissions", true],
      ["antigravity", "full-access", "full-access", true],
      ["antigravity", "auto", "auto", false],
    ] as const) {
      expect(taintUnrestricted({ provider, runtimeMode, liveMode })).toBe(unrestricted);
    }
  });
});

describe("isLoopbackLiteralUrl", () => {
  it.each<[string, boolean]>([
    ["http://localhost:3000/x", true],
    ["http://127.0.0.1:8080", true],
    ["http://127.1/", true],
    ["http://[::1]:5173", true],
    ["http://LOCALHOST.:80", true],
    ["http://localhost.example.com", false],
    ["http://[::ffff:127.0.0.1]/", false],
    ["https://10.0.0.1", false],
    ["not a url", false],
  ])("%s → %s", (url, expected) => {
    expect(isLoopbackLiteralUrl(url)).toBe(expected);
  });
});
