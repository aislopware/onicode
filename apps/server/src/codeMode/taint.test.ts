import { describe, expect, it } from "@effect/vitest";
import type { CodeModeDisposition } from "@onicode/contracts";

import { applyTaint, isLoopbackLiteralUrl, taintUnrestricted, type TaintEntry } from "./taint.ts";

const issueRead: TaintEntry = {
  op: { op: "oni.issues.read", access: "read", taintSource: true },
  disposition: "allow",
};
const comment: TaintEntry = {
  op: { op: "oni.issues.comment", access: "write", publishSink: true },
  disposition: "allow",
};
const fsRead: TaintEntry = { op: { op: "oni.fs.read", access: "read" }, disposition: "allow" };
const fetchRead = (origin?: string): TaintEntry => ({
  op: { op: "oni.fetch.read", access: "read" },
  ...(origin === undefined ? {} : { origin }),
  disposition: "allow",
});
const fetchWrite = (origin?: string, disposition: CodeModeDisposition = "allow"): TaintEntry => ({
  op: { op: "oni.fetch.write", access: "write" },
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
      sources: ["oni.fetch.read https://a.dev", "oni.issues.read"],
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
    expect(taintUnrestricted({ runtimeMode: "full-access", liveMode: "default" })).toBe(true);
    expect(
      taintUnrestricted({ runtimeMode: "approval-required", liveMode: "bypassPermissions" }),
    ).toBe(true);
    expect(taintUnrestricted({ runtimeMode: "auto", liveMode: "auto" })).toBe(false);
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
