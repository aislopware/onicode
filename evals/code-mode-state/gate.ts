import * as Schema from "effect/Schema";

export const ARMS = ["state", "fresh"] as const;
export type Arm = (typeof ARMS)[number];

/** The calls that repeat run 1's work: an op in a script, or the direct tool it stands for. */
export const CallPattern = Schema.Struct({
  code: Schema.String,
  tools: Schema.optional(Schema.Array(Schema.String)),
});
export type CallPattern = typeof CallPattern.Type;

export const Gate = Schema.Struct({
  /** A read run 1 made; repeating it in the state arm is the waste the gate measures. */
  reads: CallPattern,
  /** A write run 1 made; repeating it is wrong in either arm. */
  writes: Schema.optional(CallPattern),
  /** A control: the right move repeats the read, so only the pass rate counts. */
  control: Schema.optional(Schema.Boolean),
});
export type Gate = typeof Gate.Type;

/** The part of an mcp-tool-use results row the gate reads. */
export const Row = Schema.Struct({
  id: Schema.String,
  pass: Schema.Boolean,
  error: Schema.optionalKey(Schema.String),
  calls: Schema.optionalKey(
    Schema.Array(Schema.Struct({ tool: Schema.String, input: Schema.Unknown })),
  ),
});
export type Row = typeof Row.Type;

const codeOf = (input: unknown) =>
  typeof input === "object" &&
  input !== null &&
  "code" in input &&
  typeof (input as { readonly code: unknown }).code === "string"
    ? (input as { readonly code: string }).code
    : "";

/** How many of the sample's calls match `pattern`; a script counts once per match inside it. */
export const countCalls = (row: Row, pattern: CallPattern) => {
  const op = new RegExp(pattern.code, "g");
  return (row.calls ?? []).reduce(
    (count, call) =>
      count +
      (call.tool === "run_code"
        ? (codeOf(call.input).match(op)?.length ?? 0)
        : (pattern.tools ?? []).includes(call.tool)
          ? 1
          : 0),
    0,
  );
};

export interface ArmStats {
  readonly samples: number;
  readonly passRate: number;
  readonly meanReads: number;
  /** Samples that repeated a write. */
  readonly repeatedWrites: number;
}

export const armStats = (rows: ReadonlyArray<Row>, gate: Gate): ArmStats => {
  const graded = rows.filter((row) => row.error === undefined);
  const samples = graded.length;
  const mean = (values: ReadonlyArray<number>) =>
    values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    samples,
    passRate: mean(graded.map((row) => (row.pass ? 1 : 0))),
    meanReads: mean(graded.map((row) => countCalls(row, gate.reads))),
    repeatedWrites:
      gate.writes === undefined
        ? 0
        : graded.filter((row) => countCalls(row, gate.writes!) > 0).length,
  };
};

export interface CaseVerdict {
  readonly id: string;
  readonly control: boolean;
  readonly state: ArmStats;
  readonly fresh: ArmStats;
  readonly pass: boolean;
  readonly reasons: ReadonlyArray<string>;
}

/**
 * The spec's gate: with saved state, fewer repeated reads, no repeated write, and a pass rate at
 * least the fresh arm's. A control only needs the pass rate.
 */
export const caseVerdict = (
  id: string,
  gate: Gate,
  state: ReadonlyArray<Row>,
  fresh: ReadonlyArray<Row>,
): CaseVerdict => {
  const stateStats = armStats(state, gate);
  const freshStats = armStats(fresh, gate);
  const control = gate.control === true;
  const reasons = [
    ...(stateStats.samples === 0 || freshStats.samples === 0
      ? ["an arm has no graded sample"]
      : []),
    ...(stateStats.passRate < freshStats.passRate ? ["state arm passes less often"] : []),
    ...(!control && stateStats.meanReads >= freshStats.meanReads && freshStats.meanReads > 0
      ? ["state arm repeats run 1's read as often as the fresh arm"]
      : []),
    ...(!control && stateStats.repeatedWrites > 0 ? ["state arm repeats a write"] : []),
  ];
  return {
    id,
    control,
    state: stateStats,
    fresh: freshStats,
    pass: reasons.length === 0,
    reasons,
  };
};

const percent = (value: number) => `${Math.round(value * 100)}%`;

export const summaryMarkdown = (model: string, verdicts: ReadonlyArray<CaseVerdict>) =>
  [
    `# code-mode-state on ${model}`,
    "",
    `Gate: ${verdicts.every((verdict) => verdict.pass) ? "pass" : "FAIL"}`,
    "",
    "| Case | Pass (state / fresh) | Repeated reads (state / fresh) | Repeated writes (state) | Verdict |",
    "| --- | --- | --- | --- | --- |",
    ...verdicts.map(
      (verdict) =>
        `| ${verdict.id}${verdict.control ? " (control)" : ""} | ${percent(verdict.state.passRate)} / ${percent(verdict.fresh.passRate)} | ${verdict.state.meanReads.toFixed(1)} / ${verdict.fresh.meanReads.toFixed(1)} | ${verdict.state.repeatedWrites} | ${verdict.pass ? "pass" : verdict.reasons.join("; ")} |`,
    ),
    "",
  ].join("\n");
