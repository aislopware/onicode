#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * `pnpm code-mode-state --out <dir> [--model <id>] [--case <ids>] [--samples <n>] [--dry-run]`:
 * runs each case twice through the mcp-tool-use runner, once with run 1's saved state in its
 * results and once without, then grades the pair against the step 3b gate.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as Schema from "effect/Schema";

import { ARMS, type Arm, caseVerdict, Gate, Row, summaryMarkdown } from "./gate.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string", default: "claude-opus-5-5" },
    case: { type: "string", multiple: true },
    samples: { type: "string", default: "3" },
    concurrency: { type: "string" },
    "shell-model": { type: "string" },
    "dry-run": { type: "boolean", default: false },
  },
});
const out = values.out;
if (out === undefined) throw new Error("--out <dir> is required.");

const GateCase = Schema.Struct({
  id: Schema.String,
  setup: Schema.Record(Schema.String, Schema.Unknown),
  expect: Schema.Unknown,
  gate: Gate,
  fresh: Schema.Struct({
    mocks: Schema.optional(Schema.Unknown),
    expect: Schema.optional(Schema.Unknown),
  }),
});
const decodeCase = Schema.decodeUnknownSync(Schema.fromJsonString(GateCase));
// The runner reads the rest of the case, so it passes through untouched.
const decodeFields = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeRow = Schema.decodeUnknownSync(Schema.fromJsonString(Row));

const casesFile = new URL("./cases.ndjson", import.meta.url).pathname;
const lines = NodeFS.readFileSync(casesFile, "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "");
const wanted = values.case?.flatMap((ids) => ids.split(","));
const selected = lines
  .map((line) => ({ fields: decodeFields(line), gateCase: decodeCase(line) }))
  .filter(({ gateCase }) => wanted === undefined || wanted.includes(gateCase.id));
if (selected.length === 0) throw new Error("No case matches --case.");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A run_code result as a server without saved state returns it: no `state`, no `packages`. */
const withoutState = (result: unknown) => {
  if (typeof result !== "string") return result;
  try {
    const parsed: unknown = JSON.parse(result);
    if (!isRecord(parsed)) return result;
    const { state: _state, packages: _packages, ...rest } = parsed;
    return JSON.stringify(rest);
  } catch {
    return result;
  }
};

const freshPriorTurns = (priorTurns: unknown) =>
  Array.isArray(priorTurns)
    ? priorTurns.map((turn) =>
        isRecord(turn) && Array.isArray(turn.toolCalls)
          ? {
              ...turn,
              toolCalls: turn.toolCalls.map((call) =>
                isRecord(call) && call.tool === "run_code"
                  ? { ...call, result: withoutState(call.result) }
                  : call,
              ),
            }
          : turn,
      )
    : priorTurns;

/** The case as the mcp-tool-use runner reads it in each arm. */
const armCase = (
  { fields, gateCase }: { fields: Record<string, unknown>; gateCase: typeof GateCase.Type },
  arm: Arm,
) => {
  const { gate: _gate, fresh: _fresh, ...testCase } = fields;
  if (arm === "state") return testCase;
  const { fresh, setup } = gateCase;
  return {
    ...testCase,
    setup: {
      ...setup,
      priorTurns: freshPriorTurns(setup.priorTurns),
      ...(fresh.mocks === undefined ? {} : { mocks: fresh.mocks }),
    },
    ...(fresh.expect === undefined ? {} : { expect: fresh.expect }),
  };
};

const runner = new URL("../mcp-tool-use/run.ts", import.meta.url).pathname;
const rowsByArm = new Map<Arm, ReadonlyArray<Row>>();
for (const arm of ARMS) {
  const armDir = NodePath.join(out, arm);
  NodeFS.mkdirSync(armDir, { recursive: true });
  const armCases = NodePath.join(armDir, "cases.ndjson");
  NodeFS.writeFileSync(
    armCases,
    `${selected.map((entry) => JSON.stringify(armCase(entry, arm))).join("\n")}\n`,
  );
  const args = [
    runner,
    "--cases",
    armCases,
    "--out",
    armDir,
    "--model",
    values.model,
    "--samples",
    values.samples,
    ...(values.concurrency === undefined ? [] : ["--concurrency", values.concurrency]),
    ...(values["shell-model"] === undefined ? [] : ["--shell-model", values["shell-model"]]),
    ...(values["dry-run"] ? ["--dry-run"] : []),
  ];
  const result = NodeChildProcess.spawnSync(process.execPath, args, {
    stdio: values["dry-run"] ? ["ignore", "ignore", "inherit"] : "inherit",
  });
  if (result.status !== 0) throw new Error(`The ${arm} arm exited with ${result.status}.`);
  if (values["dry-run"]) {
    console.log(`${arm}: ${selected.length} cases build.`);
    continue;
  }
  rowsByArm.set(
    arm,
    NodeFS.readFileSync(NodePath.join(armDir, "results.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => decodeRow(line)),
  );
}
if (values["dry-run"]) process.exit(0);

const rowsOf = (arm: Arm, id: string) => (rowsByArm.get(arm) ?? []).filter((row) => row.id === id);
const verdicts = selected.map(({ gateCase }) =>
  caseVerdict(
    gateCase.id,
    gateCase.gate,
    rowsOf("state", gateCase.id),
    rowsOf("fresh", gateCase.id),
  ),
);
const summary = summaryMarkdown(values.model, verdicts);
NodeFS.writeFileSync(NodePath.join(out, "summary.md"), summary);
NodeFS.writeFileSync(NodePath.join(out, "gate.json"), `${JSON.stringify(verdicts, null, 2)}\n`);
console.log(summary);
process.exitCode = verdicts.every((verdict) => verdict.pass) ? 0 : 1;
