import { assert, describe, it } from "@effect/vitest";

import { caseVerdict, countCalls, type Gate, type Row } from "./gate.ts";

const gate: Gate = {
  reads: { code: "oni\\.issues\\.list", tools: ["list_issues"] },
  writes: { code: "oni\\.issues\\.comment" },
};
const script = (code: string) => ({ tool: "run_code", input: { code } });
const row = (pass: boolean, ...calls: Array<{ tool: string; input: unknown }>): Row => ({
  id: "case",
  pass,
  calls,
});

describe("code-mode-state gate", () => {
  it("counts each matching op in a script and each direct tool call", () => {
    const sample = row(
      true,
      script("await oni.issues.list({}); await oni.issues.list({ page: 2 });"),
      { tool: "list_issues", input: {} },
      { tool: "Read", input: { file_path: "oni.issues.d.ts" } },
    );
    assert.strictEqual(countCalls(sample, gate.reads), 3);
    assert.strictEqual(countCalls(sample, gate.writes!), 0);
  });

  it("passes when saved state saves a read and repeats no write", () => {
    const verdict = caseVerdict(
      "case",
      gate,
      [row(true, script("rows.length")), row(true, script("rows.filter(Boolean)"))],
      [row(true, script("await oni.issues.list({})")), row(false, script("rows.length"))],
    );
    assert.isTrue(verdict.pass);
    assert.deepEqual([verdict.state.meanReads, verdict.fresh.meanReads], [0, 0.5]);
  });

  it("fails on a repeated write, an equal number of reads, or a lower pass rate", () => {
    const verdict = caseVerdict(
      "case",
      gate,
      [
        row(false, script("await oni.issues.list({}); await oni.issues.comment({})")),
        row(true, script("rows")),
      ],
      [row(true, script("await oni.issues.list({})")), row(true, script("rows"))],
    );
    assert.deepEqual(verdict.reasons, [
      "state arm passes less often",
      "state arm repeats run 1's read as often as the fresh arm",
      "state arm repeats a write",
    ]);
  });

  it("grades a control on its pass rate alone and leaves errored samples out", () => {
    const refetch = script("await oni.issues.list({})");
    const verdict = caseVerdict(
      "control",
      { ...gate, control: true },
      [row(true, refetch), { id: "control", pass: false, error: "529" }],
      [row(true, refetch)],
    );
    assert.isTrue(verdict.pass);
    assert.strictEqual(verdict.state.samples, 1);
  });
});
